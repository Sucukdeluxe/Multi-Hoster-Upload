function createEarlySourceCleanup(options) {
  if (!options || !options.cleanup || typeof options.prepare !== 'function') {
    throw new TypeError('createEarlySourceCleanup requires cleanup and prepare');
  }
  const cleanup = options.cleanup;
  const prepare = options.prepare;
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 3000;
  const maxBackoffMs = Number.isFinite(options.maxBackoffMs)
    ? Math.max(delayMs, options.maxBackoffMs)
    : Math.max(delayMs, 60000);
  const maxRetries = Number.isFinite(options.maxRetries) ? Math.max(0, Math.floor(options.maxRetries)) : 5;
  const schedule = typeof options.schedule === 'function' ? options.schedule : (callback, ms) => setTimeout(callback, ms);
  const cancel = typeof options.cancel === 'function' ? options.cancel : (timer) => clearTimeout(timer);
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const pending = new Set();
  const tokenFailures = new Map();
  let timer = null;
  let running = null;
  let closed = false;

  function safeOnError(error) {
    try {
      onError(error);
    } catch {}
  }

  function nextDelayMs() {
    if (delayMs === 0 || pending.size === 0) return delayMs;
    let minFailures = Infinity;
    for (const token of pending) {
      const count = tokenFailures.get(token) || 0;
      if (count < minFailures) minFailures = count;
      if (minFailures === 0) break;
    }
    if (!Number.isFinite(minFailures) || minFailures === 0) return delayMs;
    return Math.min(maxBackoffMs, delayMs * (2 ** Math.min(6, minFailures - 1)));
  }

  function clearTokenFailures(tokens) {
    for (const token of tokens) tokenFailures.delete(token);
  }

  function requeue(tokens) {
    if (closed) return;
    for (const token of tokens) {
      const nextFailures = (tokenFailures.get(token) || 0) + 1;
      if (nextFailures > maxRetries) {
        tokenFailures.delete(token);
        continue;
      }
      tokenFailures.set(token, nextFailures);
      pending.add(token);
    }
  }

  function arm() {
    if (closed || timer || running || pending.size === 0) return;
    timer = schedule(() => {
      timer = null;
      running = run().finally(() => {
        running = null;
        arm();
      });
    }, nextDelayMs());
  }

  async function run() {
    const tokens = [...pending];
    pending.clear();
    if (closed || tokens.length === 0) return;
    let evidence = null;
    try {
      evidence = await prepare(tokens);
    } catch (error) {
      safeOnError(error);
      requeue(tokens);
      return;
    }
    if (closed || !evidence || evidence.queuePersisted !== true) {
      clearTokenFailures(tokens);
      return;
    }
    try {
      await cleanup.finalizeReady(tokens, evidence);
      clearTokenFailures(tokens);
    } catch (error) {
      safeOnError(error);
      requeue(tokens);
    }
  }

  function request(token) {
    if (closed || typeof token !== 'string' || token.length === 0) return;
    pending.add(token);
    arm();
  }

  async function close() {
    closed = true;
    if (timer) cancel(timer);
    timer = null;
    pending.clear();
    tokenFailures.clear();
    if (running) await running;
  }

  return Object.freeze({ request, close });
}

module.exports = { createEarlySourceCleanup };
