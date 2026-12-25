function isAccountKeyExcluded(hoster, accountId, excludedKeys, excludedIds, cooldownController) {
  const key = `${hoster}:${accountId}`;
  if (excludedIds && typeof excludedIds.has === 'function' && excludedIds.has(accountId)) return true;
  if (excludedKeys) {
    if (typeof excludedKeys.has === 'function' && excludedKeys.has(key)) return true;
    if (typeof excludedKeys === 'function') {
      const resolved = excludedKeys();
      if (resolved && typeof resolved.has === 'function' && resolved.has(key)) return true;
      if (Array.isArray(resolved) && resolved.includes(key)) return true;
    }
    if (Array.isArray(excludedKeys) && excludedKeys.includes(key)) return true;
  }
  if (cooldownController && typeof cooldownController.isExcluded === 'function') {
    return cooldownController.isExcluded(hoster, accountId);
  }
  return false;
}

function enabledAccountsFor(hosters, hoster, hasCreds, excludedKeys, excludedIds, cooldownController) {
  const list = hosters && hosters[hoster];
  if (!Array.isArray(list)) return [];
  return list.filter(a => a && a.enabled !== false && hasCreds(hoster, a)
    && !isAccountKeyExcluded(hoster, a.id, excludedKeys, excludedIds, cooldownController));
}

function createAccountPicker({ hosters, hosterSettings, hasCreds, indices, excludedKeys, excludedIds, cooldownController }) {
  const rotIdx = Object.assign(Object.create(null), indices || {});
  let dirty = false;
  function pick(hoster) {
    const enabled = enabledAccountsFor(hosters, hoster, hasCreds, excludedKeys, excludedIds, cooldownController);
    if (enabled.length === 0) return null;
    const hs = (hosterSettings && hosterSettings[hoster]) || {};
    if (hs.rotateAccounts === true && enabled.length > 1) {
      const rawCursor = rotIdx[hoster];
      const cursor = Number.isFinite(rawCursor) && rawCursor >= 0 ? Math.floor(rawCursor) : 0;
      rotIdx[hoster] = cursor + 1;
      dirty = true;
      return enabled[cursor % enabled.length];
    }
    return enabled[0];
  }
  pick.indices = () => ({ ...rotIdx });
  pick.dirty = () => dirty;
  return pick;
}

function selectFallbackAccount({ accounts, hoster, currentAccountId, failedKeys, preferredAccountId, excludedIds, cooldownController, rotationIndex, hasCreds = () => true }) {
  if (!Array.isArray(accounts)) return null;
  const usable = account => account && account.id && account.id !== currentAccountId
    && account.enabled !== false && hasCreds(hoster, account)
    && !isAccountKeyExcluded(hoster, account.id, failedKeys, excludedIds, cooldownController);
  if (Number.isInteger(rotationIndex) && rotationIndex >= 0) {
    const candidates = accounts.filter(usable);
    return candidates.length > 0 ? candidates[rotationIndex % candidates.length] : null;
  }
  const preferred = accounts.find(account => account?.id === preferredAccountId && usable(account));
  if (preferred) return preferred;
  const currentIndex = accounts.findIndex(account => account?.id === currentAccountId);
  for (let offset = 1; offset <= accounts.length; offset++) {
    const account = accounts[(currentIndex + offset) % accounts.length];
    if (usable(account)) return account;
  }
  return null;
}

function isStorageExhaustedMessage(message) {
  const storagePatterns = [
    /maximum storage space/i,
    /not enough (?:disk )?(?:space|storage)/i,
    /insufficient (?:disk )?(?:space|storage)/i,
    /\bdisk full\b|\bdisk space full\b|\bdisk_full\b|\bdisk-full\b/i,
    /storage (?:exhausted|full|voll|limit)/i,
    /account (?:full|voll)/i,
    /speicher(?:platz)?\s*(?:voll|erschöpft|aufgebraucht)/i
  ];
  if (storagePatterns.some(pattern => pattern.test(message))) return true;
  if (/quota\s*(?:exceeded|reached|full|voll|überschritten)/i.test(message)) {
    const nonStorageQuota = /\b(?:bandwidth|transfer|traffic|mega|api|rate|daily|request|requests)\b/i;
    const explicitDiskQuota = /\b(?:disk|storage|space|speicher)\b/i;
    if (explicitDiskQuota.test(message) || !nonStorageQuota.test(message)) return true;
  }
  return false;
}

