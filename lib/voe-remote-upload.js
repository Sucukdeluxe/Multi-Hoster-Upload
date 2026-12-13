'use strict';

const crypto = require('crypto');
const VoeUploader = require('./voe-upload');
const { redactMegaUrl } = require('./mega-metadata');
const { parseVoeAccountStorage, isVoeStorageFull } = require('./voe-account-storage');
const { isStorageExhaustedMessage } = require('./account-rotation');

const VOE_BASE_URL = 'https://voe.sx';
const VOE_SETTINGS_URL = `${VOE_BASE_URL}/settings`;
const VOE_REMOTE_SUBMIT_URL = `${VOE_BASE_URL}/api/upload/url`;
const VOE_REMOTE_LIST_URL = `${VOE_BASE_URL}/api/upload/url/list`;
const VOE_REMOTE_DELETE_URL = `${VOE_BASE_URL}/api/upload/url/delete`;
const VOE_FILE_INFO_URL = `${VOE_BASE_URL}/api/file/info`;

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_MAX_WAIT_MS = 45 * 60 * 1000;
const DEFAULT_ENCODING_POLL_INTERVAL_MS = 15000;
const DEFAULT_MISSING_GRACE_MS = 15000;
const REQUEST_TIMEOUT_MS = 30 * 1000;

const PLACEHOLDER_KEYS = new Set([
  'your_api_key',
  'your-api-key',
  'api_key',
  'apikey',
  'example',
  'null',
  'undefined',
  'none'
]);

const voeApiKeyCache = new Map();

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

function hashAccountKey(apiKey) {
  return `key:${crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16)}`;
}

function isValidApiKeyCandidate(candidate) {
  const val = String(candidate || '').trim();
  if (val.length < 16 || val.length > 128) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(val)) return false;
  if (PLACEHOLDER_KEYS.has(val.toLowerCase())) return false;
  return true;
}

