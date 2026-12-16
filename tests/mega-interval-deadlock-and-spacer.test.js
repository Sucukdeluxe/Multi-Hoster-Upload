'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const UploadManager = require('../lib/upload-manager');
const { MegaSmartProxyManager } = require('../lib/mega-smart-proxy');

const REPO_ROOT = path.resolve(__dirname, '..');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMegaTask(jobId, nodeId, hoster = 'vidmoly.me', accountId = 'vm-acc-1') {
  return {
    jobId,
    hoster,
    accountId,
    sourceType: 'mega',
    file: `mega://file/${nodeId}`,
    displayName: `${nodeId}.mkv`,
    megaMeta: {
      canonicalFileKey: `mega://file/${nodeId}`,
      nodeId,
      fileName: `${nodeId}.mkv`,
      fileSize: 1024,
      sourceKind: 'file'
    }
  };
}

function extractFunctionFromSource(src, name) {
  const signature = `function ${name}(`;
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `Function ${name} not found`);
  let braceStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated function ${name}`);
}

function createSpacerSandbox() {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'app.js'), 'utf8');

  function makeEl(tag, id = '') {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id,
      className: '',
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      clientHeight: 280,
      scrollTop: 0,
      colSpan: 1,
      tabIndex: 0,
      textContent: '',
      title: '',
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      removeAttribute(k) { delete this.attributes[k]; },
      classList: {
        contains: () => false,
        add: () => {},
        remove: () => {}
      },
      get firstElementChild() { return this.children[0] || null; },
      get lastElementChild() { return this.children[this.children.length - 1] || null; },
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
      },
      appendChild(child) {
        if (child.tagName === 'FRAGMENT') {
          for (const c of child.children.slice()) this.appendChild(c);
          child.children = [];
          return child;
        }
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const n of nodes) this.appendChild(n);
      },
      insertBefore(node, ref) {
        if (node.tagName === 'FRAGMENT') {
          for (const c of node.children.slice()) this.insertBefore(c, ref);
          node.children = [];
          return node;
        }
        if (node.parentNode) node.remove();
        node.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(node);
        else this.children.splice(idx, 0, node);
        return node;
      },
      replaceChildren(...nodes) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        for (const n of nodes) this.appendChild(n);
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx !== -1) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    };
    return el;
  }

  const megaContainer = makeEl('div', 'megaTwinContainer');
  const megaBody = makeEl('tbody', 'megaTwinBody');
  const queueContainer = makeEl('div', 'queueContainer');
  const queueBody = makeEl('tbody', 'queueBody');

  const elementsById = new Map([
    ['megaTwinContainer', megaContainer],
    ['megaTwinBody', megaBody],
    ['queueContainer', queueContainer],
    ['queueBody', queueBody]
  ]);

  const code = [
    'const VIRTUAL_ROW_HEIGHT = 28;',
    'const VIRTUAL_OVERSCAN = 6;',
    'const VIRTUAL_REWINDOW_MARGIN = 2;',
    'const MEGA_TWIN_VIRTUAL_OVERSCAN = 6;',
    'const MEGA_TWIN_VIRTUAL_REWINDOW_MARGIN = 2;',
    'let _vPoolTbody = null;',
    'let _vPoolTop = null;',
    'let _vPoolBot = null;',
    'let _vPoolRows = [];',
    'let _vPoolStart = -1;',
    'let _vPoolEnd = -1;',
    'let _vPoolTotal = -1;',
    'let _lastVisibleRange = { start: -1, end: -1, total: -1 };',
    'let _sortedJobsCache = [];',
    'let _megaVPoolTbody = null;',
    'let _megaVPoolTop = null;',
    'let _megaVPoolBot = null;',
    'let _megaVPoolRows = [];',
    'let _megaVPoolStart = -1;',
    'let _megaVPoolEnd = -1;',
    'let _megaVPoolTotal = -1;',
    'let _hoveredMegaTwinRow = null;',
    extractFunctionFromSource(appSrc, '_virtualQueueWindow'),
    extractFunctionFromSource(appSrc, '_createVirtualSpacerRow'),
    extractFunctionFromSource(appSrc, '_createMegaTwinVirtualSpacerRow'),
    extractFunctionFromSource(appSrc, '_renderMegaTwinVirtualRows'),
    extractFunctionFromSource(appSrc, '_renderVirtualRows'),
    'this.setSortedJobs = (jobs) => { _sortedJobsCache = jobs; };',
    'this.getSpacers = () => ({ megaTop: _megaVPoolTop, megaBot: _megaVPoolBot, queueTop: _vPoolTop, queueBot: _vPoolBot });'
  ].join('\n');

  const sandbox = {
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Boolean,
    document: {
      getElementById: (id) => elementsById.get(id) || null,
      createElement: (tag) => makeEl(tag),
      createDocumentFragment: () => makeEl('fragment')
    },
    _createMegaTwinRowElement: () => makeEl('tr'),
    _updateMegaTwinRowInPlace: (tr, group) => {
      tr.dataset.megaKey = group.key;
      return true;
    },
    _createPoolRowElement: () => makeEl('tr'),
    _updateRowInPlace: (tr, job) => {
      tr.dataset.jobId = job.id;
      return true;
    }
  };

  vm.runInNewContext(code, sandbox);
  return { sandbox, megaContainer, megaBody, queueContainer, queueBody };
}

test('MEGA staged uploads with timeIntervalSec > 0 never AB-BA deadlock between hosterSemaphore and intervalLocks', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-interval-deadlock-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const holdFirstTwo = createDeferred();
  let startedUploads = 0;
  const uploadStartTimes = [];

  const downloadMegaFileToPath = async (meta, destPath) => {
    const delayMs = meta.nodeId === 'VMNODE1' || meta.nodeId === 'VMNODE2' ? 5 : 20;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    await fsp.writeFile(destPath, Buffer.alloc(1024, 0x55));
    return { filePath: destPath, fileSize: 1024, mode: 'hybrid', stage: 'hybrid' };
  };

  const manager = new UploadManager(
    {
      'vidmoly.me': { parallelCount: 2, timeIntervalSec: 0.04, retries: 0 }
    },
    {
      parallelUploadCount: 0,
      mega: {
        tempDir: tempRoot,
        downloadMode: 'hybrid',
        maxConcurrentFiles: 30,
        maxActiveMegaDownloads: 6,
        preferVoeNative: false,
        byseViaVoeChain: false
      }
    },
    {},
    { downloadMegaFileToPath }
  );

  manager._executeUpload = async (task) => {
    startedUploads += 1;
    uploadStartTimes.push(Date.now());
    if (startedUploads <= 2) {
      await holdFirstTwo.promise;
    } else {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return {
      download_url: `https://vidmoly.me/d/${task.jobId}`,
      embed_url: `https://vidmoly.me/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  let batchSummary = null;
  manager.once('batch-done', (s) => {
    batchSummary = s;
  });

  const tasks = Array.from({ length: 30 }, (_, idx) => makeMegaTask(`vm-${idx + 1}`, `VMNODE${idx + 1}`));
  const batchPromise = manager.startBatch(tasks);

  setTimeout(() => holdFirstTwo.resolve(), 400);

  const timeoutHandle = { id: null };
  await Promise.race([
    batchPromise,
    new Promise((_, reject) => {
      timeoutHandle.id = setTimeout(() => reject(new Error('Deadlock detected in MEGA + timeIntervalSec upload queue')), 6000);
    })
  ]).finally(() => {
    if (timeoutHandle.id) clearTimeout(timeoutHandle.id);
  });

  assert.ok(batchSummary);
  assert.equal(batchSummary.total, 30);
  assert.equal(batchSummary.succeeded, 30);
  assert.equal(batchSummary.failed, 0);
  assert.equal(uploadStartTimes.length, 30);
});

test('MEGA staged uploads with globalSemaphore and timeIntervalSec > 0 never deadlock', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-interval-global-'));
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const holdWave = createDeferred();
  let seenUploads = 0;

  const downloadMegaFileToPath = async (meta, destPath) => {
    const delayMs = meta.nodeId === 'G1' || meta.nodeId === 'G2' ? 5 : 15;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    await fsp.writeFile(destPath, Buffer.alloc(1024, 0x66));
    return { filePath: destPath, fileSize: 1024, mode: 'hybrid', stage: 'hybrid' };
  };

  const manager = new UploadManager(
    {
      'vidmoly.me': { parallelCount: 3, timeIntervalSec: 0.03, retries: 0 },
      'voe.sx': { parallelCount: 2, timeIntervalSec: 0, retries: 0 }
    },
    {
      parallelUploadCount: 2,
      mega: {
        tempDir: tempRoot,
        downloadMode: 'hybrid',
        maxConcurrentFiles: 26,
        maxActiveMegaDownloads: 6,
        preferVoeNative: false,
        byseViaVoeChain: false
      }
    },
    {},
    { downloadMegaFileToPath }
  );

  manager._executeUpload = async (task) => {
    seenUploads += 1;
    if (seenUploads <= 2) {
      await holdWave.promise;
    } else {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return {
      download_url: `https://${task.hoster}/d/${task.jobId}`,
      embed_url: `https://${task.hoster}/e/${task.jobId}`,
      file_code: task.jobId
    };
  };

  let batchSummary = null;
  manager.once('batch-done', (s) => {
    batchSummary = s;
  });

  const tasks = [
    ...Array.from({ length: 22 }, (_, idx) => makeMegaTask(`g-vm-${idx + 1}`, `G${idx + 1}`, 'vidmoly.me')),
    makeMegaTask('g-voe-1', 'GV1', 'voe.sx'),
    makeMegaTask('g-voe-2', 'GV2', 'voe.sx')
  ];

  const batchPromise = manager.startBatch(tasks);
  setTimeout(() => holdWave.resolve(), 350);

  const timeoutHandle = { id: null };
  await Promise.race([
    batchPromise,
    new Promise((_, reject) => {
      timeoutHandle.id = setTimeout(() => reject(new Error('Deadlock detected with globalSemaphore + timeIntervalSec')), 6000);
    })
  ]).finally(() => {
    if (timeoutHandle.id) clearTimeout(timeoutHandle.id);
  });

  assert.ok(batchSummary);
  assert.equal(batchSummary.total, 24);
  assert.equal(batchSummary.succeeded, 24);
  assert.equal(batchSummary.failed, 0);
});

