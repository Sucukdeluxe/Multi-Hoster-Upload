const MAX_TIMEOUT_MS = 2147483647;

class Throttle {
  constructor(maxBytesPerSec, options = {}) {
    const rawBps = Number(maxBytesPerSec);
    this.maxBps = Number.isFinite(rawBps) && rawBps > 0 ? rawBps : 0;
    const rawBurst = options.burstMs === undefined ? 200 : Number(options.burstMs);
    this.burstMs = Number.isFinite(rawBurst) ? Math.max(0, rawBurst) : 200;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.nextFreeAt = this.now();
    this._waiters = new Set();
  }

  async consume(bytes, signal) {
    if (this.maxBps <= 0 || !Number.isFinite(bytes) || bytes <= 0) return;
    if (signal && signal.aborted) return;
    const now = this.now();
    const start = Math.max(this.nextFreeAt, now - this.burstMs);
    const reservedMs = (bytes * 1000) / this.maxBps;
    this.nextFreeAt = start + reservedMs;
    const wait = start - now;
    if (wait <= 0) return;
    await new Promise((resolve) => {
      const waiter = {
        bytes,
        reservedMs,
        targetAt: start,
        timer: null,
        signal: signal || null,
        settled: false,
        finish: (aborted) => {
          if (waiter.settled) return;
          waiter.settled = true;
          if (waiter.timer !== null) {
            clearTimeout(waiter.timer);
            waiter.timer = null;
          }
          this._waiters.delete(waiter);
          if (waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort);
          if (aborted) {
            const current = this.now();
            const floor = current - this.burstMs;
            this.nextFreeAt = Math.max(floor, this.nextFreeAt - waiter.reservedMs);
            for (const other of Array.from(this._waiters)) {
              if (other.targetAt > waiter.targetAt) {
                other.targetAt = Math.max(current, other.targetAt - waiter.reservedMs);
                other.schedule(Math.max(0, other.targetAt - current));
              }
            }
          }
          resolve();
        },
        schedule: (delayMs) => {
          if (waiter.settled) return;
          if (waiter.timer !== null) {
            clearTimeout(waiter.timer);
            waiter.timer = null;
          }
          if (!(delayMs > 0)) {
            waiter.finish(false);
            return;
          }
          const step = Math.min(delayMs, MAX_TIMEOUT_MS);
          const remainingAfter = delayMs - step;
          waiter.timer = setTimeout(() => {
            waiter.timer = null;
            if (remainingAfter > 0 && this.maxBps > 0) {
              waiter.schedule(remainingAfter);
            } else {
              waiter.finish(false);
            }
          }, step);
        },
        onAbort: () => {
          waiter.finish(true);
        }
      };
      this._waiters.add(waiter);
      if (signal) signal.addEventListener('abort', waiter.onAbort, { once: true });
      waiter.schedule(wait);
    });
  }

  updateRate(maxBytesPerSec) {
    const rawNext = Number(maxBytesPerSec);
    const next = Number.isFinite(rawNext) && rawNext > 0 ? rawNext : 0;
    if (next === this.maxBps) return;
    this.maxBps = next;
    const now = this.now();
    if (next === 0) {
      this.nextFreeAt = now;
      for (const waiter of Array.from(this._waiters)) {
        waiter.finish(false);
      }
      return;
    }
    if (this._waiters.size === 0) {
      this.nextFreeAt = Math.min(this.nextFreeAt, now + this.burstMs);
      return;
    }
    let cursor = now;
    for (const waiter of Array.from(this._waiters)) {
      const waitMs = Math.max(0, cursor - now);
      const durationMs = (waiter.bytes * 1000) / next;
      waiter.reservedMs = durationMs;
      waiter.targetAt = cursor;
      cursor += durationMs;
      waiter.schedule(waitMs);
    }
    this.nextFreeAt = Math.max(cursor, now);
  }
}

module.exports = Throttle;
