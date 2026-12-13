(function (root) {
  'use strict';

  const DEFAULT_CONFIG_COMPANION_BASES = [
    'electron-history.json',
    'pending-queue.json',
    'automation-completions.json',
    'automation-dismissals.json',
    'upload-statistics.json'
  ];

  function isValidDeadPid(pidToken, currentPid, isAlive) {
    if (!/^\d+$/.test(pidToken)) return false;
    const pid = Number(pidToken);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
    if (pid === currentPid) return false;
    return !isAlive(pid);
  }

  function matchesBaseOrphan(file, base, currentPid, isAlive, includeUnstamped) {
    if (!file.endsWith('.tmp')) return false;
    const directPrefix = base + '.';
    if (!file.startsWith(directPrefix)) return false;
    let mid = file.slice(directPrefix.length, file.length - 4);
    if (mid === '') return includeUnstamped;
    if (mid === 'bak') return includeUnstamped;
    if (mid.startsWith('bak.')) {
      mid = mid.slice(4);
    }
    if (!mid) return false;
    if (/^\d+$/.test(mid)) {
      return isValidDeadPid(mid, currentPid, isAlive);
    }
    const parts = mid.split('.');
    if (parts.length === 3 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
      return isValidDeadPid(parts[0], currentPid, isAlive);
    }
    return false;
  }

  function selectOrphanTmps(fileNames, opts) {
    const o = opts || {};
    const baseName = String(o.baseName || '');
    const currentPid = o.currentPid;
    const isAlive = typeof o.isAlive === 'function' ? o.isAlive : () => false;
    const includeUnstamped = o.includeUnstamped !== false;
    const out = [];
    if (!Array.isArray(fileNames)) return out;
    let bases = [];
    if (Array.isArray(o.baseNames) && o.baseNames.length > 0) {
      bases = o.baseNames.map(name => String(name || '')).filter(Boolean);
    } else if (baseName) {
      bases = [baseName];
      if (baseName === 'electron-config.json' && o.strictBaseName !== true) {
        bases.push(...DEFAULT_CONFIG_COMPANION_BASES);
      }
    }
    if (bases.length === 0) return out;
    for (const file of fileNames) {
      if (typeof file !== 'string') continue;
      if (bases.some(base => matchesBaseOrphan(file, base, currentPid, isAlive, includeUnstamped))) {
        out.push(file);
      }
    }
    return out;
  }

  const api = { selectOrphanTmps };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (root) root.OrphanTmp = api;
})(typeof window !== 'undefined' ? window : this);