test('both virtual tables keep a full runway at each edge and preserve the visible MEGA anchor on handoff', () => {
  const { sandbox, megaContainer, megaBody, queueContainer, queueBody } = createSpacerSandbox();
  const groups = Array.from({ length: 250 }, (_, i) => ({ key: 'group-' + i }));
  sandbox.setSortedJobs(groups.map(g => ({ id: g.key })));
  const lengths = [];
  for (const pos of [0, 100, 250]) {
    megaContainer.scrollTop = queueContainer.scrollTop = pos * 28;
    sandbox._renderMegaTwinVirtualRows(megaBody, groups, true);
    sandbox._renderVirtualRows(queueBody, true);
    lengths.push([megaBody.children.length, queueBody.children.length]);
  }
  assert.deepEqual(lengths[0], lengths[1]);
  assert.deepEqual(lengths[1], lengths[2]);
  megaContainer.scrollTop = 100 * 28 + 9;
  sandbox._renderMegaTwinVirtualRows(megaBody, groups, true);
  const anchor = megaBody.children.find(tr => tr.dataset.megaKey === 'group-100');
  sandbox._renderMegaTwinVirtualRows(megaBody, groups.slice(6));
  assert.equal(megaContainer.scrollTop, 94 * 28 + 9);
  assert.equal(anchor.dataset.megaKey, 'group-100');
  assert.equal(anchor.style.transform, 'translateY(' + 94 * 28 + 'px)');
});

