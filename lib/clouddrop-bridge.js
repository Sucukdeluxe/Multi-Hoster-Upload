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

function serializeHosters(availableHosters, defaultHosters) {
  return JSON.stringify({
    availableHosters: Array.isArray(availableHosters) ? availableHosters : [],
    defaultHosters: Array.isArray(defaultHosters) ? defaultHosters : []
  });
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
    this._running = false;
    this._abortController = null;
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
    this._loopPromise = this._runLoop(generation, settings, controller.signal, this._stopEpoch);
  }

  _stopHeartbeatTimer() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _startHeartbeatTimer(generation, settings, signal) {
    this._stopHeartbeatTimer();
    if (signal.aborted || generation !== this._generation || !this._running) return;
    const timer = setInterval(() => {
      if (signal.aborted || generation !== this._generation || !this._running) {
        this._stopHeartbeatTimer();
        return;
      }
      void this._sendBackgroundHeartbeat(generation, this._activeSettings || settings, signal);
    }, this._heartbeatIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._heartbeatTimer = timer;
  }

  _handleUnauthorized(generation, errorMessage, context) {
    if (generation !== this._generation) return;
    this._running = false;
    this._stopHeartbeatTimer();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    const detail = errorMessage || 'Ungültiger oder widerrufener Bridge-Token';
    this._log('warn', `Bridge-Token abgelehnt (${context}): ${detail}`);
    this._updateStatus({
      state: 'unauthorized',
      lastError: detail
    });
  }

  async _sendBackgroundHeartbeat(generation, settings, signal, options = {}) {
    if (signal.aborted || generation !== this._generation || !this._running) return;
    if (this._heartbeatInFlightGen === generation) {
      if (options.force) {
        this._pendingForceHeartbeat = true;
      }
      return;
    }
    this._heartbeatInFlightGen = generation;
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
        signal,
        timeoutMs: this._requestTimeoutMs
      });
      if (signal.aborted || generation !== this._generation || !this._running) return;
      if (hb.status === 401) {
        this._handleUnauthorized(generation, hb.error || 'Ungültiger oder widerrufener Bridge-Token', 'Heartbeat');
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
        if (!signal.aborted && generation === this._generation && this._running) {
          void this._sendBackgroundHeartbeat(generation, this._activeSettings || settings, signal);
        }
      }
    }
  }

  stop() {
    const wasRunning = this._running;
    this._generation += 1;
    this._stopEpoch += 1;
    this._running = false;
    this._stopHeartbeatTimer();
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
    const hasInvalidRawBaseUrl = typeof rawSettings.baseUrl === 'string'
      && rawSettings.baseUrl.trim().length > 0
      && !validateCloudDropBridgeBaseUrl(rawSettings.baseUrl);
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
            { force: true }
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
    this._running = false;
    this._stopHeartbeatTimer();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this._loopPromise = null;
    const tokenChanged = nextSettings.token !== previousToken || Boolean(nextSettings.token) !== previousHasToken;
    if (!nextSettings.enabled || !nextSettings.token) {
      this._activeToken = '';
    }
    if (wasRunning) {
      if (!nextSettings.enabled || !nextSettings.token) {
        this._log('info', 'Verbindung zu CloudDrop getrennt');
      } else {
        this._log('info', 'Bridge-Konfiguration geändert, Verbindung wird neu aufgebaut');
      }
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
          const delayMs = this._ackRetryDelaysMs.length > 0 ? this._ackRetryDelaysMs[delayIdx] : 0;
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

    if (this._inFlightJobIds.has(jobId)) {
      this._log('info', `Job ${jobId} wird bereits verarbeitet, erneute Zustellung übersprungen`);
      return { unauthorized: false };
    }

    if (this._processedJobIds.has(jobId)) {
      const existing = this._processedJobEntries.get(jobId);
      if (existing && !existing.acked && !this._inFlightAckJobIds.has(jobId)) {
        const retryAck = await this._sendAckWithRetries(jobTarget, jobId, existing.payload, jobStopEpoch);
        if (retryAck.ok) {
          this._rememberProcessedJob(jobId, existing.payload, true);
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
      if (ackPayload) {
        this._rememberProcessedJob(jobId, ackPayload, false);
      }
      this._inFlightJobIds.delete(jobId);
    }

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

    const ackResult = await this._sendAckWithRetries(jobTarget, jobId, ackPayload, jobStopEpoch);
    if (ackResult.ok) {
      this._rememberProcessedJob(jobId, ackPayload, true);
    }
    return { unauthorized: ackResult.unauthorized, error: ackResult.error };
  }

  async _runLoop(generation, settings, signal, jobStopEpoch) {
    const isStale = () => signal.aborted || generation !== this._generation || !this._running;
    let consecutiveErrors = 0;
    let needsInitialHeartbeat = true;

    try {
      while (!isStale()) {
        if (needsInitialHeartbeat) {
          const latestSettings = this._readSettings();
          const effectiveSettings = {
            ...settings,
            hosters: latestSettings.hosters
          };
          const runtime = this._readRuntimeInfo(effectiveSettings);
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
          if (hb.status === 401) {
            this._handleUnauthorized(generation, hb.error || 'Ungültiger oder widerrufener Bridge-Token', 'Heartbeat');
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
          needsInitialHeartbeat = false;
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
          this._startHeartbeatTimer(generation, effectiveSettings, signal);
          if (this._pendingForceHeartbeat) {
            this._pendingForceHeartbeat = false;
            void this._sendBackgroundHeartbeat(generation, this._activeSettings || effectiveSettings, signal);
          }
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
          this._handleUnauthorized(generation, poll.error || 'Ungültiger oder widerrufener Bridge-Token', 'Polling');
          break;
        }

        if (!poll.ok) {
          consecutiveErrors += 1;
          needsInitialHeartbeat = true;
          this._stopHeartbeatTimer();
          this._log('warn', `Polling fehlgeschlagen: ${poll.error}`);
          this._updateStatus({
            state: 'error',
            lastError: poll.error || 'Polling bei CloudDrop fehlgeschlagen'
          });
          await sleepAbortable(this._computeBackoffMs(consecutiveErrors), signal);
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
      }
    } finally {
      if (generation === this._generation) {
        this._stopHeartbeatTimer();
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
