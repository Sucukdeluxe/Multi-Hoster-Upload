'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { performance, monitorEventLoopDelay, PerformanceObserver } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { EventEmitter } = require('node:events');
const electron = require('electron');
const { app } = electron;
const setup = JSON.parse(process.env.MHU_TEST_FIXTURE);
process.on('uncaughtException', (e) => {
  fs.appendFileSync(path.join(setup.folder, 'errors.txt'), String(e.stack).slice(0, 800) + '\n');
  app.exit(21);
});
process.on('unhandledRejection', (e) => {
  fs.appendFileSync(path.join(setup.folder, 'errors.txt'), String(e.stack).slice(0, 800) + '\n');
});
const { root, profile, folder, temp, url } = setup;
if (
  app.isPackaged ||
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(url) ||
  path.dirname(profile) !== folder ||
  path.dirname(root) !== folder ||
  !path.basename(folder).startsWith('fixture-') ||
  fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(profile)
)
  throw Error('Isolated benchmark profile required');
const from = createRequire(path.join(root, 'main.js'));
app.disableHardwareAcceleration();
app.setAppPath(root);
app.setVersion(from('./package.json').version);
for (const key of ['appData', 'documents', 'desktop', 'downloads', 'logs', 'crashDumps']) app.setPath(key, profile);
app.setPath('temp', temp);
app.setPath('sessionData', profile);
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('enable-precise-memory-info');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const failure = (msg) => {
  fs.appendFileSync(path.join(folder, 'errors.txt'), String(msg).slice(0, 600) + '\n');
};
const diag = { unexpected: 0, net: 0 };
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first?.port && first.host !== '127.0.0.1' && first.host !== 'localhost' && first.host !== '::1') {
    if (!diag.net)
      failure(
        'Unexpected connection: ' +
          String(first.host).slice(0, 40) +
          ' ' +
          new Error().stack.split('\n').slice(1, 6).join(' ')
      );
    diag.net++;
    throw Error('Non-loopback transfer refused in benchmark');
  }
  return connect.apply(this, args);
};
const testElectron = Object.create(electron);
Object.defineProperty(testElectron, 'Tray', {
  value: class extends EventEmitter {
    setToolTip() {}
    setContextMenu() {}
    setImage() {}
    destroy() {}
    isDestroyed() {
      return false;
    }
  }
});
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (spec, parent, ...rest) {
  if (spec === 'electron' && parent?.filename === path.join(root, 'main.js')) return testElectron;
  return originalLoad.call(this, spec, parent, ...rest);
};
for (const n of ['showErrorBox', 'showMessageBox', 'showOpenDialog', 'showMessageBoxSync'])
  electron.dialog[n] = (...args) => {
    diag.unexpected++;
    failure('Dialog ' + n);
    return n.endsWith('Sync') ? 0 : Promise.resolve({ response: 1, canceled: true });
  };
const defaultHandle = electron.ipcMain.handle.bind(electron.ipcMain);
electron.ipcMain.handle = (name, fn) =>
  defaultHandle(
    name,
    name === 'run-health-check'
      ? async (_, v) => ({ results: (v?.hosters || []).map((h) => ({ ...h, status: 'ok' })) })
      : fn
  );
const updater = from('./lib/updater');
updater.checkForUpdate = async () => ({ available: false });
updater.sweepStaleUpdateDirs = async () => {};
const { McpService } = from('./lib/mcp-service');
McpService.prototype.start = async () => {};
const { runtimePerformance: perf } = from('./lib/performance-monitor');
const startModule = from('./lib/startup-renderer');
const makeWindow = startModule.createStartupWindow;
startModule.createStartupWindow = (B, opts) =>
  makeWindow(B, {
    ...opts,
    width: 1440,
    height: 910,
    show: false,
    webPreferences: { ...opts.webPreferences, offscreen: true, backgroundThrottling: false }
  });
const { request } = from('undici');
const { createUploadBody, uploadAgent } = from('./lib/hosters').__test;
const uploadStreamInWorker = createUploadBody ? null : from('./lib/upload-worker-host').uploadStreamInWorker;
const { downloadMegaFileToPath } = from('./lib/mega-downloader');
const { MegaSmartProxyManager } = from('./lib/mega-smart-proxy');
if (setup.proxies.some((addr) => !/^http:\/\/127\.0\.0\.1:\d+$/.test(addr))) throw Error('Local endpoints only');
const proxyManager = setup.proxies.length
  ? new MegaSmartProxyManager({
      customProxies: setup.proxies.join('\n'),
      maxPortsPerIp: 128,
      usePublicProxyFallback: false,
      useDefaultProxyLists: false
    })
  : null;
