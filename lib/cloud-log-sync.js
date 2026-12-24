const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { ClouddropLogApi, CloudLogError } = require('./clouddrop-log-api');
const { iterateUploadLogEntries } = require('./upload-log');

const MAX_DOCUMENT_BYTES = 4000000;
const TRANSIENT_FS_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [30, 60, 120, 200];
const LOCAL_FLUSH_DEBOUNCE_MS = 5000;
const DEFAULT_SYNC_DELAY_MS = 15000;
const BACKFILL_BATCH_BYTES = 512 * 1024;
const BACKFILL_BATCH_LINES = 500;
const SEALED_RETENTION_MS = 30 * 86400000;
const MIN_PRUNE_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const hash = value => createHash('sha256').update(value).digest('hex');
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const blocksRetry = code => ['INVALID_KEY', 'ACCESS_DENIED', 'UNRESTRICTED_KEY_REQUIRED',
  'LOCAL_STATE_INVALID'].includes(code);
const isDocumentConflict = code => ['REMOTE_CONTENT_CHANGED', 'REVISION_REQUIRED'].includes(code);

function addJitter(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  const spread = Math.round(ms * 0.15 * Math.random());
  return ms + spread;
}

async function renameWithRetry(src, dest) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (error) {
      if (!TRANSIENT_FS_ERRORS.has(error?.code) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]);
        timer.unref?.();
      });
    }
  }
}

function serializeDocument(doc, content) {
  return JSON.stringify({
    id: doc.id,
    accountId: doc.accountId,
    folderId: doc.folderId,
    source: doc.source,
    filename: doc.filename,
    content,
    contentHash: doc.contentHash,
    remoteId: doc.remoteId || null,
    syncedHash: doc.syncedHash || null,
    conflictCode: doc.conflictCode || null,
    lastSyncedAt: Number(doc.lastSyncedAt) || 0,
    createdAt: Number(doc.createdAt) || 0
  });
}

class CloudLogSync extends EventEmitter {
  constructor({ directory, loadSettings, saveSettings, apiFactory, now = Date.now, delayMs = DEFAULT_SYNC_DELAY_MS, localFlushDebounceMs = LOCAL_FLUSH_DEBOUNCE_MS }) {
    super();
    this.directory = directory;
    this.loadSettings = loadSettings;
    this.saveSettings = saveSettings;
    this.apiFactory = apiFactory || (key => new ClouddropLogApi(key));
    this.now = now;
    this.delayMs = delayMs;
    this.localFlushDebounceMs = Number.isFinite(localFlushDebounceMs) && localFlushDebounceMs >= 0
      ? localFlushDebounceMs
      : LOCAL_FLUSH_DEBOUNCE_MS;
    this.documents = new Map();
    this.dirty = new Set();
    this.localWrites = Promise.resolve();
    this.diskWrites = Promise.resolve();
    this.control = Promise.resolve();
    this._appendQueue = Promise.resolve();
    this._activeSource = null;
    this._configSeq = 0;
    this.ready = null;
    this.connection = null;
    this.timer = null;
    this.localFlushTimer = null;
    this.worker = null;
    this.controller = null;
    this.starting = false;
    this.configuring = false;
    this.startFailures = 0;
    this.phase = 'disabled';
    this.errorCode = '';
    this.failures = 0;
    this.closed = false;
    this.retryBlocked = false;
    this.documentTime = 0;
    this.backfillJob = null;
    this.backfillContext = null;
    this.backfillResult = null;
    this._tmpSeq = 0;
    this._syncWriteEpoch = 0;
  }

  async initialize() {
    if (!this.ready) {
      const pending = this._load().catch(error => {
        if (this.ready === pending) this.ready = null;
        throw error;
      });
      this.ready = pending;
    }
    await this.ready;
  }

  async _quarantineCorruptFile(filePath) {
    const quarantinedPath = `${filePath}.corrupt.${Date.now()}.${++this._tmpSeq}`;
    try {
      await renameWithRetry(filePath, quarantinedPath);
    } catch {}
  }