function extractVoeApiKeyFromHtml(html) {
  const src = String(html || '');
  if (!src) return null;

  const inputTagMatches = src.match(/<input\b[^>]{1,600}>/gi) || [];
  for (const tag of inputTagMatches) {
    if (!/\b(?:name|id)\s*=\s*["'][^"']{0,40}api[_-]?key[^"']{0,40}["']/i.test(tag)) continue;
    const valMatch = tag.match(/\bvalue\s*=\s*["']([A-Za-z0-9_-]{16,128})["']/i);
    if (valMatch && isValidApiKeyCandidate(valMatch[1])) return valMatch[1];
  }

  const labelIdx = src.search(/api[\s_-]*key/i);
  if (labelIdx !== -1) {
    const windowSlice = src.slice(labelIdx, labelIdx + 1200);
    const patterns = [
      /\bvalue\s*=\s*["']([A-Za-z0-9_-]{16,128})["']/i,
      /\bdata-clipboard-text\s*=\s*["']([A-Za-z0-9_-]{16,128})["']/i,
      /<code\b[^>]{0,120}>([A-Za-z0-9_-]{16,128})<\/code>/i,
      /["']?api_?key["']?\s*[:=]\s*["']([A-Za-z0-9_-]{16,128})["']/i
    ];
    for (const pattern of patterns) {
      const m = windowSlice.match(pattern);
      if (m && isValidApiKeyCandidate(m[1])) return m[1];
    }
  }

  const urlKeyMatch = src.match(/voe\.sx\/api\/[a-z0-9/_-]{1,60}\?key=([A-Za-z0-9_-]{16,128})/i);
  if (urlKeyMatch && isValidApiKeyCandidate(urlKeyMatch[1])) return urlKeyMatch[1];

  return null;
}

function createVoeStorageFullError(storage) {
  const detail = storage && storage.used && storage.total
    ? ` (${storage.used.value} ${storage.used.unit} von ${storage.total.value} ${storage.total.unit})`
    : '';
  const err = new Error(`VOE Remote Upload-Fehler: Maximum storage space of the account used up.${detail}`);
  err.storageFull = true;
  err.storageExhausted = true;
  err.accountError = true;
  err.remoteErrorCode = 'storageFull';
  return err;
}

function classifyVoeRemoteError(rawMessage, options = {}) {
  const secret = options.apiKey || '';
  const httpStatus = Number(options.httpStatus) || 0;
  const message = redactSecret(rawMessage || 'VOE Remote Upload fehlgeschlagen', secret);
  const err = new Error(message);

  if (isStorageExhaustedMessage(message)) {
    err.storageFull = true;
    err.storageExhausted = true;
    err.accountError = true;
    err.remoteErrorCode = 'storageFull';
    return err;
  }

  if (
    /\b509\b/.test(message)
    || /bandwidth/i.test(message)
    || /mega[^.\n]{0,30}quota/i.test(message)
    || /transfer quota/i.test(message)
    || /over quota/i.test(message)
  ) {
    err.megaQuota = true;
    err.remoteErrorCode = 'megaQuota';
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

  if (httpStatus >= 500) {
    err.transientNetwork = true;
  }
  err.remoteErrorCode = 'remoteFailed';
  return err;
}

async function fetchJsonWithTimeout(url, fetchOpts, options = {}) {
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
      ...fetchOpts,
      signal: controller.signal
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      const err = classifyVoeRemoteError(`VOE API-Antwort war kein JSON (HTTP ${res.status})`, {
        apiKey,
        httpStatus: res.status
      });
      throw err;
    }
    return { res, data };
  } catch (err) {
    if (signal && signal.aborted) throw createAbortError();
    if (err && err.name === 'AbortError') {
      const timeoutErr = new Error('VOE API Zeitüberschreitung');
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

function clearVoeApiKeyCache(accountId) {
  if (accountId !== undefined && accountId !== null) {
    voeApiKeyCache.delete(String(accountId));
    return;
  }
  voeApiKeyCache.clear();
}

async function deriveVoeApiKey(account, options = {}) {
  if (!account || typeof account !== 'object') {
    const err = new Error('VOE Konto fehlt');
    err.accountError = true;
    throw err;
  }

  const directKey = typeof account.apiKey === 'string' ? account.apiKey.trim() : '';
  if (directKey && !options.forceRefresh) {
    if (account.id) voeApiKeyCache.set(String(account.id), directKey);
    return directKey;
  }

  if (account.id && !options.forceRefresh) {
    const cached = voeApiKeyCache.get(String(account.id));
    if (cached) return cached;
  }

  if (options.signal && options.signal.aborted) throw createAbortError();

  const uploader = options.voeUploader || new VoeUploader();
  const hasSession = uploader.cookies && uploader.cookies.size > 0;
  if (!hasSession) {
    const email = String(account.email || account.username || '').trim();
    const password = String(account.password || '');
    if (!email || !password) {
      const err = new Error('VOE API-Key fehlt und Login-Zugangsdaten sind unvollständig');
      err.accountError = true;
      throw err;
    }
    await uploader.login(email, password);
  }

  if (options.signal && options.signal.aborted) throw createAbortError();

  let res;
  if (typeof options.fetchImpl === 'function') {
    const headers = {};
    if (typeof uploader._cookieHeader === 'function' && uploader.cookies && uploader.cookies.size > 0) {
      headers.Cookie = uploader._cookieHeader();
    }
    res = await options.fetchImpl(VOE_SETTINGS_URL, {
      method: 'GET',
      headers,
      signal: options.signal
    });
  } else {
    res = await uploader._fetch(VOE_SETTINGS_URL, {
      method: 'GET',
      signal: options.signal
    });
  }

  const html = await res.text();
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`VOE Einstellungen konnten nicht geladen werden (HTTP ${res.status})`);
    if (res.status >= 500) err.transientNetwork = true;
    else err.accountError = true;
    throw err;
  }

  const storage = parseVoeAccountStorage(html);
  if (storage && isVoeStorageFull(storage, options.fileSize || 0)) {
    throw createVoeStorageFullError(storage);
  }

  const derivedKey = extractVoeApiKeyFromHtml(html);
  if (!derivedKey) {
    const err = new Error('VOE API-Key konnte nicht aus /settings ausgelesen werden');
    err.accountError = true;
    throw err;
  }

  if (account.id) voeApiKeyCache.set(String(account.id), derivedKey);
  return derivedKey;
}

async function checkVoeRemoteStorage(account, fileSize = 0, options = {}) {
  if (!account || typeof account !== 'object') {
    return { checked: false, storage: null, isFull: false };
  }
  if (options.signal && options.signal.aborted) throw createAbortError();

  const uploader = options.voeUploader || new VoeUploader();
  const hasSession = Boolean(uploader.cookies && uploader.cookies.size > 0);
  const email = String(account.email || account.username || '').trim();
  const password = String(account.password || '');

  if (!hasSession) {
    if (email && password) {
      await uploader.login(email, password);
    } else if (typeof options.fetchImpl !== 'function') {
      return { checked: false, storage: null, isFull: false };
    }
  }

  if (options.signal && options.signal.aborted) throw createAbortError();

  const targetUrl = options.pageUrl || VOE_SETTINGS_URL;
  let res;
  if (typeof options.fetchImpl === 'function') {
    const headers = {};
    if (typeof uploader._cookieHeader === 'function' && uploader.cookies && uploader.cookies.size > 0) {
      headers.Cookie = uploader._cookieHeader();
    }
    res = await options.fetchImpl(targetUrl, {
      method: 'GET',
      headers,
      signal: options.signal
    });
  } else {
    res = await uploader._fetch(targetUrl, {
      method: 'GET',
      signal: options.signal
    });
  }

  const html = await res.text();
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`VOE Speicherprüfung fehlgeschlagen (HTTP ${res.status})`);
    if (res.status >= 500) err.transientNetwork = true;
    else err.accountError = true;
    throw err;
  }

  if (account.id && !voeApiKeyCache.has(String(account.id))) {
    const derivedKey = extractVoeApiKeyFromHtml(html);
    if (derivedKey) voeApiKeyCache.set(String(account.id), derivedKey);
  }

  const storage = parseVoeAccountStorage(html);
  if (storage && isVoeStorageFull(storage, fileSize)) {
    throw createVoeStorageFullError(storage);
  }

  return {
    checked: Boolean(storage),
    storage,
    isFull: false
  };
}

async function resolveKey(account, options = {}) {
  if (typeof options.apiKey === 'string' && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  return deriveVoeApiKey(account, options);
}

async function submitVoeRemoteUpload(account, megaUrl, options = {}) {
  const targetUrl = String(megaUrl || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    throw new Error('VOE Remote Upload: Ungültige Quell-URL');
  }

  const key = await resolveKey(account, options);
  const form = new URLSearchParams();
  form.set('key', key);
  form.set('url', targetUrl);
  if (options.folderId !== undefined && options.folderId !== null && String(options.folderId).trim() !== '') {
    form.set('folder_id', String(options.folderId).trim());
  }

  const { res, data } = await fetchJsonWithTimeout(
    VOE_REMOTE_SUBMIT_URL,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: form.toString()
    },
    { fetchImpl: options.fetchImpl, signal: options.signal, apiKey: key }
  );

  const apiStatus = Number(data?.status) || 0;
  if (res.status < 200 || res.status >= 300 || apiStatus >= 400 || data?.success === false) {
    const msg = data?.msg || data?.message || data?.error || `VOE Remote Upload fehlgeschlagen (HTTP ${res.status})`;
    throw classifyVoeRemoteError(msg, { apiKey: key, httpStatus: apiStatus || res.status });
  }

  const src = data?.result && typeof data.result === 'object' ? data.result : data;
  const rawQueueId = src?.queueID ?? src?.queue_id ?? src?.id ?? data?.queueID ?? data?.queue_id ?? null;
  const queueId = rawQueueId !== null && rawQueueId !== undefined && String(rawQueueId).trim() !== ''
    ? rawQueueId
    : null;
  const fileCode = String(
    src?.file_code ?? src?.fileCode ?? src?.filecode ?? data?.file_code ?? data?.fileCode ?? ''
  ).trim() || null;

  if (!queueId && !fileCode) {
    const msg = data?.msg || data?.message || 'VOE Remote Upload lieferte weder queueID noch file_code';
    throw classifyVoeRemoteError(msg, { apiKey: key, httpStatus: res.status });
  }

  return {
    queueId,
    fileCode,
    accountId: account?.id || null,
    submittedAt: Date.now()
  };
}

async function deleteVoeRemoteQueueItem(apiKey, target = {}, options = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return false;
  const form = new URLSearchParams();
  form.set('key', key);
  if (target.queueId !== undefined && target.queueId !== null && String(target.queueId).trim() !== '') {
    form.set('queue_id', String(target.queueId).trim());
    form.set('id', String(target.queueId).trim());
  }
  if (target.fileCode) {
    form.set('file_code', String(target.fileCode).trim());
  }

  try {
    await fetchJsonWithTimeout(
      VOE_REMOTE_DELETE_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: form.toString()
      },
      { fetchImpl: options.fetchImpl, signal: options.signal, apiKey: key }
    );
    return true;
  } catch {
    return false;
  }
}

async function fetchVoeFileInfo(apiKey, fileCode, options = {}) {
  const key = String(apiKey || '').trim();
  const code = String(fileCode || '').trim();
  if (!key || !code) {
    return {
      exists: false,
      status: 400,
      itemStatus: 400,
      hasContent: false,
      fileCode: code,
      name: '',
      title: '',
      length: 0,
      fileSize: 0,
      raw: null
    };
  }

  const url = `${VOE_FILE_INFO_URL}?key=${encodeURIComponent(key)}&file_code=${encodeURIComponent(code)}`;
  const { res, data } = await fetchJsonWithTimeout(
    url,
    {
      method: 'GET',
      headers: { Accept: 'application/json' }
    },
    { fetchImpl: options.fetchImpl, signal: options.signal, apiKey: key }
  );

  const rawResult = Array.isArray(data?.result) ? data.result[0] : data?.result;
  const info = rawResult && typeof rawResult === 'object' ? rawResult : data;
  const outerStatus = Number(data?.status ?? res.status) || res.status;
  const itemStatus = info && info.status !== undefined && info.status !== null
    ? Number(info.status)
    : outerStatus;
  const returnedCode = String(info?.fileCode ?? info?.file_code ?? info?.filecode ?? '').trim();
  const isDeleted = info?.deleted === true
    || info?.deleted === 1
    || (typeof info?.deleted === 'string' && info.deleted.trim() !== '' && info.deleted.trim() !== '0' && info.deleted.trim().toLowerCase() !== 'false');
  const hasError = Boolean(info?.error)
    && String(info.error).trim() !== '0'
    && String(info.error).trim().toLowerCase() !== 'false';
  const exists = res.status >= 200
    && res.status < 300
    && data?.success !== false
    && outerStatus === 200
    && itemStatus === 200
    && returnedCode.toLowerCase() === code.toLowerCase()
    && !isDeleted
    && !hasError;
  const rawFileSize = Number(info?.file_size ?? info?.fileSize ?? info?.size);
  const fileSize = Number.isFinite(rawFileSize) && rawFileSize > 0 ? rawFileSize : 0;
  const rawLength = Number(info?.length);
  const length = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : 0;
  const hasContent = exists && fileSize > 0;

  return {
    exists,
    status: outerStatus,
    itemStatus,
    hasContent,
    fileCode: returnedCode || code,
    name: String(info?.name || info?.title || '').trim(),
    title: String(info?.title || info?.name || '').trim(),
    length,
    fileSize,
    raw: data
  };
}

function buildVoeResult(fileCode, name = '') {
  const code = String(fileCode || '').trim();
  return {
    file_code: code,
    download_url: `${VOE_BASE_URL}/${code}`,
    embed_url: `${VOE_BASE_URL}/e/${code}`,
    name: String(name || '').trim()
  };
}

function extractQueueItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.result)) return payload.result;
  if (Array.isArray(payload?.list)) return payload.list;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function findMatchingQueueItem(items, job) {
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const itemQueueId = item.id ?? item.queueID ?? item.queue_id ?? null;
    if (job.queueId !== null && itemQueueId !== null && String(itemQueueId) === String(job.queueId)) {
      return item;
    }
    const itemFileCode = String(item.file_code ?? item.fileCode ?? item.filecode ?? '').trim();
    if (job.fileCode && itemFileCode && itemFileCode.toLowerCase() === job.fileCode.toLowerCase()) {
      return item;
    }
  }
  return null;
}

function createVoeRemotePoller(options = {}) {
  const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
  const defaultMaxWaitMs = Math.max(100, Number(options.maxWaitMs) || DEFAULT_MAX_WAIT_MS);
  const missingGraceMs = options.missingGraceMs !== undefined && Number.isFinite(Number(options.missingGraceMs))
    ? Math.max(0, Number(options.missingGraceMs))
    : DEFAULT_MISSING_GRACE_MS;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  const buckets = new Map();
  let disposed = false;

  function scheduleBucket(bucket) {
    if (disposed || bucket.polling || bucket.timer !== null || bucket.jobs.size === 0) return;
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      pollBucket(bucket);
    }, pollIntervalMs);
  }

  function cleanupBucketIfEmpty(bucket) {
    if (bucket.jobs.size === 0) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      buckets.delete(bucket.key);
    }
  }

  function detachJob(bucket, job) {
    bucket.jobs.delete(job);
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener('abort', job.onAbort);
    }
    cleanupBucketIfEmpty(bucket);
  }

  async function confirmCompletedJob(bucket, job) {
    if (!job.fileCode) {
      await deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
      const err = classifyVoeRemoteError('VOE Remote Upload abgeschlossen, aber kein file_code vorhanden', {
        apiKey: bucket.apiKey
      });
      detachJob(bucket, job);
      job.reject(err);
      return;
    }

    const info = await fetchVoeFileInfo(bucket.apiKey, job.fileCode, { fetchImpl, signal: job.signal });
    if (info.exists && info.fileSize > 0) {
      detachJob(bucket, job);
      job.resolve(buildVoeResult(info.fileCode || job.fileCode, info.name || info.title));
      return;
    }

    job.missingInfoRetries += 1;
    if (job.missingInfoRetries >= 2) {
      await deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
      const detail = info.exists && info.fileSize <= 0
        ? ' (0 Bytes)'
        : (info.itemStatus === 404 ? ' (HTTP 404)' : '');
      const err = classifyVoeRemoteError(
        `VOE Datei ${job.fileCode} nach Remote Upload nicht über /api/file/info bestätigt${detail}`,
        { apiKey: bucket.apiKey }
      );
      err.remoteErrorCode = 'remoteFailed';
      detachJob(bucket, job);
      job.reject(err);
    }
  }

  async function pollBucket(bucket) {
    if (disposed || bucket.jobs.size === 0) {
      cleanupBucketIfEmpty(bucket);
      return;
    }
    bucket.polling = true;
    try {
      const listUrl = `${VOE_REMOTE_LIST_URL}?key=${encodeURIComponent(bucket.apiKey)}`;
      const { res, data } = await fetchJsonWithTimeout(
        listUrl,
        {
          method: 'GET',
          headers: { Accept: 'application/json' }
        },
        { fetchImpl, apiKey: bucket.apiKey }
      );

      const apiStatus = Number(data?.status) || 0;
      if (res.status < 200 || res.status >= 300 || apiStatus >= 400) {
        const msg = data?.msg || data?.message || `VOE Queue-Abfrage fehlgeschlagen (HTTP ${res.status})`;
        const err = classifyVoeRemoteError(msg, { apiKey: bucket.apiKey, httpStatus: apiStatus || res.status });
        if (err.accountError) {
          for (const job of [...bucket.jobs]) {
            detachJob(bucket, job);
            job.reject(err);
          }
          return;
        }
        throw err;
      }

      const items = extractQueueItems(data);
      const currentNow = now();

      for (const job of [...bucket.jobs]) {
        if (job.signal && job.signal.aborted) {
          detachJob(bucket, job);
          deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
          job.reject(createAbortError());
          continue;
        }

        if (currentNow - job.startedAt >= job.maxWaitMs) {
          detachJob(bucket, job);
          await deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
          const err = classifyVoeRemoteError('VOE Remote Upload Zeitüberschreitung', { apiKey: bucket.apiKey });
          err.timedOut = true;
          job.reject(err);
          continue;
        }

        const item = findMatchingQueueItem(items, job);
        if (!item) {
          let lastInfo = null;
          if (job.fileCode) {
            try {
              lastInfo = await fetchVoeFileInfo(bucket.apiKey, job.fileCode, { fetchImpl, signal: job.signal });
              if (lastInfo.exists && lastInfo.fileSize > 0) {
                detachJob(bucket, job);
                job.resolve(buildVoeResult(lastInfo.fileCode || job.fileCode, lastInfo.name || lastInfo.title));
                continue;
              }
            } catch (infoErr) {
              if (job.signal && job.signal.aborted) {
                detachJob(bucket, job);
                deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
                job.reject(createAbortError());
                continue;
              }
              if (now() - job.startedAt >= job.maxWaitMs) {
                detachJob(bucket, job);
                job.reject(classifyVoeRemoteError(infoErr?.message || 'VOE Remote Upload fehlgeschlagen', { apiKey: bucket.apiKey }));
              }
              continue;
            }
          }
          job.missingPolls += 1;
          if (!job.seenInList && now() - job.startedAt < missingGraceMs) {
            continue;
          }
          detachJob(bucket, job);
          await deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
          const detail = lastInfo && lastInfo.exists && lastInfo.fileSize <= 0
            ? ' (0 Bytes)'
            : (lastInfo && !lastInfo.exists && lastInfo.itemStatus === 404 ? ' (HTTP 404)' : '');
          const err = classifyVoeRemoteError(
            `VOE Remote Upload Eintrag ist ohne bestätigte Datei aus der Queue verschwunden${detail}`,
            { apiKey: bucket.apiKey }
          );
          err.remoteErrorCode = 'remoteFailed';
          job.reject(err);
          continue;
        }

        job.seenInList = true;
        job.missingPolls = 0;

        const itemFileCode = String(item.file_code ?? item.fileCode ?? item.filecode ?? '').trim();
        if (itemFileCode && !job.fileCode) {
          job.fileCode = itemFileCode;
        }

        const status = Number(item.status);
        const loadedSize = Number(item.loaded_size) || 0;
        const totalSize = Number(item.total_size) || 0;
        if (totalSize > 0) job.lastTotalSize = totalSize;
        if (loadedSize > 0) job.lastLoadedSize = loadedSize;

        if (status === 3) {
          if (typeof job.onDetail === 'function') {
            try {
              job.onDetail({
                status: 3,
                percent: 100,
                loaded_size: job.lastTotalSize || job.lastLoadedSize || 0,
                total_size: job.lastTotalSize || job.lastLoadedSize || 0,
                speed: 0,
                status_note: String(item.status_note || 'Completed.')
              });
            } catch {}
          }
          try {
            await confirmCompletedJob(bucket, job);
          } catch (confirmErr) {
            if (job.signal && job.signal.aborted) {
              detachJob(bucket, job);
              deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
              job.reject(createAbortError());
            } else if (currentNow - job.startedAt >= job.maxWaitMs) {
              detachJob(bucket, job);
              job.reject(classifyVoeRemoteError(confirmErr?.message || 'VOE Remote Upload Bestätigung fehlgeschlagen', { apiKey: bucket.apiKey }));
            }
          }
          continue;
        }

        if (status === 4) {
          const reason = String(item.status_note || item.error || item.msg || 'VOE Remote Upload fehlgeschlagen');
          detachJob(bucket, job);
          await deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
          job.reject(classifyVoeRemoteError(reason, { apiKey: bucket.apiKey }));
          continue;
        }

        const rawPercent = item.percent !== undefined && item.percent !== null ? Number(item.percent) : NaN;
        const percent = Number.isFinite(rawPercent)
          ? rawPercent
          : (totalSize > 0 ? Math.min(100, Math.round((loadedSize / totalSize) * 100)) : 0);

        if (typeof job.onDetail === 'function') {
          try {
            job.onDetail({
              status: Number.isFinite(status) ? status : 1,
              percent,
              loaded_size: loadedSize,
              total_size: totalSize,
              speed: item.speed !== undefined ? item.speed : null,
              status_note: String(item.status_note || '')
            });
          } catch {}
        }
      }
    } catch (err) {
      const currentNow = now();
      for (const job of [...bucket.jobs]) {
        if (currentNow - job.startedAt >= job.maxWaitMs) {
          detachJob(bucket, job);
          await deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
          const timeoutErr = classifyVoeRemoteError(err?.message || 'VOE Remote Upload Zeitüberschreitung', {
            apiKey: bucket.apiKey
          });
          timeoutErr.timedOut = true;
          job.reject(timeoutErr);
        }
      }
    } finally {
      bucket.polling = false;
      if (bucket.jobs.size > 0 && !disposed) {
        scheduleBucket(bucket);
      } else {
        cleanupBucketIfEmpty(bucket);
      }
    }
  }

  function track(jobSpec) {
    if (disposed) return Promise.reject(createAbortError('VOE remote poller disposed'));
    const apiKey = String(jobSpec?.apiKey || jobSpec?.account?.apiKey || '').trim();
    if (!apiKey) {
      const err = new Error('VOE Remote Poller: API-Key fehlt');
      err.accountError = true;
      return Promise.reject(err);
    }

    const signal = jobSpec?.signal || null;
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError());
    }

    const accountKey = jobSpec?.account?.id ? String(jobSpec.account.id) : hashAccountKey(apiKey);
    let bucket = buckets.get(accountKey);
    if (!bucket) {
      bucket = {
        key: accountKey,
        apiKey,
        jobs: new Set(),
        timer: null,
        polling: false
      };
      buckets.set(accountKey, bucket);
    } else {
      bucket.apiKey = apiKey;
    }

    return new Promise((resolve, reject) => {
      const job = {
        queueId: jobSpec.queueId ?? null,
        fileCode: jobSpec.fileCode ? String(jobSpec.fileCode).trim() : null,
        signal,
        onDetail: typeof jobSpec.onDetail === 'function' ? jobSpec.onDetail : null,
        maxWaitMs: Math.max(100, Number(jobSpec.maxWaitMs) || defaultMaxWaitMs),
        startedAt: now(),
        seenInList: false,
        missingPolls: 0,
        missingInfoRetries: 0,
        lastTotalSize: 0,
        lastLoadedSize: 0,
        resolve,
        reject,
        onAbort: null
      };

      if (signal) {
        job.onAbort = () => {
          detachJob(bucket, job);
          deleteVoeRemoteQueueItem(bucket.apiKey, job, { fetchImpl });
          reject(createAbortError());
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }

      bucket.jobs.add(job);
      scheduleBucket(bucket);
    });
  }

  function getActiveCount() {
    let total = 0;
    for (const bucket of buckets.values()) total += bucket.jobs.size;
    return total;
  }

  function dispose() {
    disposed = true;
    for (const bucket of buckets.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      for (const job of [...bucket.jobs]) {
        if (job.signal && job.onAbort) {
          job.signal.removeEventListener('abort', job.onAbort);
        }
        job.reject(createAbortError('VOE remote poller disposed'));
      }
      bucket.jobs.clear();
    }
    buckets.clear();
  }

  return Object.freeze({
    track,
    getActiveCount,
    dispose
  });
}

