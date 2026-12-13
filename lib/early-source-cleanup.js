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
  let timer = null;
  let running = null;
  let closed = false;
  let consecutiveFailures = 0;

  function safeOnError(error) {
    try {
      onError(error);
    } catch {}
  }

  function nextDelayMs() {
    if (consecutiveFailures === 0 || delayMs === 0) return delayMs;
    return Math.min(maxBackoffMs, delayMs * (2 ** Math.min(6, consecutiveFailures - 1)));
  }

  function requeue(tokens) {
    if (closed) return;
    consecutiveFailures += 1;
    if (consecutiveFailures > maxRetries) return;
    for (const token of tokens) pending.add(token);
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
      consecutiveFailures = 0;
      return;
    }
    try {
      await cleanup.finalizeReady(tokens, evidence);
      consecutiveFailures = 0;
    } catch (error) {
      safeOnError(error);
      requeue(tokens);
    }
  }

  function request(token) {
    if (closed || typeof token !== 'string' || token.length === 0) return;
    if (consecutiveFailures > maxRetries) consecutiveFailures = 0;
    pending.add(token);
    arm();
  }

  async function close() {
    closed = true;
    if (timer) cancel(timer);
    timer = null;
    pending.clear();
    if (running) await running;
  }

  return Object.freeze({ request, close });
}

module.exports = { createEarlySourceCleanup };
