'use strict';

const { Worker } = require('node:worker_threads');
const { Readable } = require('node:stream');

const MAX_READERS = 2;
const IDLE_MS = 30000;
const decodedRanges = new WeakSet();
const isDecodedRange = body => decodedRanges.has(body);
const agentOptions = {
  connections: 32,
  pipelining: 1,
  keepAliveTimeout: 4000,
  keepAliveMaxTimeout: 10000,
  headersTimeout: 25000,
  bodyTimeout: 30000,
  connect: { keepAlive: true, keepAliveInitialDelay: 4000 }
};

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
    this.slot?.pools.delete(this.id);
    this.slot = null;
    this.load.connected = 0;
    this.control?.abort();
    this.finishClose?.();
  }

  async permit(ticket) {
    const slot = this.slot;
    try {
      await this.acquire(this.control.signal);
      slot.worker.postMessage({ ticket, granted: this.slot === slot && !this.control.signal.aborted });
    } catch {
      slot.worker.postMessage({ ticket, granted: false });
    }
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
    if (this.closed) return this.closing;
    this.closed = true;
    if (destroy) {
      this.destroying = true;
      for (const body of this.bodies) body.destroy(new Error('Pool closed'));
    }
    if (this.native) this.closing = destroy ? this.native.destroy() : this.native.close();
    if (this.slot) {
      if (destroy) this.control.abort();
      this.closing = new Promise(resolve => { this.finishClose = resolve; });
      this.slot.worker.postMessage({ pool: this.id, release: true, destroy });
    }
    return this.closing;
  }

  destroy() { return this._end(true); }
  close() { return this._end(false); }
}

class MegaRangeReader {
  constructor(packetSize) {
    if (!Number.isSafeInteger(packetSize) || packetSize <= 0) throw new RangeError('Invalid packet size');
    this.packetSize = packetSize;
    this.slots = new Set();
    this.seq = 0;
    this.blockedUntil = 0;
  }

  get size() {
    return this.slots.size;
  }

  _stop(slot, error, shutdown = false) {
    if (!this.slots.delete(slot)) return;
    clearTimeout(slot.timer);
    for (const pool of slot.pools.values()) pool.detach();
    if (error) {
      if (!shutdown) this.blockedUntil = Date.now() + IDLE_MS;
      for (const receive of Array.from(slot.pending.values())) receive({ error, unavailable: !shutdown && !slot.ready });
    }
    return slot.worker.terminate().catch(() => {});
  }

  createPool(config, state, acquire, local) {
    return new TransferPool(this, config, state, acquire, local);
  }

  _acquire(pool) {
    let slot = pool?.slot;
    if (!slot) {
      for (const item of this.slots) {
        if (!slot || item.pending.size < slot.pending.size) slot = item;
      }
    }
    if (!slot || (!pool?.slot && slot.pending.size && this.slots.size < MAX_READERS)) {
      const worker = new Worker(require.resolve('./mega-range-worker'), {
        workerData: { packetSize: this.packetSize, agentOptions }
      });
      const entry = { worker, pending: new Map(), pools: new Map(), ready: false, timer: null };
      this.slots.add(entry);
      worker.on('message', data => {
        if (data.ready) entry.ready = true;
        else if (data.pool) {
          const handle = entry.pools.get(data.pool);
          if (data.ticket) {
            if (handle) void handle.permit(data.ticket);
            else worker.postMessage({ ticket: data.ticket, granted: false });
          } else if (data.closed) handle?.detach();
          else if (handle) handle.load.connected = data.connected;
        } else entry.pending.get(data.id)?.(data);
      });
      worker.on('messageerror', error => this._stop(entry, error));
      worker.on('error', error => this._stop(entry, error));
      worker.on('exit', () => this._stop(entry, new Error('Download worker stopped')));
      slot = entry;
    }
    clearTimeout(slot.timer);
    slot.worker.ref();
    return slot;
  }

  _release(slot, id) {
    if (!slot.pending.delete(id) || slot.pending.size || !this.slots.has(slot)) return;
    slot.worker.unref();
    slot.timer = setTimeout(() => this._stop(slot), IDLE_MS);
    slot.timer.unref();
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
      this.blockedUntil = Date.now() + IDLE_MS;
      return null;
    }
    const { worker, pending } = slot;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      let waiting = 0;
      let ended = false;
      let opened = false;
      const done = () => {
        signal.removeEventListener('abort', abort);
        this._release(slot, id);
      };
      const ack = () => {
        if (!ended && pending.has(id)) worker.postMessage({ id });
      };
      const body = new Readable({
        highWaterMark: 1,
        read() {
          while (waiting > 0) {
            waiting--;
            ack();
          }
        },
        destroy(error, cb) {
          if (!ended && pending.has(id)) worker.postMessage({ id, abort: true });
          done();
          cb(error);
        }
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
          if (body.push(Buffer.from(message.data))) ack();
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

module.exports = { MegaRangeReader, isDecodedRange, agentOptions };
