'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const MEGA_API_BASE_URL = 'https://g.api.mega.co.nz/cs';
const DEFAULT_API_TIMEOUT_MS = 15000;
const DEFAULT_API_RETRY_DELAYS_MS = [400, 1200];
const TRANSIENT_MEGA_ERROR_CODES = new Set([-3, -4, -18]);
const DEFAULT_RESOLVE_CONCURRENCY = 6;
const MIN_RESOLVE_CONCURRENCY = 1;
const MAX_RESOLVE_CONCURRENCY = 12;

const VIDEO_EXTENSIONS = new Set([
  '.mkv',
  '.mp4',
  '.avi',
  '.mov',
  '.webm',
  '.m4v',
  '.ts',
  '.wmv',
  '.flv',
  '.mpg',
  '.mpeg',
]);

const MEGA_URL_PATTERN = /https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:folder\/[A-Za-z0-9_-]+#[A-Za-z0-9_-]+\/(?:file|folder)\/[A-Za-z0-9_-]+|folder\/[A-Za-z0-9_-]+#[A-Za-z0-9_-]+|file\/[A-Za-z0-9_-]+#[A-Za-z0-9_-]+|#F![A-Za-z0-9_-]+![A-Za-z0-9_-]+![A-Za-z0-9_-]+|#F![A-Za-z0-9_-]+![A-Za-z0-9_-]+|#![A-Za-z0-9_-]+![A-Za-z0-9_-]+)/gi;
const FOLDER_NODE_YIELD_BATCH = 128;

const SAMPLE_SEGMENT_PATTERN = /(?:^|[._\-\s/\\])sample(?:[._\-\s/\\]|$)/i;

const MEGA_ERROR_MESSAGES = {
  [-1]: 'MEGA_EINTERNAL',
  [-2]: 'MEGA_EARGS',
  [-3]: 'MEGA_EAGAIN',
  [-4]: 'MEGA_ERATELIMIT',
  [-5]: 'MEGA_EFAILED',
  [-6]: 'MEGA_ETOOMANY',
  [-7]: 'MEGA_ERANGE',
  [-8]: 'MEGA_EEXPIRED',
  [-9]: 'MEGA_ENOENT',
  [-10]: 'MEGA_ECIRCULAR',
  [-11]: 'MEGA_EACCESS',
  [-12]: 'MEGA_EEXIST',
  [-13]: 'MEGA_EINCOMPLETE',
  [-14]: 'MEGA_EKEY',
  [-15]: 'MEGA_ESID',
  [-16]: 'MEGA_EBLOCKED',
  [-17]: 'MEGA_EOVERQUOTA',
  [-18]: 'MEGA_ETEMPUNAVAIL',
};

let apiRequestSeq = Math.floor(Math.random() * 1000000) + 1;

function nextRequestSeq() {
  apiRequestSeq += 1;
  return apiRequestSeq;
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function fromMegaBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length) {
    throw new Error('Empty Mega base64 value');
  }
  const cleaned = b64.trim().replace(/[,=]+$/g, '');
  if (!cleaned.length || !/^[A-Za-z0-9+/_-]+$/.test(cleaned)) {
    throw new Error('Invalid Mega base64 characters');
  }
  const normalized = cleaned.replace(/\+/g, '-').replace(/\//g, '_');
  return Buffer.from(normalized, 'base64url');
}

