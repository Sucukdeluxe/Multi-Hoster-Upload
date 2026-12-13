'use strict';

const { EventEmitter } = require('node:events');
const os = require('node:os');
const { redactMegaUrl } = require('./mega-metadata');

const DEFAULT_BASE_URL = 'https://clouddrop.cc';
const BRIDGE_TOKEN_PATTERN = /^cdmhu_[a-f0-9]{64}$/;
const ALLOWED_ACK_STATUSES = new Set(['completed', 'partial', 'failed']);
const DEFAULT_BACKOFF_DELAYS_MS = [2000, 5000, 15000, 30000];
const DEFAULT_ACK_RETRY_DELAYS_MS = [500, 1500, 3000, 5000];
const DEFAULT_HEARTBEAT_INTERVAL_MS = 35000;
const DEFAULT_POLL_TIMEOUT_SECONDS = 25;
const MAX_PROCESSED_JOB_IDS = 500;
const MAX_ACK_DETAILS = 500;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_RETRY_AFTER_MS = 60000;

const DEFAULT_CLOUDDROP_BRIDGE_SETTINGS = {
  enabled: false,
  baseUrl: DEFAULT_BASE_URL,
  token: '',
  clientName: '',
  autoStart: true,
  skipDuplicates: false,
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
    skipDuplicates: src.skipDuplicates !== undefined ? src.skipDuplicates === true : base.skipDuplicates === true,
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
  text = text.replace(/\bcd_[a-f0-9]{32}\b/gi, 'cd_<redacted>');
  text = text.replace(/("authorization"\s*:\s*"(?:Bearer|Basic)\s+)[^"]+(")/gi, '$1<redacted>$2');
  text = text.replace(/Authorization:\s*(?:Bearer|Basic)\s+\S+/gi, 'Authorization: Bearer <redacted>');
  text = text.replace(/\b(Bearer|Basic)\s+(?!cdmhu_<redacted>|<redacted>)\S+/gi, '$1 <redacted>');
  return text;
}

function parseRetryAfterHeader(headers) {
  if (!headers || typeof headers.get !== 'function') return 0;
  const raw = headers.get('retry-after');
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(delta)) : 0;
  }
  return 0;
}

async function readBoundedResponseText(response, maxBytes) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { overflow: true, text: '' };
        }
        chunks.push(buf);
      }
      return { overflow: false, text: Buffer.concat(chunks).toString('utf8') };
    } finally {
      reader.releaseLock?.();
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { overflow: true, text: '' };
  }
  return { overflow: false, text };
}

function toNonNegativeInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.floor(num);
}