  _ensureContentHash(doc, contentOverride = null) {
    if (
      contentOverride === null
      && doc.hashedRevision === doc.contentRevision
      && typeof doc.contentHash === 'string'
      && doc.contentHash.length > 0
    ) {
      return doc.contentHash;
    }
    const text = contentOverride !== null ? contentOverride : (typeof doc.content === 'string' ? doc.content : '');
    const computed = hash(text);
    if (contentOverride === null) {
      doc.contentHash = computed;
      doc.hashedRevision = doc.contentRevision;
    }
    return computed;
  }

  _isDocPending(doc) {
    if (!doc || doc.conflictCode) return false;
    if (doc.hashedRevision !== doc.contentRevision || !doc.contentHash) return true;
    return doc.syncedHash !== doc.contentHash;
  }

  _evictSealedContent(activeSource = this._activeSource) {
    const probeSource = hash('connection-check');
    let latestActive = null;
    if (activeSource) {
      for (const doc of this.documents.values()) {
        if (doc.source !== activeSource || doc.source === probeSource) continue;
        if (!latestActive || (Number(doc.createdAt) || 0) >= (Number(latestActive.createdAt) || 0)) {
          latestActive = doc;
        }
      }
    }
    for (const doc of this.documents.values()) {
      if (doc.source === probeSource) continue;
      if (typeof doc.content !== 'string') continue;
      if (this.dirty.has(doc.id)) continue;
      if (this._isDocPending(doc)) continue;
      if (activeSource && doc.source === activeSource && doc === latestActive) continue;
      doc.contentBytes = Buffer.byteLength(doc.content, 'utf8');
      doc.content = null;
      doc.contentEvicted = true;
    }
  }

  async _readDocContent(doc) {
    if (typeof doc.content === 'string') return doc.content;
    const filePath = path.join(this.directory, doc.id + '.json');
    try {
      const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
      if (typeof parsed?.content === 'string') return parsed.content;
    } catch {}
    return '';
  }

  async _load() {
    await fs.mkdir(this.directory, { recursive: true });
    const probeSource = hash('connection-check');
    const nowMs = this.now();
    let quarantined = 0;
    for (const name of await fs.readdir(this.directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const filePath = path.join(this.directory, name);
      let raw;
      try {
        raw = await fs.readFile(filePath, 'utf8');
      } catch (error) {
        if (TRANSIENT_FS_ERRORS.has(error?.code)) throw error;
        if (error?.code === 'ENOENT') continue;
        await this._quarantineCorruptFile(filePath);
        quarantined++;
        continue;
      }
      let doc;
      try { doc = JSON.parse(raw); }
      catch {
        await this._quarantineCorruptFile(filePath);
        quarantined++;
        continue;
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)
        || doc.id + '.json' !== name || !validId(doc.accountId) || typeof doc.content !== 'string'
        || Buffer.byteLength(doc.content) > MAX_DOCUMENT_BYTES || !validId(doc.folderId)
        || !/^[a-f0-9]{64}$/.test(doc.source) || typeof doc.filename !== 'string') {
        await this._quarantineCorruptFile(filePath);
        quarantined++;
        continue;
      }
      doc.contentHash = hash(doc.content);
      doc.contentRevision = 0;
      doc.hashedRevision = 0;
      doc.contentBytes = Buffer.byteLength(doc.content, 'utf8');
      doc.conflictCode = typeof doc.conflictCode === 'string' && doc.conflictCode ? doc.conflictCode : null;
      const isSealedSynced = doc.source !== probeSource && doc.syncedHash === doc.contentHash;
      if (
        isSealedSynced
        && doc.remoteId
        && !doc.conflictCode
        && Number(doc.lastSyncedAt) >= MIN_PRUNE_TIMESTAMP_MS
        && Number(doc.createdAt) >= MIN_PRUNE_TIMESTAMP_MS
        && (nowMs - Number(doc.lastSyncedAt)) > SEALED_RETENTION_MS
      ) {
        await fs.unlink(filePath).catch(() => {});
        continue;
      }
      if (isSealedSynced) {
        doc.content = null;
        doc.contentEvicted = true;
      } else {
        doc.contentEvicted = false;
      }
      this.documents.set(doc.id, doc);
      this.documentTime = Math.max(this.documentTime, Number(doc.createdAt) || 0);
    }
    this._evictSealedContent();
    if (quarantined > 0 && !this.errorCode) {
      this.errorCode = 'LOCAL_STATE_RECOVERED';
    }
  }