function redactMegaUrl(url) {
  if (typeof url !== 'string' || !url.length) {
    return '';
  }
  let result = url;
  result = result.replace(
    /(\/folder\/[A-Za-z0-9_-]{3,})#[A-Za-z0-9_+/=-]{6,}(\/(?:file|folder)\/[A-Za-z0-9_-]{3,})/gi,
    '$1#<redacted>$2'
  );
  result = result.replace(
    /(\/(?:file|folder)\/[A-Za-z0-9_-]{3,})#[A-Za-z0-9_+/=-]{6,}/gi,
    '$1#<redacted>'
  );
  result = result.replace(
    /#F?![A-Za-z0-9_-]+![A-Za-z0-9_+/=-]+![A-Za-z0-9_-]+/gi,
    '#<redacted>'
  );
  result = result.replace(
    /#F?![A-Za-z0-9_-]+![A-Za-z0-9_+/=-]+/gi,
    '#<redacted>'
  );
  result = result.replace(
    /(mega:\/\/[^\s#"'<>)\],;]+)#(?!<redacted>)[^\s#/"'<>)\],;]+/gi,
    '$1#<redacted>'
  );
  return result;
}

function parseSingleMegaUrl(rawUrl) {
  const folderSubfileMatch = /^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/folder\/([A-Za-z0-9_-]{6,16})#([A-Za-z0-9_-]{16,64})\/file\/([A-Za-z0-9_-]{6,16})$/i.exec(rawUrl);
  if (folderSubfileMatch) {
    const [, folderId, key, fileId] = folderSubfileMatch;
    return {
      kind: 'folder-file',
      id: fileId,
      folderId,
      key,
      canonicalKey: `mega://folder/${folderId}/${fileId}`,
      rawUrl,
      redactedUrl: redactMegaUrl(rawUrl),
    };
  }

  const folderSubfolderMatch = /^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/folder\/([A-Za-z0-9_-]{6,16})#([A-Za-z0-9_-]{16,64})\/folder\/([A-Za-z0-9_-]{6,16})$/i.exec(rawUrl);
  if (folderSubfolderMatch) {
    const [, folderId, key, subfolderId] = folderSubfolderMatch;
    return {
      kind: 'folder-subfolder',
      id: subfolderId,
      folderId,
      subfolderId,
      key,
      canonicalKey: `mega://folder/${folderId}/folder/${subfolderId}`,
      rawUrl,
      redactedUrl: redactMegaUrl(rawUrl),
    };
  }

  const folderMatch = /^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/folder\/([A-Za-z0-9_-]{6,16})#([A-Za-z0-9_-]{16,64})$/i.exec(rawUrl);
  if (folderMatch) {
    const [, folderId, key] = folderMatch;
    return {
      kind: 'folder',
      id: folderId,
      folderId,
      key,
      canonicalKey: `mega://folder/${folderId}`,
      rawUrl,
      redactedUrl: redactMegaUrl(rawUrl),
    };
  }

  const fileMatch = /^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/file\/([A-Za-z0-9_-]{6,16})#([A-Za-z0-9_-]{16,64})$/i.exec(rawUrl);
  if (fileMatch) {
    const [, fileId, key] = fileMatch;
    return {
      kind: 'file',
      id: fileId,
      folderId: null,
      key,
      canonicalKey: `mega://file/${fileId}`,
      rawUrl,
      redactedUrl: redactMegaUrl(rawUrl),
    };
  }

  const legacyFolderSubfileMatch = /^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#F!([A-Za-z0-9_-]{6,16})!([A-Za-z0-9_-]{16,64})!([A-Za-z0-9_-]{6,16})$/i.exec(rawUrl);
  if (legacyFolderSubfileMatch) {
    const [, folderId, key, subfileId] = legacyFolderSubfileMatch;
    return {
      kind: 'folder-file',
      id: subfileId,
      folderId,
      key,
      canonicalKey: `mega://folder/${folderId}/${subfileId}`,
      rawUrl,
      redactedUrl: redactMegaUrl(rawUrl),
    };
  }

  const legacyFolderMatch = /^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#F!([A-Za-z0-9_-]{6,16})!([A-Za-z0-9_-]{16,64})$/i.exec(rawUrl);
  if (legacyFolderMatch) {
    const [, folderId, key] = legacyFolderMatch;
    return {
      kind: 'folder',
      id: folderId,
      folderId,
      key,
      canonicalKey: `mega://folder/${folderId}`,
      rawUrl,
      redactedUrl: redactMegaUrl(rawUrl),
    };
  }

  const legacyFileMatch = /^https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#!([A-Za-z0-9_-]{6,16})!([A-Za-z0-9_-]{16,64})$/i.exec(rawUrl);
  if (legacyFileMatch) {
    const [, fileId, key] = legacyFileMatch;
    return {
      kind: 'file',
      id: fileId,
      folderId: null,
      key,
      canonicalKey: `mega://file/${fileId}`,
      rawUrl,
      redactedUrl: redactMegaUrl(rawUrl),
    };
  }

  return null;
}

function parseMegaUrls(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return [];
  }
  const seen = new Set();
  const entries = [];
  const matches = rawText.match(MEGA_URL_PATTERN) || [];
  for (const rawMatch of matches) {
    const parsed = parseSingleMegaUrl(rawMatch);
    if (!parsed) {
      continue;
    }
    if (seen.has(parsed.canonicalKey)) {
      continue;
    }
    seen.add(parsed.canonicalKey);
    entries.push(parsed);
  }
  return entries;
}

function foldFileKey32(rawKey32) {
  const fileKey16 = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = rawKey32[i] ^ rawKey32[i + 16];
  }
  const nonce8 = Buffer.from(rawKey32.subarray(16, 24));
  const iv16 = Buffer.alloc(16);
  nonce8.copy(iv16, 0, 0, 8);
  const metaMac = Buffer.from(rawKey32.subarray(24, 32));
  return {
    rawKey: Buffer.from(rawKey32),
    fileKey16,
    nonce8,
    iv16,
    metaMac,
    keyType: 'file',
    fileKeyHex: fileKey16.toString('hex'),
    nonceHex: nonce8.toString('hex'),
  };
}

