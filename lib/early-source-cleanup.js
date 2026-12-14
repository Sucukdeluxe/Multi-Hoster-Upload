function createEarlySourceCleanup(options) {
  if (!options || !options.cleanup || typeof options.prepare !== 'function') {
    throw new TypeError('createEarlySourceCleanup requires cleanup and prepare');
  }
  const cleanup = options.cleanup;
  const prepare = options.prepare;
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 2000;
  const maxBackoffMs = Number.isFinite(options.maxBackoffMs)
    ? Math.max(delayMs, options.maxBackoffMs)
    : Math.max(delayMs, 30000);
  const maxRetries = Number.isFinite(options.maxRetries) ? Math.max(0, Math.floor(options.maxRetries)) : 12;
  const schedule = typeof options.schedule === 'function' ? options.schedule : (callback, ms) => setTimeout(callback, ms);
  const cancel = typeof options.cancel === 'function' ? options.cancel : (timer) => clearTimeout(timer);
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;
  const onDrop = typeof options.onDrop === 'function' ? options.onDrop : null;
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

  function safeOnRetry(info) {
    if (!onRetry) return;
    try {
      onRetry(info);
    } catch {}
  }

  function safeOnDrop(info) {
    if (onDrop) {
      try {
        onDrop(info);
      } catch {}
      return;
    }
    safeOnError(new Error(`early source cleanup dropped token ${info.token} after ${info.retries} retries (${info.reason})`));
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

  function requeue(tokens, reason = 'retry', error = null, detailsByToken = null) {
    if (closed) return;
    const errorMessage = error instanceof Error ? error.message : (error ? String(error) : undefined);
    for (const token of tokens) {
      const nextFailures = (tokenFailures.get(token) || 0) + 1;
      const detail = detailsByToken && typeof detailsByToken.get === 'function' ? detailsByToken.get(token) : null;
      const extra = detail && typeof detail === 'object' ? detail : {};
      if (nextFailures > maxRetries) {
        tokenFailures.delete(token);
        safeOnDrop({
          ...extra,
          token,
          retries: maxRetries,
          reason: extra.reason || reason,
          ...(errorMessage ? { error: errorMessage } : {})
        });
        continue;
      }
      tokenFailures.set(token, nextFailures);
      pending.add(token);
      safeOnRetry({
        ...extra,
        token,
        attempt: nextFailures,
        maxRetries,
        reason: extra.reason || reason,
        ...(errorMessage ? { error: errorMessage } : {})
      });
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
      requeue(tokens, 'prepare-error', error);
      return;
    }
    if (closed) {
      clearTokenFailures(tokens);
      return;
    }
    if (evidence && evidence.disabled === true) {
      clearTokenFailures(tokens);
      return;
    }
    if (!evidence || evidence.queuePersisted !== true) {
      const reason = !evidence
        ? 'prepare-unavailable'
        : (typeof evidence.reason === 'string' && evidence.reason ? evidence.reason : 'queue-persist-failed');
      requeue(tokens, reason);
      return;
    }
    const deferredTokens = [];
    const deferredDetails = new Map();
    const seenDeferred = new Set();
    const recordDeferred = (token, detail) => {
      if (typeof token !== 'string' || !token || seenDeferred.has(token)) return;
      seenDeferred.add(token);
      deferredTokens.push(token);
      if (detail && typeof detail === 'object') deferredDetails.set(token, detail);
    };
    const upstreamOnDeferred = typeof evidence.onDeferred === 'function' ? evidence.onDeferred : null;
    const finalizeEvidence = {
      ...evidence,
      onDeferred: (token, detail) => {
        recordDeferred(token, detail);
        if (upstreamOnDeferred) {
          try { upstreamOnDeferred(token, detail); } catch {}
        }
      }
    };
    try {
      const result = await cleanup.finalizeReady(tokens, finalizeEvidence);
      if (result && typeof result === 'object' && !Array.isArray(result) && Array.isArray(result.deferred)) {
        for (const item of result.deferred) {
          if (typeof item === 'string') recordDeferred(item, null);
          else if (item && typeof item === 'object' && typeof item.token === 'string') recordDeferred(item.token, item);
        }
      }
      if (closed) {
        clearTokenFailures(tokens);
        return;
      }
      const completedTokens = tokens.filter((token) => !seenDeferred.has(token));
      clearTokenFailures(completedTokens);
      if (deferredTokens.length > 0) {
        requeue(deferredTokens, 'results-not-durable', null, deferredDetails);
      }
    } catch (error) {
      safeOnError(error);
      requeue(tokens, 'finalize-error', error);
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
