const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

const HOSTERS = Object.freeze({ 'doodstream.com': 'Doodstream', 'voe.sx': 'VOE', 'vidmoly.me': 'Vidmoly', 'byse.sx': 'Byse', 'clouddrop.cc': 'CloudDrop' });
const RANGES = new Set(['session', 'today', 'last24', 'week', 'month', 'all']);
const MINUTE = 60000;
const DAY = 86400000;
const MAX_SEEN_IDS = 5000;
const MAX_ACTIVITY_STEP_MS = 5 * MINUTE;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [30, 60, 120, 200, 350];
const MIN_VALID_HISTORY_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

const empty = () => ({ bytes: 0, trackedBytes: 0, completed: 0, failed: 0, activeMs: 0, providers: {} });
const count = value => Number.isFinite(value) && value >= 0 ? value : 0;
const dayKey = time => {
  const date = new Date(time);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
};

function add(target, delta, hoster) {
  for (const key of ['bytes', 'trackedBytes', 'completed', 'failed', 'activeMs']) target[key] = count(target[key]) + count(delta[key]);
  if (Object.hasOwn(HOSTERS, hoster)) {
    const provider = target.providers[hoster] ||= { bytes: 0, completed: 0, failed: 0 };
    for (const key of ['bytes', 'completed', 'failed']) provider[key] += count(delta[key]);
  }
}

function merge(target, source) {
  add(target, source);
  for (const [hoster, bucket] of Object.entries(source.providers || {})) {
    if (!Object.hasOwn(HOSTERS, hoster)) continue;
    const provider = target.providers[hoster] ||= { bytes: 0, completed: 0, failed: 0 };
    for (const key of ['bytes', 'completed', 'failed']) provider[key] += count(bucket[key]);
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validNumber(value) {
  return Number.isFinite(value) && value >= 0;
}

function validBucket(value) {
  if (!isRecord(value) || !isRecord(value.providers)) return false;
  if (!['bytes', 'completed', 'failed', 'activeMs'].every(key => validNumber(value[key]))) return false;
  if (value.trackedBytes !== undefined && !validNumber(value.trackedBytes)) return false;
  const totals = { bytes: 0, completed: 0, failed: 0 };
  for (const [hoster, bucket] of Object.entries(value.providers)) {
    if (!Object.hasOwn(HOSTERS, hoster) || !isRecord(bucket)) return false;
    for (const key of Object.keys(totals)) {
      if (!validNumber(bucket[key])) return false;
      totals[key] += bucket[key];
    }
  }
  return Object.keys(totals).every(key => totals[key] === value[key]);
}

function validState(value) {
  return value?.version === 1 && isRecord(value.days) && isRecord(value.minutes)
    && validNumber(value.startedAt) && validBucket(value.total)
    && Object.entries(value.days).every(([key, bucket]) => /^\d{4}-\d{2}-\d{2}$/.test(key) && validBucket(bucket))
    && Object.entries(value.minutes).every(([key, bucket]) => /^\d+$/.test(key) && validBucket(bucket));
}

function applyRecord(state, sessionBucket, hoster, delta, time, session, now) {
  if (session) add(sessionBucket, delta, hoster);
  add(state.total, delta, hoster);
  add(state.days[dayKey(time)] ||= empty(), delta, hoster);
  if (time >= now - 2 * DAY) add(state.minutes[Math.floor(time / MINUTE)] ||= empty(), delta, hoster);
}

async function renameWithRetry(src, dest, shouldCommit = null) {
  for (let attempt = 0; ; attempt++) {
    if (typeof shouldCommit === 'function' && !shouldCommit()) return false;
    try {
      await fs.rename(src, dest);
      return true;
    } catch (error) {
      if (!TRANSIENT_FS_CODES.has(error?.code) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]);
        timer.unref?.();
      });
    }
  }
}

