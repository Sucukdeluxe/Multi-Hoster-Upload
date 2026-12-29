'use strict';

const { redactMegaUrl } = require('./mega-metadata');
const { isStorageExhaustedMessage } = require('./account-rotation');

const BYSE_API_BASE = 'https://api.byse.sx/v2';
const BYSE_WEB_BASE = 'https://byse.sx';
const BYSE_REMOTE_ADD_URL = `${BYSE_API_BASE}/remote-uploads`;
const BYSE_REMOTE_STATUS_URL = `${BYSE_API_BASE}/remote-uploads`;
const BYSE_REMOTE_REMOVE_URL = `${BYSE_API_BASE}/remote-uploads`;
const BYSE_FILE_INFO_URL = `${BYSE_API_BASE}/files`;

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_MAX_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_MISSING_GRACE_MS = 15000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const CANCEL_CLEANUP_TIMEOUT_MS = 3000;

const STORAGE_ERROR_CODES = new Set(['no_space', 'space']);
const RATE_LIMIT_ERROR_CODES = new Set(['too_many_requests', 'too_many_at_once', 'queue_full']);
const AUTH_ERROR_CODES = new Set(['key_missing', 'key_invalid', 'key_in_address']);
const DISABLED_ERROR_CODES = new Set([
  'account_banned',
  'account_not_confirmed',
  'account_disabled',
  'address_banned',
  'remote_uploads_off',
  'banned'
]);
const REJECTED_FILE_CODES = new Set([
  'invalid_link',
  'not_video',
  'too_big',
  'file_too_big',
  'too_long',
  'too_short',
  'broken_file',
  'incomplete_file'
]);
const TRANSIENT_ERROR_CODES = new Set([
  'server_error',
  'file_server',
  'no_upload_server',
  'maintenance',
  'timeout',
  'not_done'
]);

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '');
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v.join(', ') : String(v || '');
    }
  }
  return '';
}

function isCloudflareChallenge(statusCode, headers, bodyText) {
  const cfMitigated = getHeader(headers, 'cf-mitigated');
  if (/challenge/i.test(cfMitigated)) return true;
  const text = String(bodyText || '');
  if (
    /just a moment\.\.\./i.test(text)
    || /attention required!\s*\|\s*cloudflare/i.test(text)
    || /\/cdn-cgi\/challenge-platform/i.test(text)
    || /cf-browser-verification|__cf_chl_/i.test(text)
    || /enable javascript and cookies to continue/i.test(text)
  ) {
    return true;
  }
  const contentType = getHeader(headers, 'content-type').toLowerCase();
  const isHtml = contentType.includes('text/html') || /^\s*<!doctype html|^\s*<html\b/i.test(text);
  if (isHtml && [403, 503, 520, 521, 522, 523, 524, 525, 526, 530].includes(Number(statusCode))) {
    const server = getHeader(headers, 'server').toLowerCase();
    const cfRay = getHeader(headers, 'cf-ray');
    if (server.includes('cloudflare') || cfRay || /cloudflare/i.test(text)) return true;
  }
  return false;
}