function decodeMegaKey(b64Key) {
  const raw = Buffer.isBuffer(b64Key) ? Buffer.from(b64Key) : fromMegaBase64(b64Key);
  if (raw.length === 32) {
    return foldFileKey32(raw);
  }
  if (raw.length === 16) {
    return {
      rawKey: raw,
      folderKey16: raw,
      fileKey16: raw,
      nonce8: null,
      iv16: null,
      metaMac: null,
      keyType: 'folder',
      fileKeyHex: raw.toString('hex'),
      nonceHex: null,
    };
  }
  throw new Error(`Invalid Mega key length: ${raw.length} bytes`);
}

function normalizeAesKey16(keyInput) {
  if (Buffer.isBuffer(keyInput)) {
    if (keyInput.length === 16) {
      return keyInput;
    }
    if (keyInput.length === 32) {
      return foldFileKey32(keyInput).fileKey16;
    }
    throw new Error(`Invalid AES-128 key buffer length: ${keyInput.length}`);
  }
  if (typeof keyInput === 'string') {
    if (/^[0-9a-f]{32}$/i.test(keyInput)) {
      return Buffer.from(keyInput, 'hex');
    }
    const decoded = decodeMegaKey(keyInput);
    return decoded.fileKey16;
  }
  throw new Error('Invalid AES-128 key input');
}

function decryptMegaAttributes(atB64, fileKey16) {
  const key16 = normalizeAesKey16(fileKey16);
  const cipherBuf = Buffer.isBuffer(atB64) ? atB64 : fromMegaBase64(atB64);
  if (!cipherBuf.length || cipherBuf.length % 16 !== 0) {
    throw new Error(`Invalid Mega attribute ciphertext length: ${cipherBuf.length}`);
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key16, Buffer.alloc(16));
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  if (decrypted.subarray(0, 4).toString('utf8') !== 'MEGA') {
    throw new Error('Invalid Mega attribute header');
  }
  const zeroIndex = decrypted.indexOf(0, 4);
  const jsonSlice = zeroIndex === -1 ? decrypted.subarray(4) : decrypted.subarray(4, zeroIndex);
  const jsonText = jsonSlice.toString('utf8').trim();
  return JSON.parse(jsonText);
}

function decryptSingleFolderKeyPart(encB64, key16) {
  let encBuf;
  try {
    encBuf = fromMegaBase64(encB64);
  } catch {
    return null;
  }
  if (encBuf.length !== 16 && encBuf.length !== 32) {
    return null;
  }
  const decipher = crypto.createDecipheriv('aes-128-ecb', key16, null);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(encBuf), decipher.final()]);
  if (decrypted.length === 32) {
    return foldFileKey32(decrypted);
  }
  return {
    rawKey: decrypted,
    folderKey16: decrypted,
    fileKey16: decrypted,
    nonce8: null,
    iv16: null,
    metaMac: null,
    keyType: 'folder',
    fileKeyHex: decrypted.toString('hex'),
    nonceHex: null,
  };
}

function orderFolderNodeKeyParts(nodeKeyField, preferredHandles) {
  const parts = nodeKeyField.split('/');
  const preferredSet = preferredHandles instanceof Set
    ? preferredHandles
    : Array.isArray(preferredHandles)
      ? new Set(preferredHandles.filter(Boolean))
      : typeof preferredHandles === 'string' && preferredHandles
        ? new Set([preferredHandles])
        : null;
  const prioritized = [];
  const remaining = [];
  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }
    const handle = part.slice(0, colonIdx);
    const encB64 = part.slice(colonIdx + 1);
    if (!encB64) {
      continue;
    }
    if (preferredSet && preferredSet.has(handle)) {
      prioritized.push(encB64);
    } else {
      remaining.push(encB64);
    }
  }
  return prioritized.concat(remaining);
}

