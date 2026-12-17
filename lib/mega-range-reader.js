'use strict';

const os = require('node:os');
const { Worker } = require('node:worker_threads');
const { Readable } = require('node:stream');

const MIN_READERS = 2;
const DEFAULT_MAX_READERS_CAP = 6;
const MAX_READERS_CAP = 12;
const IDLE_MS = 30000;
const POOL_IDLE_MS = 65000;
const DEFAULT_CREDITS = 2;
const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_DUMP_LIMIT = 131072;
const decodedRanges = new WeakSet();
const isDecodedRange = body => decodedRanges.has(body);
const agentOptions = {
  connections: 64,
  pipelining: 1,
  keepAliveTimeout: 30000,
  keepAliveMaxTimeout: 120000,
  keepAliveTimeoutThreshold: 1000,
  headersTimeout: 25000,
  bodyTimeout: 30000,
  connect: {
    keepAlive: true,
    keepAliveInitialDelay: 10000,
    noDelay: true,
    maxCachedSessions: 256,
    highWaterMark: 256 * 1024
  }
};

function getCpuCount() {
  if (typeof os.availableParallelism === 'function') {
    const count = os.availableParallelism();
    if (Number.isSafeInteger(count) && count > 0) return count;
  }
  const cpus = os.cpus();
  return Array.isArray(cpus) && cpus.length > 0 ? cpus.length : MIN_READERS;
}

function resolveMaxReaders(optionValue, envValue = process.env.MHU_MEGA_RANGE_WORKERS, cpuCount = getCpuCount()) {
  const raw = optionValue ?? envValue;
  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return Math.min(MAX_READERS_CAP, parsed);
    }
  }
  const safeCpus = Number.isSafeInteger(cpuCount) && cpuCount > 0 ? cpuCount : MIN_READERS;
  return Math.max(MIN_READERS, Math.min(DEFAULT_MAX_READERS_CAP, Math.floor(safeCpus / 2)));
}

function mergeAgentOptions(overrides) {
  if (!overrides || typeof overrides !== 'object') return agentOptions;
  return {
    ...agentOptions,
    ...overrides,
    connect: {
      ...agentOptions.connect,
      ...(overrides.connect && typeof overrides.connect === 'object' ? overrides.connect : {})
    }
  };
}

class TransferPool {
  constructor(owner, config, state, acquire, createLocal) {
    this.threaded = true;
    this.owner = owner;
    this.config = config;
    this._mhuPacerState = state;
    this.acquire = acquire;
    this.createLocal = createLocal;
    this.id = ++owner.seq;
    this.load = { running: 0, connected: 0 };
    this.closed = false;
    this.destroying = false;
    this.bodies = new Set();
  }

  get stats() {
    return this.native?.stats || this.load;
  }

  attach(slot) {
    if (this.slot === slot) return;
    this.control = new AbortController();
    slot.worker.postMessage({ pool: this.id, config: this.config });
    this.slot = slot;
    slot.pools.set(this.id, this);
  }

  detach() {
    const slot = this.slot;
    if (slot) {
      slot.pools.delete(this.id);
      this.slot = null;
      this.owner._scheduleIdleIfUnused(slot);
    }
    this.load.connected = 0;
    this.control?.abort();
    const finish = this.finishClose;
    this.finishClose = null;
    finish?.();
  }

  async permit(ticket) {
    const slot = this.slot;
    if (!slot || !this.owner.slots.has(slot)) return;
    let granted = false;
    try {
      await this.acquire(this.control.signal);
      granted = this.slot === slot && !this.control.signal.aborted;
    } catch {
      granted = false;
    }
    if (!this.owner.slots.has(slot)) return;
    try {
      slot.worker.postMessage({ ticket, granted });
    } catch {}
  }

  async request({ signal, range, ...request }) {
    if (this.closed) throw new Error('Pool closed');
    if (!this.native) {
      this.load.running++;
      let response;
      try {
        response = await this.owner.read(null, { ...range, signal, request, pool: this });
        if (response) return response;
      } finally {
        if (response && !response.body.destroyed) {
          const { body } = response;
          this.bodies.add(body);
          body.once('close', () => {
            this.bodies.delete(body);
            this.load.running--;
          });
          if (this.destroying) body.destroy(new Error('Pool closed'));
        } else {
          this.load.running--;
        }
      }
      signal.throwIfAborted();
      if (this.closed) throw new Error('Pool closed');
      if (!this.native) {
        this.native = this.createLocal();
        this.native._mhuPacerState.tickets = this._mhuPacerState.tickets;
      }
    }
    return this.native.request({ ...request, signal });
  }

