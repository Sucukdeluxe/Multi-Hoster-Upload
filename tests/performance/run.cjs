'use strict';
const { _electron } = require('playwright-core');
const path = require('node:path');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { prepare, buildJobs, filename, startServer, opaqueId, MiB } = require('./fixture.cjs');
const { run } = require('./scenario.cjs');
const options = Object.fromEntries(process.argv.slice(2).map((s) => s.replace(/^--/, '').split('=')));
const root = path.resolve(options.root || path.join(__dirname, '../..'));
const output = path.resolve(options.out || path.join(root, '.artifacts', 'perf'));
const tag = options.tag || 'run-' + Date.now();
if (!/^[a-zA-Z0-9._-]+$/.test(tag) || require(path.join(root, 'package.json')).name !== 'multi-hoster-uploader')
  throw Error('Missing local MHU checkout or invalid run name');
const tempDir = path.join(output, 'fixture-' + opaqueId());
const trace = options.trace === '1';
const spec = {
  localFiles: 256,
  megaFiles: 256,
  history: 12000,
  watched: 240,
  upMB: 700,
  downMB: 150,
  upSize: 512,
  downSize: 192,
  cycles: 4,
  warmup: 1600,
  latency: 0,
  relays: 0,
  hybrid: 0
};
for (const k of Object.keys(spec))
  if (options[k] !== undefined) spec[k] = typeof spec[k] === 'number' ? Number(options[k]) : options[k];
if (
  Object.values(spec).some((n) => !Number.isSafeInteger(n) || n < 0) ||
  spec.latency > 2000 ||
  spec.warmup > 8000 ||
  spec.cycles < 1 ||
  spec.upSize < 64 ||
  spec.downSize < 16 ||
  spec.downMB > 800 ||
  spec.relays > 128 ||
  spec.hybrid > 1 ||
  (spec.hybrid === 1 && !spec.relays) ||
  spec.upMB > 1200 ||
  spec.localFiles + spec.megaFiles > 730 ||
  spec.localFiles < 25 ||
  spec.megaFiles < 6 ||
  spec.cycles > 20 ||
  spec.downSize > 4096 ||
  spec.upSize > 2048 ||
  spec.watched > 5000 ||
  spec.history > 80000 ||
  spec.downMB < 1 ||
  spec.upMB < 0
)
  throw Error('Out of bounds');
