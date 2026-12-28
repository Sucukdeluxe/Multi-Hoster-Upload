'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const UploadManager = require('../lib/upload-manager');
const { DEFAULT_UPLOAD_READ_LIMIT } = require('../lib/upload-file-io');
const {
  UploadWorkerPool,
  resolvePerWorkerReadLimit,
  resolveLeaseReadLimit,
  LEASE_READ_LIMIT_CAP,
  getUploadDiskReads,
  setUploadDiskReadLimit,
  shutdownUploadWorkerPool
} = require('../lib/upload-worker-host');
const { DESIRED_THREADPOOL_SIZE } = require('../lib/threadpool-relaunch');
const clouddropLease = require('../lib/clouddrop-lease');
const { PRIORITY_NORMAL, healWindowsProcessPriority } = require('../lib/process-priority');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('default maxActiveLocalFiles=0 allows full parallelCount=25 per hoster without 3-file or 5-file cap', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-p25-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 25; i += 1) {
    const filePath = path.join(tmpDir, `Episode_${String(i).padStart(2, '0')}.mkv`);
    await fsp.writeFile(filePath, Buffer.alloc(1024, i));
    files.push(filePath);
  }

  const hosters = ['byse.sx', 'voe.sx', 'doodstream.com', 'clouddrop.cc'];
  const mgr = new UploadManager(
    Object.fromEntries(hosters.map(h => [h, { parallelCount: 25, retries: 0 }])),
    { maxActiveLocalFiles: 0, parallelUploadCount: 0 },
    {}
  );

  assert.equal(mgr._maxActiveLocalFiles, 0);

  const releaseAll = createDeferred();
  const reached100 = createDeferred();
  const activeFiles = new Map();
  const activeByHoster = Object.fromEntries(hosters.map(h => [h, 0]));
  const peakByHoster = Object.fromEntries(hosters.map(h => [h, 0]));
  let activeTotal = 0;
  let peakTotal = 0;
  let peakDistinctFiles = 0;

  mgr._executeUpload = async (task) => {
    activeTotal += 1;
    activeByHoster[task.hoster] += 1;
    activeFiles.set(task.file, (activeFiles.get(task.file) || 0) + 1);
    peakTotal = Math.max(peakTotal, activeTotal);
    peakByHoster[task.hoster] = Math.max(peakByHoster[task.hoster], activeByHoster[task.hoster]);
    peakDistinctFiles = Math.max(peakDistinctFiles, activeFiles.size);
    if (activeTotal === 100) reached100.resolve();
    await releaseAll.promise;
    activeTotal -= 1;
    activeByHoster[task.hoster] -= 1;
    const rem = (activeFiles.get(task.file) || 1) - 1;
    if (rem <= 0) activeFiles.delete(task.file);
    else activeFiles.set(task.file, rem);
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const tasks = [];
  for (let i = 0; i < files.length; i += 1) {
    for (const h of hosters) {
      tasks.push({ jobId: `${h}-${i}`, hoster: h, file: files[i] });
    }
  }

  const batchPromise = mgr.startBatch(tasks);
  await Promise.race([
    reached100.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Expected 100 concurrent uploads, peaked at ${peakTotal} across ${peakDistinctFiles} files`)), 3000))
  ]);

  assert.equal(peakTotal, 100);
  assert.equal(peakDistinctFiles, 25);
  for (const h of hosters) {
    assert.equal(peakByHoster[h], 25, `Expected ${h} peak=25, got ${peakByHoster[h]}`);
  }

  releaseAll.resolve();
  await batchPromise;
});

test('soft locality prefers already-active files first while fast hosters proceed past a slow hoster at full parallelCount', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-soft-loc-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 12; i += 1) {
    const filePath = path.join(tmpDir, `Clip_${String(i).padStart(2, '0')}.mkv`);
    await fsp.writeFile(filePath, Buffer.alloc(1024, i));
    files.push(filePath);
  }

  const mgr = new UploadManager(
    {
      'byse.sx': { parallelCount: 2, retries: 0 },
      'voe.sx': { parallelCount: 6, retries: 0 },
      'clouddrop.cc': { parallelCount: 6, retries: 0 }
    },
    { maxActiveLocalFiles: 0, parallelUploadCount: 0 },
    {}
  );

  const releaseSlowByse = createDeferred();
  const byseStartedTwo = createDeferred();
  const fastHostersFinished = createDeferred();
  let byseStarted = 0;
  let fastDone = 0;
  let voeActive = 0;
  let voePeak = 0;
  let cdActive = 0;
  let cdPeak = 0;

  mgr._executeUpload = async (task, progressCb) => {
    if (task.hoster === 'byse.sx' && (task.file === files[0] || task.file === files[1])) {
      byseStarted += 1;
      if (byseStarted === 2) byseStartedTwo.resolve();
      const ticker = setInterval(() => progressCb(256, 1024), 25);
      ticker.unref?.();
      try {
        await releaseSlowByse.promise;
      } finally {
        clearInterval(ticker);
      }
    } else if (task.hoster === 'voe.sx' || task.hoster === 'clouddrop.cc') {
      if (task.hoster === 'voe.sx') {
        voeActive += 1;
        voePeak = Math.max(voePeak, voeActive);
      } else {
        cdActive += 1;
        cdPeak = Math.max(cdPeak, cdActive);
      }
      await new Promise(r => setTimeout(r, 15));
      if (task.hoster === 'voe.sx') voeActive -= 1;
      else cdActive -= 1;
      fastDone += 1;
      if (fastDone === 24) fastHostersFinished.resolve();
    }
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const tasks = [];
  for (let i = 0; i < files.length; i += 1) {
    tasks.push({ jobId: `b-${i}`, hoster: 'byse.sx', file: files[i] });
    tasks.push({ jobId: `v-${i}`, hoster: 'voe.sx', file: files[i] });
    tasks.push({ jobId: `c-${i}`, hoster: 'clouddrop.cc', file: files[i] });
  }

  const batchPromise = mgr.startBatch(tasks);
  await byseStartedTwo.promise;
  await Promise.race([
    fastHostersFinished.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Fast hosters blocked behind slow byse (fastDone=${fastDone})`)), 3000))
  ]);

  assert.equal(fastDone, 24);
  assert.equal(voePeak, 6);
  assert.equal(cdPeak, 6);

  releaseSlowByse.resolve();
  await batchPromise;

  const prefMgr = new UploadManager(
    {
      'byse.sx': { parallelCount: 1, retries: 0 },
      'voe.sx': { parallelCount: 1, retries: 0 }
    },
    { maxActiveLocalFiles: 0 },
    {}
  );
  const byse1Started = createDeferred();
  const voe3Started = createDeferred();
  const releaseByse1 = createDeferred();
  const releaseVoe3 = createDeferred();
  const byseOrder = [];

  prefMgr._executeUpload = async (task) => {
    if (task.hoster === 'voe.sx' && task.file === files[2]) {
      voe3Started.resolve();
      await releaseVoe3.promise;
    } else if (task.hoster === 'byse.sx') {
      byseOrder.push(path.basename(task.file));
      if (task.file === files[0]) {
        byse1Started.resolve();
        await releaseByse1.promise;
      } else if (task.file === files[2]) {
        releaseVoe3.resolve();
      }
    }
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const prefBatch = prefMgr.startBatch([
    { jobId: 'p-b1', hoster: 'byse.sx', file: files[0] },
    { jobId: 'p-b2', hoster: 'byse.sx', file: files[1] },
    { jobId: 'p-v3', hoster: 'voe.sx', file: files[2] },
    { jobId: 'p-b3', hoster: 'byse.sx', file: files[2] },
    { jobId: 'p-b4', hoster: 'byse.sx', file: files[3] }
  ]);
  await Promise.all([byse1Started.promise, voe3Started.promise]);
  await new Promise(r => setTimeout(r, 15));
  releaseByse1.resolve();
  await prefBatch;
  assert.deepEqual(byseOrder, ['Clip_01.mkv', 'Clip_03.mkv', 'Clip_02.mkv', 'Clip_04.mkv']);
});

