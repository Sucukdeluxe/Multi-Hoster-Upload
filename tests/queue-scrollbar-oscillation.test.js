'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const STYLES_CSS = fs.readFileSync(path.join(ROOT, 'renderer', 'styles.css'), 'utf8');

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