  status() {
    const settings = this.loadSettings() || {};
    const accountId = this.connection?.accountId || settings.accountId;
    const probeSource = hash('connection-check');
    const docs = [...this.documents.values()].filter(doc => doc.accountId === accountId && doc.source !== probeSource);
    const pending = docs.filter(doc => this._isDocPending(doc));
    return {
      enabled: settings.enabled === true, hasApiKey: Boolean(settings.apiKey),
      phase: this.phase, errorCode: this.errorCode,
      ip: this.connection?.ip || settings.ip || '',
      pendingFiles: pending.length,
      lastSyncedAt: Math.max(0, ...docs.map(doc => Number(doc.lastSyncedAt) || 0)),
      fileCount: docs.length,
      backfillRunning: Boolean(this.backfillJob),
      backfillResult: this.backfillResult ? { ...this.backfillResult } : null
    };
  }

  notify() { this.emit('status', this.status()); }

  _clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  _clearLocalFlushTimer() {
    if (this.localFlushTimer) {
      clearTimeout(this.localFlushTimer);
      this.localFlushTimer = null;
    }
  }

  configure({ apiKey, enabled }) {
    const seq = ++this._configSeq;
    this._clearTimer();
    this.controller?.abort();
    const operation = this.control.then(() => this._configure(apiKey, enabled, seq));
    this.control = operation.catch(() => {});
    return operation;
  }