  _end(destroy) {
    if (destroy && !this.destroying) {
      this.destroying = true;
      for (const body of this.bodies) body.destroy(new Error('Pool closed'));
      this.control?.abort();
    }
    if (this.closed) return this.closing;
    this.closed = true;
    if (this.native) {
      this.closing = destroy ? this.native.destroy() : this.native.close();
      return this.closing;
    }
    if (this.slot) {
      const slot = this.slot;
      this.closing = new Promise(resolve => { this.finishClose = resolve; });
      try {
        slot.worker.postMessage({ pool: this.id, release: true, destroy });
      } catch {
        this.detach();
      }
      return this.closing;
    }
    this.closing = Promise.resolve();
    return this.closing;
  }

  destroy() { return this._end(true); }
  close() { return this._end(false); }
}

class MegaRangeReader {
  constructor(packetSize, options = {}) {
    if (!Number.isSafeInteger(packetSize) || packetSize <= 0) throw new RangeError('Invalid packet size');
    this.packetSize = packetSize;
    this.maxReaders = resolveMaxReaders(options.maxReaders);
    this.idleMs = Number.isSafeInteger(options.idleMs) && options.idleMs > 0 ? options.idleMs : IDLE_MS;
    this.poolIdleMs = Number.isSafeInteger(options.poolIdleMs) && options.poolIdleMs > 0
      ? options.poolIdleMs
      : Math.max(this.idleMs, POOL_IDLE_MS);
    this.initialCredits = Number.isSafeInteger(options.initialCredits) && options.initialCredits > 0
      ? options.initialCredits
      : DEFAULT_CREDITS;
    this.flushIntervalMs = Number.isSafeInteger(options.flushIntervalMs) && options.flushIntervalMs > 0
      ? options.flushIntervalMs
      : DEFAULT_FLUSH_INTERVAL_MS;
    this.agentOptions = mergeAgentOptions(options.agentOptions);
    this.slots = new Set();
    this.seq = 0;
    this.blockedUntil = 0;
  }

  get size() {
    return this.slots.size;
  }

  getStats() {
    let pending = 0;
    let pools = 0;
    const slots = [];
    for (const slot of this.slots) {
      pending += slot.pending.size;
      pools += slot.pools.size;
      slots.push({
        ready: slot.ready,
        pending: slot.pending.size,
        pools: slot.pools.size,
        dispatched: slot.dispatched
      });
    }
    return {
      workers: this.slots.size,
      maxReaders: this.maxReaders,
      pending,
      pools,
      slots
    };
  }

  _stop(slot, error, shutdown = false) {
    if (!this.slots.delete(slot)) return;
    clearTimeout(slot.timer);
    slot.timer = null;
    for (const pool of Array.from(slot.pools.values())) pool.detach();
    if (error) {
      if (!shutdown && !slot.ready) this.blockedUntil = Date.now() + this.idleMs;
      const receivers = Array.from(slot.pending.values());
      slot.pending.clear();
      for (const receive of receivers) receive({ error, unavailable: !shutdown && !slot.ready });
    }
    return slot.worker.terminate().catch(() => {});
  }

  createPool(config, state, acquire, local) {
    return new TransferPool(this, config, state, acquire, local);
  }

  _selectSlot(forPool) {
    let best = null;
    for (const item of this.slots) {
      if (!best) {
        best = item;
        continue;
      }
      if (forPool) {
        const itemScore = item.pools.size + item.pending.size;
        const bestScore = best.pools.size + best.pending.size;
        if (
          itemScore < bestScore ||
          (itemScore === bestScore && item.pending.size < best.pending.size) ||
          (itemScore === bestScore && item.pending.size === best.pending.size && item.pools.size < best.pools.size) ||
          (itemScore === bestScore && item.pending.size === best.pending.size && item.pools.size === best.pools.size && item.dispatched < best.dispatched)
        ) {
          best = item;
        }
      } else if (item.pending.size < best.pending.size) {
        best = item;
      } else if (item.pending.size === best.pending.size) {
        if (item.pools.size < best.pools.size) {
          best = item;
        } else if (item.pools.size === best.pools.size && item.pending.size > 0 && item.dispatched < best.dispatched) {
          best = item;
        }
      }
    }
    return best;
  }

  _spawnWorker() {
    const worker = new Worker(require.resolve('./mega-range-worker'), {
      workerData: {
        packetSize: this.packetSize,
        agentOptions: this.agentOptions,
        initialCredits: this.initialCredits,
        flushIntervalMs: this.flushIntervalMs
      }
    });
    const entry = { worker, pending: new Map(), pools: new Map(), ready: false, timer: null, dispatched: 0 };
    this.slots.add(entry);
    worker.on('message', data => {
      if (data.ready) entry.ready = true;
      else if (data.pool) {
        const handle = entry.pools.get(data.pool);
        if (data.ticket) {
          if (handle) void handle.permit(data.ticket);
          else if (this.slots.has(entry)) {
            try {
              worker.postMessage({ ticket: data.ticket, granted: false });
            } catch {}
          }
        } else if (data.closed) handle?.detach();
        else if (handle) handle.load.connected = data.connected;
      } else entry.pending.get(data.id)?.(data);
    });
    worker.on('messageerror', error => this._stop(entry, error));
    worker.on('error', error => this._stop(entry, error));
    worker.on('exit', () => this._stop(entry, new Error('Download worker stopped')));
    return entry;
  }