function redactSecret(text, secret) {
  let str = String(text || '');
  if (secret) {
    const s = String(secret);
    str = str.replaceAll(s, '<redacted>').replaceAll(encodeURIComponent(s), '<redacted>');
  }
  return str.replace(/https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/[^\s"'`<>]+/gi, (m) => redactMegaUrl(m));
}

function redactErrorSecrets(err, secret, maxDepth = 5) {
  let current = err;
  const seen = new Set();
  for (let depth = 0; current && typeof current === 'object' && depth <= maxDepth; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (typeof current.message === 'string' && current.message) {
      try {
        current.message = redactSecret(current.message, secret);
      } catch {}
    }
    current = current.cause;
  }
}

function resolveApiKey(account, options = {}) {
  if (typeof options.apiKey === 'string' && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  if (typeof account === 'string' && account.trim()) {
    return account.trim();
  }
  if (account && typeof account === 'object' && typeof account.apiKey === 'string' && account.apiKey.trim()) {
    return account.apiKey.trim();
  }
  return '';
}

function extractV2Error(data) {
  if (data && typeof data.error === 'object' && data.error !== null) {
    return {
      code: String(data.error.code || '').trim().toLowerCase(),
      message: String(data.error.message || '').trim()
    };
  }
  return {
    code: '',
    message: String(data?.message || data?.msg || (typeof data?.error === 'string' ? data.error : '') || '').trim()
  };
}

function classifyByseRemoteError(rawMessage, options = {}) {
  const secret = options.apiKey || '';
  const httpStatus = Number(options.httpStatus) || 0;
  const errorCode = String(options.errorCode || '').trim().toLowerCase();
  const message = redactSecret(rawMessage || 'BYSE Remote Upload fehlgeschlagen', secret);
  const err = new Error(message);
  if (httpStatus) err.httpStatus = httpStatus;
  if (errorCode) err.apiErrorCode = errorCode;

  if (STORAGE_ERROR_CODES.has(errorCode) || httpStatus === 507 || isStorageExhaustedMessage(message)) {
    err.storageFull = true;
    err.storageExhausted = true;
    err.accountError = true;
    err.remoteErrorCode = 'storageFull';
    return err;
  }

  if (
    RATE_LIMIT_ERROR_CODES.has(errorCode)
    || httpStatus === 429
    || /\b429\b|rate[- ]?limit|too many requests/i.test(message)
    || /quota\s*(?:exceeded|reached|full|voll|überschritten)/i.test(message)
  ) {
    err.accountError = true;
    err.remoteErrorCode = 'rateLimit';
    return err;
  }

  if (
    AUTH_ERROR_CODES.has(errorCode)
    || httpStatus === 401
    || /\b401\b|invalid key|invalid api key|invalid api-key|wrong auth|unauthori[sz]ed|not authorized/i.test(message)
  ) {
    err.accountError = true;
    err.remoteErrorCode = 'authError';
    return err;
  }

  if (
    DISABLED_ERROR_CODES.has(errorCode)
    || httpStatus === 403
    || /\b403\b|forbidden|\b(?:banned|suspended|disabled|gesperrt|deaktiviert)\b/i.test(message)
  ) {
    err.accountError = true;
    err.remoteErrorCode = 'accountDisabled';
    return err;
  }

  if (errorCode === 'already_waiting' || /already in upload queue/i.test(message)) {
    err.remoteErrorCode = 'alreadyQueued';
    return err;
  }

  if (REJECTED_FILE_CODES.has(errorCode) || httpStatus === 413) {
    err.fileRejected = true;
    err.remoteErrorCode = 'remoteFailed';
    return err;
  }

  if (TRANSIENT_ERROR_CODES.has(errorCode) || httpStatus >= 500) {
    err.transientNetwork = true;
  }
  err.remoteErrorCode = 'remoteFailed';
  return err;
}

async function readFetchTextCapped(res, signal, maxBytes = MAX_ERROR_BODY_BYTES) {
  if (!res) return '';
  const contentType = getHeader(res.headers, 'content-type');
  const isExpectedJson = res.status >= 200 && res.status < 300 && /json/i.test(contentType);
  if (isExpectedJson || !res.body || typeof res.body.getReader !== 'function') {
    const text = typeof res.text === 'function' ? await res.text() : '';
    return isExpectedJson ? text : text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const onAbort = () => { reader.cancel().catch(() => {}); };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throw createAbortError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (total + buf.length > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(buf.subarray(0, remaining));
        truncated = true;
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (truncated) {
      await reader.cancel().catch(() => {});
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchJsonWithTimeout(url, options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const signal = options.signal || null;
  const apiKey = options.apiKey || '';
  const method = options.method || 'GET';
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : REQUEST_TIMEOUT_MS;

  if (signal && signal.aborted) throw createAbortError();

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  try {
    const fetchOpts = {
      method,
      headers,
      signal: controller.signal
    };
    if (options.body !== undefined) fetchOpts.body = options.body;

    const res = await fetchImpl(url, fetchOpts);
    const text = await readFetchTextCapped(res, controller.signal, MAX_ERROR_BODY_BYTES);
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      if (res.status === 507 || isStorageExhaustedMessage(text)) {
        throw classifyByseRemoteError(`BYSE API-Antwort war kein JSON (HTTP ${res.status})`, {
          apiKey,
          httpStatus: 507
        });
      }
      if (isCloudflareChallenge(res.status, res.headers, text) || res.status === 200 || res.status >= 500) {
        const transientErr = new Error(
          isCloudflareChallenge(res.status, res.headers, text)
            ? `BYSE API lieferte Cloudflare-Schutzseite (HTTP ${res.status})`
            : `BYSE API-Antwort war kein JSON (HTTP ${res.status})`
        );
        transientErr.transientNetwork = true;
        transientErr.remoteErrorCode = 'remoteFailed';
        throw transientErr;
      }
      throw classifyByseRemoteError(`BYSE API-Antwort war kein JSON (HTTP ${res.status})`, {
        apiKey,
        httpStatus: res.status
      });
    }
    if (!data || typeof data !== 'object') {
      data = {};
    }
    return { res, data };
  } catch (err) {
    if (signal && signal.aborted) throw createAbortError();
    if (timedOut || (err && err.name === 'AbortError')) {
      const timeoutErr = new Error('BYSE API Zeitüberschreitung');
      timeoutErr.transientNetwork = true;
      timeoutErr.remoteErrorCode = 'remoteFailed';
      throw timeoutErr;
    }
    redactErrorSecrets(err, apiKey);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(createAbortError());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildByseResult(fileCode) {
  const code = String(fileCode || '').trim();
  return {
    file_code: code,
    download_url: `${BYSE_WEB_BASE}/d/${code}`,
    embed_url: `${BYSE_WEB_BASE}/e/${code}`
  };
}

async function submitByseRemoteUpload(account, sourceUrl, options = {}) {
  const key = resolveApiKey(account, options);
  if (!key) {
    const err = new Error('BYSE Remote Upload: API-Key fehlt');
    err.accountError = true;
    throw err;
  }

  const targetUrl = String(sourceUrl || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    throw new Error('BYSE Remote Upload: Ungültige Quell-URL');
  }

  const linkEntry = { url: targetUrl };
  if (typeof options.title === 'string' && options.title.trim()) {
    linkEntry.title = options.title.trim();
  }

  const { res, data } = await fetchJsonWithTimeout(BYSE_REMOTE_ADD_URL, {
    method: 'POST',
    body: JSON.stringify({ links: [linkEntry] }),
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    apiKey: key
  });

  const v2Err = extractV2Error(data);
  if (res.status < 200 || res.status >= 300 || (data.error && typeof data.error === 'object')) {
    const msg = v2Err.message || `BYSE Remote Upload fehlgeschlagen (HTTP ${res.status})`;
    throw classifyByseRemoteError(msg, { apiKey: key, httpStatus: res.status, errorCode: v2Err.code });
  }

  const item = Array.isArray(data.data) ? data.data[0] : (data.data && typeof data.data === 'object' ? data.data : null);
  if (item && (item.state === 'refused' || (item.error && typeof item.error === 'object'))) {
    const itemErr = extractV2Error(item);
    throw classifyByseRemoteError(
      itemErr.message || `BYSE Remote Upload abgelehnt (${itemErr.code || 'refused'})`,
      { apiKey: key, httpStatus: res.status, errorCode: itemErr.code }
    );
  }

  const fileCode = String(item?.code || '').trim();
  if (!fileCode) {
    const msg = v2Err.message || 'BYSE Remote Upload lieferte keinen file_code';
    throw classifyByseRemoteError(msg, { apiKey: key, httpStatus: res.status, errorCode: v2Err.code });
  }

  return {
    fileCode,
    accountId: account && typeof account === 'object' ? (account.id || null) : null,
    submittedAt: Date.now()
  };
}

async function removeByseRemoteQueueItem(account, fileCode, options = {}) {
  const key = resolveApiKey(account, options);
  const code = String(fileCode || '').trim();
  if (!key || !code) return false;

  const url = `${BYSE_REMOTE_REMOVE_URL}/${encodeURIComponent(code)}`;
  try {
    const { res } = await fetchJsonWithTimeout(url, {
      method: 'DELETE',
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      apiKey: key,
      timeoutMs: options.timeoutMs
    });
    return (res.status >= 200 && res.status < 300) || res.status === 404;
  } catch {
    return false;
  }
}

async function fetchByseFileInfo(apiKey, fileCode, options = {}) {
  const key = String(apiKey || '').trim();
  const code = String(fileCode || '').trim();
  if (!key || !code) {
    return { exists: false, status: 400, fileCode: code, title: '', canplay: 0, fileLength: 0, raw: null };
  }

  const url = `${BYSE_FILE_INFO_URL}/${encodeURIComponent(code)}`;
  const { res, data } = await fetchJsonWithTimeout(url, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    apiKey: key
  });

  const v2Err = extractV2Error(data);
  if (res.status === 404 || v2Err.code === 'file_not_found') {
    return { exists: false, status: 404, fileCode: code, title: '', canplay: 0, fileLength: 0, raw: data };
  }
  if (res.status < 200 || res.status >= 300 || (data.error && typeof data.error === 'object')) {
    const msg = v2Err.message || `BYSE File-Info fehlgeschlagen (HTTP ${res.status})`;
    throw classifyByseRemoteError(msg, { apiKey: key, httpStatus: res.status, errorCode: v2Err.code });
  }

  const item = data?.data && typeof data.data === 'object' && !Array.isArray(data.data)
    ? data.data
    : null;
  const returnedCode = String(item?.code || '').trim();
  const fileStatus = String(item?.status || '').trim().toLowerCase();
  const validStatus = fileStatus === '' || fileStatus === 'ready' || fileStatus === 'processing';

  const exists = res.status >= 200
    && res.status < 300
    && item !== null
    && validStatus
    && returnedCode !== ''
    && returnedCode.toLowerCase() === code.toLowerCase();

  return {
    exists,
    status: res.status,
    fileCode: returnedCode || code,
    title: String(item?.title || item?.file_name || '').trim(),
    canplay: fileStatus === 'ready' ? 1 : 0,
    fileLength: Number(item?.length_seconds) || 0,
    fileStatus,
    raw: data
  };
}

async function pollByseRemoteUpload(account, fileCode, options = {}) {
  const key = resolveApiKey(account, options);
  const code = String(fileCode || '').trim();
  if (!key) {
    const err = new Error('BYSE Remote Poll: API-Key fehlt');
    err.accountError = true;
    throw err;
  }
  if (!code) throw new Error('BYSE Remote Poll: fileCode fehlt');

  const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
  const maxWaitMs = Math.max(100, Number(options.maxWaitMs) || DEFAULT_MAX_WAIT_MS);
  const missingGraceMs = options.missingGraceMs !== undefined && Number.isFinite(Number(options.missingGraceMs))
    ? Math.max(0, Number(options.missingGraceMs))
    : DEFAULT_MISSING_GRACE_MS;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const signal = options.signal || null;
  const onDetail = typeof options.onDetail === 'function' ? options.onDetail : null;

  const startedAt = now();
  const deadline = startedAt + maxWaitMs;
  let seenInStatus = false;
  let emptyInfoRetries = 0;
  let cancelCleanupFired = false;

  const fireCancelCleanup = () => {
    if (cancelCleanupFired) return;
    cancelCleanupFired = true;
    removeByseRemoteQueueItem(account, code, {
      apiKey: key,
      fetchImpl,
      timeoutMs: CANCEL_CLEANUP_TIMEOUT_MS
    }).catch(() => {});
  };

  const sleepNext = async () => {
    try {
      await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())), signal);
    } catch (sleepErr) {
      if (sleepErr && sleepErr.name === 'AbortError') {
        fireCancelCleanup();
      }
      throw sleepErr;
    }
  };

  while (now() <= deadline) {
    if (signal && signal.aborted) {
      fireCancelCleanup();
      throw createAbortError();
    }

    const statusUrl = `${BYSE_REMOTE_STATUS_URL}/${encodeURIComponent(code)}`;
    let res;
    let data;
    try {
      ({ res, data } = await fetchJsonWithTimeout(statusUrl, {
        fetchImpl,
        signal,
        apiKey: key
      }));
    } catch (statusErr) {
      if ((signal && signal.aborted) || (statusErr && statusErr.name === 'AbortError')) {
        fireCancelCleanup();
        throw createAbortError();
      }
      if (statusErr && statusErr.accountError) throw statusErr;
      if (now() >= deadline) {
        fireCancelCleanup();
        throw statusErr;
      }
      await sleepNext();
      continue;
    }

    const v2Err = extractV2Error(data);
    const isNotFound = res.status === 404 || v2Err.code === 'remote_upload_not_found';

    if (!isNotFound && (res.status < 200 || res.status >= 300 || (data.error && typeof data.error === 'object'))) {
      const msg = v2Err.message || `BYSE Remote Status fehlgeschlagen (HTTP ${res.status})`;
      const err = classifyByseRemoteError(msg, { apiKey: key, httpStatus: res.status, errorCode: v2Err.code });
      if (err.accountError) throw err;
      if (now() >= deadline) {
        fireCancelCleanup();
        throw err;
      }
      await sleepNext();
      continue;
    }

    const entry = !isNotFound && data?.data && typeof data.data === 'object' && !Array.isArray(data.data)
      ? data.data
      : null;
    const entryState = String(entry?.state || '').trim().toLowerCase();

    if (entry) {
      seenInStatus = true;
    }

    if (entry && entryState === 'failed') {
      const reason = String(entry.reason || '').trim().toLowerCase();
      const message = String(entry.message || '').trim();
      await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl, timeoutMs: 5000 });
      throw classifyByseRemoteError(
        message || (reason ? `BYSE Remote Upload fehlgeschlagen (${reason})` : 'BYSE Remote Upload fehlgeschlagen'),
        { apiKey: key, errorCode: reason }
      );
    }

    const explicitDone = Boolean(entry) && entryState === 'done';
    const completedSignal = isNotFound || !entry || explicitDone;
    if (completedSignal) {
      let info;
      try {
        info = await fetchByseFileInfo(key, code, { fetchImpl, signal });
      } catch (infoErr) {
        if ((signal && signal.aborted) || (infoErr && infoErr.name === 'AbortError')) {
          fireCancelCleanup();
          throw createAbortError();
        }
        if (infoErr && infoErr.accountError) throw infoErr;
        if (now() >= deadline) {
          fireCancelCleanup();
          throw infoErr;
        }
        await sleepNext();
        continue;
      }

      if (info.exists) {
        if (onDetail) {
          try {
            onDetail({
              fileCode: code,
              status: 'DONE',
              progress: 100,
              error: ''
            });
          } catch {}
        }
        return buildByseResult(info.fileCode || code);
      }

      if (explicitDone || seenInStatus || now() - startedAt >= missingGraceMs) {
        emptyInfoRetries += 1;
        if (emptyInfoRetries >= 3) {
          await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl, timeoutMs: 5000 });
          throw classifyByseRemoteError(
            `BYSE Datei ${code} nach Remote Upload nicht in /v2/files/${code} gefunden`,
            { apiKey: key }
          );
        }
      }
    } else if (entry) {
      emptyInfoRetries = 0;
      if (onDetail) {
        try {
          onDetail({
            fileCode: code,
            status: (entryState || 'running').toUpperCase(),
            progress: Number(entry.progress) || 0,
            error: ''
          });
        } catch {}
      }
    }

    if (now() >= deadline) break;
    await sleepNext();
  }

  await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl, timeoutMs: 5000 });
  const timeoutErr = classifyByseRemoteError(`BYSE Remote Upload für ${code} hat das Zeitlimit überschritten`, {
    apiKey: key
  });
  timeoutErr.timedOut = true;
  throw timeoutErr;
}

module.exports = {
  BYSE_API_BASE,
  BYSE_WEB_BASE,
  BYSE_REMOTE_ADD_URL,
  BYSE_REMOTE_STATUS_URL,
  BYSE_REMOTE_REMOVE_URL,
  BYSE_FILE_INFO_URL,
  classifyByseRemoteError,
  submitByseRemoteUpload,
  removeByseRemoteQueueItem,
  fetchByseFileInfo,
  pollByseRemoteUpload
};