  async _configure(apiKey, enabled, seq = this._configSeq) {
    this.configuring = true;
    let shouldSchedule = false;
    let result;
    try {
      await this.initialize();
      if (this.closed) return this.status();
      this._clearTimer();
      this.controller?.abort();
      if (this.worker) await this.worker;
      await this.flushLocal();
      if (this.closed) return this.status();
      const previous = this.loadSettings() || {};
      const previousConnection = this.connection;
      const previousPhase = this.phase;
      const previousErrorCode = this.errorCode;
      const previousRetryBlocked = this.retryBlocked;
      if (!enabled) {
        this.retryBlocked = false;
        this.connection = null;
        if (this.closed || seq !== this._configSeq) return this.status();
        await this.saveSettings({ ...previous, enabled: false });
        this.phase = 'disabled';
        this.errorCode = '';
        this.startFailures = 0;
        this.notify();
        result = this.status();
      } else {
        const key = String(apiKey || previous.apiKey || '').trim();
        const isUnsavedDifferentKey = Boolean(
          previous.enabled
          && previous.apiKey
          && key
          && key !== previous.apiKey
          && previousConnection
        );
        if (!isUnsavedDifferentKey) {
          this.retryBlocked = false;
          this.connection = null;
        }
        this.phase = 'checking';
        this.errorCode = '';
        this.notify();
        const api = this.apiFactory(key);
        const controller = new AbortController();
        this.controller = controller;
        try {
          const identity = await api.identify(controller.signal);
          if (!validId(identity.accountId)) throw new CloudLogError('INVALID_RESPONSE');
          const folderId = await api.ensureFolder(identity.folderName, controller.signal);
          if (!validId(folderId)) throw new CloudLogError('INVALID_RESPONSE');
          const connection = { ...identity, folderId, api };
          const source = hash('connection-check');
          let probe = [...this.documents.values()].find(doc => doc.accountId === identity.accountId
            && doc.folderId === folderId && doc.source === source);
          if (!probe) {
            probe = this._newDocument(connection, source, 'fileuploader-connection', '');
            await this._saveDocument(probe);
            this.documents.set(probe.id, probe);
          }
          if (!probe.remoteId) {
            probe.remoteId = await api.createFile(folderId, probe.filename, probe.id, controller.signal);
            await this._saveDocument(probe);
          }
          try {
            await api.writeFile(probe.remoteId, '', controller.signal);
          } catch (probeError) {
            const probeCode = this._errorCode(probeError);
            if (probeCode === 'REMOTE_NOT_FOUND' || probeCode === 'REMOTE_CONTENT_CHANGED') {
              if (probeCode === 'REMOTE_CONTENT_CHANGED') {
                const freshProbe = this._newDocument(connection, source, 'fileuploader-connection', '');
                await this._saveDocument(freshProbe);
                this.documents.delete(probe.id);
                await fs.unlink(path.join(this.directory, probe.id + '.json')).catch(() => {});
                this.documents.set(freshProbe.id, freshProbe);
                probe = freshProbe;
                probe.remoteId = await api.createFile(folderId, probe.filename, probe.id, controller.signal);
              } else {
                probe.remoteId = null;
                probe.syncedHash = null;
                await this._saveDocument(probe);
                probe.remoteId = await api.createFile(folderId, probe.filename, `${probe.id}-r${this.now()}`, controller.signal);
              }
              await this._saveDocument(probe);
              await api.writeFile(probe.remoteId, '', controller.signal);
            } else {
              throw probeError;
            }
          }
          const verification = await api.readFile(probe.remoteId, controller.signal);
          if (verification.content !== '') throw new CloudLogError('VERIFICATION_FAILED');
          probe.syncedHash = hash('');
          probe.lastSyncedAt = this.now();
          await this._saveDocument(probe);
          if (this.closed || seq !== this._configSeq) return this.status();
          await this.saveSettings({ enabled: true, apiKey: key, accountId: identity.accountId, ip: identity.ip, folderId });
          this.connection = connection;
          this.retryBlocked = false;
          this.phase = 'ready';
          this.failures = 0;
          this.startFailures = 0;
          this.notify();
          shouldSchedule = !this.closed;
          result = this.status();
        } catch (error) {
          const code = this._errorCode(error);
          if (this.closed || seq !== this._configSeq) {
            throw new CloudLogError(code);
          }
          if (isUnsavedDifferentKey) {
            this.connection = previousConnection;
            this.phase = previousPhase === 'checking' ? 'ready' : previousPhase;
            this.errorCode = previousErrorCode;
            this.retryBlocked = previousRetryBlocked;
            this.notify();
            shouldSchedule = !this.closed && !this.retryBlocked;
            throw new CloudLogError(code);
          }
          this.connection = null;
          this.phase = 'error';
          this.errorCode = code;
          this.retryBlocked = blocksRetry(this.errorCode);
          this.notify();
          throw new CloudLogError(this.errorCode);
        } finally {
          if (this.controller === controller) this.controller = null;
        }
      }
    } finally {
      this.configuring = false;
    }
    if (shouldSchedule) this.schedule();
    return result;
  }

  async start() {
    if (this.closed || this.starting || this.configuring) return;
    this.starting = true;
    const seqBeforeStart = this._configSeq;
    let shouldSchedule = false;
    try {
      await this.initialize();
      if (this.closed) return;
      if (this.loadSettings()?.enabled) {
        await this.configure({ enabled: true });
        shouldSchedule = true;
      }
      this.startFailures = 0;
    } catch (error) {
      if (this.closed || this._configSeq > seqBeforeStart + 1 || !this.loadSettings()?.enabled) {
        return;
      }
      this.phase = 'error';
      this.errorCode = this._errorCode(error);
      this.retryBlocked = blocksRetry(this.errorCode);
      this.startFailures++;
      this.notify();
      if (!this.closed && !this.retryBlocked) {
        this._clearTimer();
        const baseDelay = Math.min(300000, 30000 * (2 ** Math.min(this.startFailures - 1, 4)));
        this.timer = setTimeout(() => { this.timer = null; void this.start(); }, addJitter(baseDelay));
        this.timer.unref?.();
      }
    } finally {
      this.starting = false;
    }
    if (shouldSchedule) this.schedule();
  }

