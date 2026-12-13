(function (root) {
  'use strict';

  function createSerializedRunner(task) {
    if (typeof task !== 'function') throw new TypeError('task must be a function');
    let pending = Promise.resolve();
    return {
      run(...args) {
        const result = pending.then(() => task(...args));
        pending = result.then(() => undefined, () => undefined);
        return result;
      },
      flush() {
        return pending;
      }
    };
  }

  function createReadySerializedRunner(task) {
    if (typeof task !== 'function') throw new TypeError('task must be a function');
    let ready = false;
    let failedError = null;
    let releaseReady;
    let rejectReady;
    const readyPromise = new Promise((resolve, reject) => {
      releaseReady = resolve;
      rejectReady = reject;
    });
    readyPromise.catch(() => {});
    const runner = createSerializedRunner(async (...args) => {
      await readyPromise;
      return task(...args);
    });
    function fail(error) {
      if (ready || failedError !== null) return false;
      failedError = error instanceof Error ? error : new Error(String(error || 'Runner cancelled'));
      rejectReady(failedError);
      return true;
    }
    return {
      run: (...args) => {
        if (failedError !== null) return Promise.reject(failedError);
        return runner.run(...args);
      },
      flush: () => runner.flush(),
      ready() {
        if (ready || failedError !== null) return false;
        ready = true;
        releaseReady();
        return true;
      },
      fail,
      cancel: (reason) => fail(reason instanceof Error ? reason : new Error(String(reason || 'Runner cancelled'))),
      get isReady() { return ready; },
      get isFailed() { return failedError !== null; }
    };
  }

  const api = { createSerializedRunner, createReadySerializedRunner };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (root) root.SerializedRunner = api;
})(typeof window !== 'undefined' ? window : this);