const downloadMode = proxyManager ? (setup.hybrid ? 'hybrid' : 'proxy-swarm') : 'direct-only';
const UploadManager = from('./lib/upload-manager');
let totals = {
  up: 0,
  download: 0,
  errors: 0,
  megaErrors: 0,
  upActive: 0,
  upPeak: 0,
  downActive: 0,
  downPeak: 0,
  upStarts: 0,
  downStarts: 0,
  upComplete: 0,
  downComplete: 0,
  netChunks: 0,
  proxyBytes: 0,
  directBytes: 0
};
let stats = null,
  mainWindow,
  cpuStart,
  startTime,
  timer,
  tickTimer,
  activeMarker = null,
  markerStart;
const hist = monitorEventLoopDelay({ resolution: 1 });
const hist10 = monitorEventLoopDelay({ resolution: 10 });
const rec = (name, n) => {
  if (stats) (stats.ops[name] ||= []).push(n);
};
const observer = new PerformanceObserver((entries) => {
  if (stats)
    for (const e of entries.getEntries()) {
      if (e.startTime >= startTime) stats.gc.push([e.duration, e.detail.kind]);
    }
});
observer.observe({ entryTypes: ['gc'] });
const record = perf.record.bind(perf);
perf.record = (name, ms, failed) => {
  rec(name, ms);
  return record(name, ms, failed);
};
const Store = from('./lib/config-store');
class ProfileStore extends Store {
  constructor(context) {
    super(context);
    if (path.dirname(this.historyPath) !== profile) throw Error('Unexpected history path');
    this._migrateHistory();
  }
  async loadHistory() {
    const items = await super.loadHistory();
    diag.historyBatches = items.length;
    return items;
  }
}
require.cache[from.resolve('./lib/config-store')].exports = ProfileStore;
const trackMethod = (proto, key, label) => {
  const orig = proto[key];
  if (!orig) return;
  proto[key] = function (...args) {
    const t = performance.now();
    const result = orig.apply(this, args);
    if (result?.then)
      result.then(
        () => rec(label, performance.now() - t),
        () => rec(label + '.err', performance.now() - t)
      );
    else rec(label, performance.now() - t);
    return result;
  };
};
for (const k of ['_writePendingQueueFile', '_atomicWrite', '_clone', 'load', '_writeHistoryFile', '_loadCoreSnapshot'])
  trackMethod(Store.prototype, k, 'store.' + k);
const realOpen = fs.promises.open.bind(fs.promises);
fs.promises.open = async function (file, ...args) {
  const handle = await realOpen(file, ...args);
  if (typeof file === 'string' && file.startsWith(profile)) {
    const kind = path
      .basename(file)
      .split('.json')[0]
      .replace(/[^a-z-]/g, '')
      .slice(0, 32);
    const write = handle.writeFile.bind(handle);
    handle.writeFile = (data, ...rest) => {
      if (stats) stats.writes[kind] = (stats.writes[kind] || 0) + Buffer.byteLength(data);
      return write(data, ...rest);
    };
    if (setup.latency > 0 && kind === 'pending-queue') {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await delay(setup.latency);
        return sync();
      };
    }
    trackMethod(handle, 'sync', 'fsync.' + kind);
  }
  return handle;
};
let nextUpload = 0,
  nextBoundary = 0,
  seq = 0,
  running = true;
