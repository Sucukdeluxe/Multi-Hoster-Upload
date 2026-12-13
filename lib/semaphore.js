function normalizeLimit(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 1) return 1;
  return Math.max(1, Math.floor(numeric));
}

class Semaphore {
  constructor(limit) {
    this.limit = normalizeLimit(limit);
    this.active = 0;
    this.queue = new Set();
  }

  acquire(signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new Error('Aborted'));
        return;
      }

      if (this.active < this.limit) {
        this.active++;
        resolve();
        return;
      }

      const entry = { resolve, reject };
      this.queue.add(entry);

      if (signal) {
        entry.signal = signal;
        entry.onAbort = () => {
          if (this.queue.delete(entry)) {
            reject(new Error('Aborted'));
          }
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
    });
  }

  _dequeue() {
    const first = this.queue.values().next();
    if (first.done) return null;
    const entry = first.value;
    this.queue.delete(entry);
    return entry;
  }

  _cleanupEntry(entry) {
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
  }

  release() {
    if (this.active <= 0) return;
    this.active--;
    if (this.active < this.limit && this.queue.size > 0) {
      const entry = this._dequeue();
      if (entry) {
        this._cleanupEntry(entry);
        this.active++;
        entry.resolve();
      }
    }
  }

  updateLimit(newLimit) {
    this.limit = normalizeLimit(newLimit);
    while (this.active < this.limit && this.queue.size > 0) {
      const entry = this._dequeue();
      if (!entry) break;
      this._cleanupEntry(entry);
      this.active++;
      entry.resolve();
    }
  }

  get pending() {
    return this.queue.size;
  }
}

module.exports = Semaphore;