async function writeAtomicFile(destPath, data, tmpPath, shouldCommit = null, options = {}) {
  if (typeof shouldCommit === 'function' && !shouldCommit()) return false;
  const shouldSync = options.sync !== false;
  const handle = await fs.open(tmpPath, 'w');
  try {
    await handle.writeFile(data, 'utf8');
    if (shouldSync) await handle.sync();
  } finally {
    await handle.close();
  }
  if (typeof shouldCommit === 'function' && !shouldCommit()) {
    await fs.unlink(tmpPath).catch(() => {});
    return false;
  }
  try {
    const renamed = await renameWithRetry(tmpPath, destPath, shouldCommit);
    if (!renamed) {
      await fs.unlink(tmpPath).catch(() => {});
      return false;
    }
    return true;
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function writeAtomicFileSync(destPath, data, tmpPath) {
  const fd = fsSync.openSync(tmpPath, 'w');
  try {
    fsSync.writeFileSync(fd, data, 'utf8');
    fsSync.fsyncSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
  try {
    fsSync.renameSync(tmpPath, destPath);
  } catch (error) {
    try { fsSync.unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

class UploadStatistics {
  constructor(filePath, { now = Date.now } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.session = empty();
    this.sessionStartedAt = now();
    this.seen = new Set();
    this.activeSince = null;
    this.writeChain = Promise.resolve();
    this.writeSeq = 0;
    this.revision = 0;
    this.savedRevision = -1;
    this._lastDurableRevision = -1;
    this.ready = false;
    this.error = '';
    this._lastSavedJson = null;
    this._lastPrunedMinute = 0;
    this._tmpSeq = 0;
  }

  _nextTmpPath(basePath) {
    this._tmpSeq = (this._tmpSeq + 1) % 1000000;
    return `${basePath}.${process.pid}.${Date.now()}.${this._tmpSeq}.tmp`;
  }

  _pruneMinutes(now = this.now()) {
    if (!this.state?.minutes) return;
    const cutoff = Math.floor((now - 2 * DAY) / MINUTE);
    for (const minute of Object.keys(this.state.minutes)) {
      if (Number(minute) < cutoff) delete this.state.minutes[minute];
    }
    this._lastPrunedMinute = Math.floor(now / MINUTE);
  }

  async _quarantineCorruptFiles() {
    const ts = Date.now();
    for (const candidate of [this.filePath, this.filePath + '.bak']) {
      try {
        await fs.access(candidate);
        await renameWithRetry(candidate, `${candidate}.corrupt.${ts}`);
      } catch {}
    }
  }

  _rebuildFromHistory(history) {
    const now = this.now();
    const minValidTime = now >= MIN_VALID_HISTORY_TIMESTAMP_MS ? MIN_VALID_HISTORY_TIMESTAMP_MS : 0;
    this.state = { version: 1, startedAt: now, historyImported: false, total: empty(), days: {}, minutes: {} };
    for (const batch of Array.isArray(history) ? history : []) {
      if (!isRecord(batch)) continue;
      const rawTs = batch.timestamp;
      const time = typeof rawTs === 'number'
        ? rawTs
        : (typeof rawTs === 'string' && rawTs.trim() ? Date.parse(rawTs) : NaN);
      if (!Number.isFinite(time) || time < minValidTime || time > now) continue;
      if (!Array.isArray(batch.files)) continue;
      for (const file of batch.files) {
        if (!isRecord(file) || !Array.isArray(file.results)) continue;
        const fileSize = count(Number(file.size));
        for (const result of file.results) {
          if (!isRecord(result) || !Object.hasOwn(HOSTERS, result.hoster) || !['done', 'error'].includes(result.status)) continue;
          this.record(result.hoster, { bytes: result.status === 'done' ? fileSize : 0, completed: Number(result.status === 'done'), failed: Number(result.status === 'error') }, time, false);
          this.state.historyImported = true;
          this.state.startedAt = Math.min(this.state.startedAt, time);
        }
      }
    }
  }

  async init(history = []) {
    let present = false;
    let recoveredFromBackup = false;
    let recoveredFromCorruption = false;
    let historyLoadFailed = false;
    const candidates = [
      { file: this.filePath, isBackup: false },
      { file: this.filePath + '.bak', isBackup: true }
    ];
    for (const { file, isBackup } of candidates) {
      try {
        const raw = await fs.readFile(file, 'utf8');
        const value = JSON.parse(raw);
        if (!validState(value)) throw new Error('Ungültiges Statistikformat');
        this.state = value;
        this._lastSavedJson = raw;
        if (isBackup) {
          recoveredFromBackup = true;
          this.savedRevision = -1;
          this._lastDurableRevision = -1;
        } else {
          this.savedRevision = 0;
          this._lastDurableRevision = 0;
        }
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') present = true;
      }
    }
    if (!this.state) {
      if (present) {
        await this._quarantineCorruptFiles();
        recoveredFromCorruption = true;
      }
      let resolvedHistory = [];
      try {
        resolvedHistory = typeof history === 'function'
          ? await history()
          : (history && typeof history.loadHistory === 'function' ? await history.loadHistory() : history);
      } catch {
        historyLoadFailed = true;
        resolvedHistory = [];
      }
      this._rebuildFromHistory(resolvedHistory);
      this.savedRevision = -1;
      this._lastDurableRevision = -1;
    }
    this.ready = true;
    try {
      await this.flush();
    } catch {}
    if (recoveredFromCorruption && historyLoadFailed) {
      this.error = 'Statistikdatei war beschädigt und der Verlauf konnte nicht gelesen werden';
    } else if (recoveredFromCorruption) {
      this.error = 'Statistikdatei war beschädigt und wurde aus dem Verlauf neu aufgebaut';
    } else if (historyLoadFailed) {
      this.error = 'Verlauf konnte für die Statistik nicht geladen werden';
    } else if (recoveredFromBackup && !this.error) {
      this.error = '';
    }
  }

  record(hoster, delta, time = this.now(), session = true) {
    const now = this.now();
    if (session) delta = { ...delta, trackedBytes: count(delta.bytes) };
    applyRecord(this.state, this.session, hoster, delta, time, session, now);
    this.resetRecords?.push({ hoster, delta, time, session });
    this.revision++;
    const currentMinute = Math.floor(now / MINUTE);
    if (currentMinute > this._lastPrunedMinute) {
      this._pruneMinutes(now);
    }
  }

  transfer(hoster, bytes) {
    if (!this.ready || !Object.hasOwn(HOSTERS, hoster) || !Number.isFinite(bytes) || bytes <= 0) return;
    this.record(hoster, { bytes });
  }

  outcome({ id, hoster, status }) {
    if (!this.ready || !id || !Object.hasOwn(HOSTERS, hoster) || !['done', 'error'].includes(status) || this.seen.has(id)) return;
    if (this.seen.size >= MAX_SEEN_IDS) {
      const oldest = this.seen.values().next().value;
      this.seen.delete(oldest);
    }
    this.seen.add(id);
    this.record(hoster, { completed: Number(status === 'done'), failed: Number(status === 'error') });
  }

  activity(active) {
    if (!this.ready) return;
    const now = this.now();
    if (this.activeSince !== null && now > this.activeSince) {
      const cappedEnd = Math.min(now, this.activeSince + MAX_ACTIVITY_STEP_MS);
      let start = this.activeSince;
      while (start < cappedEnd) {
        const end = Math.min(cappedEnd, (Math.floor(start / MINUTE) + 1) * MINUTE);
        this.record(null, { activeMs: end - start }, start);
        start = end;
      }
    }
    this.activeSince = active ? now : null;
  }

  finishBatch() {
    this.activity(false);
    this.seen.clear();
  }

  snapshot(range = 'session') {
    const normalizedRange = range || 'session';
    if (!RANGES.has(normalizedRange)) throw new Error('Ungültiger Statistikzeitraum');
    if (!this.ready) throw new Error('Statistik noch nicht verfügbar');
    this.activity(this.activeSince !== null);
    const total = empty();
    if (normalizedRange === 'session') merge(total, this.session);
    else if (normalizedRange === 'all') merge(total, this.state.total);
    else if (normalizedRange === 'last24') {
      const cutoff = Math.floor((this.now() - DAY) / MINUTE);
      for (const [minute, bucket] of Object.entries(this.state.minutes)) if (Number(minute) > cutoff && Number(minute) <= Math.floor(this.now() / MINUTE)) merge(total, bucket);
    } else {
      const date = new Date(this.now());
      date.setDate(date.getDate() - (normalizedRange === 'month' ? 29 : normalizedRange === 'week' ? 6 : 0));
      const start = dayKey(date.getTime());
      const end = dayKey(this.now());
      for (const [day, bucket] of Object.entries(this.state.days)) if (day >= start && day <= end) merge(total, bucket);
    }
    const outcomes = total.completed + total.failed;
    return { ...total, range: normalizedRange, startedAt: normalizedRange === 'session' ? this.sessionStartedAt : this.state.startedAt,
      historyImported: normalizedRange !== 'session' && this.state.historyImported,
      successRate: outcomes ? total.completed / outcomes * 100 : null,
      averageSpeedBps: total.activeMs > 0 ? total.trackedBytes * 1000 / total.activeMs : null,
      persistenceError: this.error,
      providers: Object.entries(HOSTERS).map(([id, label]) => ({ id, label, ...(total.providers[id] || { bytes: 0, completed: 0, failed: 0 }) })) };
  }

  reset(scope) {
    if (!['session', 'all', 'errors'].includes(scope)) return Promise.reject(new Error('Ungültiger Statistikreset'));
    if (!this.ready) return Promise.reject(new Error('Statistik noch nicht verfügbar'));
    const task = this.writeChain.catch(() => {}).then(async () => {
      this.activity(this.activeSince !== null);
      const resetAt = this.now();
      const nextState = scope === 'all'
        ? { version: 1, startedAt: resetAt, historyImported: false, total: empty(), days: {}, minutes: {} }
        : structuredClone(this.state);
      const nextSession = scope === 'session' || scope === 'all' ? empty() : structuredClone(this.session);
      if (scope === 'errors') {
        for (const bucket of [nextSession, nextState.total, ...Object.values(nextState.days), ...Object.values(nextState.minutes)]) {
          bucket.failed = 0;
          for (const provider of Object.values(bucket.providers)) provider.failed = 0;
        }
      }
      const revision = this.revision;
      this.resetRecords = [];
      try {
        await this.writePayload(JSON.stringify(nextState));
        for (const record of this.resetRecords) applyRecord(nextState, nextSession, record.hoster, record.delta, record.time, record.session, this.now());
        this.state = nextState;
        this.session = nextSession;
        if (scope === 'session' || scope === 'all') this.sessionStartedAt = resetAt;
        this.revision++;
        this.savedRevision = this.resetRecords.length ? revision : this.revision;
        this._lastDurableRevision = this.savedRevision;
        this.error = '';
      } finally { this.resetRecords = null; }
    });
    this.writeChain = task;
    return task.catch(error => { this.error = 'Statistik konnte nicht gespeichert werden'; throw error; });
  }

  async writePayload(data, shouldCommit = null, options = {}) {
    const isCurrent = () => typeof shouldCommit !== 'function' || shouldCommit();
    if (!isCurrent()) return false;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    if (!isCurrent()) return false;
    const skipBackup = options.skipBackup === true;
    const sync = options.sync !== false;
    if (!skipBackup) {
      let backupData = this._lastSavedJson;
      if (backupData === null) {
        try {
          const previous = await fs.readFile(this.filePath, 'utf8');
          if (validState(JSON.parse(previous))) backupData = previous;
        } catch {}
      }
      if (!isCurrent()) return false;
      if (typeof backupData === 'string' && backupData.length > 0) {
        try {
          await writeAtomicFile(this.filePath + '.bak', backupData, this._nextTmpPath(this.filePath + '.bak'), isCurrent, { sync });
        } catch {}
      }
    }
    if (!isCurrent()) return false;
    const committed = await writeAtomicFile(this.filePath, data, this._nextTmpPath(this.filePath), isCurrent, { sync });
    if (!committed || !isCurrent()) return false;
    this._lastSavedJson = data;
    return true;
  }

  flush(options = {}) {
    const durable = options.durable !== false;
    const task = this.writeChain.catch(() => {}).then(async () => {
      if (!this.ready) return;
      const alreadySaved = durable
        ? this._lastDurableRevision === this.revision
        : this.savedRevision === this.revision;
      if (alreadySaved) {
        if (this.error) this.error = '';
        return;
      }
      this._pruneMinutes();
      const seq = this.writeSeq;
      const revision = this.revision;
      const data = JSON.stringify(this.state);
      const wrote = await this.writePayload(
        data,
        () => this.writeSeq === seq,
        durable ? { skipBackup: false, sync: true } : { skipBackup: true, sync: false }
      );
      if (!wrote || this.writeSeq !== seq) return;
      this.savedRevision = Math.max(this.savedRevision, revision);
      if (durable) this._lastDurableRevision = Math.max(this._lastDurableRevision, revision);
      this.error = '';
    });
    this.writeChain = task;
    return task.catch(error => { this.error = 'Statistik konnte nicht gespeichert werden'; throw error; });
  }

  flushSync() {
    if (!this.ready || this._lastDurableRevision === this.revision) return true;
    try {
      this._pruneMinutes();
      this.writeSeq++;
      const revision = this.revision;
      const data = JSON.stringify(this.state);
      fsSync.mkdirSync(path.dirname(this.filePath), { recursive: true });
      if (typeof this._lastSavedJson === 'string' && this._lastSavedJson.length > 0) {
        try {
          writeAtomicFileSync(this.filePath + '.bak', this._lastSavedJson, this._nextTmpPath(this.filePath + '.bak'));
        } catch {}
      }
      writeAtomicFileSync(this.filePath, data, this._nextTmpPath(this.filePath));
      this._lastSavedJson = data;
      this.savedRevision = revision;
      this._lastDurableRevision = revision;
      this.error = '';
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = { UploadStatistics, HOSTERS };
