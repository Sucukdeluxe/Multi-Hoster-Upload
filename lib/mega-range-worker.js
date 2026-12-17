'use strict';

const crypto = require('node:crypto');
const { parentPort, workerData, isMarkedAsUntransferable } = require('node:worker_threads');
const { request, Agent } = require('undici');

const { packetSize, agentOptions } = workerData;
const initialCredits = Number.isSafeInteger(workerData.initialCredits) && workerData.initialCredits > 0
  ? workerData.initialCredits
  : 2;
const flushIntervalMs = Number.isSafeInteger(workerData.flushIntervalMs) && workerData.flushIntervalMs > 0
  ? workerData.flushIntervalMs
  : 250;
const DEFAULT_DUMP_LIMIT = 131072;
const ZERO_PAD = Buffer.alloc(16);

const agent = new Agent(agentOptions);
const requests = new Map();
const pools = new Map();
const tickets = new Map();
let createProxyPoolFn = null;
let next = 0;

function bindPool(pool, config) {
  if (!createProxyPoolFn) {
    ({ createProxyPool: createProxyPoolFn } = require('./mega-smart-proxy'));
  }
  const pacer = {
    acquire(signal) {
      return new Promise((resolve, reject) => {
        const ticket = ++next;
        const abort = () => {
          tickets.delete(ticket);
          reject(signal.reason || new Error('Connection interrupted'));
        };
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        tickets.set(ticket, {
          pool,
          complete(allowed) {
            signal?.removeEventListener('abort', abort);
            if (allowed) resolve();
            else reject(new Error('Connection interrupted'));
          }
        });
        parentPort.postMessage({ pool, ticket });
      });
    }
  };
  const entry = createProxyPoolFn(config, pacer);
  const notify = () => {
    if (pools.has(pool)) parentPort.postMessage({ pool, connected: entry.stats.connected });
  };
  pools.set(pool, { entry, notify });
  entry.on('connect', notify);
  entry.on('disconnect', notify);
}

function errorInfo(error, depth = 0) {
  const { name, message, code, errno, syscall, status, statusCode, proxyStatusCode, phase, cause } = error;
  return {
    name, message, code, errno, syscall, status, statusCode, proxyStatusCode, phase,
    cause: cause && depth < 5 ? errorInfo(cause, depth + 1) : undefined
  };
}

function toTransferableBuffer(plain, expectedLength) {
  return plain.buffer.byteLength === expectedLength &&
    plain.byteOffset === 0 &&
    !isMarkedAsUntransferable(plain.buffer)
    ? plain.buffer
    : Uint8Array.from(plain).buffer;
}

