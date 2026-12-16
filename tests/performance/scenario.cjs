'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const instrument = require('./renderer.cjs');
async function run({ p, main, info, server, spec, trace, tag, output, filename, capacity }) {
  await p.evaluate(instrument);
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Performance.enable');
  const getMetrics = async () =>
    Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const startPerf = await getMetrics();
  const inputs = [],
    actions = [],
    scrollRanges = [],
    requests = [];
  let marker = 0;
  const input = async (kind, eventName, what, i = 0, modifiers = [], expected = null, extra = {}) => {
    const seq = (marker = (marker % 240) + 1);
    const xy = await p.evaluate(
      ({ kind, eventName, seq, expected, what, i }) => {
        const d = window.__driver;
        d.arm(kind, eventName, seq, expected);
        return what ? d.pos(what, i) : {};
      },
      { kind, eventName, seq, expected, what, i }
    );
    const result = await main('input', {
      ...xy,
      type: 'click',
      button: eventName === 'contextmenu' ? 'right' : 'left',
      modifiers,
      ...extra
    });
    if (result.seq !== seq) throw Error('marker out of sync');
    inputs.push({ kind, ...result });
  };
  const click = (what, i = 0, mod = [], expected, kind = 'selection') => input(kind, 'click', what, i, mod, expected);
  const key = (key, kind, eventName = 'input', modifiers = []) =>
    input(kind, eventName, null, 0, modifiers, null, { type: 'key', key });
  const scroll = async (id, duration, dir) => {
    const args = await p.evaluate((args) => window.__driver.scroll(...args), [id, duration, dir]);
    const [start, end] = await main('scroll', args);
    scrollRanges.push([id, start, end]);
    const distance = await p.evaluate(() => window.__driver.endScroll());
    assert.ok(distance > duration * 6, 'Ineffective wheel travel: ' + distance);
  };
  const resize = async (w, h) => input('resize', 'resize', null, 0, [], null, { type: 'resize', size: [w, h] });
  const drag = async (selector, dx) => {
    const b = await p.locator(selector).first().boundingBox();
    if (!b) throw Error('Cannot resize ' + selector);
    const x = b.x + b.width / 2,
      y = b.y + b.height / 2;
    await p.mouse.move(x, y);
    await p.mouse.down();
    await p.mouse.move(x + dx, y, { steps: 10 });
    await p.mouse.up();
    actions.push('drag-' + selector);
  };
  const sizes = await p.evaluate(() => window.__driver.start());
  const resources = capacity
    ? { config: capacity.state, bg0: await capacity.stats(), cpu0: await main('workerBegin', { trace }) }
    : null;
  const before = { ...server.stats };
  if (trace) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 1500 });
    await cdp.send('Profiler.start');
    console.log('profile', await main('profile', { name: tag + '-main', ms: spec.cycles * 12000 + 7000 }));
  }
  await main('start');
  const start = performance.now();
  const until = async (t) => {
    const left = start + t - performance.now();
    if (left > 0) await delay(left);
  };
  const burst = async (n) => {
    for (let j = 0; j < 4; j++) {
      const fn = path.join(info.monitor, 'Arrival.' + n + '.' + j + '.mkv');
      await fs.promises.writeFile(fn + '.part', Buffer.alloc(65536, 1));
      await fs.promises.rename(fn + '.part', fn);
    }
    actions.push('folder-' + n);
  };
  const markers = { persists: 0, adds: 0, failed: [] };
  const changed = async (n) => {
    const out = await p.evaluate(
      async ({ n, file, name, size }) => {
        const hoster = 'voe.sx',
          id = 'bench-new-' + n;
        const job = {
          id,
          file,
          fileName: name,
          hoster,
          bytesTotal: size,
          status: 'queued',
          bytesUploaded: 0,
          sourceSize: size,
          progress: 0,
          elapsed: 0,
          speedKbs: 0
        };
        queueJobs.push(job);
        indexJob(job);
        renderQueueTable();
        const result = await window.api.addJobsToBatch({ jobs: [job] });
        await persistQueueStateNow();
        return { added: result?.added, err: result?.error };
      },
      {
        n,
        file: path.join(info.sources, filename(spec.localFiles + 1 + n)),
        name: filename(spec.localFiles + 1 + n),
        size: info.uploadSize
      }
    );
    markers.adds++;
    if (out.err || out.added !== 1) markers.failed.push(out);
  };
  const tick = (when, f) => {
    requests.push(
      until(when)
        .then(f)
        .catch((e) => {
          markers.failed.push(e.message);
        })
    );
  };
  const cycleMs = 12000;
  for (let c = 0; c < spec.cycles; c++) {
    const t = c * cycleMs;
    for (let j = 0; j < 3; j++) tick(t + 100 + j * 3550, () => burst(c * 3 + j));
    for (let j = 0; j < 4; j++) tick(t + 600 + j * 2760, () => changed(c * 4 + j));
    for (let j = 0; j < 8; j++)
      tick(t + 250 + j * 1420, async () => {
        await p.evaluate(() => persistQueueStateNow({ force: true }).then(() => true));
        markers.persists++;
      });
  }
  try {
    for (let c = 0; c < spec.cycles; c++) {
      const t = c * cycleMs;
      await until(t);
      await scroll('megaTwinContainer', 1800, c % 2 ? -1 : 1);
      await scroll('queueContainer', 1800, c % 2 ? 1 : -1);
      await until(t + 4100);
      for (const pane of ['upload', 'mega']) {
        await click(pane, 0);
        await click(pane, 2, ['control']);
        await click(pane, 4, ['shift']);
        await key('a', 'selection', 'keydown', ['control']);
        const inScope = await p.evaluate((pane) => {
          const right = new Set(_sortedJobsCache.map((job) => job.id));
          return selectedJobIds.size > 4 && [...selectedJobIds].every((id) => right.has(id) === (pane === 'upload'));
        }, pane);
        assert.ok(inScope, 'Wrong selection scope');
        await key('Escape', 'selection', 'keydown');
        assert.equal(await p.evaluate(() => selectedJobIds.size), 0);
        await input('context', 'contextmenu', pane, 1, [], '#contextMenu');
        await p.keyboard.press('Escape');
      }
      await until(t + 5150);
      await click('#queueSearchInput', 0, [], null, 'focus');
      for (const k of ['f', 'o', 'l', 'g', 'e', '.', '0', '1', 'Backspace', 'Backspace']) await key(k, 'search');
      assert.equal(await p.evaluate(() => queueSearchQuery), 'folge.');
      await p.focus('#queueHosterFilter');
      await key('Down', 'filter', 'change');
      assert.ok(await p.evaluate(() => queueHosterFilter));
      await click('#queueFilterResetBtn', 0, [], null, 'filter');
      await until(t + 6100);
      for (const tab of ['accounts', 'upload', 'settings', 'upload', 'history', 'upload']) {
        await click('#' + tab + '-tab', 0, [], '#' + tab + '-view.active', 'tab');
        await delay(70);
      }
      await until(t + 7450);
      for (const [w, h] of [
        [1210, 785],
        [1040, 712],
        [1590, 940],
        [sizes.w, sizes.h]
      ])
        await resize(w, h);
      await drag('#megaTwinDivider', c % 2 ? -32 : 32);
      await drag('#queueTable th .col-resizer', c % 2 ? -9 : 9);
      await until(t + 9250);
      await p.evaluate(() => {
        const el = document.querySelector('#queueContainer');
        el.scrollTop = 7200;
      });
      await delay(70);
      await click('upload', 1);
      const selected = await p.evaluate(() => [...selectedJobIds][0]);
      assert.ok(selected);
      await click('#abortSelectedBtn', 0, [], null, 'abort');
      await p.waitForFunction((id) => _jobIndexById.get(id)?.status === 'aborted', selected, { polling: 30 });
      await p.evaluate((id) => {
        const el = Array.from(document.querySelectorAll('#queueBody .queue-row')).find(
          (row) => row.dataset.jobId === id
        );
        if (!el) throw Error('Missing retry row');
        el.click();
      }, selected);
      await click('#reuploadSelectedBtn', 0, [], null, 'retry');
      await p.waitForFunction((id) => !_jobIndexById.has(id) || _jobIndexById.get(id).status !== 'aborted', selected, {
        polling: 30
      });
      await input('context', 'contextmenu', 'upload', 3, [], '#contextMenu');
      const removed = await p.evaluate(() => [...selectedJobIds]);
      assert.ok(removed.length);
      await click('#contextMenu [data-action="delete-selected"]', 0, [], '#appAlertModal', 'delete');
      await click('#appAlertConfirmBtn', 0, [], null, 'delete');
      await p.waitForSelector('#appAlertModal', { state: 'hidden' });
      await p.waitForFunction((ids) => ids.every((id) => !_jobIndexById.has(id)), removed, { polling: 50 });
      actions.push('retry-delete-' + c);
      console.log('cycle', c, Math.round(performance.now() - start), inputs.length, markers);
      await until(t + cycleMs);
    }
    await Promise.all(requests);
    const elapsed = performance.now() - start;
    const after = { ...server.stats };
    if (trace) {
      const { profile } = await cdp.send('Profiler.stop');
      fs.writeFileSync(path.join(output, tag + '-ui.cpuprofile'), JSON.stringify(profile));
      await main('stopProfile');
    }
    const mainResult = await main('finish');
    if (resources) {
      resources.cpu1 = await main('workerStop', { tag });
      resources.bg1 = await capacity.stats();
    }
    const renderer = await p.evaluate(() => window.__driver.finish());
    const endPerf = await getMetrics();
    const perf = Object.fromEntries(Object.keys(startPerf).map((k) => [k, endPerf[k] - startPerf[k]]));
    const pre = {
      ...(resources && { resources }),
      main: mainResult,
      renderer,
      inputs,
      scrollRanges,
      actions,
      markers,
      perf,
      traffic: { before, after, elapsed }
    };
    assert.ok(mainResult.probes > 0);
    assert.ok(renderer.end.mega > 0 && renderer.end.uploads > 0);
    fs.writeFileSync(path.join(output, tag + '-active.json'), JSON.stringify(pre));
    console.log('before pause', Math.round(elapsed), mainResult.folders, mainResult.writes);
    if (spec.cycles) {
      const t = performance.now();
      await main('start');
      await click('#automationPauseResumeBtn', 0, [], null, 'pause');
      await p.waitForFunction(
        () => !automationPauseResumeBusy && createAutomationStatusSnapshot().paused === true,
        null,
        { timeout: 16000, polling: 50 }
      );
      actions.push('pause');
      markers.pauseMs = performance.now() - t;
      markers.pause = await main('finish');
      await p.waitForFunction(() => !uploading && pendingUploadStartCount === 0, null, { polling: 50, timeout: 16000 });
      markers.stoppedMs = performance.now() - t;
      const expected = await p.evaluate(async () => {
        await flushPendingQueueWrites();
        const queue = await persistQueueStateNow({ force: true });
        return JSON.stringify(queue);
      });
      const saved = JSON.parse(await fs.promises.readFile(path.join(info.profile, 'pending-queue.json'), 'utf8'));
      assert.deepEqual(saved.pendingQueue, JSON.parse(expected), 'Saved snapshot mismatch');
      markers.roundtrip = true;
    }
    return pre;
  } finally {
    await Promise.allSettled(requests);
  }
}
module.exports = { run };