const pace = {
  async consume(n, signal) {
    if (!setup.upMB) return;
    const now = performance.now();
    nextUpload = Math.max(now - 10, nextUpload) + n / (1000 * setup.upMB);
    if (nextUpload - now > 0.5) await delay(nextUpload - now, null, { signal });
  }
};
async function localDownload(meta, to, opts) {
  totals.downStarts++;
  totals.downPeak = Math.max(totals.downPeak, ++totals.downActive);
  try {
    let last = 0;
    const result = await downloadMegaFileToPath(meta, to, {
      ...opts,
      downloadMode,
      stageMode: downloadMode,
      smartProxyEnabled: Boolean(proxyManager),
      proxyMaxParallelSlots: 32,
      proxyManager,
      requestDownloadUrlImpl: async () => ({ downloadUrl: url + '/file/' + meta.nodeId, size: meta.fileSize }),
      onProgress: (info) => {
        const loaded = Number(info.bytesDownloaded ?? info.downloadedBytes) || 0;
        if (loaded > last) {
          totals.download += loaded - last;
          last = loaded;
        }
        opts.onProgress?.(info);
      }
    });
    totals.proxyBytes += result.stats?.proxyBytes || 0;
    totals.directBytes += result.stats?.directBytes || 0;
    totals.downComplete++;
    return result;
  } catch (e) {
    if (!opts.signal.aborted && running) {
      if (++totals.megaErrors <= 3) failure(e.stack);
    }
    throw e;
  } finally {
    totals.downActive--;
  }
}
async function sendOnMainThread(file, onProgress, signal) {
  const body = await createUploadBody(file, { test: 'local' }, onProgress, pace, signal);
  const response = await request(url + '/upload', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=' + body.boundary,
      'content-length': String(body.totalSize)
    },
    body: body.iterable,
    dispatcher: uploadAgent,
    signal
  });
  return response.body.text();
}
async function sendInWorker(file, onProgress, signal) {
  const { size } = await fs.promises.stat(file);
  const boundary = '----FormBoundaryPerformance' + ++nextBoundary;
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="test"\r\n\r\nlocal\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(file)}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n'
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`);
  const response = await uploadStreamInWorker({
    url: url + '/upload',
    method: 'POST',
    mode: 'multipart',
    filePath: file,
    fileSize: size,
    preamble,
    epilogue,
    headers: {
      'Content-Type': 'multipart/form-data; boundary=' + boundary,
      'Content-Length': String(preamble.length + size + epilogue.length)
    },
    onProgress,
    throttle: pace,
    signal
  });
  return response.bodyText;
}
class TestManager extends UploadManager {
  constructor(settings, globalSettings, pools, opts) {
    super(settings, globalSettings, pools, {
      ...opts,
      checkByseStorage: null,
      checkVoeStorage: null,
      prefetchBaseline: async () => new Set(),
      downloadMegaFileToPath: localDownload
    });
    const latest = new Map();
    const pulse = setInterval(() => {
      if (!running) {
        clearInterval(pulse);
        return;
      }
      if (!this.running) return;
      for (const data of latest.values()) {
        this.emit('progress', data);
        if (stats) stats.replayed++;
      }
    }, 50);
    pulse.unref();
    this.on('progress', (data) => {
      if (data.status === 'uploading' && !data.megaPhase) latest.set(data.jobId, data);
      else latest.delete(data.jobId);
      if (stats) {
        stats.source++;
        stats.status[data.status] = (stats.status[data.status] || 0) + 1;
      }
      if (data.status === 'error' && running && ++totals.errors < 4) failure('job error ' + data.error);
    });
  }
  async _executeUploadUnchecked(task, cb, signal) {
    const id = ++seq;
    totals.upStarts++;
    totals.upPeak = Math.max(totals.upPeak, ++totals.upActive);
    let last = 0;
    try {
      const send = uploadStreamInWorker ? sendInWorker : sendOnMainThread;
      const answer = await send(
        task.file,
        (bytes, size) => {
          totals.netChunks++;
          totals.up += bytes - last;
          last = bytes;
          cb(bytes, size);
        },
        signal
      );
      if (answer !== 'ok') throw Error('Loopback upload unsuccessful');
      totals.upComplete++;
      return { file_code: 'fixture' + id, download_url: 'https://' + task.hoster + '/fixture' + id };
    } catch (e) {
      if (!signal.aborted && running && ++totals.errors <= 3) failure(e.stack);
      throw e;
    } finally {
      totals.upActive--;
    }
  }
}
require.cache[from.resolve('./lib/upload-manager')].exports = TestManager;
function snapshot() {
  const m = globalThis._mhuUploadManagerRef;
  const stage = m?._megaStageCoordinator;
  return {
    ...totals,
    proxyPools: proxyManager?.agentCache?.size || 0,
    manager: m?.activeJobs.size ?? 0,
    active: stage?._activeDownloads ?? 0,
    staged: stage?._activeFiles ?? 0,
    waiting: stage?._downloadWaiters.length ?? 0,
    visible: mainWindow?.isVisible(),
    ...diag
  };
}
let latestMark = 0,
  probe,
  driftTimer;
function checkView(img) {
  const view = probe;
  if (!view) return;
  const strip = img.crop(view).toBitmap();
  const band = (view.width * view.height * 4) / 3;
  let blank = 0;
  for (let y = 0; y < 3; y++) {
    let found = false;
    for (let i = band * y; i < band * (y + 1); i += 4) {
      if (strip[i] > 158 && strip[i + 1] > 140) {
        found = true;
        break;
      }
    }
    if (!found) blank++;
  }
  stats.probes++;
  if (blank) stats.blanks.push([performance.now() - startTime, blank]);
}
function onPaint(event, dirty, img) {
  if (!stats) return;
  const now = performance.now();
  stats.paint.push(now - startTime);
  checkView(img);
  if (!activeMarker) return;
  const { w, h, seq } = activeMarker;
  diag.paintSize = img.getSize();
  if (img.getSize().width !== w || img.getSize().height !== h) return;
  const pixel = img.crop({ x: 4, y: 4, width: 1, height: 1 }).toBitmap();
  if (activeMarker) diag.lastPixel = [pixel[2], pixel[1], pixel[0]];
  if (pixel[2] === seq && pixel[1] === 174 && pixel[0] === 91) {
    const done = activeMarker.resolve;
    activeMarker = null;
    done({ seq, ms: now - markerStart, t: now - startTime });
  }
}
app.on('browser-window-created', (_, win) => {
  const wc = win.webContents;
  win.show = win.showInactive = win.focus = win.maximize = () => {};
  wc.setAudioMuted(true);
  wc.setBackgroundThrottling(false);
  if (!wc.isOffscreen()) throw Error('Offscreen required');
  wc.setFrameRate(60);
  if (mainWindow) throw Error('Unexpected extra window');
  mainWindow = win;
  wc.on('paint', onPaint);
  const send = wc.send.bind(wc);
  wc.send = (name, ...args) => {
    if (stats) {
      const t = performance.now();
      const result = send(name, ...args);
      rec('send.' + name, performance.now() - t);
      if (name === 'upload-progress-batch') stats.progress.push([t - startTime, args[0].length]);
      if (name === 'folder-monitor:new-files') stats.folders += args[0].length;
      return result;
    }
    return send(name, ...args);
  };
});
function sample() {
  if (!stats) return;
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  const rs = process.getActiveResourcesInfo();
  stats.samples.push([
    performance.now() - startTime,
    rss,
    heapUsed,
    external,
    arrayBuffers,
    rs.length,
    rs.filter((r) => r === 'FSEventWrap').length,
    totals.upActive,
    totals.downActive,
    totals.up,
    totals.download
  ]);
}
function start() {
  stats = {
    probes: 0,
    blanks: [],
    drifts: [],
    replayed: 0,
    ops: {},
    writes: {},
    status: {},
    gc: [],
    samples: [],
    paint: [],
    progress: [],
    source: 0,
    folders: 0,
    stalls: [],
    before: snapshot()
  };
  hist.reset();
  hist10.reset();
  hist.enable();
  hist10.enable();
  cpuStart = process.cpuUsage();
  startTime = performance.now();
  let last = startTime,
    slow = startTime;
  driftTimer = setInterval(() => {
    const t = performance.now();
    if (t - slow >= 200) stats.drifts.push(t - slow - 100);
    slow = t;
  }, 100);
  tickTimer = setInterval(() => {
    const t = performance.now();
    if (t - last > 60) stats.stalls.push(t - last - 10);
    last = t;
  }, 10);
  timer = setInterval(sample, 250);
  sample();
  return stats.before;
}
function finish() {
  const cpu = process.cpuUsage(cpuStart);
  const elapsed = performance.now() - startTime;
  clearInterval(timer);
  clearInterval(tickTimer);
  clearInterval(driftTimer);
  hist.disable();
  hist10.disable();
  const ms = (h) => ({ mean: h.mean / 1e6, p99: h.percentile(99) / 1e6, max: h.max / 1e6 });
  sample();
  const out = { ...stats, after: snapshot(), elapsed, cpu, loop: ms(hist), loop10: ms(hist10) };
  stats = null;
  return out;
}
function input({ type, x, y, key, button = 'left', modifiers = [], size }) {
  const wc = mainWindow.webContents;
  const bounds = mainWindow.getContentBounds();
  if (activeMarker) throw Error('Unresolved input');
  let seq = (latestMark = (latestMark % 240) + 1);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (activeMarker?.seq === seq) {
        activeMarker = null;
        reject(
          Error('No matching paint ' + type + ' #' + seq + ' ' + JSON.stringify([bounds.width, bounds.height, diag]))
        );
      }
    }, 3500);
    activeMarker = {
      seq,
      w: size ? size[0] : bounds.width,
      h: size ? size[1] : bounds.height,
      resolve: (v) => {
        clearTimeout(timeout);
        resolve(v);
      }
    };
    markerStart = performance.now();
    if (type === 'resize') mainWindow.setContentSize(...size);
    else if (type === 'key') {
      wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers });
      if (key.length === 1 && !modifiers.length) wc.sendInputEvent({ type: 'char', keyCode: key });
      wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers });
    } else {
      wc.sendInputEvent({ type: 'mouseMove', x, y });
      wc.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1, modifiers });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1, modifiers });
    }
  });
}
async function scroll({ view, duration, dir, range }) {
  probe = view;
  const x = view.x + 35,
    y = Math.round(view.y + view.height / 2);
  const wc = mainWindow.webContents;
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  const begin = performance.now();
  const ticks = Math.round((duration * 60) / 1000);
  let prev = dir > 0 ? 0 : range;
  for (let n = 1; n <= ticks; n++) {
    const travel = Math.round((12 * duration * n) / ticks);
    const v = travel % (range * 2);
    const d = v > range ? 2 * range - v : v;
    const next = dir > 0 ? d : range - d;
    wc.sendInputEvent({
      type: 'mouseWheel',
      x,
      y,
      deltaX: 0,
      deltaY: prev - next,
      canScroll: true,
      hasPreciseScrollingDeltas: true
    });
    prev = next;
    const remaining = begin + (duration * n) / ticks - performance.now();
    if (remaining > 0) await delay(remaining);
  }
  const end = performance.now();
  probe = null;
  return [begin - startTime, end - startTime];
}
let profiler;
function profileStart({ name, ms }) {
  const { Session } = require('node:inspector');
  const session = new Session();
  session.connect();
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))));
  let timer;
  profiler = async () => {
    if (!profiler) return false;
    profiler = null;
    clearTimeout(timer);
    const { profile } = await call('Profiler.stop');
    fs.writeFileSync(path.join(path.dirname(folder), name + '.cpuprofile'), JSON.stringify(profile));
    session.disconnect();
    return true;
  };
  return call('Profiler.enable')
    .then(() => call('Profiler.setSamplingInterval', { interval: 1500 }))
    .then(() => call('Profiler.start'))
    .then(() => {
      timer = setTimeout(() => profiler?.(), ms);
      return 'started';
    });
}
const workerProfiles = [];
function activeWorkers() {
  const slots = proxyManager?.transferReader?.slots;
  if (proxyManager && !slots?.size) throw Error('Missing range workers');
  return Array.from(slots || [], (slot) => slot.worker);
}
async function workerCounters(workers) {
  return {
    main: process.threadCpuUsage(),
    ids: workers.map((w) => w.threadId),
    pool: await Promise.all(workers.map((w) => w.cpuUsage()))
  };
}
async function workerBegin({ trace }) {
  const workers = activeWorkers();
  if (trace) {
    for (const w of workers) workerProfiles.push(await w.startCpuProfile());
  }
  return workerCounters(workers);
}
async function workerStop({ tag }) {
  const result = await workerCounters(activeWorkers());
  for (const [i, profiler] of workerProfiles.entries()) {
    const sample = await profiler.stop();
    fs.writeFileSync(path.join(path.dirname(folder), tag + '-worker' + i + '.cpuprofile'), sample);
  }
  return result;
}
globalThis.perfTest = {
  workerBegin,
  workerStop,
  snapshot,
  start,
  finish,
  input,
  scroll,
  profile: profileStart,
  pid: () => process.pid,
  stopProfile: () => profiler?.(),
  mark: () => (latestMark % 240) + 1,
  clock: () => performance.now() - startTime,
  stop() {
    running = false;
    globalThis._mhuUploadManagerRef?.abortController?.abort();
    void proxyManager?.close();
  },
  getReady: () =>
    Boolean(mainWindow?.webContents?.isOffscreen() && !mainWindow.isVisible() && mainWindow.webContents.isAudioMuted())
};
try {
  from('./main.js');
} catch (err) {
  failure(err.stack);
  app.exit(20);
} finally {
  Module._load = originalLoad;
}