  _newDocument(connection, source, stem, content) {
    const id = randomUUID();
    this.documentTime = Math.max(this.now(), this.documentTime + 1);
    return {
      id, accountId: connection.accountId, folderId: connection.folderId, source,
      filename: `${stem.replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 110)}-${id}.txt`,
      content, contentBytes: Buffer.byteLength(content, 'utf8'), contentEvicted: false,
      contentHash: hash(content), contentRevision: 0, hashedRevision: 0,
      remoteId: null, syncedHash: null, lastSyncedAt: 0, createdAt: this.documentTime
    };
  }

  _scheduleDebouncedLocalFlush() {
    if (this.closed || this.localFlushTimer) return;
    this.localFlushTimer = setTimeout(() => {
      this.localFlushTimer = null;
      void this.flushLocal().then(() => this.schedule()).catch(error => {
        this.phase = 'error';
        this.errorCode = this._errorCode(error);
        this.notify();
        this.schedule();
      });
    }, this.localFlushDebounceMs);
    this.localFlushTimer.unref?.();
  }

  async append(sourcePath, line, trackBackfill = true) {
    const runAppend = async () => {
      await this.initialize();
      const settings = this.loadSettings() || {};
      if (!settings.enabled || !settings.accountId || typeof line !== 'string' || !line) return false;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (lineBytes > MAX_DOCUMENT_BYTES) {
        this.errorCode = 'LINE_TOO_LARGE';
        this.phase = 'error';
        this.notify();
        return false;
      }
      const connection = this.connection || {
        accountId: settings.accountId, folderId: settings.folderId, ip: settings.ip
      };
      const probeSource = hash('connection-check');
      const known = [...this.documents.values()].filter(doc => doc.accountId === settings.accountId && doc.source !== probeSource);
      if (!connection.folderId) connection.folderId = [...this.documents.values()]
        .find(doc => doc.accountId === settings.accountId && doc.source === probeSource)?.folderId;
      if (!connection.folderId) return false;
      const source = hash(`${sourcePath}|${connection.ip}|${connection.folderId}`);
      this._activeSource = source;
      const backfill = this.backfillContext;
      if (trackBackfill && backfill?.folderId === connection.folderId && backfill.accountId === settings.accountId) {
        for (const entry of line.split(/\r?\n/).filter(Boolean)) {
          backfill.counts.set(entry, (backfill.counts.get(entry) || 0) + 1);
        }
      }
      let doc = known.filter(item => item.source === source && !item.conflictCode).sort((a, b) => b.createdAt - a.createdAt)[0];
      if (doc && typeof doc.content !== 'string') {
        doc.content = await this._readDocContent(doc);
        doc.contentEvicted = false;
        doc.contentBytes = Buffer.byteLength(doc.content, 'utf8');
      }
      if (!doc || (doc.contentBytes ?? Buffer.byteLength(doc.content, 'utf8')) + lineBytes > MAX_DOCUMENT_BYTES) {
        doc = this._newDocument(connection, source, path.basename(sourcePath, path.extname(sourcePath)), '');
        this.documents.set(doc.id, doc);
      }
      doc.content += line;
      doc.contentBytes = (doc.contentBytes ?? 0) + lineBytes;
      doc.contentRevision = (doc.contentRevision || 0) + 1;
      doc.contentHash = '';
      this.dirty.add(doc.id);
      return true;
    };
    const operation = this._appendQueue.then(runAppend, runAppend);
    this._appendQueue = operation.catch(() => {});
    const appended = await operation;
    if (!appended) return;
    if (trackBackfill) {
      this._scheduleDebouncedLocalFlush();
      this.schedule();
      return;
    }
    await this.flushLocal().then(() => this.schedule()).catch(error => {
      this.phase = 'error';
      this.errorCode = this._errorCode(error);
      this.notify();
      this.schedule();
      throw new CloudLogError('LOCAL_WRITE_FAILED');
    });
  }

