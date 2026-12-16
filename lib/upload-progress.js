'use strict';

const TERMINAL = new Set(['done', 'error', 'aborted', 'skipped']);
const HEARTBEAT_MS = 1000;

function sameProgress(previous, current, now) {
  if (!previous || now - previous.time >= HEARTBEAT_MS) return false;
  const keys = Object.keys(current);
  if (keys.length !== previous.keys) return false;
  for (const key of keys) {
    const value = current[key];
    if (value !== null && typeof value === 'object') return false;
    if (!Object.hasOwn(previous.data, key) || previous.data[key] !== value) return false;
  }
  return true;
}

function createProgressBatch() {
  const latest = new Map();
  const ordered = [];
  let sent = new Map();

  function push(data) {
    const id = data.jobId;
    if (id && !TERMINAL.has(data.status)) {
      latest.set(id, data);
    } else {
      if (id) latest.delete(id);
      ordered.push(data);
    }
    if (id && data.status !== 'uploading') sent.delete(id);
  }

  function flush(send, now = performance.now(), force = false) {
    const batch = ordered.slice();
    const next = new Map();
    for (const [id, data] of latest) {
      if (data.status === 'uploading' && data.uploadId) {
        const previous = sent.get(id);
        if (!force && sameProgress(previous, data, now)) {
          next.set(id, previous);
          continue;
        }
        next.set(id, { time: now, keys: Object.keys(data).length, data: { ...data } });
      }
      batch.push(data);
    }
    if (batch.length && !send(batch)) {
      sent.clear();
      return false;
    }
    sent = next;
    latest.clear();
    ordered.length = 0;
    return true;
  }

  return { push, flush };
}

module.exports = { createProgressBatch };