test('a focused row releases focus before recycling can collapse a virtual spacer', () => {
  const { sandbox, queueContainer, queueBody } = createSpacerSandbox();
  const jobs = Array.from({ length: 400 }, (_, i) => ({ id: 'job-' + i }));
  sandbox.setSortedJobs(jobs);
  queueContainer.scrollTop = 100 * 28;
  sandbox._renderVirtualRows(queueBody);
  const anchor = queueBody.children.find(tr => tr.dataset.jobId === 'job-104');
  const top = sandbox.getSpacers().queueTop;
  let released = 0;
  sandbox.document.activeElement = anchor;
  anchor.blur = () => {
    assert.equal(top.parentNode, queueBody);
    assert.equal(anchor.parentNode, queueBody);
    assert.equal(anchor.dataset.jobId, 'job-104');
    released++;
  };
  queueContainer.scrollTop += 28;
  sandbox._renderVirtualRows(queueBody, true);
  assert.equal(released, 0);
  queueContainer.scrollTop = 350 * 28;
  sandbox._renderVirtualRows(queueBody, true);
  assert.equal(released, 1);
});

test('arrivals during a partial scroll retain overlapping queue nodes at their original offsets', () => {
  const { sandbox, queueContainer, queueBody } = createSpacerSandbox();
  const jobs = Array.from({ length: 400 }, (_, i) => ({ id: 'job-' + i }));
  sandbox.setSortedJobs(jobs);
  queueContainer.scrollTop = 100 * 28;
  sandbox._renderVirtualRows(queueBody);
  const anchor = queueBody.children.find(tr => tr.dataset.jobId === 'job-104');
  assert.ok(anchor);
  queueContainer.scrollTop += 3 * 28;
  sandbox._renderVirtualRows(queueBody, true);
  sandbox.setSortedJobs(jobs.concat({ id: 'new-job' }));
  sandbox._renderVirtualRows(queueBody);
  assert.equal(anchor.dataset.jobId, 'job-104');
  assert.equal(anchor.parentNode, queueBody);
});