async function open({ id, url, reset, key, iv, skip, pool, request: options }) {
  const controller = new AbortController();
  const { signal } = controller;
  const state = {
    controller,
    credits: initialCredits,
    resume: null,
    dumping: false,
    dumpLimit: DEFAULT_DUMP_LIMIT
  };
  requests.set(id, state);
  let body;
  try {
    let response;
    if (pool) {
      const record = pools.get(pool);
      if (!record) throw new Error('Pool closed');
      response = await record.entry.request({ ...options, signal });
    } else {
      response = await request(url, { method: 'GET', dispatcher: agent, signal, ...(reset ? { reset: true } : {}) });
    }
    body = response.body;
    const header = response.headers['x-mega-error'];
    const status = response.statusCode;
    parentPort.postMessage({ id, status, headers: response.headers });
    const isQuota509 = status === 509 || String(header) === '509';
    const isOkRange = (status === 200 || status === 206) && !isQuota509;
    if (isQuota509 || (!pool && !isOkRange)) {
      await body.dump().catch(() => {});
      parentPort.postMessage({ id, end: true });
      return;
    }
    const decipher = key && isOkRange ? crypto.createDecipheriv('aes-128-ctr', key, iv) : null;
    if (skip && decipher) decipher.update(ZERO_PAD.subarray(0, skip));
    const expected = Number(response.headers['content-length']);
    const capacity = Number.isSafeInteger(expected) && expected > 0 ? Math.min(packetSize, expected) : packetSize;
    let packet = null;
    let length = 0;
    let last = Date.now();
    let dumpedBytes = 0;

    const transmit = async data => {
      if (!state.credits) {
        await new Promise(resolve => { state.resume = resolve; });
        signal.throwIfAborted();
      }
      if (state.dumping) return;
      state.credits--;
      parentPort.postMessage({ id, data }, [data]);
      last = Date.now();
    };

    const sendBuffered = async () => {
      signal.throwIfAborted();
      if (state.dumping) {
        length = 0;
        return;
      }
      let data;
      if (decipher) {
        const plain = decipher.update(packet.subarray(0, length));
        data = toTransferableBuffer(plain, length);
      } else if (length === capacity && packet.byteOffset === 0 && !isMarkedAsUntransferable(packet.buffer)) {
        data = packet.buffer;
        packet = null;
      } else {
        data = packet.buffer.slice(packet.byteOffset, packet.byteOffset + length);
      }
      length = 0;
      await transmit(data);
    };

    const sendDirectSlice = async slice => {
      signal.throwIfAborted();
      if (state.dumping) return;
      const plain = decipher.update(slice);
      const data = toTransferableBuffer(plain, slice.length);
      await transmit(data);
    };

    for await (const chunk of body) {
      if (state.dumping) {
        dumpedBytes += chunk.length;
        if (dumpedBytes > state.dumpLimit) {
          body.destroy();
          break;
        }
        continue;
      }
      let offset = 0;
      while (offset < chunk.length) {
        if (state.dumping) break;
        if (length === 0 && decipher && chunk.length - offset >= capacity) {
          await sendDirectSlice(chunk.subarray(offset, offset + capacity));
          offset += capacity;
          continue;
        }
        if (!packet) {
          packet = decipher ? Buffer.allocUnsafe(capacity) : Buffer.from(new ArrayBuffer(capacity));
        }
        const count = chunk.copy(packet, length, offset);
        offset += count;
        length += count;
        if (length === capacity) await sendBuffered();
      }
      if (!state.dumping && length > 0 && Date.now() - last >= flushIntervalMs) {
        await sendBuffered();
      }
    }
    if (!state.dumping && length > 0) await sendBuffered();
    decipher?.final();
    parentPort.postMessage({ id, end: true });
  } catch (error) {
    if (!signal.aborted) parentPort.postMessage({ id, error: errorInfo(error) });
  } finally {
    requests.delete(id);
    if (body && !body.destroyed) body.destroy();
  }
}

parentPort.on('message', message => {
  if (message.ticket) {
    const entry = tickets.get(message.ticket);
    tickets.delete(message.ticket);
    entry?.complete(message.granted);
    return;
  }
  if (message.config) {
    bindPool(message.pool, message.config);
    return;
  }
  if (message.release) {
    const record = pools.get(message.pool);
    pools.delete(message.pool);
    if (message.destroy) {
      for (const [ticketId, ticketEntry] of Array.from(tickets.entries())) {
        if (ticketEntry.pool === message.pool) {
          tickets.delete(ticketId);
          ticketEntry.complete(false);
        }
      }
    }
    const closed = () => parentPort.postMessage({ pool: message.pool, closed: true });
    if (record) {
      record.entry.off('connect', record.notify);
      record.entry.off('disconnect', record.notify);
      (message.destroy ? record.entry.destroy() : record.entry.close()).then(closed, closed);
    } else {
      closed();
    }
    return;
  }
  if (message.url || message.request) {
    void open(message);
    return;
  }
  const state = requests.get(message.id);
  if (!state) return;
  if (message.abort) {
    state.controller.abort();
  } else if (message.dump) {
    state.dumping = true;
    if (Number.isSafeInteger(message.limit) && message.limit >= 0) {
      state.dumpLimit = message.limit;
    }
  } else {
    const delta = Number.isSafeInteger(message.credits) && message.credits > 0 ? message.credits : 1;
    state.credits += delta;
  }
  if (state.resume) {
    const resume = state.resume;
    state.resume = null;
    resume();
  }
});
parentPort.postMessage({ ready: true });