  async _saveDocument(doc) {
    const contentText = typeof doc.content === 'string' ? doc.content : await this._readDocContent(doc);
    if (typeof doc.content === 'string') {
      this._ensureContentHash(doc);
    } else if (!doc.contentHash) {
      doc.contentHash = hash(contentText);
      doc.hashedRevision = doc.contentRevision;
    }
    const syncEpochAtStart = doc._syncWriteEpoch || 0;
    const destination = path.join(this.directory, doc.id + '.json');
    const temporary = `${destination}.${process.pid}.${Date.now()}.${++this._tmpSeq}.tmp`;
    const serialized = serializeDocument(doc, contentText);
    const operation = this.diskWrites.then(async () => {
      if ((doc._syncWriteEpoch || 0) > syncEpochAtStart) return;
      await fs.mkdir(this.directory, { recursive: true });
      try {
        await fs.writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
        if ((doc._syncWriteEpoch || 0) > syncEpochAtStart) {
          await fs.unlink(temporary).catch(() => {});
          return;
        }
        await renameWithRetry(temporary, destination);
      } catch (error) {
        await fs.unlink(temporary).catch(() => {});
        throw error;
      }
    });
    this.diskWrites = operation.catch(() => {});
    return operation;
  }

  backfill(sourcePath) {
    if (this.backfillJob) return this.backfillJob;
    const operation = this.control.then(() => this._backfill(sourcePath));
    this.backfillJob = operation.finally(() => {
      this.backfillJob = null;
      this.backfillContext = null;
      this.notify();
    });
    this.control = this.backfillJob.catch(() => {});
    this.notify();
    return this.backfillJob;
  }

  async _backfill(sourcePath) {
    await this.initialize();
    if (this.closed || !this.loadSettings()?.enabled || !this.connection || this.retryBlocked) {
      throw new CloudLogError('CONNECTION_REQUIRED');
    }
    const connection = this.connection;
    let file;
    const result = { added: 0, skipped: 0 };
    this.backfillResult = null;
    try {
      file = await fs.open(sourcePath, 'r');
      const stat = await file.stat();
      if (!stat.isFile()) throw new CloudLogError('LOG_READ_FAILED');
      if (stat.size > 256 * 1024 * 1024) throw new CloudLogError('LOG_TOO_LARGE');
      if (stat.size === 0) {
        this.backfillResult = result;
        return result;
      }
      const counts = new Map();
      for (const doc of this.documents.values()) {
        if (doc.accountId !== connection.accountId || doc.folderId !== connection.folderId) continue;
        const docContent = await this._readDocContent(doc);
        for (const line of docContent.split(/\r?\n/).filter(Boolean)) {
          counts.set(line, (counts.get(line) || 0) + 1);
          if (counts.size > 250000) throw new CloudLogError('LOG_TOO_LARGE');
        }
      }
      this.backfillContext = { folderId: connection.folderId, accountId: connection.accountId, counts };
      const seen = new Map();
      let pending = '';
      let pendingLines = 0;
      let pendingBytes = 0;
      let canceled = false;
      const savePending = async () => {
        if (!pending) return;
        const content = pending;
        pending = '';
        pendingLines = 0;
        pendingBytes = 0;
        await this.append(sourcePath, content, false);
      };
      try {
        for await (const entry of iterateUploadLogEntries(sourcePath, {
          fs: { createReadStream: () => file.createReadStream({ encoding: 'utf8', highWaterMark: 32768, end: stat.size - 1, autoClose: false }) },
          includeLine: true, requireCompleteLines: true
        })) {
          if (this.closed) {
            canceled = true;
            throw new CloudLogError('BACKFILL_CANCELED');
          }
          if (!entry.confirmed) continue;
          const count = (seen.get(entry.line) || 0) + 1;
          seen.set(entry.line, count);
          if (seen.size > 250000) throw new CloudLogError('LOG_TOO_LARGE');
          if (count <= (counts.get(entry.line) || 0)) {
            result.skipped++;
            continue;
          }
          counts.set(entry.line, (counts.get(entry.line) || 0) + 1);
          const chunkLine = entry.line + '\n';
          pending += chunkLine;
          pendingLines++;
          pendingBytes += Buffer.byteLength(chunkLine, 'utf8');
          result.added++;
          if (pendingLines >= BACKFILL_BATCH_LINES || pendingBytes >= BACKFILL_BATCH_BYTES) await savePending();
        }
      } finally {
        if (!canceled && !this.closed) {
          await savePending();
        }
      }
      this.backfillResult = result;
      this.schedule(0);
      return { ...result };
    } catch (error) {
      if (error instanceof CloudLogError) throw error;
      throw new CloudLogError(error?.code === 'ENOENT' ? 'LOG_NOT_FOUND' : 'LOG_READ_FAILED');
    } finally {
      if (file) await file.close();
    }
  }

