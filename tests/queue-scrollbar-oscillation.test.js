'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const STYLES_CSS = fs.readFileSync(path.join(ROOT, 'renderer', 'styles.css'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');

function extractFunctionSource(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing function ${name}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function createColumnHarness(initialWidth, savedWidths, hiddenCols = []) {
  const cols = ['filename', 'size', 'host', 'status', 'elapsed', 'remaining', 'speed', 'progress'];
  const hiddenSet = new Set(hiddenCols);
  const ths = cols.map((col) => ({
    dataset: { col },
    style: { width: '' },
    hidden: hiddenSet.has(col)
  }));
  const container = { clientWidth: initialWidth };
  const context = {
    _idealColumnWidths: { ...savedWidths },
    _hasCustomColumnWidths: Object.keys(savedWidths).length > 0,
    _lastFittedQueueWidth: 0,
    _DEFAULT_QUEUE_COL_RATIOS: {
      filename: 0.23,
      size: 0.14,
      host: 0.10,
      status: 0.18,
      elapsed: 0.06,
      remaining: 0.06,
      speed: 0.10,
      progress: 0.13
    },
    _QUEUE_COL_MIN_WIDTHS: {
      filename: 120,
      size: 78,
      host: 72,
      status: 136,
      elapsed: 46,
      remaining: 46,
      speed: 64,
      progress: 72
    },
    document: {
      getElementById(id) {
        return id === 'queueContainer' ? container : null;
      },
      querySelectorAll(selector) {
        return selector === '#queueTable th[data-col]' ? ths : [];
      }
    },
    window: {
      getComputedStyle(el) {
        return { display: el.hidden ? 'none' : 'table-cell' };
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(
    `${extractFunctionSource(APP_JS, '_getQueueColMinWidth')}\n${extractFunctionSource(APP_JS, '_applyFittedColumnWidths')}`,
    context
  );
  return { context, container, ths };
}

test('queue and recent-files containers disallow horizontal scrollbars while allowing vertical scroll', () => {
  assert.match(STYLES_CSS, /\.queue-container\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s);
  assert.match(STYLES_CSS, /\.recent-files-table-wrap\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s);
  assert.match(STYLES_CSS, /\.queue-container,\s*\.recent-files-table-wrap\s*\{\s*overflow-x:\s*hidden;\s*overflow-y:\s*auto;\s*\}/s);
  assert.doesNotMatch(STYLES_CSS, /\.col-status\s*\{[^}]*min-width:\s*(?:120|136)px/s);
});

test('_applyFittedColumnWidths writes percentage widths summing to exactly 100% across normal, narrow and split widths', () => {
  const customRatios = {
    filename: 0.21,
    size: 0.14,
    host: 0.10,
    status: 0.19,
    elapsed: 0.06,
    remaining: 0.06,
    speed: 0.11,
    progress: 0.13
  };

  for (const [width, hidden] of [
    [1280, []],
    [830, []],
    [744, []],
    [520, []],
    [455, ['elapsed', 'remaining']],
    [360, ['elapsed', 'remaining']]
  ]) {
    const { context, ths } = createColumnHarness(width, customRatios, hidden);
    context._applyFittedColumnWidths();
    const visible = ths.filter((th) => !th.hidden);
    const hiddenThs = ths.filter((th) => th.hidden);
    for (const th of hiddenThs) {
      assert.equal(th.style.width, '');
    }
    let sum = 0;
    for (const th of visible) {
      assert.match(th.style.width, /^\d+(?:\.\d+)?%$/, `expected % width for ${th.dataset.col} at ${width}px, got ${th.style.width}`);
      assert.ok(!th.style.width.endsWith('px'));
      sum += Number.parseFloat(th.style.width);
    }
    assert.ok(Math.abs(sum - 100) < 0.001, `expected total % near 100 at ${width}px, got ${sum}`);
  }
});

test('_applyFittedColumnWidths converts legacy pixel column widths to percentage widths without overflow', () => {
  const legacyPx = {
    filename: 300,
    size: 150,
    host: 110,
    status: 180,
    elapsed: 60,
    remaining: 60,
    speed: 110,
    progress: 140
  };
  const { context, ths } = createColumnHarness(528, legacyPx);
  context._applyFittedColumnWidths();
  let sum = 0;
  for (const th of ths) {
    assert.match(th.style.width, /^\d+(?:\.\d+)?%$/);
    sum += Number.parseFloat(th.style.width);
  }
  assert.ok(Math.abs(sum - 100) < 0.001, `expected total % near 100, got ${sum}`);
});

test('tab navigation updates focusability before changing the displayed panels', () => {
  const handlers = {};
  const focusedDuring = [];
  const active = new Set(['upload']);
  const bar = {
    querySelector: () => null,
    addEventListener: (key, fn) => { handlers[key] = fn; }
  };
  const names = ['upload', 'accounts', 'settings', 'history'];
  const tabs = names.map(name => ({
    dataset: { view: name },
    parentElement: bar,
    closest() { return this; },
    focus() { this.focused = true; },
    classList: {
      contains: () => name === 'upload',
      add() {},
      remove() {}
    },
    setAttribute(key, value) { this[key] = value; },
    set tabIndex(value) {
      this.index = value;
      focusedDuring.push([...active]);
    }
  }));
  const views = names.map(name => ({
    id: name + '-view',
    classList: { add: () => active.add(name), remove: () => active.delete(name) },
    querySelector: () => null
  }));
  const context = {
    window: { ResizeObserver: class {} },
    document: { querySelectorAll: selector => selector === '.tab' ? tabs : views },
    requestAnimationFrame() {},
    _syncSidebarIndicator() {},
    closeHistoryRetentionMenu() {},
    _automationSnapshotDirty: false,
    clampRecentPanelHeight() {}
  };
  const start = APP_JS.indexOf("  const tabs = Array.from(document.querySelectorAll('.tab'));");
  const end = APP_JS.indexOf('})();', start);
  assert.ok(start > 0 && end > start);
  vm.runInNewContext(APP_JS.slice(start, end), context);
  handlers.click({ target: tabs[1] });
  assert.deepEqual([...active], ['accounts']);
  assert.equal(tabs[0].index, -1);
  assert.equal(tabs[1].index, 0);
  assert.equal(tabs[1]['aria-selected'], 'true');
  handlers.keydown({ key: 'Home', preventDefault() {} });
  assert.deepEqual([...active], ['upload']);
  assert.equal(tabs[0].focused, true);
  assert.equal(views[0].inert, false);
  assert.equal(views[1].inert, true);
  assert.equal(views[2].inert, true);
  assert.equal(views[3].inert, true);
  assert.deepEqual(focusedDuring, [['upload'], ['upload'], ['accounts'], ['accounts']]);
});

test('top-level views stay warm-stacked inside view-stage without content-visibility eviction', () => {
  const styles = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(styles, /\.view-stage\s*\{[^}]*position:\s*relative;[^}]*background:\s*var\(--bg-main\);/s);
  assert.match(styles, /\.view\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;/s);
  assert.doesNotMatch(styles, /content-visibility:\s*hidden/);
  assert.match(html, /<div class="view-stage">\s*<div id="upload-view" class="view active"/);
  assert.match(html, /id="accounts-view" class="view"[^>]*aria-hidden="true" inert/);
  assert.match(html, /id="settings-view" class="view"[^>]*aria-hidden="true" inert/);
  assert.match(html, /id="history-view" class="view statistics-mode"[^>]*aria-hidden="true" inert/);
});

test('fixed tables keep fractional shares while resizing and reserve only the constrained columns', () => {
  const saved = { filename: 0.21, size: 0.14, host: 0.1, status: 0.19, elapsed: 0.06, remaining: 0.06, speed: 0.11, progress: 0.13 };
  const { context, container, ths } = createColumnHarness(554, saved, ['elapsed', 'remaining']);
  const table = {};
  context.document.getElementById = id => id === 'queueTable' ? table : id === 'queueContainer' ? container : null;
  context.window.getComputedStyle = node => node === table ? { tableLayout: 'fixed' } : { display: node.hidden ? 'none' : 'table-cell' };
  const fit = width => {
    container.clientWidth = width;
    context._applyFittedColumnWidths();
    const visible = ths.filter(th => !th.hidden);
    const fixed = visible.filter(th => th.style.width.endsWith('px'));
    const shares = visible.filter(th => th.style.width.endsWith('%'));
    const sum = cols => cols.reduce((s, th) => s + Number.parseFloat(th.style.width), 0);
    assert.equal(fixed.length + shares.length, visible.length);
    assert.ok(Math.abs(sum(shares) - 100) < 0.001);
    const minimum = visible.reduce((n, th) => n + context._getQueueColMinWidth(th.dataset.col), 0);
    for (const th of fixed) assert.equal(th.style.width, context._getQueueColMinWidth(th.dataset.col) + 'px');
    for (const th of shares) {
      const px = Number.parseFloat(th.style.width) * (width - sum(fixed)) / 100;
      const lower = context._getQueueColMinWidth(th.dataset.col) * Math.min(1, width / minimum);
      assert.ok(px >= lower - 0.01, th.dataset.col + ' too narrow at ' + width);
    }
    for (const th of ths.filter(t => t.hidden)) assert.equal(th.style.width, '');
    return visible.map(th => th.style.width);
  };
  const widths = fit(554);
  assert.deepEqual(widths, fit(555));
  assert.deepEqual(widths, fit(556));
  assert.deepEqual(widths.filter(w => w.endsWith('px')), ['72px', '136px']);
  for (const hidden of [false, true]) {
    for (const th of ths) th.hidden = hidden && ['elapsed', 'remaining'].includes(th.dataset.col);
    for (const width of [360, 541, 542, 543, 600, 633, 634, 635, 744, 892, 1300]) fit(width);
  }
  assert.deepEqual(context._idealColumnWidths, saved);
});

test('all modal overlays sit outside .view-stage as body-level dialogs and never inert themselves', () => {
  const lines = INDEX_HTML.split(/\r?\n/);
  let depth = 0;
  let stageDepth = -1;
  const insideStage = [];
  const outsideStage = [];
  for (const line of lines) {
    if (line.includes('class="view-stage"')) stageDepth = depth;
    const opens = (line.match(/<div\b/g) || []).length;
    const closes = (line.match(/<\/div>/g) || []).length;
    const modalMatch = line.match(/class="[^"]*\bmodal-overlay\b[^"]*"[^>]*id="([^"]+)"/);
    if (modalMatch) {
      if (stageDepth >= 0 && depth > stageDepth) insideStage.push(modalMatch[1]);
      else outsideStage.push(modalMatch[1]);
    }
    depth += opens - closes;
    if (stageDepth >= 0 && depth <= stageDepth) stageDepth = -1;
  }
  assert.deepEqual(insideStage, []);
  for (const id of ['accountModal', 'jobLogModal', 'deleteAccountModal', 'appAlertModal', 'historyClearModal', 'hosterModal', 'megaImportModal']) {
    assert.ok(outsideStage.includes(id), `expected ${id} outside .view-stage`);
  }

  const modal = { id: 'appAlertModal', inert: false, isConnected: true, contains(node) { return node === this; } };
  const nestedHost = { id: 'nestedHost', inert: false, isConnected: true, contains(node) { return node === modal; } };
  const stage = { id: 'stage', inert: false, isConnected: true, contains() { return false; } };
  const header = { id: 'header', inert: false, isConnected: true, contains() { return false; } };
  const context = {
    _appAlertInertState: [],
    document: {
      getElementById(id) { return id === 'appAlertModal' ? modal : null; },
      body: { children: [header, stage, nestedHost, modal] }
    }
  };
  vm.createContext(context);
  vm.runInContext(extractFunctionSource(APP_JS, '_setAppAlertBackgroundInert'), context);
  context._setAppAlertBackgroundInert(true);
  assert.equal(header.inert, true);
  assert.equal(stage.inert, true);
  assert.equal(nestedHost.inert, false);
  assert.equal(modal.inert, false);
  context._setAppAlertBackgroundInert(false);
  assert.equal(header.inert, false);
  assert.equal(stage.inert, false);
});