function decryptFolderNodeKey(nodeKeyField, folderKey16, options = null) {
  const key16 = normalizeAesKey16(folderKey16);
  if (typeof nodeKeyField !== 'string' || !nodeKeyField.length) {
    throw new Error('Missing Mega folder node key');
  }
  const preferredHandles = options && typeof options === 'object' ? options.preferredHandles : options;
  const encryptedAttrs = options && typeof options === 'object' ? options.encryptedAttrs : null;
  const orderedParts = orderFolderNodeKeyParts(nodeKeyField, preferredHandles);
  let lastAttrErr = null;
  for (const encB64 of orderedParts) {
    const candidate = decryptSingleFolderKeyPart(encB64, key16);
    if (!candidate) {
      continue;
    }
    if (encryptedAttrs) {
      try {
        decryptMegaAttributes(encryptedAttrs, candidate.fileKey16);
        return candidate;
      } catch (err) {
        lastAttrErr = err;
        continue;
      }
    }
    return candidate;
  }
  if (lastAttrErr) {
    throw lastAttrErr;
  }
  throw new Error('Unable to decrypt Mega folder node key');
}

function decryptFolderNodeKeyAndAttrs(node, folderKey16, preferredHandles) {
  const key16 = normalizeAesKey16(folderKey16);
  if (!node || typeof node.k !== 'string' || !node.k.length) {
    throw new Error('Missing Mega folder node key');
  }
  const orderedParts = orderFolderNodeKeyParts(node.k, preferredHandles);
  let lastAttrErr = null;
  for (const encB64 of orderedParts) {
    const candidate = decryptSingleFolderKeyPart(encB64, key16);
    if (!candidate) {
      continue;
    }
    if (!node.a) {
      return { decryptedKey: candidate, attrs: {} };
    }
    try {
      const attrs = decryptMegaAttributes(node.a, candidate.fileKey16);
      return { decryptedKey: candidate, attrs };
    } catch (err) {
      lastAttrErr = err;
    }
  }
  if (lastAttrErr) {
    throw lastAttrErr;
  }
  throw new Error('Unable to decrypt Mega folder node key');
}

function classifyMediaFile(fileName, folderPath = '') {
  const ext = path.extname(fileName || '').toLowerCase();
  const baseName = path.basename(fileName || '', ext);
  const isSample = SAMPLE_SEGMENT_PATTERN.test(baseName) || SAMPLE_SEGMENT_PATTERN.test(folderPath || '');
  const isVideo = VIDEO_EXTENSIONS.has(ext) && !isSample;
  return { isVideo, isSample };
}

