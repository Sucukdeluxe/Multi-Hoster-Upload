(function (root) {
  'use strict';

  const VALID_MODES = new Set(['single', 'daily', 'session']);

  function normalizeLogMode(globalSettings) {
    const gs = globalSettings && typeof globalSettings === 'object' ? globalSettings : {};
    if (typeof gs.logMode === 'string' && VALID_MODES.has(gs.logMode)) {
      return gs.logMode;
    }
    if (gs.sessionLog === true) return 'daily';
    return 'single';
  }

  function _two(n) { return String(n).padStart(2, '0'); }

  function _validDate(date) {
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  }

  function formatDateStamp(date) {
    const d = _validDate(date);
    return `${d.getFullYear()}-${_two(d.getMonth() + 1)}-${_two(d.getDate())}`;
  }

  function formatSessionStamp(date, rand) {
    const valid = _validDate(date);
    const d = `${_two(valid.getDate())}-${_two(valid.getMonth() + 1)}-${valid.getFullYear()}`;
    const t = `${_two(valid.getHours())}-${_two(valid.getMinutes())}`;
    const r = (rand !== undefined && rand !== null && String(rand).trim()) ? `-${String(rand).trim()}` : '';
    return `${d}-mdu-session-${t}${r}`;
  }

  function resolveLogFileName(args) {
    const a = args || {};
    const base = String(a.baseName || 'fileuploader');
    const ext = typeof a.ext === 'string' ? a.ext : '.log';
    const mode = VALID_MODES.has(a.mode) ? a.mode : 'single';
    if (mode === 'single') return `${base}${ext}`;
    if (mode === 'daily') {
      const date = _validDate(a.date);
      return `${base}-${formatDateStamp(date)}${ext}`;
    }
    const sid = a.sessionId && String(a.sessionId).trim();
    if (sid) return `${sid}${ext}`;
    return `${base}${ext}`;
  }

  function stripModeStampFromFileName(fileName) {
    if (!fileName || typeof fileName !== 'string') return fileName;
    const newSessionRe = /^\d{2}-\d{2}-\d{4}-mdu-session-\d{2}-\d{2}(?:-\d+)?(\.[^.]+)?$/;
    const mNew = fileName.match(newSessionRe);
    if (mNew) return `fileuploader${mNew[1] || ''}`;
    const sessionRe = /-session-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?(\.[^.]+)?$/;
    const dailyRe = /-\d{4}-\d{2}-\d{2}(\.[^.]+)?$/;
    let out = fileName.replace(sessionRe, (m, ext) => ext || '');
    out = out.replace(dailyRe, (m, ext) => ext || '');
    return out;
  }

  function isManagedUploadLogFileName(fileName, args) {
    const value = String(fileName || '');
    if (!value) return false;
    const options = args && typeof args === 'object' ? args : {};
    const baseName = String(options.baseName || 'fileuploader');
    const ext = typeof options.ext === 'string' ? options.ext : '.log';
    const normalizedValue = value.toLowerCase();
    const normalizedBaseName = baseName.toLowerCase();
    const normalizedExt = ext.toLowerCase();
    if (normalizedExt && !normalizedValue.endsWith(normalizedExt)) return false;
    const stem = normalizedExt ? normalizedValue.slice(0, -normalizedExt.length) : normalizedValue;
    if (!stem) return false;
    const managedStem = stem.replace(/\.\d+$/, '');
    const managedValue = `${managedStem}${normalizedExt}`;
    if (stripModeStampFromFileName(managedValue) === `${normalizedBaseName}${normalizedExt}`) return true;
    return /^\d{2}-\d{2}-\d{4}-mdu-session-\d{2}-\d{2}(?:-\d+)?$/.test(managedStem);
  }

  const api = { normalizeLogMode, resolveLogFileName, formatDateStamp, formatSessionStamp, stripModeStampFromFileName, isManagedUploadLogFileName, VALID_MODES };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.LogMode = api;
  }
})(typeof window !== 'undefined' ? window : this);