test('explicit globalSettings.maxActiveLocalFiles=3 caps distinct active files and updateSettings(0) unblocks live', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-explicit-cap-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const files = [];
  for (let i = 1; i <= 6; i += 1) {
    const filePath = path.join(tmpDir, `Cap_${i}.mkv`);
    await fsp.writeFile(filePath, Buffer.alloc(1024, i));
    files.push(filePath);
  }

  const mgr = new UploadManager(
    { 'voe.sx': { parallelCount: 6, retries: 0 } },
    { maxActiveLocalFiles: 3 },
    {},
    { localLeadRecheckMs: 10, localLeadPeerStallMs: 5000 }
  );

  const releaseAll = createDeferred();
  const reached3 = createDeferred();
  const reached6 = createDeferred();
  const active = new Set();
  let peakBeforeUnblock = 0;

  mgr._executeUpload = async (task, progressCb) => {
    active.add(task.file);
    peakBeforeUnblock = Math.max(peakBeforeUnblock, active.size);
    if (active.size === 3) reached3.resolve();
    if (active.size === 6) reached6.resolve();
    const ticker = setInterval(() => progressCb(256, 1024), 20);
    ticker.unref?.();
    try {
      await releaseAll.promise;
    } finally {
      clearInterval(ticker);
      active.delete(task.file);
    }
    return {
      download_url: `https://example.test/${task.jobId}`,
      embed_url: `https://example.test/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  const batchPromise = mgr.startBatch(files.map((file, i) => ({ jobId: `cap-${i}`, hoster: 'voe.sx', file })));
  await reached3.promise;
  await new Promise(r => setTimeout(r, 50));
  assert.equal(active.size, 3);
  assert.equal(peakBeforeUnblock, 3);

  mgr.updateSettings(null, { maxActiveLocalFiles: 0 });
  await Promise.race([
    reached6.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Expected unblock to 6 active files, got ${active.size}`)), 2000))
  ]);
  assert.equal(active.size, 6);

  releaseAll.resolve();
  await batchPromise;
});

