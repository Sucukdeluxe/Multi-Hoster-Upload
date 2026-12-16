'use strict';
const { fork, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const { deflateRawSync, inflateRawSync } = require('node:zlib');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const os = require('node:os');
function affinity(mask, ids = []) {
  if (
    process.platform !== 'win32' ||
    (mask !== null && (!Number.isSafeInteger(mask) || mask < 1)) ||
    ids.some((i) => !Number.isSafeInteger(i) || i < 1)
  )
    throw Error('Invalid test affinity');
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = [
    "$ErrorActionPreference='Stop'",
    '$p=Get-Process -Id ' + process.pid,
    '$old=$p.ProcessorAffinity.ToInt64()',
    ...(mask === null ? [] : ['$p.ProcessorAffinity=[IntPtr]([Int64]' + mask + ')']),
    '$p.Refresh()',
    '$sample=@()',
    ...ids.map((i) => '$sample+=@((Get-Process -Id ' + i + ').ProcessorAffinity.ToInt64())'),
    '[pscustomobject]@{prev=$old;own=$p.ProcessorAffinity.ToInt64();others=$sample}|ConvertTo-Json -Compress'
  ].join(';');
  return JSON.parse(
    execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 14000
    })
  );
}
async function loadWork() {
  const { folder, kind, rate } = workerData;
  const screen = kind === 2;
  if (!/^fixture-[0-9a-f]{10}$/.test(path.basename(folder)) || !path.isAbsolute(folder)) throw Error('Not a fixture');
  const n = screen ? 1440 * 910 * 4 : 1024 * 1024;
  const buffer = Buffer.alloc(n);
  let seed = kind + 7429;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    buffer[i] = screen
      ? i % 4 === 3
        ? 255
        : 36 + ((i >> 11) & 7) + (i % 88 === 0 ? 78 : 0)
      : i % 8 < 6
        ? seed >>> 24
        : 52;
  }
  const opts = { level: 1, chunkSize: 131072 };
  const compressed = screen ? null : deflateRawSync(buffer, opts);
  const file = screen ? null : fs.openSync(path.join(folder, 'extract-' + kind + '.bin'), 'wx');
  const iv = screen ? 1000 / 30 : (1000 * n) / (rate * 1e6);
  let total = 0,
    stopping = false;
  const now = performance.now();
  let prev = now;
  const usage = process.threadCpuUsage();
  const send = () => {
    const u = process.threadCpuUsage(usage);
    parentPort.postMessage({
      kind,
      total,
      seconds: (performance.now() - now) / 1000,
      cpu: (u.user + u.system) / 1e6,
      bytes: total * n
    });
  };
  parentPort.on('message', (m) => {
    if (m === 'stop') {
      stopping = true;
      parentPort.unref();
    } else send();
  });
  try {
    send();
    while (!stopping) {
      const t = performance.now();
      const left = prev - t;
      if (left > 0.75) {
        await delay(left);
        continue;
      }
      if (screen) {
        buffer.writeUInt32LE(total, (total % 1000) * 128);
        deflateRawSync(buffer, opts);
      } else {
        const data = inflateRawSync(compressed, { chunkSize: n, maxOutputLength: n });
        if (data.length !== n || fs.writeSync(file, data, 0, n, (total % 32) * n) !== n)
          throw Error('Incomplete output');
      }
      total++;
      prev = Math.max(t - iv, prev) + iv;
      if (prev <= performance.now()) await delay(1);
    }
  } finally {
    if (file !== null) fs.closeSync(file);
  }
}