async function waitForVoeEncodingReady(account, fileCode, options = {}) {
  const code = String(fileCode || '').trim();
  if (!code) throw new Error('VOE Encoding-Prüfung: fileCode fehlt');

  const key = await resolveKey(account, options);
  const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs) || DEFAULT_ENCODING_POLL_INTERVAL_MS);
  const maxWaitMs = Math.max(100, Number(options.maxWaitMs) || DEFAULT_MAX_WAIT_MS);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const signal = options.signal || null;
  const onDetail = typeof options.onDetail === 'function' ? options.onDetail : null;

  const deadline = now() + maxWaitMs;
  while (now() <= deadline) {
    if (signal && signal.aborted) throw createAbortError();

    const info = await fetchVoeFileInfo(key, code, { fetchImpl, signal });
    const ready = info.exists && info.fileSize > 0 && info.length > 0;
    if (onDetail) {
      try {
        onDetail({
          fileCode: code,
          fileSize: info.fileSize,
          length: info.length,
          ready,
          name: info.name
        });
      } catch {}
    }

    if (ready) {
      return {
        ...buildVoeResult(info.fileCode || code, info.name || info.title),
        length: info.length,
        fileSize: info.fileSize
      };
    }

    if (now() >= deadline) break;
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())), signal);
  }

  const err = new Error(`VOE Encoding für ${code} hat das Zeitlimit überschritten`);
  err.timedOut = true;
  err.remoteErrorCode = 'encodingTimeout';
  throw err;
}

module.exports = {
  VOE_BASE_URL,
  VOE_REMOTE_SUBMIT_URL,
  VOE_REMOTE_LIST_URL,
  VOE_REMOTE_DELETE_URL,
  VOE_FILE_INFO_URL,
  extractVoeApiKeyFromHtml,
  classifyVoeRemoteError,
  deriveVoeApiKey,
  checkVoeRemoteStorage,
  clearVoeApiKeyCache,
  submitVoeRemoteUpload,
  deleteVoeRemoteQueueItem,
  fetchVoeFileInfo,
  createVoeRemotePoller,
  waitForVoeEncodingReady
};
