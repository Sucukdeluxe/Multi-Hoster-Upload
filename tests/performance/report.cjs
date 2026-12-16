'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const total = (a) => a.reduce((s, n) => s + n, 0);
const max = (a) => a.reduce((m, n) => Math.max(n, m), 0);
const avg = (a) => total(a) / (a.length || 1);
const quantile = (a, p) => a[Math.max(0, Math.ceil(p * a.length) - 1)] || 0;
function summary(arr) {
  const a = arr.slice().sort((x, y) => x - y);
  return {
    n: a.length,
    avg: avg(a),
    min: a[0] || 0,
    p50: quantile(a, 0.5),
    p95: quantile(a, 0.95),
    p99: quantile(a, 0.99),
    max: max(a),
    sum: total(a)
  };
}
function describeFrames(times) {
  const delta = times.flatMap((t) => t.slice(1).map((v, i) => Math.round(1000 * (v - t[i])) / 1000));
  return {
    fps: 1000 / avg(delta),
    count: delta.length,
    over16: delta.filter((x) => x > 16.7).length,
    over50: delta.filter((x) => x > 50).length,
    worst: max(delta),
    ms: summary(delta)
  };
}
function describeScroll(runs) {
  const times = [],
    windows = [];
  for (const { main, scrollRanges } of runs) {
    for (const [, start, end] of scrollRanges) {
      const samples = main.paint.filter((t) => t >= start && t < end);
      times.push(samples);
      for (let t = start; t + 1000 <= end; t += 20) windows.push(samples.filter((v) => v >= t && v < t + 1000).length);
    }
  }
  const frames = describeFrames(times);
  const seconds = total(runs.flatMap((r) => r.scrollRanges.map(([, a, b]) => (b - a) / 1000)));
  return { ...frames, fps: total(times.map((t) => t.length)) / seconds, min: Math.min(...windows), seconds };
}
function report(runs) {
  const spec = runs[0].spec;
  const m = runs.map((r) => r.main);
  const ui = runs.map((r) => r.renderer);
  const samples = m.flatMap((s) => s.samples);
  const seconds = total(m.map((s) => s.elapsed)) / 1000;
  for (const r of runs) assert.deepEqual(r.spec, spec);
  const inputs = runs.flatMap((r) => r.inputs);
  const latency = Object.fromEntries(
    [...new Set(inputs.map((s) => s.kind)), 'typing'].map((k) => [
      k,
      summary(
        inputs.filter((s) => s.kind === k || (k === 'typing' && ['search', 'filter'].includes(s.kind))).map((s) => s.ms)
      )
    ])
  );
  const frames = describeFrames(ui.map((r) => r.frames.map((f) => f[0])));
  const rafScroll = describeFrames(ui.flatMap((r) => r.scroll.map((s) => s.series.map((f) => f[0]))));
  const rss = summary(samples.map((s) => s[1] / 1048576));
  const heap = summary(samples.map((s) => s[2] / 1048576));
  const external = summary(samples.map((s) => s[3] / 1048576));
  const gc = summary(m.flatMap((s) => s.gc.map((r) => r[0])));
  const cpuSec = total(m.map((s) => s.cpu.user + s.cpu.system)) / 1e6;
  const cpu = (cpuSec * 100) / seconds;
  const rendererSec = total(runs.map((s) => s.perf.ProcessTime));
  const rendererCpu = (rendererSec * 100) / seconds;
  const loop = (key) => ({
    mean: avg(m.map((s) => s[key].mean)),
    p99: summary(m.map((s) => s[key].p99)).p50,
    max: max(m.map((s) => s[key].max))
  });
  const ops = Object.fromEntries(
    [...new Set(m.flatMap((s) => Object.keys(s.ops)))].sort().map((k) => [k, summary(m.flatMap((s) => s.ops[k] || []))])
  );
  const common = ui.flatMap((r) => r.layout);
  const idle = common.filter((e) => !e[2]);
  const transferTime = total(runs.map((r) => r.traffic.elapsed)) / 1000;
  const speed = (k) => total(runs.map((r) => r.traffic.after[k] - r.traffic.before[k])) / 1e6 / transferTime;
  const rate = (k) => total(m.map((r) => r.after[k] - r.before[k])) / 1e6 / seconds;
  const layers = Object.fromEntries(
    [
      'LayoutCount',
      'LayoutDuration',
      'RecalcStyleCount',
      'RecalcStyleDuration',
      'ScriptDuration',
      'TaskDuration',
      'ThreadTime',
      'ProcessTime'
    ].map((k) => [k, total(runs.map((r) => r.perf[k]))])
  );
  return {
    spec,
    ...(spec.mask && { capacity: require('./capacity.cjs').summarize(runs) }),
    runs: runs.length,
    seconds,
    frames,
    scroll: describeScroll(runs),
    rafScroll,
    long: summary(ui.flatMap((s) => s.long.map((e) => e[1]).filter((x) => x > 50))),
    latency,
    loop: loop('loop'),
    loop10: loop('loop10'),
    mainLong: summary(m.flatMap((s) => s.drifts || [])),
    over50: summary(m.flatMap((s) => s.stalls)),
    pauseMs: summary(runs.map((r) => r.markers.pauseMs)),
    pauseLoop: summary(runs.map((r) => r.markers.pause?.loop?.max || 0)),
    pauseLong: summary(runs.flatMap((r) => r.markers.pause?.drifts || [])),
    rss,
    heap,
    external,
    gc,
    cpuSec,
    cpu,
    rendererSec,
    rendererCpu,
    rendererHeap: summary(ui.flatMap((s) => s.heap.map((n) => n / 1048576))),
    activeUploads: summary(samples.map((s) => s[7])),
    activeDownloads: summary(samples.map((s) => s[8])),
    watchers: summary(samples.map((s) => s[6])),
    resources: summary(samples.map((s) => s[5])),
    source: total(m.map((s) => s.source)) / seconds,
    replay: total(m.map((s) => s.replayed)) / seconds,
    progressRate: total(m.flatMap((s) => s.progress.map((t) => t[1]))) / seconds,
    batchRate: total(m.map((s) => s.progress.length)) / seconds,
    folders: total(m.map((s) => s.folders)),
    saved: total(m.map((s) => s.writes['pending-queue'] || 0)),
    writes: total(m.map((s) => total(Object.values(s.writes)))),
    up: speed('up'),
    down: speed('down'),
    submitted: rate('up'),
    decrypted: rate('download'),
    upDone: total(m.map((s) => s.after.upComplete - s.before.upComplete)),
    downDone: total(m.map((s) => s.after.downComplete - s.before.downComplete)),
    probes: total(m.map((s) => s.probes || 0)),
    blanks: total(m.map((s) => s.blanks?.length || 0)),
    jump: max(ui.map((s) => s.jump)),
    shift: summary(idle.map((e) => e[3])),
    layoutScore: total(idle.map((e) => e[1])),
    allShift: summary(common.map((e) => e[3])),
    remounts: total(ui.map((s) => s.imageRemounts)),
    flashes: total(ui.map((s) => s.loadingFlashes)),
    layers,
    ops
  };
}
if (require.main === module)
  console.log(
    JSON.stringify(report(process.argv.slice(2).map((p) => JSON.parse(fs.readFileSync(p, 'utf8')))), null, 2)
  );
module.exports = { report, summary };