  _acquire(pool) {
    let slot = pool?.slot && this.slots.has(pool.slot) ? pool.slot : null;
    if (!slot) {
      slot = this._selectSlot(Boolean(pool));
      const shouldSpawn =
        !slot ||
        (this.slots.size < this.maxReaders && (slot.pending.size > 0 || (Boolean(pool) && slot.pools.size > 0)));
      if (shouldSpawn) {
        slot = this._spawnWorker();
      }
    }
    clearTimeout(slot.timer);
    slot.timer = null;
    slot.worker.ref();
    return slot;
  }

  _scheduleIdleIfUnused(slot) {
    if (!slot || slot.pending.size > 0 || !this.slots.has(slot)) return;
    clearTimeout(slot.timer);
    const delay = slot.pools.size > 0 ? this.poolIdleMs : this.idleMs;
    slot.worker.unref();
    slot.timer = setTimeout(() => this._stop(slot), delay);
    slot.timer.unref();
  }

  _release(slot, id) {
    if (!slot.pending.delete(id) || slot.pending.size > 0 || !this.slots.has(slot)) return;
    this._scheduleIdleIfUnused(slot);
  }

  async close() {
    await Promise.all(Array.from(this.slots, slot => this._stop(slot, new Error('Download interrupted'), true)));
    this.blockedUntil = 0;
  }

  async read(url, { signal, reset, key, iv, skip, pool, request }) {
    signal.throwIfAborted();
    if (!pool?.slot && Date.now() < this.blockedUntil) return null;
    let slot;
    try {
      slot = this._acquire(pool);
      if (pool) pool.attach(slot);
    } catch {
      if (slot && !slot.pending.size && !slot.pools.size) this._stop(slot);
      this.blockedUntil = Date.now() + this.idleMs;
      return null;
    }
    const { worker, pending } = slot;
    const { slots } = this;
    const id = ++this.seq;
    slot.dispatched++;
    return new Promise((resolve, reject) => {
      let waiting = 0;
      let ended = false;
      let opened = false;
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', abort);
        this._release(slot, id);
      };
      const ack = credits => {
        if (ended || !pending.has(id) || !slots.has(slot)) return;
        try {
          worker.postMessage(credits > 1 ? { id, credits } : { id });
        } catch {}
      };
      const body = new Readable({
        highWaterMark: 1,
        read() {
          if (waiting > 0) {
            const credits = waiting;
            waiting = 0;
            ack(credits);
          }
        },
        destroy(error, cb) {
          if (!ended && pending.has(id) && slots.has(slot)) {
            try {
              worker.postMessage({ id, abort: true });
            } catch {}
          }
          done();
          cb(error);
        }
      });
      body.dump = ({ limit = DEFAULT_DUMP_LIMIT } = {}) => new Promise(resolveDump => {
        if (body.destroyed || body.readableEnded) {
          resolveDump();
          return;
        }
        const finishDump = () => {
          body.off('end', finishDump);
          body.off('close', finishDump);
          body.off('error', finishDump);
          resolveDump();
        };
        body.once('end', finishDump);
        body.once('close', finishDump);
        body.once('error', finishDump);
        if (!ended && pending.has(id) && slots.has(slot)) {
          try {
            worker.postMessage({ id, dump: true, limit });
          } catch {
            body.destroy();
            return;
          }
        }
        body.resume();
      });
      body.on('error', () => {});
      if (key) decodedRanges.add(body);
      function abort() {
        if (!opened) reject(signal.reason);
        body.destroy(signal.reason);
      }
      pending.set(id, message => {
        if (message.error) {
          ended = true;
          if (!opened && message.unavailable) {
            resolve(null);
            body.destroy();
            return;
          }
          const error = Object.assign(new Error(message.error.message), message.error);
          if (!opened) reject(error);
          body.destroy(error);
        } else if (message.end) {
          ended = true;
          done();
          body.push(null);
        } else if (message.status) {
          opened = true;
          resolve({ statusCode: message.status, headers: message.headers, body });
        } else if (message.data) {
          if (body.push(Buffer.from(message.data))) ack(1);
          else waiting++;
        }
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        const cipher = key ? { key: Uint8Array.from(key), iv: Uint8Array.from(iv), skip } : {};
        worker.postMessage({ id, url, reset: Boolean(reset), ...cipher, pool: pool?.id, request });
      } catch (error) {
        this._stop(slot, error);
      }
    });
  }
}

module.exports = { MegaRangeReader, isDecodedRange, agentOptions, resolveMaxReaders };