function classifyAccountFailure(error) {
  if (
    !error
    || error.transientNetwork === true
    || error.hosterTransient === true
    || error.fileRejected === true
    || error.megaQuota === true
    || error.isMegaStageError === true
    || error.remoteErrorCode === 'megaQuota'
    || error.code === 'MEGA_BANDWIDTH_EXCEEDED'
    || error.code === 'MEGA_NO_HEALTHY_PROXIES'
    || error.code === 'MEGA_PROXY_AUTH_REQUIRED'
    || error.code === 'MEGA_PROXY_RETRIES_EXHAUSTED'
    || error.code === 'FILE_CHANGED_MID_UPLOAD'
    || error.code === 'ENOENT'
  ) return 'none';
  if (error.otpRequired === true) return 'manual';
  const message = String(error.message || error);
  if (
    (/\bmega\b/i.test(message) && /(?:quota|bandwidth|transfer|\b509\b|smartproxy|stage)/i.test(message))
    || (/\b509\b/.test(message) && /(?:bandwidth|transfer|quota|mega)/i.test(message))
    || (!error.accountError && /\btransfer\s+quota\b/i.test(message))
  ) {
    return 'none';
  }
  if (error.storageFull === true || error.storageExhausted === true || isStorageExhaustedMessage(message)) {
    return 'storage-exhausted';
  }
  if (error.httpStatus === 429 || error.status === 429) return 'cooldown';
  const rateLimitPatterns = [
    /(?:\b(?:http|status|code|fehler|error)\s*[:/-]?\s*|\()429\b|\b429\s+(?:too many|rate)|rate[- ]?limit|too many requests/i
  ];
  if (rateLimitPatterns.some(pattern => pattern.test(message))) return 'cooldown';
  if (error.httpStatus === 401 || error.httpStatus === 403 || error.status === 401 || error.status === 403) return 'manual';
  const strictManualPatterns = [
    /(?:^|[^a-z])otp(?:$|[^a-z])|two[- ]?factor|verification code/i,
    /Falscher (User|Username|Passwort)/i,
    /Incorrect (Login|Password)/i,
    /invalid (credentials|api[- ]?key|key|token)|wrong auth/i,
    /unauthori[sz]ed|not authorized|forbidden|(?:\b(?:http|status|code|fehler|error)\s*[:/-]?\s*|\()(?:401|403)\b|\b(?:401|403)\s+(?:unauthori[sz]ed|forbidden|wrong auth|invalid|denied)/i,
    /(account|user) (banned|suspended|disabled|gesperrt)/i,
    /Account deaktiviert|Upload für diesen Account deaktiviert/i,
    /API[- ]?Key (fehlt|prüfen)|missing API[- ]?key/i
  ];
  if (strictManualPatterns.some(pattern => pattern.test(message))) return 'manual';
  const sessionCooldownPatterns = [
    /session (expired|abgelaufen)|CSRF[- ]?Token nicht gefunden|not logged in/i,
    /Keine Session erhalten|Session konnte nicht verifiziert werden/i,
    /sess_id nicht gefunden|session id not found/i
  ];
  if (sessionCooldownPatterns.some(pattern => pattern.test(message))) return 'cooldown';
  if (/Login fehlgeschlagen/i.test(message)) return 'manual';
  const cooldownPatterns = [
    /quota/i
  ];
  if (error.accountError === true || cooldownPatterns.some(pattern => pattern.test(message))) return 'cooldown';
  return 'none';
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function createAccountCooldownController(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const onClearAccount = typeof options.onClearAccount === 'function' ? options.onClearAccount : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
  const active = new Map();
  const failures = new Map();
  const cooldownDurations = new Map();
  const cooldowns = [15, 30, 60, 120];
  const maxCooldownMs = Number.isFinite(options.maxCooldownMs) && options.maxCooldownMs > 0
    ? options.maxCooldownMs
    : cooldowns[cooldowns.length - 1] * 60_000;
  let timer = null;

  function keyOf(hoster, accountId) {
    return `${hoster}:${accountId}`;
  }

  function clampCooldownRecord(record, currentTime) {
    if (!record || record.mode !== 'cooldown' || !Number.isFinite(record.pausedUntil)) return;
    const durationCap = cooldownDurations.get(record.key);
    const maxRemaining = Number.isFinite(durationCap) && durationCap > 0
      ? Math.min(durationCap, maxCooldownMs)
      : maxCooldownMs;
    if (record.pausedUntil - currentTime > maxRemaining) {
      record.pausedUntil = currentTime + maxRemaining;
    }
  }

  function isExpiredCooldown(record, currentTime) {
    return record.mode === 'cooldown' && Number.isFinite(record.pausedUntil) && record.pausedUntil <= currentTime;
  }

  function records() {
    const currentTime = now();
    for (const record of active.values()) {
      clampCooldownRecord(record, currentTime);
    }
    return [...active.values()]
      .filter(record => !isExpiredCooldown(record, currentTime))
      .sort((left, right) => left.key.localeCompare(right.key))
      .map(record => ({ ...record }));
  }

  function publish(cause) {
    onChange(records(), cause);
  }

  function schedule() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    const currentTime = now();
    const deadlines = [];
    for (const record of active.values()) {
      clampCooldownRecord(record, currentTime);
      if (record.mode === 'cooldown' && Number.isFinite(record.pausedUntil)) {
        deadlines.push(record.pausedUntil);
      }
    }
    if (deadlines.length === 0) return;
    const delay = Math.min(Math.max(0, Math.min(...deadlines) - currentTime), MAX_TIMEOUT_MS);
    timer = setTimer(() => {
      timer = null;
      releaseExpired();
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function normalizeMode(mode) {
    if (mode === 'manual') return 'manual';
    if (mode === 'storage-exhausted') return 'storage-exhausted';
    return 'cooldown';
  }

  function markFailure({ hoster, accountId, mode }) {
    if (!hoster || !accountId || mode === 'none') return null;
    const normalizedMode = normalizeMode(mode);
    const key = keyOf(hoster, accountId);
    const currentTime = now();
    const current = active.get(key);
    if (current) clampCooldownRecord(current, currentTime);
    if (current?.mode === 'manual' && normalizedMode !== 'manual') return { ...current };
    if (current?.mode === 'storage-exhausted' && normalizedMode === 'cooldown') return { ...current };
    if (current?.mode === normalizedMode && (normalizedMode !== 'cooldown' || current.pausedUntil > currentTime)) {
      return { ...current };
    }
    const count = (failures.get(key) || 0) + 1;
    failures.set(key, count);
    const minutes = cooldowns[Math.min(count - 1, cooldowns.length - 1)];
    const durationMs = Math.min(minutes * 60_000, maxCooldownMs);
    const record = {
      key,
      hoster,
      accountId,
      mode: normalizedMode,
      failures: count,
      pausedUntil: normalizedMode === 'cooldown' ? currentTime + durationMs : null
    };
    active.set(key, record);
    if (normalizedMode === 'cooldown') cooldownDurations.set(key, durationMs);
    else cooldownDurations.delete(key);
    publish('failed');
    schedule();
    return { ...record };
  }

  function releaseExpired() {
    const currentTime = now();
    const released = [];
    for (const [key, record] of active) {
      clampCooldownRecord(record, currentTime);
      if (record.mode !== 'cooldown' || record.pausedUntil > currentTime) continue;
      active.delete(key);
      cooldownDurations.delete(key);
      released.push(key);
      onClearAccount(record.hoster, record.accountId);
    }
    if (released.length > 0) publish('expired');
    schedule();
    return released;
  }

  function reset(hoster, accountId, cause = 'reset') {
    const key = keyOf(hoster, accountId);
    const removed = active.delete(key);
    cooldownDurations.delete(key);
    const resetFailures = failures.delete(key);
    if (removed || resetFailures) onClearAccount(hoster, accountId);
    if (removed) {
      publish(cause);
      schedule();
    }
    return removed || resetFailures;
  }

  function markSuccess(hoster, accountId) {
    return reset(hoster, accountId, 'success');
  }

  async function reenableIfFreeSpace(hoster, accountId, checkFreeSpaceFn, cause = 'storage-recovered') {
    const key = keyOf(hoster, accountId);
    const current = active.get(key);
    if (!current || current.mode !== 'storage-exhausted') return false;
    if (typeof checkFreeSpaceFn !== 'function') return false;
    const hasSpace = await checkFreeSpaceFn(hoster, accountId);
    if (!hasSpace) return false;
    const latest = active.get(key);
    if (!latest || latest.mode !== 'storage-exhausted') return false;
    return reset(hoster, accountId, cause);
  }

  function isExcluded(hoster, accountId) {
    const currentTime = now();
    const record = active.get(keyOf(hoster, accountId));
    if (!record) return false;
    clampCooldownRecord(record, currentTime);
    if (isExpiredCooldown(record, currentTime)) {
      return false;
    }
    return true;
  }

  function getState(hoster, accountId) {
    const currentTime = now();
    const record = active.get(keyOf(hoster, accountId));
    if (!record) return null;
    clampCooldownRecord(record, currentTime);
    if (isExpiredCooldown(record, currentTime)) {
      return null;
    }
    return { ...record };
  }

  function clear() {
    const current = records();
    active.clear();
    failures.clear();
    cooldownDurations.clear();
    for (const record of current) onClearAccount(record.hoster, record.accountId);
    if (current.length > 0) publish('clear');
    schedule();
    return current.length;
  }

  function dispose() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  return Object.freeze({
    activeKeys: () => {
      const currentTime = now();
      for (const record of active.values()) {
        clampCooldownRecord(record, currentTime);
      }
      return [...active.values()]
        .filter(record => !isExpiredCooldown(record, currentTime))
        .map(record => record.key)
        .sort();
    },
    clear,
    dispose,
    getState,
    isExcluded,
    list: records,
    markFailure,
    markSuccess,
    reenableIfFreeSpace,
    releaseExpired,
    reset,
    resetAccountState: reset
  });
}

const STORAGE_RECHECK_INTERVAL_MS = 15 * 60_000;
const STORAGE_RECHECK_ROOM_BYTES = 50 * 1024 ** 3;
const STORAGE_RECHECK_ROOM_SHARE = 0.05;

function hasRoomAgain(storage, previousUsedBytes) {
  if (!storage) return false;
  const { usedBytes, totalBytes, freeBytes } = storage;
  if (Number.isFinite(freeBytes)) {
    const share = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes * STORAGE_RECHECK_ROOM_SHARE : Infinity;
    return freeBytes >= Math.min(STORAGE_RECHECK_ROOM_BYTES, share);
  }
  return Number.isFinite(usedBytes) && Number.isFinite(previousUsedBytes)
    && previousUsedBytes - usedBytes >= STORAGE_RECHECK_ROOM_BYTES;
}

function createStorageRecheck({ cooldowns, readStorage, onRecovered = () => {}, onError = () => {} }) {
  const highestUsedBytes = new Map();
  let running = null;

  async function checkFullAccounts() {
    const full = cooldowns.list().filter(record => record.mode === 'storage-exhausted');
    const fullKeys = new Set(full.map(record => record.key));
    for (const key of highestUsedBytes.keys()) {
      if (!fullKeys.has(key)) highestUsedBytes.delete(key);
    }
    for (const { key, hoster, accountId } of full) {
      try {
        const recovered = await cooldowns.reenableIfFreeSpace(hoster, accountId, async () => {
          const storage = await readStorage(hoster, accountId);
          const previousUsedBytes = highestUsedBytes.get(key);
          if (Number.isFinite(storage?.usedBytes)) {
            highestUsedBytes.set(key, Math.max(storage.usedBytes, previousUsedBytes ?? 0));
          }
          return hasRoomAgain(storage, previousUsedBytes);
        }, 'storage-rechecked');
        if (recovered) onRecovered(hoster, accountId);
      } catch (error) {
        onError(hoster, accountId, error);
      }
    }
  }

  return function recheck() {
    if (!running) running = checkFullAccounts().finally(() => { running = null; });
    return running;
  };
}

module.exports = {
  STORAGE_RECHECK_INTERVAL_MS,
  createStorageRecheck,
  classifyAccountFailure,
  isStorageExhaustedMessage,
  createAccountCooldownController,
  createAccountPicker,
  selectFallbackAccount,
  enabledAccountsFor
};