function createMegaApiError(code, context) {
  const label = MEGA_ERROR_MESSAGES[code] || `MEGA_ERROR_${code}`;
  const err = new Error(`${label} (${code})${context ? ` [${context}]` : ''}`);
  err.code = label;
  err.megaErrorCode = code;
  return err;
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function createTimeoutError(timeoutMs, context) {
  const err = new Error(`Mega API request timed out after ${timeoutMs}ms${context ? ` [${context}]` : ''}`);
  err.name = 'TimeoutError';
  err.code = 'MEGA_API_TIMEOUT';
  err.isTimeout = true;
  return err;
}

function sleepWithSignal(ms, signal) {
  if (signal && signal.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function createAttemptSignal(callerSignal, timeoutMs, context) {
  if (callerSignal && callerSignal.aborted) {
    return {
      signal: callerSignal,
      didTimeout: () => false,
      cleanup() {},
    };
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return {
      signal: callerSignal,
      didTimeout: () => false,
      cleanup() {},
    };
  }
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  let onCallerAbort = null;
  if (callerSignal) {
    onCallerAbort = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      controller.abort(callerSignal.reason || createAbortError());
    };
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  timer = setTimeout(() => {
    timer = null;
    timedOut = true;
    controller.abort(createTimeoutError(timeoutMs, context));
  }, timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
      onCallerAbort = null;
    }
  };
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup,
  };
}

function runWithAbortSignal(signal, fn) {
  if (!signal) {
    return Promise.resolve().then(fn);
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : createAbortError(signal.reason));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      reject(signal.reason instanceof Error ? signal.reason : createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(fn).then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function isRetryableMegaApiError(err, callerSignal) {
  if (!err || (callerSignal && callerSignal.aborted)) {
    return false;
  }
  if (err.nonRetryable) {
    return false;
  }
  if (typeof err.megaErrorCode === 'number') {
    return TRANSIENT_MEGA_ERROR_CODES.has(err.megaErrorCode);
  }
  if (typeof err.status === 'number') {
    return err.status === 429 || (err.status >= 500 && err.status < 600);
  }
  if (err.name === 'AbortError' && !err.isTimeout) {
    return false;
  }
  return true;
}

function normalizeConcurrency(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_RESOLVE_CONCURRENCY;
  }
  return Math.min(MAX_RESOLVE_CONCURRENCY, Math.max(MIN_RESOLVE_CONCURRENCY, Math.floor(parsed)));
}

function redactMegaErrorText(text, entry) {
  let result = redactMegaUrl(String(text || ''));
  if (entry && typeof entry.key === 'string' && entry.key.length > 0) {
    result = result.split(entry.key).join('<redacted>');
  }
  return result;
}

function sanitizeErrorEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const redactedUrl = entry.redactedUrl || redactMegaUrl(entry.rawUrl || '');
  return {
    kind: entry.kind || null,
    id: entry.id || null,
    folderId: entry.folderId || null,
    canonicalKey: entry.canonicalKey || null,
    rawUrl: redactedUrl,
    redactedUrl,
  };
}

async function callMegaApi(payload, options = {}) {
  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('No fetch implementation available');
  }
  const apiBaseUrl = options.apiBaseUrl || MEGA_API_BASE_URL;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_API_TIMEOUT_MS;
  const retryDelays = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs
    : DEFAULT_API_RETRY_DELAYS_MS;
  const maxAttempts = Number.isFinite(Number(options.maxAttempts)) && Number(options.maxAttempts) >= 1
    ? Math.floor(Number(options.maxAttempts))
    : retryDelays.length + 1;
  const callerSignal = options.signal;

  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (callerSignal && callerSignal.aborted) {
      throw createAbortError(callerSignal.reason);
    }
    const query = new URLSearchParams({ id: String(nextRequestSeq()) });
    if (options.folderId) {
      query.set('n', options.folderId);
    }
    const url = `${apiBaseUrl}?${query.toString()}`;
    const attemptControl = createAttemptSignal(callerSignal, timeoutMs, options.context);
    try {
      const first = await runWithAbortSignal(attemptControl.signal, async () => {
        const response = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: attemptControl.signal,
        });
        if (!response.ok) {
          if (response.body && typeof response.body.cancel === 'function') {
            await response.body.cancel().catch(() => {});
          } else if (response.body && typeof response.body.destroy === 'function') {
            try {
              response.body.destroy();
            } catch {}
          }
          const err = new Error(`Mega API HTTP ${response.status}`);
          err.status = response.status;
          throw err;
        }
        const data = await response.json();
        if (typeof data === 'number' && data < 0) {
          throw createMegaApiError(data, options.context);
        }
        if (!Array.isArray(data) || !data.length) {
          const err = new Error('Unexpected Mega API response');
          err.nonRetryable = true;
          throw err;
        }
        const item = data[0];
        if (typeof item === 'number' && item < 0) {
          throw createMegaApiError(item, options.context);
        }
        return item;
      });
      return first;
    } catch (err) {
      if (callerSignal && callerSignal.aborted) {
        throw createAbortError(callerSignal.reason);
      }
      const normalizedErr = attemptControl.didTimeout() && !(err && err.isTimeout)
        ? createTimeoutError(timeoutMs, options.context)
        : err;
      lastError = normalizedErr;
      const canRetry = attempt + 1 < maxAttempts && isRetryableMegaApiError(normalizedErr, callerSignal);
      if (!canRetry) {
        throw normalizedErr;
      }
      const delayMs = retryDelays[Math.min(attempt, retryDelays.length - 1)] || 0;
      await sleepWithSignal(delayMs, callerSignal);
    } finally {
      attemptControl.cleanup();
    }
  }
  throw lastError || new Error('Mega API request failed');
}

async function resolveSingleFileEntry(entry, options) {
  const decoded = decodeMegaKey(entry.key);
  if (decoded.keyType !== 'file') {
    throw new Error(`Expected 32-byte file key for ${entry.redactedUrl}`);
  }
  const item = await callMegaApi([{ a: 'g', p: entry.id }], {
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    apiBaseUrl: options.apiBaseUrl,
    timeoutMs: options.timeoutMs,
    retryDelaysMs: options.retryDelaysMs,
    maxAttempts: options.maxAttempts,
    context: entry.redactedUrl,
  });
  const attrs = item && item.at ? decryptMegaAttributes(item.at, decoded.fileKey16) : {};
  const fileName = typeof attrs.n === 'string' && attrs.n.length ? attrs.n : `${entry.id}.bin`;
  const { isVideo, isSample } = classifyMediaFile(fileName, '');
  return {
    nodeId: entry.id,
    folderId: null,
    folderPath: '',
    fileName,
    fileSize: Number(item.s) || 0,
    ts: Number(item.ts) || 0,
    sourceKind: 'file',
    canonicalFileKey: `mega://file/${entry.id}`,
    rawUrl: entry.rawUrl,
    redactedUrl: entry.redactedUrl,
    fileKeyHex: decoded.fileKeyHex,
    nonceHex: decoded.nonceHex,
    isVideo,
    isSample,
  };
}

