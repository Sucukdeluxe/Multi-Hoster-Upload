'use strict';

const { EventEmitter } = require('node:events');
const os = require('node:os');
const { redactMegaUrl } = require('./mega-metadata');
const { applyPatternRedaction } = require('./support-bundle');

let undiciModule = null;
try {
  undiciModule = require('undici');
} catch {
  undiciModule = null;
}

const DEFAULT_BASE_URL = 'https://clouddrop.cc';
const BRIDGE_TOKEN_PATTERN = /^cdmhu_[a-f0-9]{64}$/;
const ALLOWED_ACK_STATUSES = new Set(['completed', 'partial', 'failed']);
const DEFAULT_BACKOFF_DELAYS_MS = [1000, 2000, 5000, 15000, 30000];
const DEFAULT_ACK_RETRY_DELAYS_MS = [500, 1500, 3000, 5000];
const DEFAULT_HEARTBEAT_INTERVAL_MS = 35000;
const DEFAULT_POLL_TIMEOUT_SECONDS = 20;
const DEFAULT_TRANSIENT_ERROR_THRESHOLD = 3;
const DEFAULT_TRANSIENT_GRACE_WINDOW_MS = 15000;
const DEFAULT_HOSTERS_HEARTBEAT_DEBOUNCE_MS = 150;
const DEFAULT_DRAIN_RETRY_AFTER_MS = 1500;
const MAX_PROCESSED_JOB_IDS = 500;
const MAX_ACK_DETAILS = 500;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_RETRY_AFTER_MS = 60000;
const AGENT_KEEP_ALIVE_TIMEOUT_MS = 5000;
const AGENT_KEEP_ALIVE_MAX_TIMEOUT_MS = 15000;

const CLOUDDROP_BRIDGE_HOSTER_LABELS = Object.freeze({
  'voe.sx': 'VOE',
  'byse.sx': 'BYSE',
  'vidmoly.me': 'Vidmoly',
  'doodstream.com': 'Doodstream'
});

const TRANSIENT_HTTP_STATUSES = new Set([0, 408, 429, 500, 502, 503, 504, 520, 521, 522, 524]);
const STALE_SOCKET_ERROR_CODES = new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE'
]);
const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
]);

