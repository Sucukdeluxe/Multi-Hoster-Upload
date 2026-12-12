'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const MEGA_API_BASE_URL = 'https://g.api.mega.co.nz/cs';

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

const MEGA_URL_PATTERN = /https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:folder\/[A-Za-z0-9_-]+#[A-Za-z0-9_-]+\/file\/[A-Za-z0-9_-]+|folder\/[A-Za-z0-9_-]+#[A-Za-z0-9_-]+|file\/[A-Za-z0-9_-]+#[A-Za-z0-9_-]+|#F![A-Za-z0-9_-]+![A-Za-z0-9_-]+![A-Za-z0-9_-]+|#F![A-Za-z0-9_-]+![A-Za-z0-9_-]+|#![A-Za-z0-9_-]+![A-Za-z0-9_-]+)/gi;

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

function fromMegaBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length) {
    throw new Error('Empty Mega base64 value');
  }
  const cleaned = b64.trim().replace(/[,=]+$/g, '');
  return Buffer.from(cleaned, 'base64url');
}

function redactMegaUrl(url) {
  if (typeof url !== 'string' || !url.length) {
    return '';
  }
  let result = url;
  result = result.replace(
    /(\/folder\/[A-Za-z0-9_-]{6,16})#[A-Za-z0-9_-]{16,64}(\/file\/[A-Za-z0-9_-]{6,16})/gi,
    '$1#<redacted>$2'
  );
  result = result.replace(
    /(\/(?:file|folder)\/[A-Za-z0-9_-]{6,16})#[A-Za-z0-9_-]{16,64}/gi,
    '$1#<redacted>'
  );
  result = result.replace(
    /#F?![A-Za-z0-9_-]+![A-Za-z0-9_-]+![A-Za-z0-9_-]+/gi,
    '#<redacted>'
  );
  result = result.replace(
    /#F?![A-Za-z0-9_-]+![A-Za-z0-9_-]+/gi,
    '#<redacted>'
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

function decryptFolderNodeKey(nodeKeyField, folderKey16) {
  const key16 = normalizeAesKey16(folderKey16);
  if (typeof nodeKeyField !== 'string' || !nodeKeyField.length) {
    throw new Error('Missing Mega folder node key');
  }
  const parts = nodeKeyField.split('/');
  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }
    const encB64 = part.slice(colonIdx + 1);
    if (!encB64) {
      continue;
    }
    const encBuf = fromMegaBase64(encB64);
    if (encBuf.length !== 16 && encBuf.length !== 32) {
      continue;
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

async function callMegaApi(payload, options = {}) {
  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('No fetch implementation available');
  }
  const apiBaseUrl = options.apiBaseUrl || MEGA_API_BASE_URL;
  const query = new URLSearchParams({ id: String(nextRequestSeq()) });
  if (options.folderId) {
    query.set('n', options.folderId);
  }
  const url = `${apiBaseUrl}?${query.toString()}`;
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  if (!response.ok) {
    const err = new Error(`Mega API HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  const data = await response.json();
  if (typeof data === 'number' && data < 0) {
    throw createMegaApiError(data, options.context);
  }
  if (!Array.isArray(data) || !data.length) {
    throw new Error('Unexpected Mega API response');
  }
  const first = data[0];
  if (typeof first === 'number' && first < 0) {
    throw createMegaApiError(first, options.context);
  }
  return first;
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

async function resolveFolderEntry(entry, options) {
  const decodedFolderKey = decodeMegaKey(entry.key);
  const folderKey16 = decodedFolderKey.folderKey16 || decodedFolderKey.fileKey16;
  const response = await callMegaApi([{ a: 'f', c: 1, r: 1 }], {
    folderId: entry.folderId,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    apiBaseUrl: options.apiBaseUrl,
    context: entry.redactedUrl,
  });
  const nodes = Array.isArray(response && response.f) ? response.f : [];
  const folderMap = new Map();
  let rootFolderId = null;

  for (const node of nodes) {
    if (node.t !== 1) {
      continue;
    }
    let name = '';
    try {
      const decryptedKey = decryptFolderNodeKey(node.k, folderKey16);
      if (node.a) {
        const attrs = decryptMegaAttributes(node.a, decryptedKey.fileKey16);
        if (typeof attrs.n === 'string') {
          name = attrs.n;
        }
      }
    } catch {}
    folderMap.set(node.h, { id: node.h, parentId: node.p || null, name });
  }

  for (const folderNode of folderMap.values()) {
    if (!folderNode.parentId || !folderMap.has(folderNode.parentId)) {
      rootFolderId = folderNode.id;
      break;
    }
  }

  const results = [];
  for (const node of nodes) {
    if (node.t !== 0) {
      continue;
    }
    if (entry.kind === 'folder-file' && node.h !== entry.id) {
      continue;
    }
    const decryptedKey = decryptFolderNodeKey(node.k, folderKey16);
    if (decryptedKey.keyType !== 'file') {
      continue;
    }
    const attrs = node.a ? decryptMegaAttributes(node.a, decryptedKey.fileKey16) : {};
    const fileName = typeof attrs.n === 'string' && attrs.n.length ? attrs.n : `${node.h}.bin`;
    const folderPath = buildFolderPath(node.p, folderMap, rootFolderId);
    const { isVideo, isSample } = classifyMediaFile(fileName, folderPath);
    const rawUrl = `https://mega.nz/folder/${entry.folderId}#${entry.key}/file/${node.h}`;
    results.push({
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
    });
  }

  results.sort((a, b) => {
    const pathCmp = a.folderPath.localeCompare(b.folderPath);
    if (pathCmp !== 0) {
      return pathCmp;
    }
    return a.fileName.localeCompare(b.fileName);
  });

  if (entry.kind === 'folder-file' && results.length === 0) {
    throw createMegaApiError(-9, entry.redactedUrl);
  }

  return results;
}

async function resolveMegaMetadata(parsedEntries, options = {}) {
  const entries = typeof parsedEntries === 'string'
    ? parseMegaUrls(parsedEntries)
    : Array.isArray(parsedEntries)
      ? parsedEntries
      : [];
  const seen = new Set();
  const resolved = [];

  for (const entry of entries) {
    if (options.signal && options.signal.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (entry.kind === 'file') {
      const meta = await resolveSingleFileEntry(entry, options);
      if (!seen.has(meta.canonicalFileKey)) {
        seen.add(meta.canonicalFileKey);
        resolved.push(meta);
      }
    } else if (entry.kind === 'folder' || entry.kind === 'folder-file') {
      const children = await resolveFolderEntry(entry, options);
      for (const child of children) {
        if (!seen.has(child.canonicalFileKey)) {
          seen.add(child.canonicalFileKey);
          resolved.push(child);
        }
      }
    }
  }

  return resolved;
}

async function requestMegaDownloadUrl(meta, options = {}) {
  if (!meta || !meta.nodeId) {
    throw new Error('Missing Mega file metadata nodeId');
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
    context: meta.redactedUrl || meta.canonicalFileKey || meta.nodeId,
  });

  if (!item || typeof item.g !== 'string' || !item.g.length) {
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
    downloadUrl: item.g,
    size: Number.isFinite(Number(item.s)) ? Number(item.s) : (Number(meta.fileSize) || 0),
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
  resolveMegaMetadata,
  requestMegaDownloadUrl,
};