function buildFolderPath(parentId, folderMap, rootFolderId) {
  const segments = [];
  const visited = new Set();
  let current = parentId;
  while (current && current !== rootFolderId && folderMap.has(current) && !visited.has(current)) {
    visited.add(current);
    const folderNode = folderMap.get(current);
    if (folderNode.name) {
      segments.unshift(folderNode.name);
    }
    current = folderNode.parentId;
  }
  return segments.join('/');
}

function isDescendantOfFolder(parentId, targetFolderId, folderMap) {
  if (!targetFolderId) {
    return true;
  }
  const visited = new Set();
  let current = parentId;
  while (current && !visited.has(current)) {
    if (current === targetFolderId) {
      return true;
    }
    visited.add(current);
    const folderNode = folderMap.get(current);
    if (!folderNode) {
      return false;
    }
    current = folderNode.parentId;
  }
  return false;
}

async function fetchFolderTree(entry, options, folderTreeCache) {
  const cacheKey = `${entry.folderId}#${entry.key}`;
  if (folderTreeCache && folderTreeCache.has(cacheKey)) {
    return folderTreeCache.get(cacheKey);
  }
  const loadPromise = (async () => {
    const decodedFolderKey = decodeMegaKey(entry.key);
    if (decodedFolderKey.keyType !== 'folder') {
      throw createMegaApiError(-14, entry.redactedUrl);
    }
    const folderKey16 = decodedFolderKey.folderKey16;
    const response = await callMegaApi([{ a: 'f', c: 1, r: 1 }], {
      folderId: entry.folderId,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      apiBaseUrl: options.apiBaseUrl,
      timeoutMs: options.timeoutMs,
      retryDelaysMs: options.retryDelaysMs,
      maxAttempts: options.maxAttempts,
      context: entry.redactedUrl,
    });
    const nodes = Array.isArray(response && response.f) ? response.f : [];
    const folderMap = new Map();
    const fileNodeById = new Map();
    let rootFolderId = null;

    const folderHandleSet = new Set();
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node && node.t === 1 && node.h) {
        folderHandleSet.add(node.h);
      }
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node && node.t === 1 && (!node.p || !folderHandleSet.has(node.p))) {
        rootFolderId = node.h;
        break;
      }
    }
    const preferredHandles = new Set([rootFolderId, entry.folderId].filter(Boolean));

    for (let i = 0; i < nodes.length; i += 1) {
      if (i > 0 && (i % FOLDER_NODE_YIELD_BATCH) === 0) {
        if (options.signal && options.signal.aborted) {
          throw createAbortError(options.signal.reason);
        }
        await yieldEventLoop();
      }
      const node = nodes[i];
      if (node.t === 0) {
        fileNodeById.set(node.h, node);
        continue;
      }
      if (node.t !== 1) {
        continue;
      }
      let name = '';
      try {
        const { attrs } = decryptFolderNodeKeyAndAttrs(node, folderKey16, preferredHandles);
        if (typeof attrs.n === 'string') {
          name = attrs.n;
        }
      } catch {}
      folderMap.set(node.h, { id: node.h, parentId: node.p || null, name });
    }

    if (!rootFolderId) {
      for (const folderNode of folderMap.values()) {
        if (!folderNode.parentId || !folderMap.has(folderNode.parentId)) {
          rootFolderId = folderNode.id;
          break;
        }
      }
    }

    return { nodes, folderMap, fileNodeById, rootFolderId, folderKey16 };
  })();

  if (folderTreeCache) {
    loadPromise.catch(() => {});
    folderTreeCache.set(cacheKey, loadPromise);
  }
  return loadPromise;
}

