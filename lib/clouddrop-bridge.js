'use strict';

const { EventEmitter } = require('node:events');
const os = require('node:os');
const { redactMegaUrl } = require('./mega-metadata');

const DEFAULT_BASE_URL = 'https://clouddrop.cc';
const BRIDGE_TOKEN_PATTERN = /^cdmhu_[a-f0-9]{64}$/;
const ALLOWED_ACK_STATUSES = new Set(['completed', 'partial', 'failed']);
const DEFAULT_BACKOFF_DELAYS_MS = [2000, 5000, 15000, 30000];
const DEFAULT_ACK_RETRY_DELAYS_MS = [500, 1500];
const DEFAULT_HEARTBEAT_INTERVAL_MS = 40000;
const DEFAULT_POLL_TIMEOUT_SECONDS = 25;
const MAX_PROCESSED_JOB_IDS = 500;

const DEFAULT_CLOUDDROP_BRIDGE_SETTINGS = {
  enabled: false,
  baseUrl: DEFAULT_BASE_URL,
  token: '',
  clientName: '',
  autoStart: true,
  skipDuplicates: true,
  hosters: []
};

function validateCloudDropBridgeToken(token) {
  if (typeof token !== 'string') return false;
  return BRIDGE_TOKEN_PATTERN.test(token.trim());
}

