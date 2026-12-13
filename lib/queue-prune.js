(function (root) {
  'use strict';

  const TERMINAL_STATUSES = new Set(['done', 'skipped', 'error', 'aborted']);

  function pruneOldestTerminalJobs(jobs, limit) {
    if (!Array.isArray(jobs) || jobs.length === 0) return null;
    if (!Number.isFinite(limit) || limit < 0) return null;

    const nonErrorTerminalIdxs = [];
    const errorIdxs = [];
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      if (!j || !TERMINAL_STATUSES.has(j.status)) continue;
      if (j.status === 'error') errorIdxs.push(i);
      else nonErrorTerminalIdxs.push(i);
    }
    const totalTerminal = nonErrorTerminalIdxs.length + errorIdxs.length;
    if (totalTerminal <= limit) return null;

    const dropCount = totalTerminal - limit;
    const dropSet = new Set();
    for (let i = 0; i < nonErrorTerminalIdxs.length && dropSet.size < dropCount; i++) {
      dropSet.add(nonErrorTerminalIdxs[i]);
    }
    for (let i = 0; i < errorIdxs.length && dropSet.size < dropCount; i++) {
      dropSet.add(errorIdxs[i]);
    }

    const kept = [];
    const dropped = [];
    for (let i = 0; i < jobs.length; i++) {
      if (dropSet.has(i)) dropped.push(jobs[i]);
      else kept.push(jobs[i]);
    }
    return { kept, dropped };
  }

  const api = { pruneOldestTerminalJobs, TERMINAL_STATUSES };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.QueuePrune = api;
  }
})(typeof window !== 'undefined' ? window : this);