  flushLocal(excludeIds = null) {
    if (!excludeIds) this._clearLocalFlushTimer();
    const operation = this.localWrites.then(async () => {
      for (const id of [...this.dirty]) {
        if (excludeIds && excludeIds.has(id)) continue;
        const doc = this.documents.get(id);
        if (!doc) {
          this.dirty.delete(id);
          continue;
        }
        const revBeforeSave = doc.contentRevision;
        await this._saveDocument(doc);
        if (doc.contentRevision === revBeforeSave) this.dirty.delete(id);
      }
      this._evictSealedContent();
    });
    this.localWrites = operation.catch(() => {});
    return operation;
  }

  flushLocalSync() {
    this._clearLocalFlushTimer();
    if (this.dirty.size === 0) return true;
    let allSaved = true;
    try {
      fsSync.mkdirSync(this.directory, { recursive: true });
    } catch {
      return false;
    }
    for (const id of [...this.dirty]) {
      const doc = this.documents.get(id);
      if (!doc || typeof doc.content !== 'string') {
        this.dirty.delete(id);
        continue;
      }
      this._ensureContentHash(doc);
      const destination = path.join(this.directory, doc.id + '.json');
      const temporary = `${destination}.${process.pid}.${Date.now()}.${++this._tmpSeq}.tmp`;
      try {
        const serialized = serializeDocument(doc, doc.content);
        const fd = fsSync.openSync(temporary, 'w', 0o600);
        try {
          fsSync.writeFileSync(fd, serialized, 'utf8');
          fsSync.fsyncSync(fd);
        } finally {
          fsSync.closeSync(fd);
        }
        fsSync.renameSync(temporary, destination);
        doc._syncWriteEpoch = ++this._syncWriteEpoch;
        this.dirty.delete(id);
      } catch {
        allSaved = false;
        try { fsSync.unlinkSync(temporary); } catch {}
      }
    }
    return allSaved;
  }