function validateCloudDropBridgeBaseUrl(url) {
  if (url === undefined || url === null) return DEFAULT_BASE_URL;
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return null;
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:'
    && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1');
  if (!isHttps && !isLocalHttp) return null;
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

function normalizeHosterList(hosters) {
  if (!Array.isArray(hosters)) return [];
  const seen = new Set();
  const result = [];
  for (const item of hosters) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (!normalized || normalized === 'clouddrop.cc' || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function normalizeCloudDropBridgeSettings(incoming, existing) {
  const existingObj = existing && typeof existing === 'object' ? existing : {};
  const base = {
    ...DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
    ...existingObj,
    hosters: normalizeHosterList(existingObj.hosters)
  };
  const src = incoming && typeof incoming === 'object' ? incoming : {};

  let baseUrl = validateCloudDropBridgeBaseUrl(base.baseUrl) || DEFAULT_BASE_URL;
  if (src.baseUrl !== undefined) {
    const validated = validateCloudDropBridgeBaseUrl(src.baseUrl);
    if (validated) baseUrl = validated;
  }

  let token = typeof base.token === 'string' ? base.token.trim() : '';
  if (src.clearToken === true || src.clearCloudDropBridgeToken === true) {
    token = '';
  } else if (typeof src.token === 'string' && src.token.trim().length > 0) {
    token = src.token.trim();
  }

  const rawClientName = typeof src.clientName === 'string'
    ? src.clientName
    : (typeof base.clientName === 'string' ? base.clientName : '');

  return {
    enabled: src.enabled !== undefined ? src.enabled === true : base.enabled === true,
    baseUrl,
    token,
    clientName: rawClientName.trim().slice(0, 64),
    autoStart: src.autoStart !== undefined ? src.autoStart !== false : base.autoStart !== false,
    skipDuplicates: src.skipDuplicates !== undefined ? src.skipDuplicates !== false : base.skipDuplicates !== false,
    hosters: Array.isArray(src.hosters) ? normalizeHosterList(src.hosters) : base.hosters
  };
}

function redactBridgeSecrets(input) {
  if (input === null || input === undefined) return '';
  let text = input instanceof Error ? (input.message || String(input)) : String(input);
  if (!text) return '';
  text = redactMegaUrl(text);
  text = text.replace(
    /(\/folder\/[A-Za-z0-9_-]+)#([A-Za-z0-9_-]+)(\/file\/[A-Za-z0-9_-]+)/gi,
    '$1#<redacted>$3'
  );
  text = text.replace(
    /(\/(?:file|folder)\/[A-Za-z0-9_-]+)#([A-Za-z0-9_-]+)/gi,
    '$1#<redacted>'
  );
  text = text.replace(/Bearer\s+cdmhu_[A-Za-z0-9_-]+/gi, 'Bearer cdmhu_<redacted>');
  text = text.replace(/cdmhu_[A-Za-z0-9_-]{12,}/gi, 'cdmhu_<redacted>');
  text = text.replace(/Authorization:\s*Bearer\s+\S+/gi, 'Authorization: Bearer <redacted>');
  return text;
}

function toNonNegativeInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.floor(num);
}

function sanitizeAckDetails(details) {
  if (!Array.isArray(details)) return [];
  const clean = [];
  for (const entry of details) {
    if (!entry || typeof entry !== 'object') continue;
    const item = {
      filename: redactBridgeSecrets(String(entry.filename || '')),
      outcome: String(entry.outcome || '')
    };
    if (Array.isArray(entry.hosters)) {
      item.hosters = entry.hosters.map(h => String(h));
    }
    if (entry.reason) {
      item.reason = redactBridgeSecrets(String(entry.reason));
    }
    clean.push(item);
  }
  return clean;
}

function normalizeAckPayload(result) {
  const status = ALLOWED_ACK_STATUSES.has(result?.status) ? result.status : 'completed';
  const error = result?.error ? redactBridgeSecrets(String(result.error)) : null;
  return {
    status,
    resolvedCount: toNonNegativeInt(result?.resolvedCount),
    queuedCount: toNonNegativeInt(result?.queuedCount),
    duplicateCount: toNonNegativeInt(result?.duplicateCount),
    skippedCount: toNonNegativeInt(result?.skippedCount),
    started: Boolean(result?.started),
    error,
    details: sanitizeAckDetails(result?.details)
  };
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clampPollTimeout(seconds) {
  const parsed = Number(seconds);
  if (!Number.isFinite(parsed)) return DEFAULT_POLL_TIMEOUT_SECONDS;
  return Math.max(1, Math.min(25, Math.floor(parsed)));
}

class CloudDropBridgeClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this._getSettings = typeof options.getSettings === 'function' ? options.getSettings : () => ({});
    this._getRuntimeInfo = typeof options.getRuntimeInfo === 'function' ? options.getRuntimeInfo : () => ({});
    this._onJob = typeof options.onJob === 'function' ? options.onJob : null;
    this._logger = options.logger || null;
    this._fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    this._pollTimeoutSeconds = clampPollTimeout(options.pollTimeoutSeconds);
    this._heartbeatIntervalMs = Number.isFinite(options.heartbeatIntervalMs) && options.heartbeatIntervalMs > 0
      ? options.heartbeatIntervalMs
      : DEFAULT_HEARTBEAT_INTERVAL_MS;
    this._backoffDelaysMs = Array.isArray(options.backoffDelaysMs) && options.backoffDelaysMs.length > 0
      ? options.backoffDelaysMs
      : DEFAULT_BACKOFF_DELAYS_MS;
    this._ackRetryDelaysMs = Array.isArray(options.ackRetryDelaysMs)
      ? options.ackRetryDelaysMs
      : DEFAULT_ACK_RETRY_DELAYS_MS;
    this._jitterRatio = Number.isFinite(options.jitterRatio) && options.jitterRatio >= 0
      ? options.jitterRatio
      : 0.15;
    this._requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : 15000;

    this._generation = 0;
    this._running = false;
    this._abortController = null;
    this._loopPromise = null;
    this._activeToken = '';
    this._processedJobIds = new Set();
    this._processedJobEntries = new Map();

    const initial = this._readSettings();
    this._status = {
      state: 'disabled',
      enabled: initial.enabled,
      baseUrl: initial.baseUrl,
      clientName: initial.clientName,
      clientId: null,
      accountUsername: null,
      lastSeenAt: null,
      lastError: null,
      lastJobAt: null,
      lastJobSummary: null,
      hasToken: Boolean(initial.token)
    };
  }

  _log(level, message) {
    if (!this._logger) return;
    const safe = redactBridgeSecrets(message);
    try {
      if (typeof this._logger[level] === 'function') {
        this._logger[level](`[CloudDropBridge] ${safe}`);
      } else if (typeof this._logger === 'function') {
        this._logger(level, `[CloudDropBridge] ${safe}`);
      }
    } catch {}
  }

  _readSettings(overrideSettings) {
    let raw = {};
    try {
      raw = this._getSettings() || {};
    } catch {}
    const base = normalizeCloudDropBridgeSettings(raw, DEFAULT_CLOUDDROP_BRIDGE_SETTINGS);
    if (!overrideSettings || typeof overrideSettings !== 'object') {
      return base;
    }
    return normalizeCloudDropBridgeSettings(overrideSettings, base);
  }

  _readRuntimeInfo(settings) {
    let info = {};
    try {
      info = this._getRuntimeInfo() || {};
    } catch {}
    const availableHosters = normalizeHosterList(info.availableHosters);
    const infoDefaultHosters = normalizeHosterList(info.defaultHosters);
    const defaultHosters = settings.hosters.length > 0
      ? settings.hosters
      : (infoDefaultHosters.length > 0 ? infoDefaultHosters : availableHosters);
    const fallbackName = typeof info.clientName === 'string' && info.clientName.trim()
      ? info.clientName.trim().slice(0, 64)
      : os.hostname().trim().slice(0, 64);
    const clientName = settings.clientName || fallbackName || 'Multi-Hoster-Upload';
    const appVersion = typeof info.appVersion === 'string' ? info.appVersion.trim().slice(0, 32) : '';
    return { clientName, appVersion, availableHosters, defaultHosters };
  }

  getStatus() {
    return {
      ...this._status,
      lastJobSummary: this._status.lastJobSummary ? { ...this._status.lastJobSummary } : null
    };
  }

  _updateStatus(patch) {
    const prev = this._status;
    const next = {
      ...prev,
      ...patch
    };
    if (next.lastError) {
      next.lastError = redactBridgeSecrets(next.lastError);
    }
    const changed = prev.state !== next.state
      || prev.enabled !== next.enabled
      || prev.baseUrl !== next.baseUrl
      || prev.clientName !== next.clientName
      || prev.clientId !== next.clientId
      || prev.accountUsername !== next.accountUsername
      || prev.lastSeenAt !== next.lastSeenAt
      || prev.lastError !== next.lastError
      || prev.lastJobAt !== next.lastJobAt
      || prev.hasToken !== next.hasToken
      || JSON.stringify(prev.lastJobSummary) !== JSON.stringify(next.lastJobSummary);
    this._status = next;
    if (changed) {
      this.emit('status', this.getStatus());
    }
  }

  _computeBackoffMs(consecutiveErrors) {
    const idx = Math.min(Math.max(0, consecutiveErrors - 1), this._backoffDelaysMs.length - 1);
    const base = this._backoffDelaysMs[idx];
    const jitter = this._jitterRatio > 0 ? Math.round(base * this._jitterRatio * Math.random()) : 0;
    return base + jitter;
  }

  async _fetchJson(url, { method = 'GET', token, body, signal, timeoutMs }) {
    if (typeof this._fetchImpl !== 'function') {
      return { ok: false, status: 0, data: null, error: 'Keine HTTP-Client-Implementierung verfügbar' };
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        return { ok: false, status: 0, data: null, error: 'Abgebrochen', aborted: true };
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const effectiveTimeout = timeoutMs || this._requestTimeoutMs;
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'Multi-Hoster-Upload Bridge'
      };
      const init = {
        method,
        headers,
        signal: controller.signal,
        redirect: 'manual'
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await this._fetchImpl(url, init);
      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      if (!response.ok) {
        const message = (data && typeof data.error === 'string' && data.error)
          ? data.error
          : `HTTP ${response.status}`;
        return {
          ok: false,
          status: response.status,
          data,
          error: redactBridgeSecrets(message)
        };
      }
      return {
        ok: true,
        status: response.status,
        data,
        error: null
      };
    } catch (error) {
      const aborted = Boolean(signal?.aborted);
      const isTimeout = !aborted && error?.name === 'AbortError';
      const message = aborted
        ? 'Abgebrochen'
        : (isTimeout ? 'Zeitüberschreitung bei der Verbindung zu CloudDrop' : redactBridgeSecrets(error?.message || String(error)));
      return {
        ok: false,
        status: 0,
        data: null,
        error: message,
        aborted
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    }
  }

  async testConnection(overrideSettings) {
    const hasOverrideUrl = overrideSettings && typeof overrideSettings === 'object'
      && typeof overrideSettings.baseUrl === 'string' && overrideSettings.baseUrl.trim().length > 0;
    if (hasOverrideUrl && !validateCloudDropBridgeBaseUrl(overrideSettings.baseUrl)) {
      return {
        ok: false,
        statusCode: 0,
        client: null,
        serverTime: null,
        error: 'Ungültige CloudDrop-Server-URL'
      };
    }
    const settings = this._readSettings(overrideSettings);
    const validatedUrl = validateCloudDropBridgeBaseUrl(settings.baseUrl);
    if (!validatedUrl) {
      return {
        ok: false,
        statusCode: 0,
        client: null,
        serverTime: null,
        error: 'Ungültige CloudDrop-Server-URL'
      };
    }
    if (!validateCloudDropBridgeToken(settings.token)) {
      return {
        ok: false,
        statusCode: 0,
        client: null,
        serverTime: null,
        error: 'Ungültiges Bridge-Token-Format'
      };
    }
    const runtime = this._readRuntimeInfo(settings);
    const result = await this._fetchJson(`${validatedUrl}/api/cloud/mhu-bridge/heartbeat`, {
      method: 'POST',
      token: settings.token,
      body: {
        clientName: runtime.clientName,
        appVersion: runtime.appVersion,
        availableHosters: runtime.availableHosters,
        defaultHosters: runtime.defaultHosters
      },
      timeoutMs: this._requestTimeoutMs
    });
    if (!result.ok) {
      return {
        ok: false,
        statusCode: result.status,
        client: null,
        serverTime: null,
        error: redactBridgeSecrets(result.error || 'Verbindung fehlgeschlagen')
      };
    }
    const client = result.data?.client || null;
    const serverTime = result.data?.serverTime || null;
    return {
      ok: true,
      statusCode: result.status,
      client,
      serverTime,
      error: null
    };
  }

  start() {
    if (this._running) return;
    this._generation += 1;
    const generation = this._generation;
    const rawSettings = (() => {
      try { return this._getSettings() || {}; } catch { return {}; }
    })();
    const settings = this._readSettings();
    const runtime = this._readRuntimeInfo(settings);

    if (!settings.enabled) {
      this._updateStatus({
        state: 'disabled',
        enabled: false,
        baseUrl: settings.baseUrl,
        clientName: runtime.clientName,
        lastError: null,
        hasToken: Boolean(settings.token)
      });
      return;
    }

    if (typeof rawSettings.baseUrl === 'string' && rawSettings.baseUrl.trim() && !validateCloudDropBridgeBaseUrl(rawSettings.baseUrl)) {
      this._updateStatus({
        state: 'error',
        enabled: true,
        baseUrl: settings.baseUrl,
        clientName: runtime.clientName,
        lastError: 'Ungültige CloudDrop-Server-URL',
        hasToken: Boolean(settings.token)
      });
      return;
    }

    if (!settings.token) {
      this._updateStatus({
        state: 'disabled',
        enabled: true,
        baseUrl: settings.baseUrl,
        clientName: runtime.clientName,
        lastError: 'Kein Bridge-Token konfiguriert',
        hasToken: false
      });
      return;
    }

    if (!validateCloudDropBridgeToken(settings.token)) {
      this._updateStatus({
        state: 'error',
        enabled: true,
        baseUrl: settings.baseUrl,
        clientName: runtime.clientName,
        lastError: 'Ungültiges Bridge-Token-Format',
        hasToken: true
      });
      return;
    }

    this._running = true;
    this._activeToken = settings.token;
    const controller = new AbortController();
    this._abortController = controller;
    this._updateStatus({
      state: 'connecting',
      enabled: true,
      baseUrl: settings.baseUrl,
      clientName: runtime.clientName,
      lastError: null,
      hasToken: true
    });
    this._loopPromise = this._runLoop(generation, settings, controller.signal);
  }

  stop() {
    this._generation += 1;
    this._running = false;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    const loop = this._loopPromise;
    this._loopPromise = null;
    const settings = this._readSettings();
    const runtime = this._readRuntimeInfo(settings);
    this._updateStatus({
      state: 'disabled',
      enabled: settings.enabled,
      baseUrl: settings.baseUrl,
      clientName: runtime.clientName,
      hasToken: Boolean(settings.token)
    });
    return Promise.resolve(loop).catch(() => {});
  }

  reconfigure() {
    const previousBaseUrl = this._status.baseUrl;
    const previousHasToken = this._status.hasToken;
    const previousToken = this._activeToken;
    this._generation += 1;
    this._running = false;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this._loopPromise = null;
    const nextSettings = this._readSettings();
    const tokenChanged = nextSettings.token !== previousToken || Boolean(nextSettings.token) !== previousHasToken;
    if (!nextSettings.enabled || !nextSettings.token) {
      this._activeToken = '';
    }
    if (nextSettings.baseUrl !== previousBaseUrl || tokenChanged) {
      this._status = {
        ...this._status,
        clientId: null,
        accountUsername: null,
        lastSeenAt: null,
        lastError: null
      };
    }
    this.start();
  }

  _rememberProcessedJob(jobId, payload, acked) {
    if (!this._processedJobIds.has(jobId) && this._processedJobIds.size >= MAX_PROCESSED_JOB_IDS) {
      const oldest = this._processedJobIds.values().next().value;
      this._processedJobIds.delete(oldest);
      this._processedJobEntries.delete(oldest);
    }
    this._processedJobIds.add(jobId);
    this._processedJobEntries.set(jobId, { payload, acked: Boolean(acked) });
  }

  async _sendAckWithRetries(generation, settings, jobId, payload, signal) {
    const isStale = () => signal.aborted || generation !== this._generation || !this._running;
    const url = `${settings.baseUrl}/api/cloud/mhu-bridge/jobs/${encodeURIComponent(jobId)}/ack`;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (isStale()) return { ok: false, unauthorized: false };
      const response = await this._fetchJson(url, {
        method: 'POST',
        token: settings.token,
        body: payload,
        signal,
        timeoutMs: this._requestTimeoutMs
      });
      if (response.ok) {
        return { ok: true, unauthorized: false };
      }
      if (response.status === 401) {
        return { ok: false, unauthorized: true, error: response.error };
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        this._log('warn', `Ack für Job ${jobId} abgelehnt (HTTP ${response.status}): ${response.error}`);
        return { ok: false, unauthorized: false, error: response.error };
      }
      this._log('warn', `Ack-Versuch ${attempt}/${maxAttempts} für Job ${jobId} fehlgeschlagen: ${response.error}`);
      if (attempt < maxAttempts) {
        const delayIdx = Math.min(attempt - 1, Math.max(0, this._ackRetryDelaysMs.length - 1));
        const delayMs = this._ackRetryDelaysMs.length > 0 ? this._ackRetryDelaysMs[delayIdx] : 0;
        await sleepAbortable(delayMs, signal);
      }
    }
    return { ok: false, unauthorized: false };
  }

  async _handleJob(generation, settings, job, signal) {
    const isStale = () => signal.aborted || generation !== this._generation || !this._running;
    if (!job || typeof job !== 'object') return { unauthorized: false };
    const jobId = typeof job.jobId === 'string' ? job.jobId.trim() : '';
    if (!jobId) return { unauthorized: false };

    if (this._processedJobIds.has(jobId)) {
      const existing = this._processedJobEntries.get(jobId);
      if (existing && !existing.acked) {
        const retryAck = await this._sendAckWithRetries(generation, settings, jobId, existing.payload, signal);
        if (retryAck.ok) {
          this._rememberProcessedJob(jobId, existing.payload, true);
        }
        return { unauthorized: retryAck.unauthorized, error: retryAck.error };
      }
      return { unauthorized: false };
    }

    let ackPayload;
    try {
      if (!this._onJob) {
        throw new Error('Kein Job-Handler konfiguriert');
      }
      const outcome = await this._onJob(job);
      ackPayload = normalizeAckPayload(outcome);
    } catch (error) {
      const safeError = redactBridgeSecrets(error?.message || String(error || 'Job-Verarbeitung fehlgeschlagen'));
      this._log('error', `Job ${jobId} fehlgeschlagen: ${safeError}`);
      ackPayload = {
        status: 'failed',
        resolvedCount: 0,
        queuedCount: 0,
        duplicateCount: 0,
        skippedCount: Array.isArray(job.files) ? job.files.length : 0,
        started: false,
        error: safeError,
        details: []
      };
    }

    this._rememberProcessedJob(jobId, ackPayload, false);

    if (!isStale()) {
      this._updateStatus({
        lastJobAt: new Date().toISOString(),
        lastJobSummary: {
          jobId,
          sourceLabel: redactBridgeSecrets(String(job.sourceLabel || '')),
          status: ackPayload.status,
          resolvedCount: ackPayload.resolvedCount,
          queuedCount: ackPayload.queuedCount,
          duplicateCount: ackPayload.duplicateCount,
          skippedCount: ackPayload.skippedCount,
          started: ackPayload.started,
          error: ackPayload.error
        }
      });
    }

    const ackResult = await this._sendAckWithRetries(generation, settings, jobId, ackPayload, signal);
    if (ackResult.ok) {
      this._rememberProcessedJob(jobId, ackPayload, true);
    }
    return { unauthorized: ackResult.unauthorized, error: ackResult.error };
  }

  async _runLoop(generation, settings, signal) {
    const isStale = () => signal.aborted || generation !== this._generation || !this._running;
    let consecutiveErrors = 0;
    let lastHeartbeatAtMs = 0;

    while (!isStale()) {
      const now = Date.now();
      if (lastHeartbeatAtMs === 0 || now - lastHeartbeatAtMs >= this._heartbeatIntervalMs) {
        const runtime = this._readRuntimeInfo(settings);
        const hb = await this._fetchJson(`${settings.baseUrl}/api/cloud/mhu-bridge/heartbeat`, {
          method: 'POST',
          token: settings.token,
          body: {
            clientName: runtime.clientName,
            appVersion: runtime.appVersion,
            availableHosters: runtime.availableHosters,
            defaultHosters: runtime.defaultHosters
          },
          signal,
          timeoutMs: this._requestTimeoutMs
        });
        if (isStale()) break;
        if (hb.status === 401) {
          this._running = false;
          this._abortController = null;
          this._log('warn', `Bridge-Token abgelehnt: ${hb.error}`);
          this._updateStatus({
            state: 'unauthorized',
            lastError: hb.error || 'Ungültiger oder widerrufener Bridge-Token'
          });
          break;
        }
        if (!hb.ok) {
          consecutiveErrors += 1;
          this._log('warn', `Heartbeat fehlgeschlagen: ${hb.error}`);
          this._updateStatus({
            state: 'error',
            lastError: hb.error || 'Verbindung zu CloudDrop fehlgeschlagen'
          });
          await sleepAbortable(this._computeBackoffMs(consecutiveErrors), signal);
          continue;
        }
        consecutiveErrors = 0;
        lastHeartbeatAtMs = Date.now();
        this._updateStatus({
          state: 'connected',
          clientName: hb.data?.client?.name || runtime.clientName,
          clientId: hb.data?.client?.id || this._status.clientId,
          accountUsername: hb.data?.client?.accountUsername || this._status.accountUsername,
          lastSeenAt: hb.data?.client?.lastSeenAt || hb.data?.serverTime || new Date().toISOString(),
          lastError: null
        });
      }

      if (isStale()) break;

      const pollUrl = `${settings.baseUrl}/api/cloud/mhu-bridge/poll?timeout=${this._pollTimeoutSeconds}`;
      const poll = await this._fetchJson(pollUrl, {
        method: 'GET',
        token: settings.token,
        signal,
        timeoutMs: (this._pollTimeoutSeconds + 15) * 1000
      });
      if (isStale()) break;

      if (poll.status === 401) {
        this._running = false;
        this._abortController = null;
        this._log('warn', `Bridge-Token beim Polling abgelehnt: ${poll.error}`);
        this._updateStatus({
          state: 'unauthorized',
          lastError: poll.error || 'Ungültiger oder widerrufener Bridge-Token'
        });
        break;
      }

      if (!poll.ok) {
        consecutiveErrors += 1;
        lastHeartbeatAtMs = 0;
        this._log('warn', `Polling fehlgeschlagen: ${poll.error}`);
        this._updateStatus({
          state: 'error',
          lastError: poll.error || 'Polling bei CloudDrop fehlgeschlagen'
        });
        await sleepAbortable(this._computeBackoffMs(consecutiveErrors), signal);
        continue;
      }

      consecutiveErrors = 0;
      this._updateStatus({
        state: 'connected',
        lastSeenAt: poll.data?.serverTime || new Date().toISOString(),
        lastError: null
      });

      const jobs = Array.isArray(poll.data?.jobs) ? poll.data.jobs : [];
      let unauthorizedDuringAck = false;
      for (const job of jobs) {
        if (isStale()) break;
        const handled = await this._handleJob(generation, settings, job, signal);
        if (handled.unauthorized && !isStale()) {
          this._running = false;
          this._abortController = null;
          this._updateStatus({
            state: 'unauthorized',
            lastError: handled.error || 'Ungültiger oder widerrufener Bridge-Token'
          });
          unauthorizedDuringAck = true;
          break;
        }
      }
      if (unauthorizedDuringAck) break;
    }
  }
}

module.exports = {
  CloudDropBridgeClient,
  DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
  normalizeCloudDropBridgeSettings,
  validateCloudDropBridgeToken,
  validateCloudDropBridgeBaseUrl,
  redactBridgeSecrets
};