if (options.mask !== undefined || options.rate !== undefined) {
  spec.mask = Number(options.mask);
  spec.rate = Number(options.rate ?? 150);
  if (
    !Number.isSafeInteger(spec.mask) ||
    spec.mask < 1 ||
    !Number.isSafeInteger(spec.rate) ||
    spec.rate < 0 ||
    spec.rate > 300
  )
    throw Error('Provide --mask and an optional --rate between 0 and 300');
}
const copyTree = async () => {
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(tempDir);
  const target = path.join(tempDir, 'app');
  const space = fs.statfsSync(tempDir);
  if (space.bavail * space.bsize < 16 * 1024 ** 3) throw Error('Need at least 16 GiB free scratch space');
  fs.mkdirSync(target);
  for (const name of ['assets', 'renderer', 'lib', 'main.js', 'preload.js', 'preload-drop-target.js', 'package.json'])
    fs.cpSync(path.join(root, name), path.join(target, name), { recursive: true });
  return target;
};
async function bench() {
  const target = await copyTree();
  let app,
    capacity,
    server,
    p,
    knownPid,
    monitor,
    ownPID,
    stopped = false;
  const info = prepare(target, tempDir, spec.localFiles, spec.history, spec.upSize * MiB, spec.watched);
  server = await startServer(spec.downMB, spec.relays);
  info.proxies = server.proxies;
  info.hybrid = spec.hybrid;
  Object.assign(info, { url: server.url, upMB: spec.upMB, latency: spec.latency, downloadSize: spec.downSize * MiB });
  const jobList = buildJobs(info, spec.localFiles, spec.megaFiles);
  const rootModules = path.dirname(path.dirname(require.resolve('electron')));
  const env = {
    ...process.env,
    MHU_TEST_FIXTURE: JSON.stringify(info),
    UV_THREADPOOL_SIZE: '32',
    TEMP: info.temp,
    TMP: info.temp,
    APPDATA: info.profile,
    LOCALAPPDATA: info.profile,
    NODE_PATH: [rootModules, process.env.NODE_PATH].filter(Boolean).join(path.delimiter)
  };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    if (spec.mask)
      capacity = await require('./capacity.cjs').begin({ folder: tempDir, mask: spec.mask, rate: spec.rate });
    app = await _electron.launch({
      executablePath: require('electron'),
      cwd: target,
      args: [
        '--user-data-dir=' + info.profile,
        '--mute-audio',
        '--no-first-run',
        '--disable-gpu',
        '--disable-breakpad',
        '--disable-background-networking',
        path.join(__dirname, 'target.cjs')
      ],
      env,
      timeout: 25000
    });
    knownPid = app.process().pid;
    const startupError = await app.evaluate(() => typeof globalThis.perfTest).catch(() => '-');
    if (startupError !== 'object') throw Error('Target initialization failed');
    const main = (k, arg) => app.evaluate((_, a) => globalThis.perfTest[a.k](a.arg), { k, arg });
    ownPID = await main('pid');
    app.process().once('exit', () => {
      stopped = true;
    });
    monitor = setTimeout(
      () => {
        if (!stopped) {
          try {
            process.kill(ownPID);
          } catch {}
        }
      },
      (65 + spec.cycles * 12) * 1000
    );
    p = await app.firstWindow({ timeout: 20000 });
    p.setDefaultTimeout(7500);
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
    await p.waitForFunction(
      () =>
        typeof config === 'object' &&
        config?.hosters?.['voe.sx']?.length &&
        typeof renderQueueTable === 'function' &&
        document.getElementById('automationPauseResumeBtn'),
      null,
      { polling: 100, timeout: 18000 }
    );
    if (capacity) await capacity.verify(app);
    await delay(800);
    if (!(await main('getReady'))) throw Error('Headless check failed');
    console.log('READY', tag, 'jobs', jobList.length);
    const seeded = await p.evaluate(
      ({ jobs, hosts }) => {
        setUiLanguage('de');
        selectedUploadHosters = hosts;
        queueJobs = jobs;
        rebuildJobIndex();
        updateUploadView({ rebuildPreview: false });
        updateStatusBar();
        return {
          count: queueJobs.length,
          view: document.querySelector('.view.active')?.id,
          watch: config.globalSettings.folderMonitor?.enabled,
          acct: Object.values(config.hosters).map((v) => v.length),
          hist: config.history?.length
        };
      },
      { jobs: jobList, hosts: info.hosts }
    );
    console.log('seed', seeded);
    const startBefore = Date.now();
    const started = await p.evaluate(async () => {
      const result = await startUpload();
      return { ok: result?.ok, error: result?.error?.slice(0, 180) };
    });
    console.log('start', started, 'ms', Date.now() - startBefore);
    let warm;
    for (let n = 0; n < 75; n++) {
      await delay(200);
      warm = await main('snapshot');
      if (n % 15 === 0) console.log('warmup', warm);
      if (warm.net || warm.unexpected || warm.errors > 2 || warm.megaErrors)
        throw Error('Fixture failed: ' + JSON.stringify(warm));
      if (warm.upActive >= 60 && warm.downActive >= 6 && warm.up > 10 * MiB && warm.download > MiB) break;
    }
    console.log('WARM', warm);
    if (warm.upActive < 60 || warm.downActive !== 6 || !warm.download) throw Error('Insufficient concurrent work');
    await delay(spec.warmup);
    const results = await run({ p, main, info, server, spec, trace, tag, output, filename, capacity });
    fs.writeFileSync(path.join(output, tag + '.json'), JSON.stringify({ spec, seeded, warm, ...results }));
    const { markers, renderer, main: sample } = results;
    if (errors.length) throw Error('Renderer: ' + errors.join(' '));
    if (
      markers.failed.length ||
      renderer.end.history !== spec.history * 3 ||
      sample.after.historyBatches !== Math.ceil(spec.history / 50) ||
      markers.adds !== spec.cycles * 4 ||
      markers.persists !== spec.cycles * 8 ||
      renderer.errors.length ||
      sample.replayed < sample.elapsed ||
      sample.after.errors ||
      sample.after.megaErrors ||
      sample.after.unexpected ||
      sample.after.visible ||
      sample.after.net ||
      (spec.relays && (!sample.after.proxyPools || (sample.after.downComplete && !sample.after.proxyBytes))) ||
      (spec.hybrid && sample.after.downComplete && !sample.after.directBytes) ||
      sample.folders !== spec.cycles * 12 ||
      results.traffic.after.failed ||
      fs.existsSync(path.join(tempDir, 'errors.txt'))
    )
      throw Error('Invalid run: ' + JSON.stringify([markers.failed, renderer.errors, sample.after, sample.folders]));
    if (!(await main('getReady'))) throw Error('Headless state changed');
    console.log('SAVED', tag, JSON.stringify(results.main.after));
  } catch (e) {
    if (p && ownPID)
      try {
        console.log(
          'STATE',
          await p.evaluate(() => ({
            title: document.title,
            view: document.querySelector('.view.active')?.id,
            modal: [...document.querySelectorAll('.modal-overlay')].filter((e) => e.offsetWidth).map((e) => e.id),
            alerts: document.querySelector('#appAlertTitle')?.textContent,
            count: typeof queueJobs === 'undefined' ? null : queueJobs.length,
            split: document.querySelectorAll('#megaTwinBody .queue-row').length,
            top: document.getElementById('queueBody')?.firstElementChild?.className,
            marker: window.__driver?.last
          }))
        );
      } catch {}
    if (fs.existsSync(path.join(tempDir, 'errors.txt')))
      console.log(fs.readFileSync(path.join(tempDir, 'errors.txt'), 'utf8').slice(0, 1100));
    if (options.keep === '1') console.log('Isolated fixture', tempDir);
    throw e;
  } finally {
    clearTimeout(monitor);
    if (app) {
      if (!stopped)
        try {
          await Promise.race([app.evaluate(() => globalThis.perfTest.stop()), delay(1500)]);
          await delay(400);
        } catch {}
      if (!stopped) await Promise.race([app.evaluate(({ app }) => app.exit(0)).catch(() => {}), delay(1250)]);
      if (!stopped && ownPID)
        try {
          process.kill(ownPID);
        } catch {}
      if (knownPid === app.process().pid && app.process().exitCode === null)
        await Promise.race([new Promise((res) => app.process().once('exit', res)), delay(3500)]);
    }
    server?.stop();
    await capacity?.stop();
  }
}
bench()
  .catch((err) => {
    console.error(err.stack?.slice(0, 1800));
    process.exitCode = 1;
  })
  .finally(async () => {
    if (
      options.keep !== '1' &&
      fs.existsSync(tempDir) &&
      path.dirname(fs.realpathSync(tempDir)) === fs.realpathSync(output) &&
      /^fixture-[0-9a-f]{10}$/.test(path.basename(tempDir))
    ) {
      await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 });
    }
  });