test('worker read pool defaults to 24 total reads (>= 6 per worker with 4 workers), caps leasePool <= 8, stays below DESIRED_THREADPOOL_SIZE, and CloudDrop low-RAM uses 8 connections', async (t) => {
  t.after(async () => {
    setUploadDiskReadLimit(DEFAULT_UPLOAD_READ_LIMIT);
    await shutdownUploadWorkerPool();
  });
  const GiB = 1024 ** 3;
  assert.equal(DEFAULT_UPLOAD_READ_LIMIT, 24);
  assert.equal(LEASE_READ_LIMIT_CAP, 8);
  assert.equal(DESIRED_THREADPOOL_SIZE, 48);
  assert.equal(resolvePerWorkerReadLimit(4), 6);
  assert.equal(resolveLeaseReadLimit(24), 8);
  assert.equal(resolveLeaseReadLimit(32), 8);
  assert.equal(resolveLeaseReadLimit(4), 4);
  const pool = new UploadWorkerPool({ maxWorkers: 4 });
  assert.equal(pool.perWorkerReadLimit, 6);
  assert.equal(pool.getStats().totalReadCap, 24);
  const diskReads = getUploadDiskReads();
  assert.equal(diskReads.leaseWorker.totalReadCap, 8);
  assert.ok(
    diskReads.workerPool.totalReadCap + diskReads.leaseWorker.totalReadCap < DESIRED_THREADPOOL_SIZE,
    `Expected combined cap (${diskReads.workerPool.totalReadCap} + ${diskReads.leaseWorker.totalReadCap}) < DESIRED_THREADPOOL_SIZE (${DESIRED_THREADPOOL_SIZE})`
  );
  assert.ok(32 + resolveLeaseReadLimit(32) < DESIRED_THREADPOOL_SIZE);
  const capped = setUploadDiskReadLimit(32);
  assert.equal(capped.leaseWorker.totalReadCap, 8);
  const narrowed = setUploadDiskReadLimit(4);
  assert.equal(narrowed.leaseWorker.totalReadCap, 4);
  assert.equal(clouddropLease.resolveDefaultConnections(16 * GiB), 8);
  assert.equal(clouddropLease.resolveDefaultConnections(32 * GiB), 12);
});

test('healWindowsProcessPriority skips non-Windows and Normal priority, heals BelowNormal CPU/IO/Page and logs', async () => {
  let getCalled = false;
  let runnerCalled = false;
  const nonWin = await healWindowsProcessPriority({
    platform: 'linux',
    pid: 1234,
    getPriority: () => { getCalled = true; return 10; },
    runner: async () => { runnerCalled = true; return {}; }
  });
  assert.equal(nonWin.skipped, true);
  assert.equal(nonWin.healed, false);
  assert.equal(getCalled, false);
  assert.equal(runnerCalled, false);

  const normalWin = await healWindowsProcessPriority({
    platform: 'win32',
    pid: 1234,
    getPriority: () => PRIORITY_NORMAL,
    setPriority: () => { throw new Error('should not setPriority when Normal'); },
    runner: async () => { runnerCalled = true; return {}; }
  });
  assert.equal(normalWin.healed, false);
  assert.equal(runnerCalled, false);

  let currentPrio = 10;
  const healedEvents = [];
  const healed = await healWindowsProcessPriority({
    platform: 'win32',
    pid: 4321,
    getPriority: () => currentPrio,
    setPriority: (_pid, next) => { currentPrio = next; },
    runner: async (pid) => {
      assert.equal(pid, 4321);
      return { ioBefore: 1, ioAfter: 2, pageBefore: 2, pageAfter: 5, childrenHealed: 1 };
    },
    onHealed: info => healedEvents.push(info)
  });
  assert.equal(healed.healed, true);
  assert.equal(healed.cpuBefore, 10);
  assert.equal(healed.cpuAfter, PRIORITY_NORMAL);
  assert.equal(healed.cpuHealed, true);
  assert.equal(healed.ioBefore, 1);
  assert.equal(healed.ioAfter, 2);
  assert.equal(healed.ioHealed, true);
  assert.equal(healed.pageBefore, 2);
  assert.equal(healed.pageAfter, 5);
  assert.equal(healed.pageHealed, true);
  assert.equal(healed.childrenHealed, 1);
  assert.equal(healedEvents.length, 1);

  let failPrio = 10;
  const runnerFailed = await healWindowsProcessPriority({
    platform: 'win32',
    pid: 4322,
    getPriority: () => failPrio,
    setPriority: (_pid, next) => { failPrio = next; },
    runner: async () => { throw new Error('ps failed'); }
  });
  assert.equal(runnerFailed.healed, true);
  assert.equal(runnerFailed.cpuHealed, true);
  assert.equal(runnerFailed.ioHealFailed, true);
});

