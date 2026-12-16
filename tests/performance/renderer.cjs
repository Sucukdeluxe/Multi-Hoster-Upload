'use strict';
module.exports = function instrument() {
  const q = (s) => document.querySelector(s);
  const metrics = {
    frames: [],
    scroll: [],
    long: [],
    layout: [],
    inputs: [],
    processing: {},
    jump: 0,
    imageRemounts: 0,
    loadingFlashes: 0,
    heap: [],
    errors: []
  };
  const marker = document.createElement('div');
  marker.style.cssText =
    'position:fixed;left:0;top:0;width:8px;height:8px;z-index:2147483647;pointer-events:none;background:black';
  document.body.append(marker);
  let started = performance.now(),
    enabled = false,
    scrolling = null;
  const arm = (kind, eventName, seq, expected) => {
    window.__driver.last = [kind, eventName, seq, expected, 'armed'];
    const handler = (e) => {
      const at = performance.now();
      window.__driver.last = [kind, eventName, seq, e.target.id || e.target.tagName, 'triggered'];
      const ready = () => {
        if (
          expected &&
          (!q(expected)?.getClientRects().length || (expected === '#history-view.active' && !_historyEverLoaded))
        ) {
          if (performance.now() - at < 2000) {
            requestAnimationFrame(ready);
            return;
          }
          metrics.errors.push([kind, expected, 'no response']);
        }
        marker.style.backgroundColor = 'rgb(' + seq + ',174,91)';
        metrics.inputs.push([kind, seq, at - started, performance.now() - at]);
        window.__driver.last = [kind, eventName, seq, 'marked'];
      };
      requestAnimationFrame(ready);
    };
    window.addEventListener(eventName, handler, { capture: true, once: true });
  };
  const pos = (what, i = 0) => {
    let el;
    if (what === 'upload' || what === 'mega') {
      const con = q(what === 'upload' ? '#queueContainer' : '#megaTwinContainer');
      const a = con.getBoundingClientRect();
      el = document.elementFromPoint(a.x + 56, a.y + 49 + i * 28)?.closest('.queue-row');
      if (!el) throw Error('Missing target ' + what + ' ' + i);
    } else el = q(what);
    if (!el || !el.getClientRects().length) throw Error('Not visible ' + what);
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.left + Math.min(b.width / 2, 80)), y: Math.round(b.top + b.height / 2) };
  };
  const observers = [];
  const observe = (type, cb) => {
    const ob = new PerformanceObserver((entries) => {
      for (const e of entries.getEntries()) if (enabled && e.startTime >= started) cb(e);
    });
    ob.observe({ type });
    observers.push(ob);
  };
  observe('longtask', (e) => metrics.long.push([e.startTime - started, e.duration]));
  observe('layout-shift', (e) => {
    let pixels = 0;
    const sources = (e.sources || []).map((s) => {
      const a = s.previousRect,
        b = s.currentRect;
      if (a.width && b.width) pixels = Math.max(pixels, Math.abs(a.x - b.x), Math.abs(a.y - b.y));
      return s.node?.id || String(s.node?.className || s.node?.nodeName).slice(0, 40);
    });
    metrics.layout.push([e.startTime - started, e.value, e.hadRecentInput, pixels, sources]);
  });
  const mo = new MutationObserver((records) => {
    if (!enabled) return;
    for (const r of records)
      for (const e of r.addedNodes) {
        if (e.nodeName === 'IMG') metrics.imageRemounts++;
        if (e.nodeType === 3 && /^Wird geladen|^Loading…/.test(e.data)) metrics.loadingFlashes++;
      }
  });
  mo.observe(document.body, { childList: true, subtree: true });
  function frame(ts) {
    if (!enabled) return;
    const now = performance.now();
    metrics.frames.push([ts - started, now - started]);
    if (metrics.frames.length % 30 === 0) metrics.heap.push(performance.memory.usedJSHeapSize);
    if (scrolling) {
      const { el, series } = scrolling;
      series.push([ts - started, now - started, el.scrollTop]);
    }
    requestAnimationFrame(frame);
  }
  const scroll = (id, duration, dir) => {
    const el = q('#' + id),
      b = el.getBoundingClientRect();
    const range = Math.round(el.scrollHeight - b.height - 400);
    if (b.height < 120 || range < 100) throw Error('Insufficient queue rows');
    const view = {
      x: Math.ceil(b.left + 10),
      y: Math.ceil(b.top + 48),
      width: 66,
      height: Math.floor((b.height - 68) / 3) * 3
    };
    el.scrollTop = dir > 0 ? 0 : range;
    const series = [];
    metrics.scroll.push({ id, duration, from: performance.now() - started, series });
    scrolling = { el, series };
    return { view, range, dir, duration };
  };
  const endScroll = async () => {
    const { el, series } = scrolling;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    scrolling = null;
    const top = el.scrollTop;
    await new Promise((resolve) => setTimeout(resolve, 80));
    metrics.jump = Math.max(metrics.jump, Math.abs(top - el.scrollTop));
    return series.slice(1).reduce((s, f, i) => s + Math.abs(f[2] - series[i][2]), 0);
  };
  const start = () => {
    started = performance.now();
    enabled = true;
    requestAnimationFrame(frame);
    return { w: innerWidth, h: innerHeight, top: q('#queueContainer').getBoundingClientRect().y };
  };
  const finish = () => {
    enabled = false;
    mo.disconnect();
    observers.forEach((ob) => ob.disconnect());
    metrics.elapsed = performance.now() - started;
    metrics.end = {
      count: queueJobs.length,
      history: historyRowsData.length,
      mega: _megaTwinGroupsCache.length,
      uploads: _sortedJobsCache.length,
      selected: selectedJobIds.size
    };
    return metrics;
  };
  window.__driver = { arm, pos, scroll, endScroll, start, finish, metrics };
};
