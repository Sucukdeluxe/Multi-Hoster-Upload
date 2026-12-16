'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const { downloadMegaFileToPath } = require('../../lib/mega-downloader');

async function run() {
  const controller = new AbortController();
  const reason = new Error('test-pause');
  const open = fs.open;
  let opened = false;
  let requests = 0;
  fs.open = async (...args) => {
    const handle = await open(...args);
    if (args[0] === workerData.target + '.part') {
      opened = true;
      controller.abort(reason);
      parentPort.postMessage('opened');
    }
    return handle;
  };
  const meta = {
    nodeId: 'TEST0001', sourceKind: 'file', fileName: 'file.bin', fileSize: 65536,
    fileKey16: Buffer.alloc(16), nonce8: Buffer.alloc(8)
  };
  try {
    await downloadMegaFileToPath(meta, workerData.target, {
      signal: controller.signal,
      downloadMode: 'direct-only',
      requestDownloadUrlImpl: async () => ({ downloadUrl: 'http://127.0.0.1:1/file', size: meta.fileSize }),
      requestImpl: async () => { requests++; throw Error('unexpected transfer'); }
    });
    throw Error('Unexpected successful transfer');
  } catch (error) {
    if (!opened || reason !== error) throw error;
    parentPort.postMessage({ requests, stopped: true });
  } finally {
    fs.open = open;
  }
}

async function abortAfterSecondWave() {
  const { createProxyFlowGovernor } = require('../../lib/mega-downloader');
  const controller = new AbortController();
  const governor = createProxyFlowGovernor();
  const reason = new Error('test-pause');
  let active = 0;
  let unhandled = 0;
  let late = 0;
  let attempts = 0;
  process.on('unhandledRejection', () => { unhandled++; });
  process.on('rejectionHandled', () => { late++; });
  const timeout = setTimeout(() => controller.abort(new Error('missing second wave: ' + attempts)), 4000);
  governor.getEffectiveSlotsForDownload = () => 16;
  governor.acquire = (_, signal) => new Promise((_resolve, reject) => {
    const current = ++attempts;
    active++;
    signal.addEventListener('abort', () => {
      const stop = () => {
        active--;
        reject(reason);
      };
      if (current <= 8) setTimeout(stop, 80);
      else stop();
    }, { once: true });
    if (current === 10) setImmediate(() => controller.abort(reason));
  });
  const proxyManager = {
    async ensureLoaded() {},
    async prewarm() {},
    async waitForHealthyProxies() {},
    getStats: () => ({ total: 32, verifiedHealthy: 32, privateTotal: 32 }),
    acquireProxy() { throw Error('unexpected acquisition'); },
    releaseProxy() {}
  };
  const meta = {
    nodeId: 'TEST0002', sourceKind: 'file', fileName: 'file.bin', fileSize: 14 * 1024 * 1024,
    fileKey16: Buffer.alloc(16), nonce8: Buffer.alloc(8)
  };
  try {
    await downloadMegaFileToPath(meta, workerData.target, {
      signal: controller.signal,
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 16,
      proxyFlowGovernor: governor,
      proxyManager,
      requestDownloadUrlImpl: async () => ({ downloadUrl: 'http://127.0.0.1:1/file', size: meta.fileSize })
    });
    throw Error('Unexpected successful transfer');
  } catch (error) {
    if (error !== reason) throw error;
    await new Promise(resolve => setImmediate(resolve));
    parentPort.postMessage({ active, unhandled, late, attempts });
  } finally {
    clearTimeout(timeout);
  }
}

(workerData.waves ? abortAfterSecondWave() : run()).catch(error => { throw error; });