function remainingCpus(all, mask) {
  if (
    !Number.isSafeInteger(mask) ||
    mask < 1 ||
    !Number.isSafeInteger(all) ||
    all <= mask ||
    (BigInt(all) & BigInt(mask)) !== BigInt(mask)
  )
    throw Error('CPU mask must be a non-empty proper subset of the available CPUs');
  return all - mask;
}
function summarize(runs) {
  const delta = (to, from) => {
    if (!(to.user >= from.user && to.system >= from.system)) throw Error('Invalid CPU counters');
    return (to.user - from.user + to.system - from.system) / 1e6;
  };
  let main = 0,
    workers = 0,
    processTime = 0,
    seconds = 0,
    up = 0,
    down = 0;
  let extracted = 0,
    encoded = 0,
    extractTime = 0,
    encodeTime = 0,
    backgroundCpu = 0;
  for (const { resources, traffic, main: sample } of runs) {
    const { cpu0, cpu1, bg0, bg1 } = resources;
    if (
      cpu0.ids.length !== cpu1.ids.length ||
      cpu0.ids.length !== cpu0.pool.length ||
      cpu0.pool.length !== cpu1.pool.length ||
      cpu0.ids.some((id, i) => id !== cpu1.ids[i] || id < 1)
    )
      throw Error('Worker set changed during sample');
    seconds += sample.elapsed / 1000;
    up += (traffic.after.up - traffic.before.up) / 1e9;
    down += (traffic.after.down - traffic.before.down) / 1e9;
    main += delta(cpu1.main, cpu0.main);
    processTime += (sample.cpu.user + sample.cpu.system) / 1e6;
    cpu1.pool.forEach((v, i) => {
      workers += delta(v, cpu0.pool[i]);
    });
    bg1.forEach((b, i) => {
      const a = bg0[i];
      if (!a || b.kind !== a.kind || b.seconds <= a.seconds || b.total < a.total)
        throw Error('Invalid background counters');
      backgroundCpu += b.cpu - a.cpu;
      if (b.kind === 2) {
        encoded += b.total - a.total;
        encodeTime += b.seconds - a.seconds;
      } else {
        extracted += b.bytes - a.bytes;
        extractTime += (b.seconds - a.seconds) / 2;
      }
    });
  }
  if (!(seconds > 0 && down > 0 && up >= 0)) throw Error('Invalid benchmark counters');
  return {
    mainThread: (100 * main) / seconds,
    workers: (100 * workers) / seconds,
    workerSecondsPerGB: runs[0].resources.cpu0.ids.length ? workers / down : null,
    processSecondsPerGB: processTime / (up + down),
    extractMB: extractTime ? extracted / 1e6 / extractTime : 0,
    encodeFPS: encodeTime ? encoded / encodeTime : 0,
    backgroundCpu: encodeTime ? (100 * backgroundCpu) / encodeTime : 0
  };
}

async function simulate() {
  const [folder, rate] = process.argv.slice(3);
  if (!process.send || !Number.isInteger(Number(rate)) || Number(rate) < 1 || Number(rate) > 300)
    throw Error('Invalid load generator');
  const pool = Array.from(
    { length: 3 },
    (_, kind) => new Worker(__filename, { workerData: { fixtureLoad: true, folder, kind, rate: Number(rate) } })
  );
  const state = () => Promise.all(pool.map((w) => once(w, 'message').then((v) => v[0])));
  process.once('disconnect', async () => {
    const exits = pool.map((w) => once(w, 'exit'));
    for (const w of pool) w.postMessage('stop');
    await Promise.all(exits);
    process.exit(0);
  });
  const initial = await state();
  process.on('message', async () => {
    const result = state();
    for (const w of pool) w.postMessage('read');
    const values = await result;
    if (process.connected) process.send(values);
  });
  if (process.connected) process.send(initial);
}
async function begin({ folder, mask, rate }) {
  if (!Number.isSafeInteger(rate) || rate < 0 || rate > 300 || os.cpus().length > 52)
    throw Error('Invalid test limits');
  const initial = affinity(null);
  const other = remainingCpus(initial.own, mask);
  if (affinity(mask).own !== mask) throw Error('Failed to set mask');
  const state = { mask, rate, initial, allowed: os.availableParallelism(), model: os.cpus()[0].model };
  let background = null;
  const stop = async () => {
    if (!background || background.exitCode !== null || background.signalCode) return;
    const timeout = setTimeout(() => background.kill(), 5000);
    try {
      const wait = once(background, 'exit');
      if (background.connected) background.disconnect();
      await wait;
    } finally {
      clearTimeout(timeout);
    }
  };
  const receive = async (request) => {
    if (!background) return [];
    if (!background.connected) throw Error('Load generator disconnected');
    const signal = AbortSignal.timeout(15000);
    const result = once(background, 'message', { signal });
    if (request) background.send('read');
    return (await result)[0];
  };
  if (rate) {
    background = fork(__filename, ['background', folder, String(rate)], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    try {
      await receive(false);
    } catch (error) {
      await stop();
      throw error;
    }
  }
  const verify = async (app) => {
    const ids = await app.evaluate(({ app, BrowserWindow }) => [
      process.pid,
      BrowserWindow.getAllWindows()[0].webContents.getOSProcessId(),
      ...app.getAppMetrics().map((m) => m.pid)
    ]);
    if (background) ids.push(background.pid);
    const test = affinity(other, [...new Set(ids)]);
    if (test.own !== other || test.others.some((v) => v !== mask))
      throw Error('Test processes did not inherit the requested CPU mask');
    state.affinity = test;
  };
  return { state, verify, stats: () => receive(true), stop };
}
if (!isMainThread && workerData?.fixtureLoad)
  loadWork().catch((e) => {
    throw e;
  });
else if (process.argv[2] === 'background' && require.main === module)
  simulate().catch((e) => {
    throw e;
  });
module.exports = { begin, remainingCpus, summarize };
