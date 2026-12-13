function hosterLogToFileEnabled(hosterSettings, hoster) {
  if (!hosterSettings || typeof hosterSettings !== 'object') return true;
  if (typeof hoster !== 'string' || !Object.prototype.hasOwnProperty.call(hosterSettings, hoster)) return true;
  const hs = hosterSettings[hoster];
  if (!hs || typeof hs !== 'object') return true;
  return hs.logToFile !== false;
}

module.exports = { hosterLogToFileEnabled };
