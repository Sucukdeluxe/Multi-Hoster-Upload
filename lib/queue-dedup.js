(function (root) {
  'use strict';

  function _key(fileName, hoster) {
    return `${String(fileName).toLowerCase()}|${String(hoster).toLowerCase()}`;
  }

  function _normalizePathKey(filePath) {
    if (!filePath) return '';
    const trimmed = String(filePath).replace(/[\\/]+$/, '');
    const isWindows = (typeof process !== 'undefined' && process && process.platform === 'win32')
      || /^[a-z]:[\\/]/i.test(trimmed)
      || trimmed.startsWith('\\\\')
      || trimmed.includes('\\');
    return isWindows ? trimmed.replace(/\//g, '\\').toLowerCase() : trimmed;
  }

  function partitionRestoredJobsByLog(jobs, logEntries, savedAt) {
    const kept = [];
    const removed = [];
    if (!Array.isArray(jobs) || jobs.length === 0) return { kept, removed };

    const logKeys = new Set();
    const logMaxTs = new Map();
    for (const e of (Array.isArray(logEntries) ? logEntries : [])) {
      if (e && e.fileName && e.hoster) {
        const k = _key(e.fileName, e.hoster);
        logKeys.add(k);
        if (typeof e.ts === 'number' && isFinite(e.ts)) {
          const prev = logMaxTs.get(k);
          if (prev === undefined || e.ts > prev) logMaxTs.set(k, e.ts);
        }
      }
    }

    const savedAtFloor = (typeof savedAt === 'number' && isFinite(savedAt))
      ? Math.floor(savedAt / 1000) * 1000
      : null;

    const filesPerKey = new Map();
    for (const job of jobs) {
      if (job && job.fileName && job.hoster) {
        const jk = _key(job.fileName, job.hoster);
        let set = filesPerKey.get(jk);
        if (!set) { set = new Set(); filesPerKey.set(jk, set); }
        set.add(_normalizePathKey(job.file));
      }
    }

    for (const job of jobs) {
      const hasIds = job && job.fileName && job.hoster;
      const k = hasIds ? _key(job.fileName, job.hoster) : null;
      const doneInLog = job && job.status === 'done' && hasIds && logKeys.has(k);
      const keyUnambiguous = k !== null && filesPerKey.get(k).size <= 1;
      const uploadedAfterSnapshot = savedAtFloor !== null && k !== null && keyUnambiguous
        && logMaxTs.has(k) && logMaxTs.get(k) >= savedAtFloor;
      if (doneInLog || uploadedAfterSnapshot) {
        removed.push(job);
      } else {
        kept.push(job);
      }
    }
    return { kept, removed };
  }

  function completedSelectionKeys(selectedFiles, hosters, logEntries, savedAt) {
    const out = [];
    if (!Array.isArray(selectedFiles) || !Array.isArray(hosters)) return out;
    if (!(typeof savedAt === 'number' && isFinite(savedAt))) return out;
    const synthetic = [];
    for (const f of selectedFiles) {
      if (!f || !f.path) continue;
      const name = f.name || String(f.path).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
      for (const h of hosters) {
        if (h) synthetic.push({ fileName: name, hoster: h, file: f.path, status: 'preview' });
      }
    }
    if (synthetic.length === 0) return out;
    const { removed } = partitionRestoredJobsByLog(synthetic, logEntries, savedAt);
    for (const job of removed) out.push(`${job.file}|${job.hoster}`);
    return out;
  }

  const api = { partitionRestoredJobsByLog, completedSelectionKeys };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.QueueDedup = api;
  }
})(typeof window !== 'undefined' ? window : this);