test('healWindowsProcessPriority live Win32 end-to-end heals Priority-7 CPU/IO/Page and excludes healer powershell from childrenHealed', { skip: process.platform !== 'win32' }, async (t) => {
  const modulePath = path.join(__dirname, '..', 'lib', 'process-priority.js');
  const script = [
    `const { healWindowsProcessPriority } = require(${JSON.stringify(modulePath)});`,
    'process.stdin.resume();',
    'process.stdin.once("data", async () => {',
    '  const events = [];',
    '  const res = await healWindowsProcessPriority({ pid: process.pid, onHealed: info => events.push(info) });',
    '  process.stdout.write(JSON.stringify({ res, eventCount: events.length }) + "\\n");',
    '  process.exit(0);',
    '});'
  ].join('\n');

  const child = spawn(process.execPath, ['-e', script], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => {
    try { child.kill(); } catch {}
  });

  const lowerScript = [
    "$ErrorActionPreference='Stop';",
    '$targetPid = [int]$env:MHU_TEST_PID;',
    '$src = @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class MhuTestLower {',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetPriorityClass(IntPtr h, uint cls);',
    '  [DllImport("ntdll.dll")] public static extern int NtSetInformationProcess(IntPtr h, int infoClass, ref int info, int len);',
    '  public static void Lower(int pid) {',
    '    IntPtr h = OpenProcess(0x0600, false, pid);',
    '    if (h == IntPtr.Zero) throw new Exception("open failed");',
    '    try {',
    '      SetPriorityClass(h, 0x4000);',
    '      int io = 1; int pg = 2;',
    '      int s1 = NtSetInformationProcess(h, 33, ref io, 4);',
    '      int s2 = NtSetInformationProcess(h, 39, ref pg, 4);',
    '      if (s1 != 0 || s2 != 0) throw new Exception("ntset failed");',
    '    } finally { CloseHandle(h); }',
    '  }',
    '}',
    '"@;',
    'Add-Type -TypeDefinition $src;',
    '[MhuTestLower]::Lower($targetPid)'
  ].join('\n');

  await new Promise((resolve, reject) => {
    execFile(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', lowerScript],
      { windowsHide: true, shell: false, timeout: 10000, env: { ...process.env, MHU_TEST_PID: String(child.pid) } },
      error => (error ? reject(error) : resolve())
    );
  });

  assert.equal(os.getPriority(child.pid), os.constants.priority.PRIORITY_BELOW_NORMAL);

  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code));
  });
  child.stdin.write('go\n');
  child.stdin.end();

  const exitCode = await exited;
  assert.equal(exitCode, 0);
  const { res, eventCount } = JSON.parse(Buffer.concat(chunks).toString('utf8').trim());

  assert.equal(res.healed, true);
  assert.equal(res.cpuBefore, os.constants.priority.PRIORITY_BELOW_NORMAL);
  assert.equal(res.cpuAfter, PRIORITY_NORMAL);
  assert.equal(res.cpuHealed, true);
  assert.equal(res.ioBefore, 1);
  assert.equal(res.ioAfter, 2);
  assert.equal(res.ioHealed, true);
  assert.equal(res.pageBefore, 2);
  assert.equal(res.pageAfter, 5);
  assert.equal(res.pageHealed, true);
  assert.equal(res.childrenHealed, 0);
  assert.equal(res.ioHealFailed, false);
  assert.equal(eventCount, 1);
});
