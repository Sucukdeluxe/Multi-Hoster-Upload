'use strict';

const { redactMegaUrl } = require('./mega-metadata');
const { isStorageExhaustedMessage } = require('./account-rotation');

const BYSE_API_BASE = 'https://api.byse.sx';
const BYSE_WEB_BASE = 'https://byse.sx';
const BYSE_REMOTE_ADD_URL = `${BYSE_API_BASE}/remote/add`;
const BYSE_REMOTE_STATUS_URL = `${BYSE_API_BASE}/remote/status`;
const BYSE_REMOTE_REMOVE_URL = `${BYSE_API_BASE}/remote/remove`;
const BYSE_FILE_INFO_URL = `${BYSE_API_BASE}/file/info`;

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_MAX_WAIT_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function redactSecret(text, secret) {
  let str = String(text || '');
  if (secret) {
    const s = String(secret);
    str = str.replaceAll(s, '<redacted>').replaceAll(encodeURIComponent(s), '<redacted>');
  }
  return str.replace(/https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/[^\s"'`<>]+/gi, (m) => redactMegaUrl(m));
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

function classifyByseRemoteError(rawMessage, options = {}) {
  const secret = options.apiKey || '';
  const httpStatus = Number(options.httpStatus) || 0;
  const message = redactSecret(rawMessage || 'BYSE Remote Upload fehlgeschlagen', secret);
  const err = new Error(message);

  if (isStorageExhaustedMessage(message)) {
    err.storageFull = true;
    err.storageExhausted = true;
    err.accountError = true;
    err.remoteErrorCode = 'storageFull';
    return err;
  }

  if (
    httpStatus === 429
    || /\b429\b|rate[- ]?limit|too many requests/i.test(message)
    || /quota\s*(?:exceeded|reached|full|voll|überschritten)/i.test(message)
  ) {
    err.accountError = true;
    err.remoteErrorCode = 'rateLimit';
    return err;
  }

  if (
    httpStatus === 401
    || httpStatus === 403
    || /\b(?:401|403)\b|invalid key|invalid api key|invalid api-key|wrong auth|unauthori[sz]ed|not authorized|forbidden/i.test(message)
  ) {
    err.accountError = true;
    err.remoteErrorCode = 'authError';
    return err;
  }

  if (/\b(?:banned|suspended|disabled|gesperrt|deaktiviert)\b/i.test(message)) {
    err.accountError = true;
    err.remoteErrorCode = 'accountDisabled';
    return err;
  }

  if (/already in upload queue/i.test(message)) {
    err.remoteErrorCode = 'alreadyQueued';
    return err;
  }

  if (httpStatus >= 500) {
    err.transientNetwork = true;
  }
  err.remoteErrorCode = 'remoteFailed';
  return err;
}

async function fetchJsonWithTimeout(url, options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const signal = options.signal || null;
  const apiKey = options.apiKey || '';
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : REQUEST_TIMEOUT_MS;

  if (signal && signal.aborted) throw createAbortError();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw classifyByseRemoteError(`BYSE API-Antwort war kein JSON (HTTP ${res.status})`, {
        apiKey,
        httpStatus: res.status
      });
    }
    return { res, data };
  } catch (err) {
    if (signal && signal.aborted) throw createAbortError();
    if (err && err.name === 'AbortError') {
      const timeoutErr = new Error('BYSE API Zeitüberschreitung');
      timeoutErr.transientNetwork = true;
      timeoutErr.remoteErrorCode = 'remoteFailed';
      throw timeoutErr;
    }
    if (err && err.message && apiKey) {
      err.message = redactSecret(err.message, apiKey);
    }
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

  const url = `${BYSE_REMOTE_ADD_URL}?key=${encodeURIComponent(key)}&url=${encodeURIComponent(targetUrl)}`;
  const { res, data } = await fetchJsonWithTimeout(url, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    apiKey: key
  });

  const apiStatus = Number(data?.status) || 0;
  if (res.status < 200 || res.status >= 300 || apiStatus >= 400) {
    const msg = data?.msg || data?.message || data?.error || `BYSE Remote Upload fehlgeschlagen (HTTP ${res.status})`;
    throw classifyByseRemoteError(msg, { apiKey: key, httpStatus: apiStatus || res.status });
  }

  const src = data?.result && typeof data.result === 'object' ? data.result : data;
  const fileCode = String(
    src?.filecode ?? src?.file_code ?? src?.fileCode ?? data?.filecode ?? data?.file_code ?? ''
  ).trim();

  if (!fileCode) {
    const msg = data?.msg || data?.message || 'BYSE Remote Upload lieferte keinen file_code';
    throw classifyByseRemoteError(msg, { apiKey: key, httpStatus: res.status });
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

  const url = `${BYSE_REMOTE_REMOVE_URL}?key=${encodeURIComponent(key)}&file_code=${encodeURIComponent(code)}`;
  try {
    await fetchJsonWithTimeout(url, {
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      apiKey: key
    });
    return true;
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

  const url = `${BYSE_FILE_INFO_URL}?key=${encodeURIComponent(key)}&file_code=${encodeURIComponent(code)}`;
  const { res, data } = await fetchJsonWithTimeout(url, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    apiKey: key
  });

  const topStatus = Number(data?.status ?? res.status) || res.status;
  const rawResult = Array.isArray(data?.result) ? data.result[0] : data?.result;
  const item = rawResult && typeof rawResult === 'object' ? rawResult : null;
  const itemStatus = item && item.status !== undefined ? Number(item.status) : topStatus;
  const returnedCode = String(item?.filecode ?? item?.file_code ?? item?.fileCode ?? '').trim();

  const exists = res.status >= 200
    && res.status < 300
    && topStatus === 200
    && item !== null
    && (!Number.isFinite(itemStatus) || itemStatus === 200)
    && (!returnedCode || returnedCode.toLowerCase() === code.toLowerCase());

  return {
    exists,
    status: itemStatus || topStatus,
    fileCode: returnedCode || code,
    title: String(item?.title || item?.name || '').trim(),
    canplay: Number(item?.canplay) || 0,
    fileLength: Number(item?.file_length ?? item?.length) || 0,
    raw: data
  };
}

function findByseStatusEntry(payload, fileCode) {
  const result = payload?.result;
  if (Array.isArray(result)) {
    if (result.length === 0) return { listEmpty: true, entry: null };
    const matched = result.find(item => {
      const code = String(item?.filecode ?? item?.file_code ?? item?.fileCode ?? '').trim();
      return code && code.toLowerCase() === fileCode.toLowerCase();
    });
    if (matched) return { listEmpty: false, entry: matched };
    if (result.length === 1) {
      const singleCode = String(result[0]?.filecode ?? result[0]?.file_code ?? result[0]?.fileCode ?? '').trim();
      if (!singleCode) return { listEmpty: false, entry: result[0] };
    }
    return { listEmpty: true, entry: null };
  }
  if (result && typeof result === 'object') {
    const objCode = String(result?.filecode ?? result?.file_code ?? result?.fileCode ?? '').trim();
    if (!objCode || objCode.toLowerCase() === fileCode.toLowerCase()) {
      return { listEmpty: false, entry: result };
    }
    return { listEmpty: true, entry: null };
  }
  return { listEmpty: true, entry: null };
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
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const signal = options.signal || null;
  const onDetail = typeof options.onDetail === 'function' ? options.onDetail : null;

  const deadline = now() + maxWaitMs;
  let emptyInfoRetries = 0;

  while (now() <= deadline) {
    if (signal && signal.aborted) {
      await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl });
      throw createAbortError();
    }

    const statusUrl = `${BYSE_REMOTE_STATUS_URL}?key=${encodeURIComponent(key)}&file_code=${encodeURIComponent(code)}`;
    const { res, data } = await fetchJsonWithTimeout(statusUrl, {
      fetchImpl,
      signal,
      apiKey: key
    });

    const apiStatus = Number(data?.status) || 0;
    if (res.status < 200 || res.status >= 300 || apiStatus >= 400) {
      const msg = data?.msg || data?.message || `BYSE Remote Status fehlgeschlagen (HTTP ${res.status})`;
      const err = classifyByseRemoteError(msg, { apiKey: key, httpStatus: apiStatus || res.status });
      if (err.accountError) throw err;
      if (now() >= deadline) throw err;
      await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())), signal);
      continue;
    }

    const { listEmpty, entry } = findByseStatusEntry(data, code);
    const entryStatus = String(entry?.status || '').trim();
    const entryError = String(entry?.error || '').trim();

    if (entry && (/^(error|failed|fail)$/i.test(entryStatus) || entryError !== '')) {
      await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl });
      throw classifyByseRemoteError(entryError || `BYSE Remote Upload Status: ${entryStatus}`, {
        apiKey: key
      });
    }

    const completedSignal = listEmpty || /^(done|complete|completed|ok|finished)$/i.test(entryStatus);
    if (completedSignal) {
      const info = await fetchByseFileInfo(key, code, { fetchImpl, signal });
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

      emptyInfoRetries += 1;
      if (emptyInfoRetries >= 3) {
        await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl });
        throw classifyByseRemoteError(
          `BYSE Datei ${code} nach Remote Upload nicht in /file/info gefunden`,
          { apiKey: key }
        );
      }
    } else if (entry && onDetail) {
      try {
        onDetail({
          fileCode: code,
          status: entryStatus || 'WORKING',
          progress: Number(entry.progress) || 0,
          error: ''
        });
      } catch {}
    }

    if (now() >= deadline) break;
    try {
      await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())), signal);
    } catch (sleepErr) {
      if (sleepErr && sleepErr.name === 'AbortError') {
        await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl });
      }
      throw sleepErr;
    }
  }

  await removeByseRemoteQueueItem(account, code, { apiKey: key, fetchImpl });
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