function buildFolderFileMeta(node, entry, folderKey16, folderMap, rootFolderId, pathRootId = rootFolderId) {
  const preferredHandles = [rootFolderId, entry.folderId].filter(Boolean);
  const { decryptedKey, attrs } = decryptFolderNodeKeyAndAttrs(node, folderKey16, preferredHandles);
  if (decryptedKey.keyType !== 'file') {
    return null;
  }
  const fileName = typeof attrs.n === 'string' && attrs.n.length ? attrs.n : `${node.h}.bin`;
  const folderPath = buildFolderPath(node.p, folderMap, pathRootId);
  const { isVideo, isSample } = classifyMediaFile(fileName, folderPath);
  const rawUrl = `https://mega.nz/folder/${entry.folderId}#${entry.key}/file/${node.h}`;
  return {
    nodeId: node.h,
    folderId: entry.folderId,
    folderPath,
    fileName,
    fileSize: Number(node.s) || 0,
    ts: Number(node.ts) || 0,
    sourceKind: 'folder-file',
    canonicalFileKey: `mega://folder/${entry.folderId}/${node.h}`,
    rawUrl,
    redactedUrl: redactMegaUrl(rawUrl),
    fileKeyHex: decryptedKey.fileKeyHex,
    nonceHex: decryptedKey.nonceHex,
    isVideo,
    isSample,
  };
}

async function resolveFolderEntry(entry, options, folderTreeCache) {
  const { nodes, folderMap, fileNodeById, rootFolderId, folderKey16 } = await fetchFolderTree(
    entry,
    options,
    folderTreeCache
  );

  if (entry.kind === 'folder-file') {
    const node = fileNodeById.get(entry.id);
    if (!node) {
      throw createMegaApiError(-9, entry.redactedUrl);
    }
    const meta = buildFolderFileMeta(node, entry, folderKey16, folderMap, rootFolderId);
    if (!meta) {
      throw createMegaApiError(-9, entry.redactedUrl);
    }
    return [meta];
  }

  const targetSubfolderId = entry.kind === 'folder-subfolder' ? entry.id : null;
  if (targetSubfolderId && !folderMap.has(targetSubfolderId)) {
    throw createMegaApiError(-9, entry.redactedUrl);
  }
  const effectivePathRootId = targetSubfolderId || rootFolderId;

  const results = [];
  let decryptErrors = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    if (i > 0 && (i % FOLDER_NODE_YIELD_BATCH) === 0) {
      if (options.signal && options.signal.aborted) {
        throw createAbortError(options.signal.reason);
      }
      await yieldEventLoop();
    }
    const node = nodes[i];
    if (node.t !== 0) {
      continue;
    }
    if (targetSubfolderId && !isDescendantOfFolder(node.p, targetSubfolderId, folderMap)) {
      continue;
    }
    try {
      const meta = buildFolderFileMeta(node, entry, folderKey16, folderMap, rootFolderId, effectivePathRootId);
      if (meta) {
        results.push(meta);
      }
    } catch {
      decryptErrors += 1;
    }
  }

  if (results.length === 0 && decryptErrors > 0) {
    throw createMegaApiError(-14, entry.redactedUrl);
  }

  results.sort((a, b) => {
    const pathCmp = a.folderPath.localeCompare(b.folderPath);
    if (pathCmp !== 0) {
      return pathCmp;
    }
    return a.fileName.localeCompare(b.fileName);
  });

  return results;
}