test('Virtual scroll top/bottom spacers hide at 0px and CSS overrides queue-table td 28px height', () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, 'renderer', 'styles.css'), 'utf8');
  const queueTdIdx = css.indexOf('.queue-table td,\r\n.recent-files-table td') !== -1
    ? css.indexOf('.queue-table td,\r\n.recent-files-table td')
    : css.indexOf('.queue-table td,\n.recent-files-table td');
  assert.notEqual(queueTdIdx, -1);
  const spacerResetAfter = css.indexOf('.queue-table tr.virtual-spacer td', queueTdIdx);
  assert.notEqual(spacerResetAfter, -1);
  assert.match(css.slice(spacerResetAfter, spacerResetAfter + 260), /height:\s*auto\s*!important/);

  const { sandbox, megaContainer, megaBody, queueContainer, queueBody } = createSpacerSandbox();
  const groups = Array.from({ length: 225 }, (_, i) => ({ key: `mega://file/G${i}` }));
  const jobs = Array.from({ length: 200 }, (_, i) => ({ id: `job-${i}` }));
  sandbox.setSortedJobs(jobs);

  megaContainer.scrollTop = 0;
  sandbox._renderMegaTwinVirtualRows(megaBody, groups, false);
  let spacers = sandbox.getSpacers();
  assert.equal(spacers.megaTop.style.height, '0px');
  assert.equal(spacers.megaTop.style.display, 'none');
  assert.notEqual(spacers.megaBot.style.height, '0px');
  assert.equal(spacers.megaBot.style.display, '');

  megaContainer.scrollTop = 28 * 25;
  sandbox._renderMegaTwinVirtualRows(megaBody, groups, true);
  spacers = sandbox.getSpacers();
  assert.notEqual(spacers.megaTop.style.height, '0px');
  assert.equal(spacers.megaTop.style.display, '');

  megaContainer.scrollTop = 0;
  sandbox._renderMegaTwinVirtualRows(megaBody, groups, true);
  spacers = sandbox.getSpacers();
  assert.equal(spacers.megaTop.style.height, '0px');
  assert.equal(spacers.megaTop.style.display, 'none');

  megaContainer.scrollTop = 28 * 225;
  sandbox._renderMegaTwinVirtualRows(megaBody, groups, true);
  spacers = sandbox.getSpacers();
  assert.equal(spacers.megaBot.style.height, '0px');
  assert.equal(spacers.megaBot.style.display, 'none');

  queueContainer.scrollTop = 0;
  sandbox._renderVirtualRows(queueBody, false);
  spacers = sandbox.getSpacers();
  assert.equal(spacers.queueTop.style.height, '0px');
  assert.equal(spacers.queueTop.style.display, 'none');

  queueContainer.scrollTop = 28 * 25;
  sandbox._renderVirtualRows(queueBody, true);
  spacers = sandbox.getSpacers();
  assert.notEqual(spacers.queueTop.style.height, '0px');
  assert.equal(spacers.queueTop.style.display, '');
});