  schedule(delay = this.delayMs) {
    if (this.closed || this.retryBlocked || this.timer || this.worker || this.starting || this.configuring || !this.loadSettings()?.enabled) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed || this.retryBlocked || this.worker || this.starting || this.configuring) return;
      if (!this.connection) { void this.start(); return; }
      this.worker = this._sync();
    }, Math.max(0, Number(delay) || 0));
    this.timer.unref?.();
  }

  async _sync() {
    const connection = this.connection;
    if (!connection) {
      this.worker = null;
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    let retryAfterMs = 0;
    try {
      this._clearLocalFlushTimer();
      const pendingDocs = [...this.documents.values()].filter(
        doc => doc.accountId === connection.accountId && this._isDocPending(doc)
      );
      const deferredFlushIds = new Set(pendingDocs.map(doc => doc.id));
      await this.flushLocal(deferredFlushIds);
      this.phase = 'syncing';
      this.notify();
      let hadDocConflict = false;
      let lastDocError = null;
      for (const doc of pendingDocs) {
        if (doc.accountId !== connection.accountId || !this._isDocPending(doc)) continue;
        const revBeforeUpload = doc.contentRevision;
        const content = typeof doc.content === 'string' ? doc.content : await this._readDocContent(doc);
        const contentHash = typeof doc.content === 'string'
          ? this._ensureContentHash(doc)
          : this._ensureContentHash(doc, content);
        let remoteIdDirty = false;
        try {
          if (!doc.remoteId) {
            doc.remoteId = await connection.api.createFile(doc.folderId, doc.filename, doc.id, controller.signal);
            remoteIdDirty = true;
          }
          try {
            await connection.api.writeFile(doc.remoteId, content, controller.signal);
          } catch (writeError) {
            if (this._errorCode(writeError) !== 'REMOTE_NOT_FOUND') throw writeError;
            doc.remoteId = null;
            doc.syncedHash = null;
            doc.remoteId = await connection.api.createFile(doc.folderId, doc.filename, `${doc.id}-r${this.now()}`, controller.signal);
            remoteIdDirty = true;
            await connection.api.writeFile(doc.remoteId, content, controller.signal);
          }
          doc.syncedHash = contentHash;
          doc.lastSyncedAt = this.now();
          const revBeforeSave = doc.contentRevision;
          if (doc.contentRevision !== revBeforeUpload) this.dirty.add(doc.id);
          await this._saveDocument(doc);
          if (doc.contentRevision === revBeforeSave) this.dirty.delete(doc.id);
          this._evictSealedContent();
          this.notify();
        } catch (docError) {
          const docCode = this._errorCode(docError);
          if (isDocumentConflict(docCode)) {
            doc.conflictCode = docCode;
            const revBeforeSave = doc.contentRevision;
            await this._saveDocument(doc).catch(() => {});
            if (doc.contentRevision === revBeforeSave) this.dirty.delete(doc.id);
            this.errorCode = docCode;
            hadDocConflict = true;
            this.notify();
            continue;
          }
          if (remoteIdDirty || this.dirty.has(doc.id)) {
            this.dirty.add(doc.id);
          }
          if (docCode === 'REMOTE_NOT_FOUND') {
            lastDocError = docError;
            this.errorCode = docCode;
            this.notify();
            continue;
          }
          throw docError;
        }
      }
      if (this.dirty.size > 0) {
        await this.flushLocal().catch(() => {});
      }
      if (lastDocError) throw lastDocError;
      this.phase = hadDocConflict ? 'error' : 'ready';
      if (!hadDocConflict) this.errorCode = '';
      this.failures = 0;
    } catch (error) {
      if (this.dirty.size > 0) {
        await this.flushLocal().catch(() => {});
      }
      this.phase = 'error';
      this.errorCode = this._errorCode(error);
      this.failures++;
      this.retryBlocked = blocksRetry(this.errorCode);
      if (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0) {
        retryAfterMs = error.retryAfterMs;
      }
    } finally {
      if (this.controller === controller) this.controller = null;
      this.worker = null;
      this.notify();
      const pending = [...this.documents.values()].some(doc => doc.accountId === connection.accountId && this._isDocPending(doc));
      if (pending && !controller.signal.aborted && !this.retryBlocked && !this.closed) {
        const baseDelay = this.failures ? Math.min(300000, 5000 * (2 ** Math.min(this.failures - 1, 6))) : this.delayMs;
        const effectiveDelay = Math.max(baseDelay, retryAfterMs);
        this._clearTimer();
        this.timer = setTimeout(() => { this.timer = null; this.schedule(0); }, this.failures || retryAfterMs ? addJitter(effectiveDelay) : effectiveDelay);
        this.timer.unref?.();
      }
    }
  }

  _errorCode(error) {
    if (error instanceof CloudLogError) return error.code;
    if (String(error?.code || '').startsWith('SECRET_STORE_')) return 'KEY_STORAGE_UNAVAILABLE';
    if (['EACCES', 'EPERM', 'ENOSPC', 'EIO'].includes(error?.code)) return 'LOCAL_WRITE_FAILED';
    return 'CONNECTION_FAILED';
  }

  async close() {
    this.closed = true;
    this._clearTimer();
    this._clearLocalFlushTimer();
    this.controller?.abort();
    await this._appendQueue.catch(() => {});
    if (this.backfillJob) await this.backfillJob.catch(() => {});
    await this.control.catch(() => {});
    if (this.worker) await this.worker;
    await this.flushLocal().catch(() => {});
    await this.diskWrites;
  }

  reopen() {
    if (!this.closed) return;
    this.closed = false;
    if (this.loadSettings()?.enabled && !this.retryBlocked) {
      this.schedule();
    }
  }
}

module.exports = { CloudLogSync, MAX_DOCUMENT_BYTES, LOCAL_FLUSH_DEBOUNCE_MS, DEFAULT_SYNC_DELAY_MS };