async function resolveMegaMetadata(parsedEntries, options = {}) {
  const entries = typeof parsedEntries === 'string'
    ? parseMegaUrls(parsedEntries)
    : Array.isArray(parsedEntries)
      ? parsedEntries
      : [];
  const bestEffort = options.bestEffort === true;
  if (entries.length === 0) {
    return bestEffort ? { files: [], errors: [] } : [];
  }
  if (options.signal && options.signal.aborted) {
    throw createAbortError(options.signal.reason);
  }

  const concurrency = Math.min(normalizeConcurrency(options.concurrency), entries.length);
  const folderTreeCache = new Map();
  const slotResults = new Array(entries.length);
  const slotErrors = new Array(entries.length);

  let internalController = null;
  let onCallerAbort = null;
  let effectiveSignal = options.signal;
  if (!bestEffort) {
    internalController = new AbortController();
    effectiveSignal = internalController.signal;
    if (options.signal) {
      onCallerAbort = () => {
        internalController.abort(options.signal.reason || createAbortError());
      };
      options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const callOptions = {
    signal: effectiveSignal,
    fetchImpl: options.fetchImpl,
    apiBaseUrl: options.apiBaseUrl,
    timeoutMs: options.timeoutMs,
    retryDelaysMs: options.retryDelaysMs,
    maxAttempts: options.maxAttempts,
  };

  let nextIndex = 0;
  let fatalError = null;

  const worker = async () => {
    while (!fatalError && nextIndex < entries.length) {
      if (options.signal && options.signal.aborted) {
        fatalError = createAbortError(options.signal.reason);
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      const entry = entries[index];
      try {
        if (entry.kind === 'file') {
          slotResults[index] = [await resolveSingleFileEntry(entry, callOptions)];
        } else if (entry.kind === 'folder' || entry.kind === 'folder-file' || entry.kind === 'folder-subfolder') {
          slotResults[index] = await resolveFolderEntry(entry, callOptions, folderTreeCache);
        } else {
          slotResults[index] = [];
        }
      } catch (err) {
        if (options.signal && options.signal.aborted) {
          fatalError = createAbortError(options.signal.reason);
          return;
        }
        if (bestEffort) {
          const redactedUrl = (entry && entry.redactedUrl) || redactMegaUrl((entry && entry.rawUrl) || '');
          const rawMessage = err && err.message ? err.message : String(err || 'Unknown Mega metadata error');
          slotErrors[index] = {
            entry: sanitizeErrorEntry(entry),
            rawUrl: redactedUrl,
            error: redactMegaErrorText(rawMessage, entry),
          };
        } else {
          if (!fatalError) {
            fatalError = err;
            if (internalController && !internalController.signal.aborted) {
              internalController.abort(err);
            }
          }
          return;
        }
      }
    }
  };

  try {
    const workers = [];
    for (let i = 0; i < concurrency; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
  } finally {
    if (options.signal && onCallerAbort) {
      options.signal.removeEventListener('abort', onCallerAbort);
    }
  }

  if (fatalError) {
    throw fatalError;
  }

  const seen = new Set();
  const files = [];
  const errors = [];

  for (let i = 0; i < entries.length; i += 1) {
    const items = slotResults[i];
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!seen.has(item.canonicalFileKey)) {
          seen.add(item.canonicalFileKey);
          files.push(item);
        }
      }
    }
    if (slotErrors[i]) {
      errors.push(slotErrors[i]);
    }
  }

  if (bestEffort) {
    return { files, errors };
  }
  return files;
}

async function requestMegaDownloadUrl(meta, options = {}) {
  if (!meta || !meta.nodeId) {
    throw new Error('Missing Mega file metadata nodeId');
  }
  if (meta.fileSize === 0) {
    return {
      downloadUrl: '',
      size: 0,
      fileName: meta.fileName || '',
    };
  }
  const isFolderChild = meta.sourceKind === 'folder-file' || Boolean(meta.folderId);
  const payload = isFolderChild
    ? [{ a: 'g', g: 1, n: meta.nodeId }]
    : [{ a: 'g', g: 1, p: meta.nodeId }];

  const item = await callMegaApi(payload, {
    folderId: isFolderChild ? meta.folderId : null,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    apiBaseUrl: options.apiBaseUrl,
    timeoutMs: options.timeoutMs,
    retryDelaysMs: options.retryDelaysMs,
    maxAttempts: options.maxAttempts,
    context: meta.redactedUrl || meta.canonicalFileKey || meta.nodeId,
  });

  if (!item || typeof item !== 'object') {
    throw new Error('Mega API did not return a download URL');
  }
  const hasItemSize = item.s !== undefined && item.s !== null && Number.isFinite(Number(item.s));
  const resolvedSize = hasItemSize
    ? Math.max(0, Number(item.s))
    : Math.max(0, Number(meta.fileSize) || 0);
  const hasDownloadUrl = typeof item.g === 'string' && item.g.length > 0;
  if (!hasDownloadUrl && !(hasItemSize && resolvedSize === 0)) {
    throw new Error('Mega API did not return a download URL');
  }

  let fileName = meta.fileName || '';
  if (!fileName && item.at && meta.fileKeyHex) {
    try {
      const attrs = decryptMegaAttributes(item.at, meta.fileKeyHex);
      if (typeof attrs.n === 'string') {
        fileName = attrs.n;
      }
    } catch {}
  }

  return {
    downloadUrl: hasDownloadUrl ? item.g : '',
    size: resolvedSize,
    fileName,
  };
}

module.exports = {
  MEGA_API_BASE_URL,
  VIDEO_EXTENSIONS,
  parseMegaUrls,
  redactMegaUrl,
  decodeMegaKey,
  decryptMegaAttributes,
  decryptFolderNodeKey,
  callMegaApi,
  resolveMegaMetadata,
  requestMegaDownloadUrl,
};