test('MegaSmartProxyManager pool cache supports 1000+ distinct proxies without 512-entry eviction churn', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'mega-smart-proxy.js'), 'utf8');
  const poolCapMatch = src.match(/const MAX_POOL_CACHE_SIZE = (\d+);/);
  const tlsCapMatch = src.match(/const MAX_TLS_SESSION_CACHE_SIZE = (\d+);/);
  assert.ok(poolCapMatch);
  assert.ok(tlsCapMatch);
  assert.ok(Number(poolCapMatch[1]) >= 2048);
  assert.ok(Number(tlsCapMatch[1]) >= 256);

  const manager = new MegaSmartProxyManager({
    customProxiesText: '',
    usePublicFallback: false
  });
  for (let i = 0; i < 1000; i += 1) {
    manager.agentCache.set(`http://10.0.${Math.floor(i / 250)}.${(i % 250) + 1}:3129`, { close: () => Promise.resolve() });
  }
  assert.equal(manager.agentCache.size, 1000);
  manager.close();
});

test('small resize reversals keep the same virtual rows and a later expansion covers the viewport', () => {
  const { sandbox, megaContainer, megaBody, queueContainer, queueBody } = createSpacerSandbox();
  const groups = Array.from({ length: 300 }, (_, i) => ({ key: 'id-' + i }));
  sandbox.setSortedJobs(groups.map(g => ({ id: g.key })));
  const resize = height => {
    megaContainer.clientHeight = queueContainer.clientHeight = height;
    sandbox._renderMegaTwinVirtualRows(megaBody, groups, true);
    sandbox._renderVirtualRows(queueBody, true);
  };
  megaContainer.scrollTop = queueContainer.scrollTop = 90 * 28;
  resize(476);
  const old = [megaBody.children.slice(), queueBody.children.slice()];
  resize(308);
  resize(476);
  for (const [i, body] of [megaBody, queueBody].entries()) {
    assert.equal(body.children.length, old[i].length);
    assert.ok(old[i].every((node, pos) => body.children[pos] === node));
  }
  resize(980);
  for (const [body, key] of [[megaBody, 'megaKey'], [queueBody, 'jobId']]) {
    const ids = new Set(body.children.map(node => node.dataset[key]));
    for (let i = 90; i < 125; i++) assert.ok(ids.has('id-' + i));
  }
  resize(224);
  assert.ok(megaBody.children.length <= 24);
  assert.ok(queueBody.children.length <= 24);
});

test('virtual queues cover direct jumps to both ends without shrinking the scroll reserve', () => {
  const { sandbox, megaContainer, megaBody, queueContainer, queueBody } = createSpacerSandbox();
  const groups = Array.from({ length: 300 }, (_, i) => ({ key: 'id-' + i }));
  sandbox.setSortedJobs(groups.map(g => ({ id: g.key })));
  megaContainer.clientHeight = queueContainer.clientHeight = 476;
  for (const first of [0, 5, 138, 283, 279, 0]) {
    megaContainer.scrollTop = queueContainer.scrollTop = first * 28;
    sandbox._renderMegaTwinVirtualRows(megaBody, groups, true);
    sandbox._renderVirtualRows(queueBody, true);
    for (const [body, key] of [[megaBody, 'megaKey'], [queueBody, 'jobId']]) {
      const ids = new Set(body.children.map(node => node.dataset[key]).filter(Boolean));
      for (let i = first; i < first + 17; i++) assert.ok(ids.has('id-' + i));
      if (first === 0) assert.ok(ids.has('id-29'));
      if (first === 283) assert.ok(ids.has('id-270'));
    }
  }
});
