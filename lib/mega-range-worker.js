'use strict';

const crypto = require('node:crypto');
const { parentPort, workerData, isMarkedAsUntransferable } = require('node:worker_threads');
const { request, Agent } = require('undici');

const { packetSize, agentOptions } = workerData;
const agent = new Agent(agentOptions);
const requests = new Map();
const pools = new Map();
const tickets = new Map();
let next = 0;

function bindPool(pool, config) {
  const { createProxyPool } = require('./mega-smart-proxy');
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
        tickets.set(ticket, allowed => {
          signal?.removeEventListener('abort', abort);
          if (allowed) resolve();
          else reject(new Error('Connection interrupted'));
        });
        parentPort.postMessage({ pool, ticket });
      });
    }
  };
  const entry = createProxyPool(config, pacer);
  pools.set(pool, entry);
  const notify = () => parentPort.postMessage({ pool, connected: entry.stats.connected });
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

async function open({ id, url, reset, key, iv, skip, pool, request: options }) {
  const controller = new AbortController();
  const { signal } = controller;
  const state = { controller, credits: 2, resume: null };
  requests.set(id, state);
  let body;
  try {
    const response = pool
      ? await pools.get(pool).request({ ...options, signal })
      : await request(url, { method: 'GET', dispatcher: agent, signal, ...(reset ? { reset: true } : {}) });
    body = response.body;
    const header = response.headers['x-mega-error'];
    const status = response.statusCode;
    parentPort.postMessage({ id, status, headers: response.headers });
    if (!pool && ((status !== 200 && status !== 206) || String(header) === '509')) {
      await body.dump().catch(() => {});
      parentPort.postMessage({ id, end: true });
      return;
    }
    const decipher = key ? crypto.createDecipheriv('aes-128-ctr', key, iv) : null;
    if (skip) decipher.update(Buffer.alloc(skip));
    const expected = Number(response.headers['content-length']);
    const capacity = Number.isSafeInteger(expected) && expected > 0 ? Math.min(packetSize, expected) : packetSize;
    const packet = Buffer.allocUnsafe(capacity);
    let length = 0;
    let last = Date.now();
    const send = async () => {
      if (!state.credits) await new Promise(resolve => { state.resume = resolve; });
      signal.throwIfAborted();
      state.credits--;
      const input = packet.subarray(0, length);
      const plain = decipher ? decipher.update(input) : Buffer.from(input);
      const data = plain.buffer.byteLength === length && !isMarkedAsUntransferable(plain.buffer)
        ? plain.buffer : Uint8Array.from(plain).buffer;
      parentPort.postMessage({ id, data }, [data]);
      length = 0;
      last = Date.now();
    };
    for await (const chunk of body) {
      let offset = 0;
      while (offset < chunk.length) {
        const count = chunk.copy(packet, length, offset);
        offset += count;
        length += count;
        if (length === capacity) await send();
      }
      if (length && Date.now() - last >= 250) await send();
    }
    if (length) await send();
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
    const complete = tickets.get(message.ticket);
    tickets.delete(message.ticket);
    complete?.(message.granted);
    return;
  }
  if (message.config) {
    bindPool(message.pool, message.config);
    return;
  }
  if (message.release) {
    const entry = pools.get(message.pool);
    pools.delete(message.pool);
    const closed = () => parentPort.postMessage({ pool: message.pool, closed: true });
    if (entry) (message.destroy ? entry.destroy() : entry.close()).then(closed, closed);
    else closed();
    return;
  }
  if (message.url || message.request) {
    void open(message);
    return;
  }
  const state = requests.get(message.id);
  if (!state) return;
  if (message.abort) state.controller.abort();
  state.credits++;
  if (state.resume) {
    state.resume();
    state.resume = null;
  }
});
parentPort.postMessage({ ready: true });
