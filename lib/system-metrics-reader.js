const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { runtimePerformance } = require('./performance-monitor');

const CRASH_BACKOFF_MS = [10000, 30000, 60000, 300000];

class BackgroundDiskReader {
  constructor({ createWorker = () => new Worker(path.join(__dirname, 'system-metrics-worker.js')), timeoutMs = 15000, now = Date.now } = {}) {
    this.createWorker = createWorker;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.sequence = 0;
    this.worker = null;
    this.pending = null;
    this.crashCount = 0;
    this.backoffUntil = 0;
  }

  resetWorker() {
    const worker = this.worker;
    this.worker = null;
    if (worker && typeof worker.terminate === 'function') {
      Promise.resolve(worker.terminate()).catch(() => {});
    }
  }

  dispose() {
    const pending = this.pending;
    this.pending = null;
    this.resetWorker();
    if (pending) pending.finish(Error('STORAGE_QUERY_ABORTED'));
  }

  connect() {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    this.worker = worker;
    worker.on('message', message => {
      if (worker !== this.worker || !message || message.id !== this.pending?.id) return;
      const pending = this.pending;
      this.pending = null;
      if (Number.isFinite(message.spawnMs)) runtimePerformance.record('host.spawn.worker', message.spawnMs);
      if (!message.error) {
        this.crashCount = 0;
        this.backoffUntil = 0;
      }
      pending.finish(message.error ? Error('STORAGE_QUERY_FAILED') : null, message.value);
      worker.unref();
    });
    const failed = () => {
      if (worker !== this.worker) return;
      this.worker = null;
      this.crashCount += 1;
      const delay = CRASH_BACKOFF_MS[Math.min(this.crashCount - 1, CRASH_BACKOFF_MS.length - 1)];
      this.backoffUntil = this.now() + delay;
      const pending = this.pending;
      this.pending = null;
      pending?.finish(Error('STORAGE_WORKER_FAILED'));
    };
    worker.on('error', failed);
    worker.on('exit', failed);
    worker.unref();
    return worker;
  }

  read({ signal } = {}) {
    if (signal?.aborted) return Promise.reject(Error('STORAGE_QUERY_ABORTED'));
    if (this.pending) return Promise.reject(Error('STORAGE_QUERY_BUSY'));
    if (this.backoffUntil > this.now()) return Promise.reject(Error('STORAGE_WORKER_BACKOFF'));
    return new Promise((resolve, reject) => {
      const worker = this.connect();
      const id = ++this.sequence;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (this.pending?.id === id) this.pending = null;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value);
      };
      const cancel = code => {
        if (code === 'STORAGE_QUERY_TIMEOUT') {
          this.resetWorker();
        } else {
          try { worker.postMessage({ type: 'cancel', id }); } catch {}
          worker.unref();
        }
        finish(Error(code));
      };
      const abort = () => cancel('STORAGE_QUERY_ABORTED');
      const timer = setTimeout(() => cancel('STORAGE_QUERY_TIMEOUT'), this.timeoutMs);
      timer.unref?.();
      this.pending = { id, finish };
      signal?.addEventListener('abort', abort, { once: true });
      worker.ref();
      try { worker.postMessage({ type: 'read', id }); }
      catch {
        this.pending = null;
        this.resetWorker();
        finish(Error('STORAGE_WORKER_FAILED'));
      }
    });
  }
}

const reader = new BackgroundDiskReader();
module.exports = {
  BackgroundDiskReader,
  readWindowsCountersOffThread: options => reader.read(options),
  closeWindowsCountersOffThread: () => reader.dispose()
};