const DEFAULT_CLOUDDROP_BRIDGE_SETTINGS = {
  enabled: false,
  baseUrl: DEFAULT_BASE_URL,
  token: '',
  clientName: '',
  autoStart: true,
  skipDuplicates: false,
  hosters: [],
  hostersUpdatedAt: null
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

function normalizeIsoTimestamp(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function resolveBridgeSelectedHosters(configuredHosters, activeHosters) {
  const active = normalizeHosterList(activeHosters);
  const configured = normalizeHosterList(configuredHosters);
  if (active.length === 0) {
    return [];
  }
  if (configured.length === 0) {
    return [...active];
  }
  const activeSet = new Set(active);
  const matched = configured.filter(h => activeSet.has(h));
  return matched.length > 0 ? matched : [...active];
}

function buildBridgeHosterLabels(hosters, customLabels) {
  const list = normalizeHosterList(hosters);
  const labels = {};
  const custom = customLabels && typeof customLabels === 'object' ? customLabels : {};
  for (const hoster of list) {
    if (typeof custom[hoster] === 'string' && custom[hoster].trim()) {
      labels[hoster] = custom[hoster].trim();
    } else if (CLOUDDROP_BRIDGE_HOSTER_LABELS[hoster]) {
      labels[hoster] = CLOUDDROP_BRIDGE_HOSTER_LABELS[hoster];
    } else {
      labels[hoster] = hoster;
    }
  }
  return labels;
}

function normalizeCloudDropBridgeSettings(incoming, existing) {
  const existingObj = existing && typeof existing === 'object' ? existing : {};
  const base = {
    ...DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
    ...existingObj,
    hosters: normalizeHosterList(existingObj.hosters),
    hostersUpdatedAt: normalizeIsoTimestamp(existingObj.hostersUpdatedAt)
  };
  const src = incoming && typeof incoming === 'object' ? incoming : {};

  const existingBaseUrl = validateCloudDropBridgeBaseUrl(base.baseUrl) || DEFAULT_BASE_URL;
  let baseUrl = existingBaseUrl;
  if (src.baseUrl !== undefined) {
    const validated = validateCloudDropBridgeBaseUrl(src.baseUrl);
    if (validated) baseUrl = validated;
  }

  const originChanged = getOrigin(baseUrl) !== getOrigin(existingBaseUrl);
  let token = typeof base.token === 'string' ? base.token.trim() : '';
  if (src.clearToken === true || src.clearCloudDropBridgeToken === true) {
    token = '';
  } else if (typeof src.token === 'string' && src.token.trim().length > 0) {
    token = src.token.trim();
  } else if (originChanged) {
    token = '';
  }

  const rawClientName = typeof src.clientName === 'string'
    ? src.clientName
    : (typeof base.clientName === 'string' ? base.clientName : '');

  const hostersUpdatedAt = src.hostersUpdatedAt !== undefined
    ? normalizeIsoTimestamp(src.hostersUpdatedAt)
    : base.hostersUpdatedAt;

  return {
    enabled: src.enabled !== undefined ? src.enabled === true : base.enabled === true,
    baseUrl,
    token,
    clientName: rawClientName.trim().slice(0, 64),
    autoStart: src.autoStart !== undefined ? src.autoStart !== false : base.autoStart !== false,
    skipDuplicates: src.skipDuplicates !== undefined ? src.skipDuplicates === true : base.skipDuplicates === true,
    hosters: Array.isArray(src.hosters) ? normalizeHosterList(src.hosters) : base.hosters,
    hostersUpdatedAt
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
  text = applyPatternRedaction(text, { redactPaths: false });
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

function extractErrorDetails(error) {
  const cause = error && typeof error === 'object' ? error.cause : null;
  const nestedCause = cause && typeof cause === 'object' ? cause.cause : null;
  const causeCode = (cause && typeof cause.code === 'string' && cause.code.trim())
    || (error && typeof error.code === 'string' && error.code.trim())
    || (nestedCause && typeof nestedCause.code === 'string' && nestedCause.code.trim())
    || null;
  const causeMessage = (cause && typeof cause.message === 'string' && cause.message.trim())
    || (nestedCause && typeof nestedCause.message === 'string' && nestedCause.message.trim())
    || '';
  const rawMessage = error && typeof error.message === 'string'
    ? error.message.trim()
    : String(error || '').trim();
  return { causeCode, causeMessage, rawMessage };
}

function isStaleKeepAliveError(details) {
  if (details.causeCode && STALE_SOCKET_ERROR_CODES.has(details.causeCode)) return true;
  const combined = `${details.rawMessage} ${details.causeMessage}`.toLowerCase();
  return combined.includes('other side closed')
    || combined.includes('socket hang up')
    || combined.includes('econnreset')
    || combined.includes('epipe')
    || combined.includes('und_err_socket')
    || combined.includes('premature close');
}

function formatTransportError(error, isTimeout, details) {
  if (isTimeout) {
    return details.causeCode
      ? `Zeitüberschreitung bei der Verbindung zu CloudDrop (${details.causeCode})`
      : 'Zeitüberschreitung bei der Verbindung zu CloudDrop';
  }
  const { causeCode, causeMessage, rawMessage } = details;
  const isBareFetchFailed = /^fetch failed$/i.test(rawMessage) || !rawMessage;
  if (isBareFetchFailed) {
    const parts = [];
    if (causeCode) parts.push(causeCode);
    if (causeMessage && causeMessage !== causeCode) parts.push(causeMessage);
    if (parts.length > 0) {
      return redactBridgeSecrets(`Netzwerkfehler bei CloudDrop (${parts.join(': ')})`);
    }
    const fallbackName = error?.cause?.name || error?.name || 'NetworkError';
    return redactBridgeSecrets(`Netzwerkfehler bei CloudDrop (${fallbackName})`);
  }
  if (causeCode && !rawMessage.includes(causeCode)) {
    return redactBridgeSecrets(`${rawMessage} (${causeCode})`);
  }
  return redactBridgeSecrets(rawMessage);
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

function extractHosterSyncPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const syncObj = (data.hostersSync && typeof data.hostersSync === 'object')
    ? data.hostersSync
    : ((data.hosterSync && typeof data.hosterSync === 'object')
      ? data.hosterSync
      : ((data.hosterPreferences && typeof data.hosterPreferences === 'object')
        ? data.hosterPreferences
        : ((data.preferences && typeof data.preferences === 'object') ? data.preferences : null)));
  const topRev = toNonNegativeInt(data.hostersRev ?? data.client?.hostersRev);
  if (!syncObj) {
    return topRev > 0 ? { rev: topRev, hosters: null, availableHosters: null, updatedAt: null, hasSync: false } : null;
  }
  const rawList = Array.isArray(syncObj.selectedHosters)
    ? syncObj.selectedHosters
    : (Array.isArray(syncObj.defaultHosters)
      ? syncObj.defaultHosters
      : (Array.isArray(syncObj.hosters) ? syncObj.hosters : null));
  const rev = toNonNegativeInt(syncObj.rev ?? syncObj.hostersRev ?? topRev);
  const updatedAt = normalizeIsoTimestamp(
    syncObj.updatedAt ?? syncObj.hostersUpdatedAt ?? data.hostersUpdatedAt ?? data.serverTime
  );
  const normalizedList = rawList ? normalizeHosterList(rawList) : null;
  return {
    rev,
    hosters: normalizedList,
    availableHosters: Array.isArray(syncObj.availableHosters) ? normalizeHosterList(syncObj.availableHosters) : null,
    updatedAt,
    hasSync: Boolean(normalizedList && normalizedList.length > 0)
  };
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
    this._onPreferencesUpdate = typeof options.onPreferencesUpdate === 'function'
      ? options.onPreferencesUpdate
      : (typeof options.onHosterSync === 'function' ? options.onHosterSync : null);
    this._logger = options.logger || null;
    this._hasCustomFetchImpl = typeof options.fetchImpl === 'function';
    this._fetchImpl = this._hasCustomFetchImpl
      ? options.fetchImpl
      : (typeof undiciModule?.fetch === 'function' ? undiciModule.fetch : globalThis.fetch);
    this._dispatcher = null;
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
    this._errorThreshold = Number.isFinite(options.errorThreshold) && options.errorThreshold >= 1
      ? Math.floor(options.errorThreshold)
      : DEFAULT_TRANSIENT_ERROR_THRESHOLD;
    this._transientGraceWindowMs = Number.isFinite(options.transientGraceWindowMs) && options.transientGraceWindowMs >= 0
      ? options.transientGraceWindowMs
      : DEFAULT_TRANSIENT_GRACE_WINDOW_MS;
    this._hostersHeartbeatDebounceMs = Number.isFinite(options.hostersHeartbeatDebounceMs) && options.hostersHeartbeatDebounceMs >= 0
      ? Math.floor(options.hostersHeartbeatDebounceMs)
      : DEFAULT_HOSTERS_HEARTBEAT_DEBOUNCE_MS;

    this._generation = 0;
    this._stopEpoch = 0;
    this._connectionEpoch = 0;
    this._running = false;
    this._abortController = null;
    this._pollController = null;
    this._backoffController = null;
    this._heartbeatController = null;
    this._loopPromise = null;
    this._activeToken = '';
    this._activeSettings = null;
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._heartbeatTimer = null;
    this._hostersHeartbeatTimer = null;
    this._fatalRestartTimer = null;
    this._fatalRestartCount = 0;
    this._heartbeatInFlightGen = null;
    this._pendingForceHeartbeat = false;
    this._pendingForceLocalHosters = false;
    this._resumeReconnectRequested = false;
    this._ackedHostersRev = 0;
    this._recoveryResetEpoch = 0;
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
      hasToken: Boolean(initial.token),
      hostersRev: 0,
      hostersUpdatedAt: initial.hostersUpdatedAt
    };
  }

  _getDispatcher() {
    if (this._hasCustomFetchImpl) return null;
    if (!this._dispatcher && typeof undiciModule?.Agent === 'function') {
      this._dispatcher = new undiciModule.Agent({
        keepAliveTimeout: AGENT_KEEP_ALIVE_TIMEOUT_MS,
        keepAliveMaxTimeout: AGENT_KEEP_ALIVE_MAX_TIMEOUT_MS
      });
    }
    return this._dispatcher;
  }

  _closeDispatcher() {
    const dispatcher = this._dispatcher;
    this._dispatcher = null;
    if (!dispatcher) return Promise.resolve();
    try {
      if (typeof dispatcher.close === 'function') {
        return Promise.resolve(dispatcher.close()).catch(() => {});
      }
      if (typeof dispatcher.destroy === 'function') {
        return Promise.resolve(dispatcher.destroy()).catch(() => {});
      }
    } catch {}
    return Promise.resolve();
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
    const configuredOrInfoDefaults = settings.hosters.length > 0
      ? settings.hosters
      : infoDefaultHosters;
    const selectedHosters = resolveBridgeSelectedHosters(configuredOrInfoDefaults, availableHosters);
    const hosterLabels = buildBridgeHosterLabels(availableHosters, info.hosterLabels);
    const fallbackName = typeof info.clientName === 'string' && info.clientName.trim()
      ? info.clientName.trim().slice(0, 64)
      : os.hostname().trim().slice(0, 64);
    const clientName = settings.clientName || fallbackName || 'Multi-Hoster-Upload';
    const appVersion = typeof info.appVersion === 'string' ? info.appVersion.trim().slice(0, 32) : '';
    const hostersUpdatedAt = normalizeIsoTimestamp(settings.hostersUpdatedAt)
      || normalizeIsoTimestamp(info.hostersUpdatedAt)
      || null;
    return {
      clientName,
      appVersion,
      availableHosters,
      activeHosters: availableHosters,
      defaultHosters: selectedHosters,
      selectedHosters,
      hosterLabels,
      hostersUpdatedAt
    };
  }

  _buildHeartbeatBody(runtime, options = {}) {
    const body = {
      clientName: runtime.clientName,
      appVersion: runtime.appVersion,
      availableHosters: runtime.availableHosters,
      defaultHosters: runtime.defaultHosters,
      activeHosters: runtime.activeHosters,
      selectedHosters: runtime.selectedHosters,
      hosterLabels: runtime.hosterLabels,
      ackedHostersRev: this._ackedHostersRev,
      knownHostersRev: this._ackedHostersRev,
      hostersRev: this._ackedHostersRev,
      hostersUpdatedAt: runtime.hostersUpdatedAt
    };
    if (options.forceLocalHosters === true) {
      body.forceLocalHosters = true;
    }
    return body;
  }

  getStatus() {
    return {
      ...this._status,
      hostersRev: this._ackedHostersRev,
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
      || prev.hostersRev !== next.hostersRev
      || prev.hostersUpdatedAt !== next.hostersUpdatedAt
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

  _wakeBackoff() {
    if (this._backoffController) {
      this._backoffController.abort();
      this._backoffController = null;
    }
  }

  async _sleepBackoff(ms, signal) {
    if (ms <= 0 || signal?.aborted) return;
    this._wakeBackoff();
    const backoffController = new AbortController();
    this._backoffController = backoffController;
    const hasSignalAny = typeof AbortSignal.any === 'function';
    const combinedSignal = hasSignalAny && signal
      ? AbortSignal.any([signal, backoffController.signal])
      : backoffController.signal;
    let onParentAbort = null;
    if (!hasSignalAny && signal) {
      onParentAbort = () => backoffController.abort();
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    try {
      await sleepAbortable(ms, combinedSignal);
    } finally {
      if (onParentAbort && signal) signal.removeEventListener('abort', onParentAbort);
      if (this._backoffController === backoffController) {
        this._backoffController = null;
      }
    }
  }

  _clearFatalRestartTimer() {
    if (this._fatalRestartTimer) {
      clearTimeout(this._fatalRestartTimer);
      this._fatalRestartTimer = null;
    }
  }

  _clearHostersHeartbeatTimer() {
    if (this._hostersHeartbeatTimer) {
      clearTimeout(this._hostersHeartbeatTimer);
      this._hostersHeartbeatTimer = null;
    }
  }

  _abortPollController() {
    if (this._pollController) {
      this._pollController.abort();
      this._pollController = null;
    }
  }

  async _fetchJson(url, { method = 'GET', token, body, signal, timeoutMs, retryStaleSocket = false }) {
    if (typeof this._fetchImpl !== 'function') {
      return {
        ok: false,
        status: 0,
        data: null,
        error: 'Keine HTTP-Client-Implementierung verfügbar',
        aborted: false,
        isTimeout: false,
        isTransient: false,
        causeCode: null,
        retryAfterMs: 0
      };
    }

    const maxAttempts = retryStaleSocket && method === 'GET' ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        return {
          ok: false,
          status: 0,
          data: null,
          error: 'Abgebrochen',
          aborted: true,
          isTimeout: false,
          isTransient: false,
          causeCode: null,
          retryAfterMs: 0
        };
      }
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      if (signal) {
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
        const dispatcher = this._getDispatcher();
        if (dispatcher) {
          init.dispatcher = dispatcher;
        }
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
            aborted: false,
            isTimeout: false,
            isTransient: false,
            causeCode: null,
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
            aborted: false,
            isTimeout: false,
            isTransient: TRANSIENT_HTTP_STATUSES.has(response.status),
            causeCode: null,
            retryAfterMs
          };
        }
        if (response.status !== 204 && (!data || typeof data !== 'object' || Array.isArray(data))) {
          return {
            ok: false,
            status: response.status,
            data: null,
            error: 'Ungültige JSON-Antwort von CloudDrop',
            aborted: false,
            isTimeout: false,
            isTransient: true,
            causeCode: null,
            retryAfterMs
          };
        }
        return {
          ok: true,
          status: response.status,
          data,
          error: null,
          aborted: false,
          isTimeout: false,
          isTransient: false,
          causeCode: null,
          retryAfterMs: 0
        };
      } catch (error) {
        const aborted = Boolean(signal?.aborted);
        const details = extractErrorDetails(error);
        const isTimeout = !aborted && (
          error?.name === 'AbortError'
          || error?.name === 'TimeoutError'
          || (details.causeCode ? TIMEOUT_ERROR_CODES.has(details.causeCode) : false)
        );
        const staleSocket = !aborted && !isTimeout && isStaleKeepAliveError(details);
        if (staleSocket && attempt + 1 < maxAttempts) {
          this._log('debug', `Stale Keep-Alive-Socket bei Polling (${details.causeCode || 'socket'}), sofortiger Neuversuch`);
          continue;
        }
        const message = aborted
          ? 'Abgebrochen'
          : formatTransportError(error, isTimeout, details);
        return {
          ok: false,
          status: 0,
          data: null,
          error: message,
          aborted,
          isTimeout,
          isTransient: !aborted,
          causeCode: details.causeCode,
          retryAfterMs: 0
        };
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
      }
    }
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Netzwerkfehler bei CloudDrop',
      aborted: false,
      isTimeout: false,
      isTransient: true,
      causeCode: null,
      retryAfterMs: 0
    };
  }

  applySyncedHostersSnapshot(hosters, rev, updatedAt = null, activeHostersOverride = null) {
    const normalized = normalizeHosterList(hosters);
    const parsedRev = toNonNegativeInt(rev);
    if (parsedRev > this._ackedHostersRev) {
      this._ackedHostersRev = parsedRev;
    }
    const normalizedUpdatedAt = normalizeIsoTimestamp(updatedAt);
    if (this._activeSettings) {
      this._activeSettings = {
        ...this._activeSettings,
        hosters: normalized,
        ...(normalizedUpdatedAt ? { hostersUpdatedAt: normalizedUpdatedAt } : {})
      };
    }
    const runtime = this._readRuntimeInfo(this._activeSettings || this._readSettings());
    const effectiveAvailable = Array.isArray(activeHostersOverride)
      ? normalizeHosterList(activeHostersOverride)
      : runtime.availableHosters;
    const effectiveSelected = resolveBridgeSelectedHosters(normalized, effectiveAvailable);
    this._runtimeHostersSnapshot = serializeHosters(effectiveAvailable, effectiveSelected);
    this._updateStatus({
      hostersRev: this._ackedHostersRev,
      hostersUpdatedAt: normalizedUpdatedAt || runtime.hostersUpdatedAt || this._status.hostersUpdatedAt
    });
  }

  async _processIncomingHosterSync(data, source) {
    const sync = extractHosterSyncPayload(data);
    if (!sync) return false;
    if (!sync.hasSync) {
      if (sync.rev > this._ackedHostersRev) {
        this._ackedHostersRev = sync.rev;
        this._updateStatus({ hostersRev: this._ackedHostersRev });
      }
      return false;
    }
    if (sync.rev > 0 && sync.rev <= this._ackedHostersRev) {
      return false;
    }
    this._clearHostersHeartbeatTimer();
    this._pendingForceLocalHosters = false;
    const payload = {
      rev: sync.rev,
      defaultHosters: sync.hosters,
      selectedHosters: sync.hosters,
      hosters: sync.hosters,
      availableHosters: sync.availableHosters,
      updatedAt: sync.updatedAt,
      source
    };
    let result = null;
    if (this._onPreferencesUpdate) {
      try {
        result = await this._onPreferencesUpdate(payload);
      } catch (error) {
        this._log('error', `Hoster-Synchronisierung fehlgeschlagen: ${error?.message || String(error)}`);
        return false;
      }
    }
    if (sync.rev > this._ackedHostersRev) {
      this._ackedHostersRev = sync.rev;
    }
    const finalHosters = Array.isArray(result?.selectedHosters)
      ? result.selectedHosters
      : sync.hosters;
    const finalUpdatedAt = result?.hostersUpdatedAt || sync.updatedAt || null;
    const finalActiveHosters = Array.isArray(result?.activeHosters) ? result.activeHosters : null;
    this.applySyncedHostersSnapshot(finalHosters, sync.rev, finalUpdatedAt, finalActiveHosters);
    if (result?.needsReconcileHeartbeat === true) {
      this.scheduleHostersHeartbeat(this._hostersHeartbeatDebounceMs, { forceLocalHosters: true });
    }
    return true;
  }

  scheduleHostersHeartbeat(delayMs = this._hostersHeartbeatDebounceMs, options = {}) {
    const forceLocalHosters = options.forceLocalHosters !== false;
    if (forceLocalHosters) {
      this._pendingForceLocalHosters = true;
    }
    this._clearHostersHeartbeatTimer();
    if (!this._running || !this._abortController || this._abortController.signal.aborted) {
      return;
    }
    const waitMs = Number.isFinite(delayMs) && delayMs >= 0
      ? Math.floor(delayMs)
      : this._hostersHeartbeatDebounceMs;
    const generation = this._generation;
    const connectionEpoch = this._connectionEpoch;
    const signal = this._abortController.signal;
    const fire = () => {
      this._hostersHeartbeatTimer = null;
      if (signal.aborted || generation !== this._generation || !this._running || connectionEpoch !== this._connectionEpoch) return;
      const nextSettings = this._readSettings();
      const nextRuntime = this._readRuntimeInfo(nextSettings);
      this._runtimeHostersSnapshot = serializeHosters(nextRuntime.availableHosters, nextRuntime.defaultHosters);
      if (this._activeSettings) {
        this._activeSettings = {
          ...this._activeSettings,
          hosters: nextSettings.hosters,
          hostersUpdatedAt: nextSettings.hostersUpdatedAt
        };
      }
      const useForceLocal = this._pendingForceLocalHosters;
      this._pendingForceLocalHosters = false;
      void this._sendBackgroundHeartbeat(
        generation,
        this._activeSettings || nextSettings,
        signal,
        { force: true, forceLocalHosters: useForceLocal, connectionEpoch }
      );
    };
    if (waitMs === 0) {
      fire();
      return;
    }
    const timer = setTimeout(fire, waitMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._hostersHeartbeatTimer = timer;
  }

  notifyHostersChanged(options = {}) {
    const delayMs = Number.isFinite(options.delayMs) ? options.delayMs : this._hostersHeartbeatDebounceMs;
    this.scheduleHostersHeartbeat(delayMs, { forceLocalHosters: options.forceLocalHosters !== false });
  }

  nudgeReconnect(options = {}) {
    if (!this._running) {
      const settings = this._readSettings();
      if (settings.enabled && validateCloudDropBridgeToken(settings.token) && this._status.state !== 'unauthorized') {
        this.start();
      }
      return;
    }
    if (options.abortInFlightPoll === true) {
      this._resumeReconnectRequested = true;
      if (this._status.state === 'connected' || this._status.state === 'error') {
        this._updateStatus({
          state: 'reconnecting',
          lastError: null
        });
      }
      this._abortPollController();
    }
    this._wakeBackoff();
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
    const startGen = this._generation;
    const runtime = this._readRuntimeInfo(settings);
    const matchesActiveTargetBefore = Boolean(
      this._activeSettings
      && validatedUrl === this._activeSettings.baseUrl
      && settings.token === this._activeSettings.token
    );
    const heartbeatBody = this._buildHeartbeatBody(runtime);
    if (!matchesActiveTargetBefore) {
      heartbeatBody.ackedHostersRev = 0;
      heartbeatBody.knownHostersRev = 0;
      heartbeatBody.hostersRev = 0;
    }
    const result = await this._fetchJson(`${validatedUrl}/api/cloud/mhu-bridge/heartbeat`, {
      method: 'POST',
      token: settings.token,
      body: heartbeatBody,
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
    const matchesActiveTarget = Boolean(
      this._activeSettings
      && validatedUrl === this._activeSettings.baseUrl
      && settings.token === this._activeSettings.token
    );
    if (matchesActiveTarget && this._running && this._generation === startGen) {
      await this._processIncomingHosterSync(result.data, 'heartbeat');
      if (this._running && this._generation === startGen) {
        this._recoveryResetEpoch += 1;
        this._updateStatus({
          state: 'connected',
          clientName: client?.name || runtime.clientName,
          clientId: client?.id || this._status.clientId,
          accountUsername: client?.accountUsername || this._status.accountUsername,
          lastSeenAt: client?.lastSeenAt || serverTime || new Date().toISOString(),
          lastError: null
        });
        this._wakeBackoff();
      }
    } else if (
      !this._running
      && this._generation === startGen
      && (this._status.state === 'error' || this._status.state === 'unauthorized')
      && baseSettings.enabled
      && validatedUrl === baseSettings.baseUrl
      && settings.token === baseSettings.token
    ) {
      this.start();
    }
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
    this._clearFatalRestartTimer();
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
        hasToken: Boolean(settings.token),
        hostersUpdatedAt: runtime.hostersUpdatedAt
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
    this._pendingForceLocalHosters = false;
    this._resumeReconnectRequested = false;
    const controller = new AbortController();
    this._abortController = controller;
    this._updateStatus({
      state: 'connecting',
      enabled: true,
      baseUrl: settings.baseUrl,
      clientName: runtime.clientName,
      lastError: null,
      hasToken: true,
      hostersRev: this._ackedHostersRev,
      hostersUpdatedAt: runtime.hostersUpdatedAt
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
    this._clearFatalRestartTimer();
    this._clearHostersHeartbeatTimer();
    this._stopHeartbeatTimer();
    this._abortHeartbeatController();
    this._abortPollController();
    this._wakeBackoff();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    this._pendingForceLocalHosters = false;
    this._resumeReconnectRequested = false;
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
      if (options.forceLocalHosters) {
        this._pendingForceLocalHosters = true;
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
        hosters: latestSettings.hosters,
        hostersUpdatedAt: latestSettings.hostersUpdatedAt
      };
      const runtime = this._readRuntimeInfo(effectiveSettings);
      const sentHostersKey = serializeHosters(runtime.availableHosters, runtime.selectedHosters);
      const revBeforeHeartbeat = this._ackedHostersRev;
      const hb = await this._fetchJson(`${effectiveSettings.baseUrl}/api/cloud/mhu-bridge/heartbeat`, {
        method: 'POST',
        token: effectiveSettings.token,
        body: this._buildHeartbeatBody(runtime, { forceLocalHosters: options.forceLocalHosters === true }),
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
      const postSettings = this._readSettings();
      const postRuntime = this._readRuntimeInfo(postSettings);
      const postHostersKey = serializeHosters(postRuntime.availableHosters, postRuntime.selectedHosters);
      const syncPayload = extractHosterSyncPayload(hb.data);
      const localDivergedDuringForce = options.forceLocalHosters === true
        && !(syncPayload && syncPayload.hasSync)
        && (postHostersKey !== sentHostersKey || this._ackedHostersRev > revBeforeHeartbeat);
      if (localDivergedDuringForce) {
        this._runtimeHostersSnapshot = postHostersKey;
        this.scheduleHostersHeartbeat(this._hostersHeartbeatDebounceMs, { forceLocalHosters: true });
      } else {
        this._runtimeHostersSnapshot = serializeHosters(runtime.availableHosters, runtime.defaultHosters);
        await this._processIncomingHosterSync(hb.data, 'heartbeat');
      }
      if (signal.aborted || generation !== this._generation || !this._running || connectionEpoch !== this._connectionEpoch) return;
      const wasConnected = this._status.state === 'connected';
      const resolvedClientName = hb.data?.client?.name || runtime.clientName;
      const resolvedAccount = hb.data?.client?.accountUsername || this._status.accountUsername;
      this._updateStatus({
        state: 'connected',
        clientName: resolvedClientName,
        clientId: hb.data?.client?.id || this._status.clientId,
        accountUsername: resolvedAccount,
        lastSeenAt: hb.data?.client?.lastSeenAt || hb.data?.serverTime || new Date().toISOString(),
        lastError: null,
        hostersRev: this._ackedHostersRev
      });
      if (!wasConnected) {
        this._recoveryResetEpoch += 1;
        this._log('info', `Verbunden mit CloudDrop (${effectiveSettings.baseUrl}) als ${resolvedClientName}`);
        this._wakeBackoff();
      }
    } finally {
      if (this._heartbeatInFlightGen === generation) {
        this._heartbeatInFlightGen = null;
      }
      if (this._pendingForceHeartbeat) {
        const nextForceLocal = this._pendingForceLocalHosters;
        this._pendingForceHeartbeat = false;
        this._pendingForceLocalHosters = false;
        if (!signal.aborted && generation === this._generation && this._running && connectionEpoch === this._connectionEpoch) {
          void this._sendBackgroundHeartbeat(
            generation,
            this._activeSettings || settings,
            signal,
            { connectionEpoch, forceLocalHosters: nextForceLocal }
          );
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
    this._clearFatalRestartTimer();
    this._clearHostersHeartbeatTimer();
    this._stopHeartbeatTimer();
    this._abortHeartbeatController();
    this._abortPollController();
    this._wakeBackoff();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    this._pendingForceLocalHosters = false;
    this._resumeReconnectRequested = false;
    this._ackedHostersRev = 0;
    this._fatalRestartCount = 0;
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
    pendingPromises.push(this._closeDispatcher());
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
      hasToken: Boolean(settings.token),
      hostersRev: 0,
      hostersUpdatedAt: runtime.hostersUpdatedAt
    });
    return Promise.allSettled(pendingPromises).then(() => {});
  }

  reconfigure(options = {}) {
    this._clearFatalRestartTimer();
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
      if (this._status.state === 'error' || this._status.state === 'reconnecting') {
        this._wakeBackoff();
      }
      if (nextHostersKey !== this._runtimeHostersSnapshot || options.forceLocalHosters === true) {
        this._clearHostersHeartbeatTimer();
        this._runtimeHostersSnapshot = nextHostersKey;
        if (this._activeSettings) {
          this._activeSettings = {
            ...this._activeSettings,
            hosters: nextSettings.hosters,
            hostersUpdatedAt: nextSettings.hostersUpdatedAt
          };
        }
        if (this._abortController && !this._abortController.signal.aborted) {
          void this._sendBackgroundHeartbeat(
            this._generation,
            this._activeSettings || nextSettings,
            this._abortController.signal,
            {
              force: true,
              forceLocalHosters: options.forceLocalHosters === true,
              connectionEpoch: this._connectionEpoch
            }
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
    this._clearHostersHeartbeatTimer();
    this._stopHeartbeatTimer();
    this._abortHeartbeatController();
    this._abortPollController();
    this._wakeBackoff();
    this._effectiveSettingsSnapshot = null;
    this._runtimeHostersSnapshot = null;
    this._activeSettings = null;
    this._pendingForceHeartbeat = false;
    this._pendingForceLocalHosters = false;
    this._resumeReconnectRequested = false;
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
      this._ackedHostersRev = 0;
    }
    if (baseUrlChanged || tokenChanged || disablingOrCleared) {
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
        lastError: null,
        lastJobAt: null,
        lastJobSummary: null,
        hostersRev: 0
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
        if (response.status === 401 || response.status === 403) {
          const fallback = response.status === 403
            ? 'Zugriff auf CloudDrop Bridge verweigert (HTTP 403)'
            : 'Ungültiger oder widerrufener Bridge-Token';
          this._log('warn', `Ack für Job ${jobId} abgelehnt (HTTP ${response.status}): ${response.error || fallback}`);
          return { ok: false, unauthorized: true, error: response.error || fallback };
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

  _scheduleFatalRestart() {
    this._clearFatalRestartTimer();
    const settings = this._readSettings();
    if (!settings.enabled || !validateCloudDropBridgeToken(settings.token)) return;
    const baseDelay = this._backoffDelaysMs[
      Math.min(this._fatalRestartCount, Math.max(0, this._backoffDelaysMs.length - 1))
    ] || 2000;
    this._fatalRestartCount += 1;
    const delayMs = this._applyJitter(Math.min(30000, Math.max(100, baseDelay)));
    const expectedGeneration = this._generation;
    const timer = setTimeout(() => {
      this._fatalRestartTimer = null;
      if (expectedGeneration !== this._generation || this._running) return;
      if (this._status.state === 'unauthorized' || this._status.state === 'disabled') return;
      this.start();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._fatalRestartTimer = timer;
  }

  async _runLoop(generation, settings, signal, jobStopEpoch) {
    const isStale = () => signal.aborted || generation !== this._generation || !this._running;
    let consecutiveErrors = 0;
    let firstTransientErrorAt = 0;
    let fastPollStreak = 0;
    let needsInitialHeartbeat = true;
    let caughtFatalError = false;
    let seenRecoveryResetEpoch = this._recoveryResetEpoch;
    const fastPollThresholdMs = Math.min(1000, Math.floor(this._pollTimeoutSeconds * 200));

    try {
      while (!isStale()) {
        if (seenRecoveryResetEpoch !== this._recoveryResetEpoch) {
          seenRecoveryResetEpoch = this._recoveryResetEpoch;
          consecutiveErrors = 0;
          firstTransientErrorAt = 0;
        }
        if (needsInitialHeartbeat) {
          const latestSettings = this._readSettings();
          const effectiveSettings = {
            ...settings,
            hosters: latestSettings.hosters,
            hostersUpdatedAt: latestSettings.hostersUpdatedAt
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
              body: this._buildHeartbeatBody(runtime),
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
            if (consecutiveErrors === 1) firstTransientErrorAt = Date.now();
            const elapsed = firstTransientErrorAt ? (Date.now() - firstTransientErrorAt) : 0;
            const withinGrace = hb.isTransient === true
              && consecutiveErrors < this._errorThreshold
              && elapsed <= this._transientGraceWindowMs;
            this._log('warn', `Heartbeat fehlgeschlagen: ${hb.error}`);
            if (withinGrace) {
              this._updateStatus({
                state: 'reconnecting',
                lastError: null
              });
            } else {
              this._updateStatus({
                state: 'error',
                lastError: hb.error || 'Verbindung zu CloudDrop fehlgeschlagen'
              });
            }
            await this._sleepBackoff(this._computeBackoffMs(consecutiveErrors, hb.retryAfterMs), signal);
            continue;
          }
          consecutiveErrors = 0;
          firstTransientErrorAt = 0;
          this._fatalRestartCount = 0;
          needsInitialHeartbeat = false;
          this._connectionEpoch += 1;
          const activeEpoch = this._connectionEpoch;
          this._runtimeHostersSnapshot = serializeHosters(runtime.availableHosters, runtime.defaultHosters);
          await this._processIncomingHosterSync(hb.data, 'heartbeat');
          if (isStale()) break;
          const wasConnected = this._status.state === 'connected';
          const resolvedClientName = hb.data?.client?.name || runtime.clientName;
          const resolvedAccount = hb.data?.client?.accountUsername || this._status.accountUsername;
          this._updateStatus({
            state: 'connected',
            clientName: resolvedClientName,
            clientId: hb.data?.client?.id || this._status.clientId,
            accountUsername: resolvedAccount,
            lastSeenAt: hb.data?.client?.lastSeenAt || hb.data?.serverTime || new Date().toISOString(),
            lastError: null,
            hostersRev: this._ackedHostersRev
          });
          if (!wasConnected) {
            this._log('info', `Verbunden mit CloudDrop (${effectiveSettings.baseUrl}) als ${resolvedClientName}`);
          }
          this._startHeartbeatTimer(generation, effectiveSettings, signal, activeEpoch);
          if (this._pendingForceHeartbeat) {
            const nextForceLocal = this._pendingForceLocalHosters;
            this._pendingForceHeartbeat = false;
            this._pendingForceLocalHosters = false;
            void this._sendBackgroundHeartbeat(
              generation,
              this._activeSettings || effectiveSettings,
              signal,
              { connectionEpoch: activeEpoch, forceLocalHosters: nextForceLocal }
            );
          }
        }

        if (isStale()) break;

        const pollStartedAt = Date.now();
        const pollUrl = `${settings.baseUrl}/api/cloud/mhu-bridge/poll?timeout=${this._pollTimeoutSeconds}&ackedHostersRev=${this._ackedHostersRev}`;
        const pollController = new AbortController();
        this._pollController = pollController;
        const hasSignalAny = typeof AbortSignal.any === 'function';
        const pollSignal = hasSignalAny
          ? AbortSignal.any([signal, pollController.signal])
          : pollController.signal;
        let onLoopAbortForPoll = null;
        if (!hasSignalAny) {
          onLoopAbortForPoll = () => pollController.abort();
          signal.addEventListener('abort', onLoopAbortForPoll, { once: true });
        }
        let poll;
        try {
          poll = await this._fetchJson(pollUrl, {
            method: 'GET',
            token: settings.token,
            signal: pollSignal,
            timeoutMs: (this._pollTimeoutSeconds + 15) * 1000,
            retryStaleSocket: true
          });
        } finally {
          if (onLoopAbortForPoll) signal.removeEventListener('abort', onLoopAbortForPoll);
          if (this._pollController === pollController) {
            this._pollController = null;
          }
        }
        if (isStale()) break;

        if (poll.aborted && this._resumeReconnectRequested) {
          this._resumeReconnectRequested = false;
          consecutiveErrors = 0;
          firstTransientErrorAt = 0;
          fastPollStreak = 0;
          needsInitialHeartbeat = true;
          this._connectionEpoch += 1;
          this._stopHeartbeatTimer();
          this._abortHeartbeatController();
          this._updateStatus({
            state: 'reconnecting',
            lastError: null
          });
          continue;
        }

        if (poll.status === 401 || poll.status === 403) {
          const fallback = poll.status === 403
            ? 'Zugriff auf CloudDrop Bridge verweigert (HTTP 403)'
            : 'Ungültiger oder widerrufener Bridge-Token';
          this._handleUnauthorized(generation, poll.error || fallback, 'Polling');
          break;
        }

        if (!poll.ok) {
          consecutiveErrors += 1;
          if (consecutiveErrors === 1) firstTransientErrorAt = Date.now();
          fastPollStreak = 0;
          const elapsed = firstTransientErrorAt ? (Date.now() - firstTransientErrorAt) : 0;
          const withinGrace = poll.isTransient === true
            && consecutiveErrors < this._errorThreshold
            && elapsed <= this._transientGraceWindowMs;
          this._log('warn', `Polling fehlgeschlagen: ${poll.error}`);
          if (withinGrace) {
            if (consecutiveErrors >= 2 || !this._heartbeatTimer) {
              needsInitialHeartbeat = true;
              this._connectionEpoch += 1;
              this._stopHeartbeatTimer();
              this._abortHeartbeatController();
            }
            this._updateStatus({
              state: 'reconnecting',
              lastError: null
            });
          } else {
            needsInitialHeartbeat = true;
            this._connectionEpoch += 1;
            this._stopHeartbeatTimer();
            this._abortHeartbeatController();
            this._updateStatus({
              state: 'error',
              lastError: poll.error || 'Polling bei CloudDrop fehlgeschlagen'
            });
          }
          await this._sleepBackoff(this._computeBackoffMs(consecutiveErrors, poll.retryAfterMs), signal);
          continue;
        }

        consecutiveErrors = 0;
        firstTransientErrorAt = 0;
        this._fatalRestartCount = 0;
        const wasConnected = this._status.state === 'connected';
        this._updateStatus({
          state: 'connected',
          lastSeenAt: poll.data?.serverTime || new Date().toISOString(),
          lastError: null
        });
        if (!wasConnected) {
          this._log('info', `Verbunden mit CloudDrop (${settings.baseUrl})`);
        }

        const appliedHosterSync = await this._processIncomingHosterSync(poll.data, 'poll');
        if (isStale()) break;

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
        if (unauthorizedDuringAck || isStale()) break;

        if (poll.data?.draining === true) {
          fastPollStreak = 0;
          const rawRetry = Number(poll.data?.retryAfterMs);
          const drainDelayMs = Number.isFinite(rawRetry) && rawRetry > 0
            ? Math.min(MAX_RETRY_AFTER_MS, Math.floor(rawRetry))
            : DEFAULT_DRAIN_RETRY_AFTER_MS;
          this._log('info', `CloudDrop-Server fährt sauber herunter, erneutes Polling in ${drainDelayMs} ms`);
          await this._sleepBackoff(drainDelayMs, signal);
          continue;
        }

        if (jobs.length === 0 && !appliedHosterSync) {
          const pollElapsedMs = Date.now() - pollStartedAt;
          if (pollElapsedMs < fastPollThresholdMs) {
            fastPollStreak += 1;
            const fastDelay = this._computeBackoffMs(fastPollStreak);
            await this._sleepBackoff(fastDelay, signal);
          } else {
            fastPollStreak = 0;
          }
        } else {
          fastPollStreak = 0;
        }
      }
    } catch (error) {
      if (!isStale()) {
        caughtFatalError = true;
        const message = redactBridgeSecrets(error?.message || String(error || 'Unerwarteter Bridge-Fehler'));
        this._log('error', `Bridge-Schleife abgestürzt: ${message}`);
        this._updateStatus({
          state: 'error',
          lastError: message
        });
      }
    } finally {
      if (generation === this._generation) {
        this._clearHostersHeartbeatTimer();
        this._stopHeartbeatTimer();
        this._abortHeartbeatController();
        this._abortPollController();
        this._wakeBackoff();
        this._running = false;
        this._abortController = null;
        this._loopPromise = null;
        if (caughtFatalError) {
          this._scheduleFatalRestart();
        }
      }
    }
  }
}

module.exports = {
  CloudDropBridgeClient,
  CLOUDDROP_BRIDGE_HOSTER_LABELS,
  DEFAULT_CLOUDDROP_BRIDGE_SETTINGS,
  DEFAULT_POLL_TIMEOUT_SECONDS,
  DEFAULT_BACKOFF_DELAYS_MS,
  normalizeHosterList,
  resolveBridgeSelectedHosters,
  buildBridgeHosterLabels,
  normalizeCloudDropBridgeSettings,
  validateCloudDropBridgeToken,
  validateCloudDropBridgeBaseUrl,
  redactBridgeSecrets
};