function sanitizeAckDetails(details) {
  if (!Array.isArray(details)) return [];
  const clean = [];
  const limit = details.length > MAX_ACK_DETAILS ? MAX_ACK_DETAILS - 1 : details.length;
  for (let i = 0; i < limit; i += 1) {
    const entry = details[i];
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
  if (details.length > MAX_ACK_DETAILS) {
    clean.push({
      filename: '...',
      outcome: 'truncated',
      reason: `${details.length - limit} weitere Einträge gekürzt`
    });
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

function serializeHosters(availableHosters, defaultHosters) {
  return JSON.stringify({
    availableHosters: Array.isArray(availableHosters) ? availableHosters : [],
    defaultHosters: Array.isArray(defaultHosters) ? defaultHosters : []
  });
}

function getOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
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
    this._stopEpoch = 0;
    this._connectionEpoch = 0;
    this._running = false;
    this._abortController = null;
    this._heartbeatController = null;
    this._loopPromise = null;
    this._activeToken = '';
    this._activeSettings = null;
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._heartbeatTimer = null;
    this._heartbeatInFlightGen = null;
    this._pendingForceHeartbeat = false;
    this._inFlightJobIds = new Set();
    this._inFlightAckJobIds = new Set();
    this._activeAckControllers = new Set();
    this._activeAckPromises = new Set();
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
      try {
        this.emit('status', this.getStatus());
      } catch (error) {
        this._log('error', `Status-Listener Fehler: ${error?.message || String(error)}`);
      }
    }
  }

  _applyJitter(baseMs) {
    if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
    const jitter = this._jitterRatio > 0 ? Math.round(baseMs * this._jitterRatio * Math.random()) : 0;
    return baseMs + jitter;
  }

  _computeBackoffMs(consecutiveErrors, retryAfterMs = 0) {
    const idx = Math.min(Math.max(0, consecutiveErrors - 1), this._backoffDelaysMs.length - 1);
    const base = this._backoffDelaysMs[idx];
    const effective = Math.max(base, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
    return this._applyJitter(effective);
  }

  async _fetchJson(url, { method = 'GET', token, body, signal, timeoutMs }) {
    if (typeof this._fetchImpl !== 'function') {
      return { ok: false, status: 0, data: null, error: 'Keine HTTP-Client-Implementierung verfügbar', retryAfterMs: 0 };
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        return { ok: false, status: 0, data: null, error: 'Abgebrochen', aborted: true, retryAfterMs: 0 };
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
      const retryAfterMs = (response.status === 429 || response.status === 503)
        ? parseRetryAfterHeader(response.headers)
        : 0;
      const bodyResult = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
      if (bodyResult.overflow) {
        return {
          ok: false,
          status: response.status,
          data: null,
          error: 'Antwort von CloudDrop überschreitet das Größenlimit',
          retryAfterMs
        };
      }
      const text = bodyResult.text;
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
          error: redactBridgeSecrets(message),
          retryAfterMs
        };
      }
      if (response.status !== 204 && (!data || typeof data !== 'object' || Array.isArray(data))) {
        return {
          ok: false,
          status: response.status,
          data: null,
          error: 'Ungültige JSON-Antwort von CloudDrop',
          retryAfterMs
        };
      }
      return {
        ok: true,
        status: response.status,
        data,
        error: null,
        retryAfterMs: 0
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
        aborted,
        retryAfterMs: 0
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    }
  }

  async testConnection(overrideSettings) {
    const hasOverrideObj = overrideSettings && typeof overrideSettings === 'object';
    const hasOverrideUrl = hasOverrideObj
      && typeof overrideSettings.baseUrl === 'string' && overrideSettings.baseUrl.trim().length > 0;
    let validatedOverrideUrl = null;
    if (hasOverrideUrl) {
      validatedOverrideUrl = validateCloudDropBridgeBaseUrl(overrideSettings.baseUrl);
      if (!validatedOverrideUrl) {
        return {
          ok: false,
          statusCode: 0,
          client: null,
          serverTime: null,
          error: 'Ungültige CloudDrop-Server-URL'
        };
      }
    }
    const baseSettings = this._readSettings();
    let effectiveOverride = overrideSettings;
    if (hasOverrideObj && validatedOverrideUrl) {
      const hasExplicitToken = typeof overrideSettings.token === 'string' && overrideSettings.token.trim().length > 0;
      if (!hasExplicitToken && getOrigin(validatedOverrideUrl) !== getOrigin(baseSettings.baseUrl)) {
        effectiveOverride = { ...overrideSettings, clearToken: true };
      }
    }
    const settings = this._readSettings(effectiveOverride);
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

  _hasInvalidRawBaseUrl(rawSettings) {
    const candidate = typeof rawSettings?.rawBaseUrl === 'string'
      ? rawSettings.rawBaseUrl
      : rawSettings?.baseUrl;
    return typeof candidate === 'string' && candidate.trim().length > 0 && !validateCloudDropBridgeBaseUrl(candidate);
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

    if (this._hasInvalidRawBaseUrl(rawSettings)) {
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
    this._activeSettings = { ...settings };
    this._effectiveSettingsSnapshot = {
      enabled: settings.enabled,
      baseUrl: settings.baseUrl,
      token: settings.token,
      clientName: settings.clientName,
      runtimeClientName: runtime.clientName
    };
    this._runtimeHostersSnapshot = serializeHosters(runtime.availableHosters, runtime.defaultHosters);
    this._pendingForceHeartbeat = false;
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
    const loop = this._runLoop(generation, settings, controller.signal, this._stopEpoch);
    loop.catch(() => {});
    this._loopPromise = loop;
  }

  _stopHeartbeatTimer() {
    if (this._heartbeatTimer) {
      clearTimeout(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _abortHeartbeatController() {
    if (this._heartbeatController) {
      this._heartbeatController.abort();
      this._heartbeatController = null;
    }
  }

  _scheduleNextHeartbeat(generation, settings, signal, connectionEpoch) {
    this._stopHeartbeatTimer();
    if (signal.aborted || generation !== this._generation || !this._running || connectionEpoch !== this._connectionEpoch) return;
    const timer = setTimeout(() => {
      this._heartbeatTimer = null;
      if (signal.aborted || generation !== this._generation || !this._running || connectionEpoch !== this._connectionEpoch) return;
      void this._sendBackgroundHeartbeat(generation, this._activeSettings || settings, signal, { connectionEpoch })
        .finally(() => {
          this._scheduleNextHeartbeat(generation, this._activeSettings || settings, signal, connectionEpoch);
        });
    }, this._heartbeatIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._heartbeatTimer = timer;
  }

  _startHeartbeatTimer(generation, settings, signal, connectionEpoch) {
    this._stopHeartbeatTimer();
    this._abortHeartbeatController();
    if (signal.aborted || generation !== this._generation || !this._running || connectionEpoch !== this._connectionEpoch) return;
    this._heartbeatController = new AbortController();
    this._scheduleNextHeartbeat(generation, settings, signal, connectionEpoch);
  }

  _handleUnauthorized(generation, errorMessage, context) {
    if (generation !== this._generation) return;
    this._stopEpoch += 1;
    this._connectionEpoch += 1;
    this._running = false;
    this._stopHeartbeatTimer();
    this._abortHeartbeatController();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    for (const ackController of this._activeAckControllers) {
      ackController.abort();
    }
    this._activeAckControllers.clear();
    this._loopPromise = null;
    const detail = errorMessage || 'Ungültiger oder widerrufener Bridge-Token';
    this._log('warn', `Bridge-Token abgelehnt (${context}): ${detail}`);
    this._updateStatus({
      state: 'unauthorized',
      lastError: detail
    });
  }

  async _sendBackgroundHeartbeat(generation, settings, signal, options = {}) {
    const connectionEpoch = options.connectionEpoch !== undefined ? options.connectionEpoch : this._connectionEpoch;
    if (signal.aborted || generation !== this._generation || !this._running || connectionEpoch !== this._connectionEpoch) return;
    if (this._heartbeatInFlightGen === generation) {
      if (options.force) {
        this._pendingForceHeartbeat = true;
      }
      return;
    }
    this._heartbeatInFlightGen = generation;
    const sessionController = this._heartbeatController;
    const effectiveSignal = sessionController && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, sessionController.signal])
      : (sessionController ? sessionController.signal : signal);
    try {
      const latestSettings = this._readSettings();
      const effectiveSettings = {
        ...settings,
        hosters: latestSettings.hosters
      };
      const runtime = this._readRuntimeInfo(effectiveSettings);
      const hb = await this._fetchJson(`${effectiveSettings.baseUrl}/api/cloud/mhu-bridge/heartbeat`, {
        method: 'POST',
        token: effectiveSettings.token,
        body: {
          clientName: runtime.clientName,
          appVersion: runtime.appVersion,
          availableHosters: runtime.availableHosters,
          defaultHosters: runtime.defaultHosters
        },
        signal: effectiveSignal,
        timeoutMs: this._requestTimeoutMs
      });
      if (signal.aborted || effectiveSignal.aborted || generation !== this._generation || !this._running || connectionEpoch !== this._connectionEpoch) return;
      if (hb.status === 401 || hb.status === 403) {
        const fallback = hb.status === 403
          ? 'Zugriff auf CloudDrop Bridge verweigert (HTTP 403)'
          : 'Ungültiger oder widerrufener Bridge-Token';
        this._handleUnauthorized(generation, hb.error || fallback, 'Heartbeat');
        return;
      }
      if (!hb.ok) {
        if (!hb.aborted) {
          this._log('warn', `Periodischer Heartbeat fehlgeschlagen: ${hb.error}`);
        }
        return;
      }
      this._runtimeHostersSnapshot = serializeHosters(runtime.availableHosters, runtime.defaultHosters);
      const wasConnected = this._status.state === 'connected';
      const resolvedClientName = hb.data?.client?.name || runtime.clientName;
      const resolvedAccount = hb.data?.client?.accountUsername || this._status.accountUsername;
      this._updateStatus({
        state: 'connected',
        clientName: resolvedClientName,
        clientId: hb.data?.client?.id || this._status.clientId,
        accountUsername: resolvedAccount,
        lastSeenAt: hb.data?.client?.lastSeenAt || hb.data?.serverTime || new Date().toISOString(),
        lastError: null
      });
      if (!wasConnected) {
        this._log('info', `Verbunden mit CloudDrop (${effectiveSettings.baseUrl}) als ${resolvedClientName}`);
      }
    } finally {
      if (this._heartbeatInFlightGen === generation) {
        this._heartbeatInFlightGen = null;
      }
      if (this._pendingForceHeartbeat) {
        this._pendingForceHeartbeat = false;
        if (!signal.aborted && generation === this._generation && this._running && connectionEpoch === this._connectionEpoch) {
          void this._sendBackgroundHeartbeat(generation, this._activeSettings || settings, signal, { connectionEpoch });
        }
      }
    }
  }

  stop() {
    const wasRunning = this._running;
    this._generation += 1;
    this._stopEpoch += 1;
    this._connectionEpoch += 1;
    this._running = false;
    this._stopHeartbeatTimer();
    this._abortHeartbeatController();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    for (const ackController of this._activeAckControllers) {
      ackController.abort();
    }
    this._activeAckControllers.clear();
    const loop = this._loopPromise;
    this._loopPromise = null;
    const pendingPromises = [];
    if (loop) pendingPromises.push(loop);
    for (const ackPromise of this._activeAckPromises) {
      pendingPromises.push(ackPromise);
    }
    if (wasRunning) {
      this._log('info', 'Verbindung zu CloudDrop getrennt');
    }
    const settings = this._readSettings();
    const runtime = this._readRuntimeInfo(settings);
    this._updateStatus({
      state: 'disabled',
      enabled: settings.enabled,
      baseUrl: settings.baseUrl,
      clientName: runtime.clientName,
      hasToken: Boolean(settings.token)
    });
    return Promise.allSettled(pendingPromises).then(() => {});
  }

  reconfigure() {
    const rawSettings = (() => {
      try { return this._getSettings() || {}; } catch { return {}; }
    })();
    const hasInvalidRawBaseUrl = this._hasInvalidRawBaseUrl(rawSettings);
    const nextSettings = this._readSettings();
    const nextRuntime = this._readRuntimeInfo(nextSettings);
    const nextHostersKey = serializeHosters(nextRuntime.availableHosters, nextRuntime.defaultHosters);

    const activeSnapshot = this._effectiveSettingsSnapshot;
    const effectiveSettingsUnchanged = this._running
      && !hasInvalidRawBaseUrl
      && Boolean(activeSnapshot)
      && nextSettings.enabled === activeSnapshot.enabled
      && nextSettings.baseUrl === activeSnapshot.baseUrl
      && nextSettings.token === activeSnapshot.token
      && nextSettings.clientName === activeSnapshot.clientName
      && nextRuntime.clientName === activeSnapshot.runtimeClientName;

    if (effectiveSettingsUnchanged) {
      if (nextHostersKey !== this._runtimeHostersSnapshot) {
        this._runtimeHostersSnapshot = nextHostersKey;
        if (this._activeSettings) {
          this._activeSettings = {
            ...this._activeSettings,
            hosters: nextSettings.hosters
          };
        }
        if (this._abortController && !this._abortController.signal.aborted) {
          void this._sendBackgroundHeartbeat(
            this._generation,
            this._activeSettings || nextSettings,
            this._abortController.signal,
            { force: true, connectionEpoch: this._connectionEpoch }
          );
        }
      }
      return;
    }

    const wasRunning = this._running;
    const previousBaseUrl = this._status.baseUrl;
    const previousHasToken = this._status.hasToken;
    const previousToken = this._activeToken;
    this._generation += 1;
    this._connectionEpoch += 1;
    this._running = false;
    this._stopHeartbeatTimer();
    this._abortHeartbeatController();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this._loopPromise = null;
    const baseUrlChanged = nextSettings.baseUrl !== previousBaseUrl;
    const tokenChanged = nextSettings.token !== previousToken || Boolean(nextSettings.token) !== previousHasToken;
    const disablingOrCleared = !nextSettings.enabled || !nextSettings.token;
    if (baseUrlChanged || tokenChanged || disablingOrCleared) {
      this._processedJobIds.clear();
      this._processedJobEntries.clear();
    }
    if (baseUrlChanged || disablingOrCleared) {
      this._stopEpoch += 1;
      for (const ackController of this._activeAckControllers) {
        ackController.abort();
      }
      this._activeAckControllers.clear();
    }
    if (disablingOrCleared) {
      this._activeToken = '';
    }
    if (wasRunning) {
      if (disablingOrCleared) {
        this._log('info', 'Verbindung zu CloudDrop getrennt');
      } else {
        this._log('info', 'Bridge-Konfiguration geändert, Verbindung wird neu aufgebaut');
      }
    }
    if (baseUrlChanged || tokenChanged) {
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

  _rememberProcessedJob(jobId, payload, acked, targetKey = '') {
    if (!this._processedJobIds.has(jobId) && this._processedJobIds.size >= MAX_PROCESSED_JOB_IDS) {
      const oldest = this._processedJobIds.values().next().value;
      this._processedJobIds.delete(oldest);
      this._processedJobEntries.delete(oldest);
    }
    this._processedJobIds.add(jobId);
    const isAcked = Boolean(acked);
    this._processedJobEntries.set(jobId, {
      payload: isAcked ? null : payload,
      acked: isAcked,
      targetKey
    });
  }

  async _sendAckWithRetries(jobTarget, jobId, payload, jobStopEpoch) {
    if (jobStopEpoch !== this._stopEpoch) {
      return { ok: false, unauthorized: false, aborted: true };
    }
    const ackController = new AbortController();
    const { signal } = ackController;
    this._activeAckControllers.add(ackController);
    this._inFlightAckJobIds.add(jobId);

    const run = async () => {
      const url = `${jobTarget.baseUrl}/api/cloud/mhu-bridge/jobs/${encodeURIComponent(jobId)}/ack`;
      const maxAttempts = this._ackRetryDelaysMs.length + 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal.aborted || jobStopEpoch !== this._stopEpoch) {
          return { ok: false, unauthorized: false, aborted: true };
        }
        const response = await this._fetchJson(url, {
          method: 'POST',
          token: jobTarget.token,
          body: payload,
          signal,
          timeoutMs: this._requestTimeoutMs
        });
        if (response.ok) {
          this._log('info', `Ack für Job ${jobId} bestätigt (Status: ${payload.status}, eingereiht: ${payload.queuedCount})`);
          return { ok: true, unauthorized: false };
        }
        if (response.status === 401) {
          this._log('warn', `Ack für Job ${jobId} abgelehnt (HTTP 401): ${response.error}`);
          return { ok: false, unauthorized: true, error: response.error };
        }
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          this._log('warn', `Ack für Job ${jobId} abgelehnt (HTTP ${response.status}): ${response.error}`);
          return { ok: false, unauthorized: false, error: response.error };
        }
        if (signal.aborted || jobStopEpoch !== this._stopEpoch) {
          return { ok: false, unauthorized: false, aborted: true };
        }
        this._log('warn', `Ack-Versuch ${attempt}/${maxAttempts} für Job ${jobId} fehlgeschlagen: ${response.error}`);
        if (attempt < maxAttempts) {
          const delayIdx = Math.min(attempt - 1, Math.max(0, this._ackRetryDelaysMs.length - 1));
          const baseDelay = this._ackRetryDelaysMs.length > 0 ? this._ackRetryDelaysMs[delayIdx] : 0;
          const delayMs = this._applyJitter(Math.max(baseDelay, response.retryAfterMs || 0));
          await sleepAbortable(delayMs, signal);
        }
      }
      this._log('error', `Ack für Job ${jobId} nach ${maxAttempts} Versuchen fehlgeschlagen`);
      return { ok: false, unauthorized: false };
    };

    const promise = run();
    this._activeAckPromises.add(promise);
    try {
      return await promise;
    } finally {
      this._activeAckControllers.delete(ackController);
      this._activeAckPromises.delete(promise);
      this._inFlightAckJobIds.delete(jobId);
    }
  }

  async _handleJob(generation, settings, job, jobStopEpoch) {
    if (!job || typeof job !== 'object') return { unauthorized: false };
    const jobId = typeof job.jobId === 'string' ? job.jobId.trim() : '';
    if (!jobId) return { unauthorized: false };

    const jobTarget = {
      baseUrl: settings.baseUrl,
      token: settings.token
    };
    const targetKey = `${jobTarget.baseUrl}|${jobTarget.token}`;

    if (this._inFlightJobIds.has(jobId)) {
      this._log('info', `Job ${jobId} wird bereits verarbeitet, erneute Zustellung übersprungen`);
      return { unauthorized: false };
    }

    if (this._processedJobIds.has(jobId)) {
      const existing = this._processedJobEntries.get(jobId);
      if (existing && !existing.acked && existing.payload && existing.targetKey === targetKey && !this._inFlightAckJobIds.has(jobId)) {
        const retryAck = await this._sendAckWithRetries(jobTarget, jobId, existing.payload, jobStopEpoch);
        if (retryAck.ok) {
          this._rememberProcessedJob(jobId, null, true, targetKey);
        }
        return { unauthorized: retryAck.unauthorized, error: retryAck.error };
      }
      return { unauthorized: false };
    }

    this._inFlightJobIds.add(jobId);
    const fileCount = Array.isArray(job.files) ? job.files.length : 0;
    const sourceInfo = job.sourceLabel ? ` (${job.sourceLabel})` : '';
    this._log('info', `Job ${jobId} angenommen${sourceInfo}: ${fileCount} Dateien`);

    let ackPayload = null;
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
    } finally {
      if (ackPayload && jobStopEpoch === this._stopEpoch) {
        this._rememberProcessedJob(jobId, ackPayload, false, targetKey);
      }
      this._inFlightJobIds.delete(jobId);
    }

    if (jobStopEpoch === this._stopEpoch) {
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

    const ackResult = await this._sendAckWithRetries(jobTarget, jobId, ackPayload, jobStopEpoch);
    if (ackResult.ok && jobStopEpoch === this._stopEpoch) {
      this._rememberProcessedJob(jobId, null, true, targetKey);
    }
    return { unauthorized: ackResult.unauthorized, error: ackResult.error };
  }

  async _runLoop(generation, settings, signal, jobStopEpoch) {
    const isStale = () => signal.aborted || generation !== this._generation || !this._running;
    let consecutiveErrors = 0;
    let fastPollStreak = 0;
    let needsInitialHeartbeat = true;
    const fastPollThresholdMs = Math.min(1000, Math.floor(this._pollTimeoutSeconds * 200));

    try {
      while (!isStale()) {
        if (needsInitialHeartbeat) {
          const latestSettings = this._readSettings();
          const effectiveSettings = {
            ...settings,
            hosters: latestSettings.hosters
          };
          const runtime = this._readRuntimeInfo(effectiveSettings);
          this._stopHeartbeatTimer();
          this._abortHeartbeatController();
          this._heartbeatInFlightGen = generation;
          let hb;
          try {
            hb = await this._fetchJson(`${effectiveSettings.baseUrl}/api/cloud/mhu-bridge/heartbeat`, {
              method: 'POST',
              token: effectiveSettings.token,
              body: {
                clientName: runtime.clientName,
                appVersion: runtime.appVersion,
                availableHosters: runtime.availableHosters,
                defaultHosters: runtime.defaultHosters
              },
              signal,
              timeoutMs: this._requestTimeoutMs
            });
          } finally {
            if (this._heartbeatInFlightGen === generation) {
              this._heartbeatInFlightGen = null;
            }
          }
          if (isStale()) break;
          if (hb.status === 401 || hb.status === 403) {
            const fallback = hb.status === 403
              ? 'Zugriff auf CloudDrop Bridge verweigert (HTTP 403)'
              : 'Ungültiger oder widerrufener Bridge-Token';
            this._handleUnauthorized(generation, hb.error || fallback, 'Heartbeat');
            break;
          }
          if (!hb.ok) {
            consecutiveErrors += 1;
            this._log('warn', `Heartbeat fehlgeschlagen: ${hb.error}`);
            this._updateStatus({
              state: 'error',
              lastError: hb.error || 'Verbindung zu CloudDrop fehlgeschlagen'
            });
            await sleepAbortable(this._computeBackoffMs(consecutiveErrors, hb.retryAfterMs), signal);
            continue;
          }
          consecutiveErrors = 0;
          needsInitialHeartbeat = false;
          this._connectionEpoch += 1;
          const activeEpoch = this._connectionEpoch;
          this._runtimeHostersSnapshot = serializeHosters(runtime.availableHosters, runtime.defaultHosters);
          const wasConnected = this._status.state === 'connected';
          const resolvedClientName = hb.data?.client?.name || runtime.clientName;
          const resolvedAccount = hb.data?.client?.accountUsername || this._status.accountUsername;
          this._updateStatus({
            state: 'connected',
            clientName: resolvedClientName,
            clientId: hb.data?.client?.id || this._status.clientId,
            accountUsername: resolvedAccount,
            lastSeenAt: hb.data?.client?.lastSeenAt || hb.data?.serverTime || new Date().toISOString(),
            lastError: null
          });
          if (!wasConnected) {
            this._log('info', `Verbunden mit CloudDrop (${effectiveSettings.baseUrl}) als ${resolvedClientName}`);
          }
          this._startHeartbeatTimer(generation, effectiveSettings, signal, activeEpoch);
          if (this._pendingForceHeartbeat) {
            this._pendingForceHeartbeat = false;
            void this._sendBackgroundHeartbeat(generation, this._activeSettings || effectiveSettings, signal, { connectionEpoch: activeEpoch });
          }
        }

        if (isStale()) break;

        const pollStartedAt = Date.now();
        const pollUrl = `${settings.baseUrl}/api/cloud/mhu-bridge/poll?timeout=${this._pollTimeoutSeconds}`;
        const poll = await this._fetchJson(pollUrl, {
          method: 'GET',
          token: settings.token,
          signal,
          timeoutMs: (this._pollTimeoutSeconds + 15) * 1000
        });
        if (isStale()) break;

        if (poll.status === 401 || poll.status === 403) {
          const fallback = poll.status === 403
            ? 'Zugriff auf CloudDrop Bridge verweigert (HTTP 403)'
            : 'Ungültiger oder widerrufener Bridge-Token';
          this._handleUnauthorized(generation, poll.error || fallback, 'Polling');
          break;
        }

        if (!poll.ok) {
          consecutiveErrors += 1;
          fastPollStreak = 0;
          needsInitialHeartbeat = true;
          this._connectionEpoch += 1;
          this._stopHeartbeatTimer();
          this._abortHeartbeatController();
          this._log('warn', `Polling fehlgeschlagen: ${poll.error}`);
          this._updateStatus({
            state: 'error',
            lastError: poll.error || 'Polling bei CloudDrop fehlgeschlagen'
          });
          await sleepAbortable(this._computeBackoffMs(consecutiveErrors, poll.retryAfterMs), signal);
          continue;
        }

        consecutiveErrors = 0;
        const wasConnected = this._status.state === 'connected';
        this._updateStatus({
          state: 'connected',
          lastSeenAt: poll.data?.serverTime || new Date().toISOString(),
          lastError: null
        });
        if (!wasConnected) {
          this._log('info', `Verbunden mit CloudDrop (${settings.baseUrl})`);
        }

        const jobs = Array.isArray(poll.data?.jobs) ? poll.data.jobs : [];
        let unauthorizedDuringAck = false;
        for (const job of jobs) {
          if (isStale()) break;
          const handled = await this._handleJob(generation, settings, job, jobStopEpoch);
          if (handled.unauthorized && !isStale()) {
            this._handleUnauthorized(generation, handled.error || 'Ungültiger oder widerrufener Bridge-Token', 'Ack');
            unauthorizedDuringAck = true;
            break;
          }
        }
        if (unauthorizedDuringAck) break;

        if (jobs.length === 0) {
          const pollElapsedMs = Date.now() - pollStartedAt;
          if (pollElapsedMs < fastPollThresholdMs) {
            fastPollStreak += 1;
            const fastDelay = this._computeBackoffMs(fastPollStreak);
            await sleepAbortable(fastDelay, signal);
          } else {
            fastPollStreak = 0;
          }
        } else {
          fastPollStreak = 0;
        }
      }
    } catch (error) {
      if (!isStale()) {
        const message = redactBridgeSecrets(error?.message || String(error || 'Unerwarteter Bridge-Fehler'));
        this._log('error', `Bridge-Schleife abgestürzt: ${message}`);
        this._updateStatus({
          state: 'error',
          lastError: message
        });
      }
    } finally {
      if (generation === this._generation) {
        this._stopHeartbeatTimer();
        this._abortHeartbeatController();
        this._running = false;
        this._abortController = null;
        this._loopPromise = null;
      }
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
