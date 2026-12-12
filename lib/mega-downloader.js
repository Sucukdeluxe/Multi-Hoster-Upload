'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const { setMaxListeners } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { Agent, request: undiciRequest } = require('undici');
const { decodeMegaKey, requestMegaDownloadUrl } = require('./mega-metadata');
const { MegaSmartProxyManager } = require('./mega-smart-proxy');

const execFileAsync = promisify(execFile);

const DEFAULT_REAL_DEBRID_API_BASE = 'https://api.real-debrid.com/rest/1.0';
const DEFAULT_DIRECT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
const DEFAULT_DIRECT_CONCURRENCY = 8;
const DEFAULT_PROXY_CHUNK_SIZE_BYTES = 2 * 1024 * 1024;
const DEFAULT_PROXY_CONCURRENCY = 16;
const MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const WRITE_COALESCE_BYTES = 1024 * 1024;
const SPARSE_MIN_FILE_BYTES = 16 * 1024 * 1024;
const PROGRESS_MIN_INTERVAL_MS = 200;
const PROGRESS_MIN_BYTES = 512 * 1024;
const DEFAULT_RECHECK_509_WINDOW_MS = 3600000;
const DEFAULT_DIRECT_TIMEOUT_MS = 30000;

let sharedDirectAgent = null;

function getDirectAgent() {
  if (!sharedDirectAgent) {
    sharedDirectAgent = new Agent({
      connections: 64,
      pipelining: 1,
      keepAliveTimeout: 30000,
      keepAliveMaxTimeout: 60000,
      headersTimeout: 25000,
      bodyTimeout: 30000,
      connect: {
        keepAlive: true,
        keepAliveInitialDelay: 10000,
      },
    });
  }
  return sharedDirectAgent;
}

async function closeDirectAgent() {
  if (!sharedDirectAgent) {
    return;
  }
  const agent = sharedDirectAgent;
  sharedDirectAgent = null;
  await agent.close().catch(() => {});
}

function align16Floor(value) {
  return Math.max(16, Math.floor(value / 16) * 16);
}

function align16Ceil(value) {
  return Math.max(16, Math.ceil(value / 16) * 16);
}

function computeDirectChunkSize(totalBytes, directConcurrency, baseDirectChunkSize) {
  const safeBase = align16Floor(baseDirectChunkSize);
  if (
    safeBase >= MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES &&
    totalBytes > MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES &&
    totalBytes < directConcurrency * safeBase
  ) {
    const shrunk = Math.max(
      MIN_DYNAMIC_DIRECT_CHUNK_SIZE_BYTES,
      align16Ceil(Math.ceil(totalBytes / directConcurrency))
    );
    return Math.min(safeBase, shrunk);
  }
  return safeBase;
}

function createAbortError(message = 'Download aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function safeSetUnlimitedListeners(signal) {
  if (!signal || typeof setMaxListeners !== 'function') {
    return;
  }
  try {
    setMaxListeners(0, signal);
  } catch {}
}

function normalizeKey16(fileKey16) {
  if (Buffer.isBuffer(fileKey16)) {
    if (fileKey16.length === 16) {
      return fileKey16;
    }
    if (fileKey16.length === 32) {
      return decodeMegaKey(fileKey16).fileKey16;
    }
    throw new Error(`Invalid fileKey16 buffer length: ${fileKey16.length}`);
  }
  if (typeof fileKey16 === 'string') {
    if (/^[0-9a-f]{32}$/i.test(fileKey16)) {
      return Buffer.from(fileKey16, 'hex');
    }
    return decodeMegaKey(fileKey16).fileKey16;
  }
  throw new Error('Invalid fileKey16');
}

function normalizeNonce8(nonce8) {
  if (Buffer.isBuffer(nonce8)) {
    if (nonce8.length === 8) {
      return nonce8;
    }
    throw new Error(`Invalid nonce8 buffer length: ${nonce8.length}`);
  }
  if (typeof nonce8 === 'string' && /^[0-9a-f]{16}$/i.test(nonce8)) {
    return Buffer.from(nonce8, 'hex');
  }
  throw new Error('Invalid nonce8');
}

function ivForOffset(nonce8, byteOffset = 0) {
  const offsetBig = typeof byteOffset === 'bigint'
    ? byteOffset
    : BigInt(Math.max(0, Math.floor(Number(byteOffset) || 0)));
  const blockIndex = offsetBig / 16n;
  const iv = Buffer.alloc(16);
  nonce8.copy(iv, 0, 0, 8);
  iv.writeBigUInt64BE(blockIndex, 8);
  return iv;
}

function createDecipherAtOffset(fileKey16, nonce8, byteOffset = 0) {
  const offsetBig = typeof byteOffset === 'bigint'
    ? byteOffset
    : BigInt(Math.max(0, Math.floor(Number(byteOffset) || 0)));
  const intraBlockOffset = Number(offsetBig % 16n);
  const decipher = crypto.createDecipheriv('aes-128-ctr', fileKey16, ivForOffset(nonce8, offsetBig));
  if (intraBlockOffset > 0) {
    decipher.update(Buffer.alloc(intraBlockOffset));
  }
  return decipher;
}

function decryptMegaChunk(cipherBuf, fileKey16, nonce8, byteOffset = 0) {
  const key16 = normalizeKey16(fileKey16);
  const nonce = normalizeNonce8(nonce8);
  const input = Buffer.isBuffer(cipherBuf) ? cipherBuf : Buffer.from(cipherBuf);
  if (input.length === 0) {
    return Buffer.alloc(0);
  }
  const decipher = createDecipherAtOffset(key16, nonce, byteOffset);
  return Buffer.concat([decipher.update(input), decipher.final()]);
}

function resolveCryptoMaterial(meta) {
  if (meta.fileKey16 && meta.nonce8) {
    return {
      fileKey16: normalizeKey16(meta.fileKey16),
      nonce8: normalizeNonce8(meta.nonce8),
    };
  }
  if (meta.fileKeyHex && meta.nonceHex) {
    return {
      fileKey16: normalizeKey16(meta.fileKeyHex),
      nonce8: normalizeNonce8(meta.nonceHex),
    };
  }
  throw new Error('Missing Mega decryption key material (fileKeyHex/nonceHex)');
}

function createLinkedController(externalSignal) {
  const controller = new AbortController();
  safeSetUnlimitedListeners(controller.signal);
  const onAbort = () => {
    controller.abort(externalSignal.reason || createAbortError());
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || createAbortError());
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    controller,
    cleanup: () => {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onAbort);
      }
    },
  };
}

async function unlinkIfExists(filePath) {
  if (!filePath) {
    return;
  }
  try {
    await fs.promises.unlink(filePath);
  } catch {}
}

async function writeAllAt(fileHandle, buf, offset, length, position) {
  let written = 0;
  while (written < length) {
    const res = await fileHandle.write(buf, offset + written, length - written, position + written);
    if (!res || res.bytesWritten <= 0) {
      throw new Error(`Short file write at offset ${position + written}`);
    }
    written += res.bytesWritten;
  }
}

async function openPartFile(partPath, totalBytes) {
  if (process.platform === 'win32' && totalBytes >= SPARSE_MIN_FILE_BYTES) {
    await unlinkIfExists(partPath);
    const handle = await fs.promises.open(partPath, 'wx+');
    try {
      await execFileAsync('fsutil.exe', ['sparse', 'setflag', partPath], { windowsHide: true });
    } catch {}
    try {
      await handle.truncate(totalBytes);
    } catch {}
    return handle;
  }
  return fs.promises.open(partPath, 'w');
}

function getHeaderValue(headers, name) {
  if (!headers) {
    return null;
  }
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0] ?? null;
  }
  return raw ?? null;
}

function destroyResponseBody(bodyStream) {
  if (!bodyStream) {
    return;
  }
  if (typeof bodyStream.destroy === 'function') {
    bodyStream.destroy();
    return;
  }
  if (typeof bodyStream.cancel === 'function') {
    Promise.resolve(bodyStream.cancel()).catch(() => {});
  }
}

async function drainResponseBody(bodyStream) {
  if (!bodyStream) {
    return;
  }
  if (typeof bodyStream.dump === 'function') {
    await bodyStream.dump().catch(() => {});
    return;
  }
  destroyResponseBody(bodyStream);
}

async function fetchDirectChunkBuffered(chunkUrl, options = {}) {
  const { fetchImpl, signal, timeoutMs = DEFAULT_DIRECT_TIMEOUT_MS } = options;
  const controller = new AbortController();
  let timer = null;
  const onAbort = () => {
    controller.abort(signal.reason || createAbortError());
  };
  if (signal) {
    if (signal.aborted) {
      throw signal.reason || createAbortError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      const err = new Error(`Direct chunk request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      controller.abort(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  try {
    if (!fetchImpl) {
      const res = await undiciRequest(chunkUrl, {
        method: 'GET',
        dispatcher: getDirectAgent(),
        signal: controller.signal,
      });
      const megaErrHeader = getHeaderValue(res.headers, 'x-mega-error');
      const status = String(megaErrHeader || '') === '509' ? 509 : res.statusCode;
      if (status !== 200 && status !== 206) {
        await drainResponseBody(res.body);
        return { status, body: Buffer.alloc(0) };
      }
      const chunks = [];
      for await (const part of res.body) {
        chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
      }
      return { status, body: Buffer.concat(chunks) };
    }

    const response = await fetchImpl(chunkUrl, {
      method: 'GET',
      signal: controller.signal,
    });
    const body = Buffer.from(await response.arrayBuffer());
    const megaErrHeader = getHeaderValue(response.headers, 'x-mega-error');
    const status = String(megaErrHeader || '') === '509' ? 509 : response.status;
    return { status, body };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function consumeEncryptedStream({
  bodyStream,
  chunk,
  fileKey16,
  nonce8,
  fileHandle,
  writeBuf,
  onBytesFlushed,
  shouldAbortForProxy,
  shouldStopRun,
  externalSignal,
  resetIdleTimer,
}) {
  const decipher = createDecipherAtOffset(fileKey16, nonce8, chunk.start);
  let writtenInSeg = 0;
  let bufferedLen = 0;
  let receivedInSeg = 0;

  const flushAligned = async () => {
    const alignedLen = Math.floor(bufferedLen / 16) * 16;
    bufferedLen = 0;
    if (alignedLen <= 0) {
      return;
    }
    await writeAllAt(fileHandle, writeBuf, 0, alignedLen, chunk.start + writtenInSeg);
    writtenInSeg += alignedLen;
    onBytesFlushed(alignedLen, false);
  };

  const flushAll = async () => {
    if (bufferedLen <= 0) {
      return;
    }
    const len = bufferedLen;
    bufferedLen = 0;
    await writeAllAt(fileHandle, writeBuf, 0, len, chunk.start + writtenInSeg);
    writtenInSeg += len;
    onBytesFlushed(len, false);
  };

  try {
    for await (const rawPart of bodyStream) {
      if (externalSignal && externalSignal.aborted) {
        destroyResponseBody(bodyStream);
        throw externalSignal.reason || createAbortError();
      }
      if (shouldStopRun()) {
        destroyResponseBody(bodyStream);
        return { status: 'stop', writtenInSeg };
      }
      if (shouldAbortForProxy()) {
        destroyResponseBody(bodyStream);
        await flushAligned();
        return { status: 'switch-proxy', writtenInSeg };
      }

      if (typeof resetIdleTimer === 'function') {
        resetIdleTimer();
      }

      const cipherBuf = Buffer.isBuffer(rawPart) ? rawPart : Buffer.from(rawPart);
      if (cipherBuf.length === 0) {
        continue;
      }
      if (receivedInSeg + cipherBuf.length > chunk.size) {
        destroyResponseBody(bodyStream);
        return {
          status: 'length-mismatch',
          writtenInSeg,
          received: receivedInSeg + cipherBuf.length,
        };
      }

      const plainBuf = decipher.update(cipherBuf);
      receivedInSeg += cipherBuf.length;

      let srcOffset = 0;
      while (srcOffset < plainBuf.length) {
        const space = writeBuf.length - bufferedLen;
        const toCopy = Math.min(space, plainBuf.length - srcOffset);
        plainBuf.copy(writeBuf, bufferedLen, srcOffset, srcOffset + toCopy);
        bufferedLen += toCopy;
        srcOffset += toCopy;
        if (bufferedLen === writeBuf.length) {
          await flushAll();
        }
      }
    }

    if (externalSignal && externalSignal.aborted) {
      throw externalSignal.reason || createAbortError();
    }
    if (shouldStopRun()) {
      return { status: 'stop', writtenInSeg };
    }
    if (receivedInSeg === chunk.size) {
      const tail = decipher.final();
      if (tail.length > 0) {
        let srcOffset = 0;
        while (srcOffset < tail.length) {
          const space = writeBuf.length - bufferedLen;
          const toCopy = Math.min(space, tail.length - srcOffset);
          tail.copy(writeBuf, bufferedLen, srcOffset, srcOffset + toCopy);
          bufferedLen += toCopy;
          srcOffset += toCopy;
          if (bufferedLen === writeBuf.length) {
            await flushAll();
          }
        }
      }
      await flushAll();
      return { status: 'done', writtenInSeg };
    }

    if (shouldAbortForProxy()) {
      await flushAligned();
      return { status: 'switch-proxy', writtenInSeg };
    }
    if (writtenInSeg > 0) {
      await flushAligned();
    }
    return { status: 'truncated', writtenInSeg, received: receivedInSeg };
  } catch (err) {
    destroyResponseBody(bodyStream);
    if (shouldStopRun()) {
      return { status: 'stop', writtenInSeg };
    }
    if (externalSignal && externalSignal.aborted) {
      throw externalSignal.reason || createAbortError();
    }
    if (err && (err.status === 509 || err.statusCode === 509 || err.code === 'MEGA_BANDWIDTH_EXCEEDED')) {
      await flushAligned();
      return { status: 'hit-509', writtenInSeg };
    }
    if (shouldAbortForProxy()) {
      await flushAligned();
      return { status: 'switch-proxy', writtenInSeg };
    }
    if (writtenInSeg > 0) {
      await flushAligned();
    }
    return { status: 'error', error: err, writtenInSeg };
  }
}

async function unrestrictMegaViaRealDebrid(megaUrl, realDebridApiKey, options = {}) {
  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, error: 'no_fetch_impl' };
  }
  if (!realDebridApiKey || !megaUrl) {
    return { ok: false, error: 'missing_credentials_or_url' };
  }
  const baseUrl = (options.realDebridApiBaseUrl || DEFAULT_REAL_DEBRID_API_BASE).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/unrestrict/link`;
  const body = new URLSearchParams({ link: megaUrl }).toString();

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${realDebridApiKey}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: options.signal,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {}

    if (!response.ok) {
      const errCode = (payload && (payload.error || payload.error_code)) || `http_${response.status}`;
      return { ok: false, status: response.status, error: String(errCode) };
    }
    if (!payload || typeof payload.download !== 'string' || !payload.download.length) {
      const errCode = (payload && payload.error) || 'missing_download_url';
      return { ok: false, status: response.status, error: String(errCode) };
    }
    return {
      ok: true,
      downloadUrl: payload.download,
      fileSize: Number(payload.filesize) || 0,
      fileName: typeof payload.filename === 'string' ? payload.filename : '',
    };
  } catch (err) {
    if (options.signal && options.signal.aborted) {
      throw err;
    }
    return { ok: false, error: err && err.message ? err.message : 'network_error' };
  }
}

async function downloadStreamViaRealDebrid(meta, rdPartPath, options) {
  const fetchFn = options.fetchImpl || globalThis.fetch;
  const unrestrict = await unrestrictMegaViaRealDebrid(meta.rawUrl, options.realDebridApiKey, {
    fetchImpl: fetchFn,
    realDebridApiBaseUrl: options.realDebridApiBaseUrl,
    signal: options.signal,
  });
  if (!unrestrict.ok) {
    return { ok: false, error: unrestrict.error };
  }

  let fileHandle = null;
  try {
    const response = await fetchFn(unrestrict.downloadUrl, {
      method: 'GET',
      signal: options.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `rd_download_http_${response.status}` };
    }

    const expectedTotal = Number(meta.fileSize) || unrestrict.fileSize || 0;
    const startMs = Date.now();
    let downloadedBytes = 0;
    let lastEmitMs = 0;
    let lastEmitBytes = 0;

    const emitRdProgress = (force = false) => {
      if (typeof options.onProgress !== 'function') {
        return;
      }
      const now = Date.now();
      if (
        !force &&
        lastEmitMs > 0 &&
        now - lastEmitMs < PROGRESS_MIN_INTERVAL_MS &&
        downloadedBytes - lastEmitBytes < PROGRESS_MIN_BYTES
      ) {
        return;
      }
      lastEmitMs = now;
      lastEmitBytes = downloadedBytes;
      const elapsedSec = Math.max(0.001, (now - startMs) / 1000);
      options.onProgress({
        stage: 'real-debrid',
        downloadedBytes,
        totalBytes: expectedTotal || downloadedBytes,
        speedBps: Math.round(downloadedBytes / elapsedSec),
        activeProxies: 0,
        blockedProxies: 0,
      });
    };

    fileHandle = await openPartFile(rdPartPath, expectedTotal);

    if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      const writeBuf = Buffer.allocUnsafe(
        expectedTotal > 0 ? Math.min(WRITE_COALESCE_BYTES, Math.max(65536, expectedTotal)) : WRITE_COALESCE_BYTES
      );
      let bufferedLen = 0;

      const flushRdBuf = async () => {
        if (bufferedLen <= 0) {
          return;
        }
        const len = bufferedLen;
        bufferedLen = 0;
        await writeAllAt(fileHandle, writeBuf, 0, len, downloadedBytes);
        downloadedBytes += len;
        emitRdProgress(false);
      };

      for await (const rawChunk of response.body) {
        if (options.signal && options.signal.aborted) {
          throw createAbortError();
        }
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let srcOffset = 0;
        while (srcOffset < buf.length) {
          const space = writeBuf.length - bufferedLen;
          const toCopy = Math.min(space, buf.length - srcOffset);
          buf.copy(writeBuf, bufferedLen, srcOffset, srcOffset + toCopy);
          bufferedLen += toCopy;
          srcOffset += toCopy;
          if (bufferedLen === writeBuf.length) {
            await flushRdBuf();
          }
        }
      }
      await flushRdBuf();
      emitRdProgress(true);
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 0) {
        await writeAllAt(fileHandle, buf, 0, buf.length, 0);
        downloadedBytes = buf.length;
      }
      emitRdProgress(true);
    }

    await fileHandle.close();
    fileHandle = null;

    if (expectedTotal > 0 && downloadedBytes !== expectedTotal) {
      await unlinkIfExists(rdPartPath);
      return { ok: false, error: `rd_size_mismatch_${downloadedBytes}_expected_${expectedTotal}` };
    }

    return { ok: true, downloadedBytes };
  } catch (err) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    await unlinkIfExists(rdPartPath);
    if (options.signal && options.signal.aborted) {
      throw err;
    }
    return { ok: false, error: err && err.message ? err.message : 'rd_stream_error' };
  }
}

function splitRangeIntoChunks(start, end, chunkSizeBytes, nextIndexRef) {
  if (start > end) {
    return [];
  }
  const safeChunkSize = align16Floor(chunkSizeBytes);
  const chunks = [];
  let offset = start;
  while (offset <= end) {
    const segEnd = Math.min(end, offset + safeChunkSize - 1);
    chunks.push({
      index: nextIndexRef.value,
      start: offset,
      end: segEnd,
      size: segEnd - offset + 1,
    });
    nextIndexRef.value += 1;
    offset = segEnd + 1;
  }
  return chunks;
}

function buildChunkPlan(totalBytes, chunkSizeBytes, nextIndexRef = { value: 0 }) {
  if (totalBytes <= 0) {
    return [];
  }
  return splitRangeIntoChunks(0, totalBytes - 1, chunkSizeBytes, nextIndexRef);
}

async function downloadMegaFileToPath(meta, destPath, options = {}) {
  if (!meta) {
    throw new Error('Missing Mega metadata');
  }
  if (typeof destPath !== 'string' || !destPath.trim()) {
    throw new Error('Missing destination path');
  }

  const externalSignal = options.signal || null;
  if (externalSignal && externalSignal.aborted) {
    throw externalSignal.reason || createAbortError();
  }

  const customFetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
  const fetchFn = customFetchImpl || globalThis.fetch;
  const requestDownloadUrlFn = options.requestDownloadUrlImpl || requestMegaDownloadUrl;
  const realDebridApiKey = typeof options.realDebridApiKey === 'string' ? options.realDebridApiKey.trim() : '';
  const stageMode = options.stageMode || 'auto';

  const explicitChunkSize = Number.isFinite(options.chunkSizeBytes) && options.chunkSizeBytes > 0
    ? options.chunkSizeBytes
    : null;
  const explicitDirectChunkSize = Number.isFinite(options.directChunkSizeBytes) && options.directChunkSizeBytes > 0
    ? options.directChunkSizeBytes
    : null;
  const explicitProxyChunkSize = Number.isFinite(options.proxyChunkSizeBytes) && options.proxyChunkSizeBytes > 0
    ? options.proxyChunkSizeBytes
    : null;

  const baseDirectChunkSize = explicitDirectChunkSize || explicitChunkSize || DEFAULT_DIRECT_CHUNK_SIZE_BYTES;
  const proxyChunkSizeBytes = align16Floor(
    explicitProxyChunkSize ||
      (explicitChunkSize ? Math.min(DEFAULT_PROXY_CHUNK_SIZE_BYTES, explicitChunkSize) : DEFAULT_PROXY_CHUNK_SIZE_BYTES)
  );
  const directConcurrency = Math.max(1, Number(options.directConcurrency) || DEFAULT_DIRECT_CONCURRENCY);
  const proxyConcurrency = Math.max(1, Number(options.proxyConcurrency) || DEFAULT_PROXY_CONCURRENCY);
  const recheck509WindowMs = Number.isFinite(options.recheck509WindowMs)
    ? options.recheck509WindowMs
    : DEFAULT_RECHECK_509_WINDOW_MS;
  const directTimeoutMs = Number.isFinite(options.directTimeoutMs) && options.directTimeoutMs > 0
    ? options.directTimeoutMs
    : DEFAULT_DIRECT_TIMEOUT_MS;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const partPath = `${destPath}.part`;
  const rdPartPath = `${destPath}.rd.part`;

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  const canUseRealDebrid = Boolean(realDebridApiKey) && meta.sourceKind === 'file' && Boolean(meta.rawUrl);
  const stagesUsed = [];
  const recordStage = (stageName) => {
    if (!stagesUsed.includes(stageName)) {
      stagesUsed.push(stageName);
    }
  };

  let rdAttempted = false;

  if (stageMode === 'real-debrid-first' && canUseRealDebrid) {
    rdAttempted = true;
    recordStage('real-debrid');
    const rdResult = await downloadStreamViaRealDebrid(meta, rdPartPath, {
      realDebridApiKey,
      realDebridApiBaseUrl: options.realDebridApiBaseUrl,
      fetchImpl: fetchFn,
      signal: externalSignal,
      onProgress,
    });
    if (rdResult.ok) {
      await fs.promises.rename(rdPartPath, destPath);
      return {
        filePath: destPath,
        fileSize: rdResult.downloadedBytes,
        stage: 'real-debrid',
        stagesUsed,
      };
    }
  }

  const { fileKey16, nonce8 } = resolveCryptoMaterial(meta);

  const gInfo = await requestDownloadUrlFn(meta, {
    signal: externalSignal,
    fetchImpl: fetchFn,
    apiBaseUrl: options.apiBaseUrl,
  });

  const totalBytes = Number.isFinite(Number(meta.fileSize)) && Number(meta.fileSize) > 0
    ? Number(meta.fileSize)
    : Number(gInfo.size || 0);

  if (totalBytes === 0) {
    await fs.promises.writeFile(partPath, Buffer.alloc(0));
    await fs.promises.rename(partPath, destPath);
    if (onProgress) {
      onProgress({
        stage: 'direct',
        downloadedBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        activeProxies: 0,
        blockedProxies: 0,
      });
    }
    return {
      filePath: destPath,
      fileSize: 0,
      stage: 'direct',
      stagesUsed: ['direct'],
    };
  }

  const directChunkSizeBytes = computeDirectChunkSize(totalBytes, directConcurrency, baseDirectChunkSize);
  const writeBufferBytes = align16Floor(
    Math.min(WRITE_COALESCE_BYTES, Math.max(65536, Math.min(totalBytes, directChunkSizeBytes)))
  );

  let activeProxyManager = options.proxyManager || null;
  let ownsProxyManager = false;
  let fileHandle = null;
  let completed = false;
  let rdSucceeded = false;
  let gUrl = gInfo.downloadUrl;
  let gRefreshCount = 0;
  let gRefreshPromise = null;

  const linked = createLinkedController(externalSignal);
  const runSignal = linked.controller.signal;
  let directModeLinked = createLinkedController(runSignal);

  const workWaiters = [];
  const notifyWork = () => {
    while (workWaiters.length > 0) {
      const resolve = workWaiters.shift();
      resolve();
    }
  };
  const onRunAbort = () => {
    notifyWork();
  };
  runSignal.addEventListener('abort', onRunAbort, { once: true });

  const ensureProxyManagerLoaded = async () => {
    if (!activeProxyManager) {
      activeProxyManager = new MegaSmartProxyManager({
        fetchImpl: fetchFn,
      });
      ownsProxyManager = true;
    }
    await activeProxyManager.ensureLoaded(externalSignal);
    return activeProxyManager;
  };

  const triggerProxyPrewarm = () => {
    if (activeProxyManager && typeof activeProxyManager.prewarm === 'function') {
      Promise.resolve(activeProxyManager.prewarm(gUrl, runSignal)).catch(() => {});
    }
  };

  const refreshDownloadUrl = async (failedGUrl) => {
    if (failedGUrl && gUrl !== failedGUrl) {
      return true;
    }
    if (gRefreshPromise) {
      return gRefreshPromise;
    }
    if (gRefreshCount >= 2) {
      return false;
    }
    gRefreshPromise = (async () => {
      gRefreshCount += 1;
      const refreshed = await requestDownloadUrlFn(meta, {
        signal: runSignal,
        fetchImpl: fetchFn,
        apiBaseUrl: options.apiBaseUrl,
      });
      if (refreshed && refreshed.downloadUrl) {
        gUrl = refreshed.downloadUrl;
        return true;
      }
      return false;
    })();
    try {
      return await gRefreshPromise;
    } finally {
      gRefreshPromise = null;
    }
  };

  try {
    fileHandle = await openPartFile(partPath, totalBytes);

    const nextChunkIndex = { value: 0 };
    let mode = stageMode === 'proxy-only' ? 'proxy' : 'direct';
    const initialChunkSize = mode === 'proxy' ? proxyChunkSizeBytes : directChunkSizeBytes;
    const pendingChunks = buildChunkPlan(totalBytes, initialChunkSize, nextChunkIndex);

    let downloadedBytes = 0;
    let lastProgressEmitMs = 0;
    let lastProgressEmitBytes = -1;
    const startMs = Date.now();

    let burst509Timestamp = mode === 'proxy' ? Date.now() : 0;
    let directProbeInFlight = false;
    let transitionPromise = null;
    let fatalError = null;
    let finalStage = mode === 'proxy' ? 'smart-proxy' : 'direct';
    let inFlightCount = 0;

    if (mode === 'proxy') {
      recordStage('smart-proxy');
      await ensureProxyManagerLoaded();
      triggerProxyPrewarm();
    } else {
      recordStage('direct');
    }

    const emitProgress = (force = false) => {
      if (!onProgress) {
        return;
      }
      const now = Date.now();
      const isComplete = downloadedBytes >= totalBytes;
      if (
        !force &&
        !isComplete &&
        lastProgressEmitMs > 0 &&
        now - lastProgressEmitMs < PROGRESS_MIN_INTERVAL_MS &&
        downloadedBytes - lastProgressEmitBytes < PROGRESS_MIN_BYTES
      ) {
        return;
      }
      lastProgressEmitMs = now;
      lastProgressEmitBytes = downloadedBytes;
      const elapsedSec = Math.max(0.001, (now - startMs) / 1000);
      const stats = activeProxyManager ? activeProxyManager.getStats() : { healthy: 0, blocked: 0 };
      onProgress({
        stage: mode === 'proxy' ? 'smart-proxy' : 'direct',
        downloadedBytes,
        totalBytes,
        speedBps: Math.round(downloadedBytes / elapsedSec),
        activeProxies: mode === 'proxy' ? stats.healthy : 0,
        blockedProxies: activeProxyManager ? stats.blocked : 0,
      });
    };

    const resplitPendingChunksForProxy = () => {
      if (pendingChunks.length === 0) {
        return;
      }
      const existing = pendingChunks.splice(0, pendingChunks.length);
      for (const item of existing) {
        if (item.size > proxyChunkSizeBytes) {
          pendingChunks.push(
            ...splitRangeIntoChunks(item.start, item.end, proxyChunkSizeBytes, nextChunkIndex)
          );
        } else {
          pendingChunks.push(item);
        }
      }
    };

    const enqueueRemainingForProxy = (start, end) => {
      if (start > end) {
        return;
      }
      const subChunks = splitRangeIntoChunks(start, end, proxyChunkSizeBytes, nextChunkIndex);
      if (subChunks.length > 0) {
        pendingChunks.unshift(...subChunks);
        notifyWork();
      }
    };

    const handleDirect509 = async () => {
      if (mode === 'proxy') {
        return 'smart-proxy';
      }
      if (transitionPromise) {
        return transitionPromise;
      }
      transitionPromise = (async () => {
        burst509Timestamp = Date.now();
        if (stageMode === 'direct-only') {
          const err = new Error('Mega bandwidth limit exceeded (HTTP 509)');
          err.code = 'MEGA_BANDWIDTH_EXCEEDED';
          err.status = 509;
          throw err;
        }

        if (canUseRealDebrid && !rdAttempted) {
          rdAttempted = true;
          recordStage('real-debrid');
          const rdResult = await downloadStreamViaRealDebrid(meta, rdPartPath, {
            realDebridApiKey,
            realDebridApiBaseUrl: options.realDebridApiBaseUrl,
            fetchImpl: fetchFn,
            signal: externalSignal,
            onProgress,
          });
          if (rdResult.ok) {
            rdSucceeded = true;
            finalStage = 'real-debrid';
            linked.controller.abort();
            notifyWork();
            return 'real-debrid';
          }
        }

        await ensureProxyManagerLoaded();
        mode = 'proxy';
        finalStage = 'smart-proxy';
        recordStage('smart-proxy');
        resplitPendingChunksForProxy();
        directModeLinked.controller.abort(createAbortError('Switching to SmartProxy'));
        triggerProxyPrewarm();
        emitProgress(true);
        notifyWork();
        return 'smart-proxy';
      })();

      try {
        return await transitionPromise;
      } finally {
        transitionPromise = null;
        notifyWork();
      }
    };

    const writeDecryptedChunk = async (chunk, cipherBuf) => {
      const plainBuf = decryptMegaChunk(cipherBuf, fileKey16, nonce8, chunk.start);
      await writeAllAt(fileHandle, plainBuf, 0, plainBuf.length, chunk.start);
      downloadedBytes += plainBuf.length;
      emitProgress(false);
    };

    const shouldStop = () => Boolean(fatalError) || rdSucceeded;

    const streamSingleDirectAttempt = async (chunk, chunkUrl, writeBuf) => {
      const reqLinked = createLinkedController(directModeLinked.controller.signal);
      let idleTimer = null;
      const clearIdleTimer = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const resetIdleTimer = () => {
        clearIdleTimer();
        if (Number.isFinite(directTimeoutMs) && directTimeoutMs > 0) {
          idleTimer = setTimeout(() => {
            const err = new Error(`Direct chunk request timed out after ${directTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            reqLinked.controller.abort(err);
          }, directTimeoutMs);
          if (typeof idleTimer.unref === 'function') {
            idleTimer.unref();
          }
        }
      };

      resetIdleTimer();

      try {
        let status = 0;
        let bodyStream = null;
        let fetchResponse = null;

        if (!customFetchImpl) {
          const res = await undiciRequest(chunkUrl, {
            method: 'GET',
            dispatcher: getDirectAgent(),
            signal: reqLinked.controller.signal,
          });
          const megaErrHeader = getHeaderValue(res.headers, 'x-mega-error');
          status = String(megaErrHeader || '') === '509' ? 509 : res.statusCode;
          bodyStream = res.body;
        } else {
          fetchResponse = await customFetchImpl(chunkUrl, {
            method: 'GET',
            signal: reqLinked.controller.signal,
          });
          const megaErrHeader = getHeaderValue(fetchResponse.headers, 'x-mega-error');
          status = String(megaErrHeader || '') === '509' ? 509 : fetchResponse.status;
          if (fetchResponse.body && typeof fetchResponse.body[Symbol.asyncIterator] === 'function') {
            bodyStream = fetchResponse.body;
          }
        }

        if (status === 509) {
          await drainResponseBody(bodyStream);
          return { status: 'hit-509', writtenInSeg: 0 };
        }
        if (status === 403 || status === 404 || status === 410) {
          await drainResponseBody(bodyStream);
          return { status: 'refresh', httpStatus: status, writtenInSeg: 0 };
        }
        if (status !== 200 && status !== 206) {
          await drainResponseBody(bodyStream);
          return { status: 'http-error', httpStatus: status, writtenInSeg: 0 };
        }

        if (bodyStream) {
          return await consumeEncryptedStream({
            bodyStream,
            chunk,
            fileKey16,
            nonce8,
            fileHandle,
            writeBuf,
            onBytesFlushed: (bytesFlushed) => {
              downloadedBytes += bytesFlushed;
              emitProgress(false);
            },
            shouldAbortForProxy: () => mode === 'proxy',
            shouldStopRun: shouldStop,
            externalSignal,
            resetIdleTimer,
          });
        }

        const body = Buffer.from(await fetchResponse.arrayBuffer());
        if (shouldStop()) {
          return { status: 'stop', writtenInSeg: 0 };
        }
        if (mode === 'proxy') {
          return { status: 'switch-proxy', writtenInSeg: 0 };
        }
        if (body.length !== chunk.size) {
          return { status: 'length-mismatch', writtenInSeg: 0, received: body.length };
        }
        await writeDecryptedChunk(chunk, body);
        return { status: 'done', writtenInSeg: body.length };
      } catch (err) {
        if (shouldStop()) {
          return { status: 'stop', writtenInSeg: 0 };
        }
        if (externalSignal && externalSignal.aborted) {
          throw externalSignal.reason || createAbortError();
        }
        if (err && (err.status === 509 || err.statusCode === 509 || err.code === 'MEGA_BANDWIDTH_EXCEEDED')) {
          return { status: 'hit-509', writtenInSeg: 0 };
        }
        if (mode === 'proxy') {
          return { status: 'switch-proxy', writtenInSeg: 0 };
        }
        return { status: 'error', error: err, writtenInSeg: 0 };
      } finally {
        clearIdleTimer();
        reqLinked.cleanup();
      }
    };

    const downloadChunkDirect = async (chunk, writeBuf) => {
      const maxDirectRetries = 3;
      let currentChunk = chunk;
      let totalWrittenInSeg = 0;

      for (let attempt = 0; attempt < maxDirectRetries; attempt += 1) {
        if (externalSignal && externalSignal.aborted) {
          throw externalSignal.reason || createAbortError();
        }
        if (shouldStop()) {
          return { status: 'stop', writtenInSeg: totalWrittenInSeg };
        }
        if (mode === 'proxy') {
          return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
        }

        const attemptGUrl = gUrl;
        const chunkUrl = `${attemptGUrl}/${currentChunk.start}-${currentChunk.end}`;
        const outcome = await streamSingleDirectAttempt(currentChunk, chunkUrl, writeBuf);

        if (outcome.writtenInSeg > 0) {
          totalWrittenInSeg += outcome.writtenInSeg;
          const nextStart = currentChunk.start + outcome.writtenInSeg;
          currentChunk = {
            index: currentChunk.index,
            start: nextStart,
            end: currentChunk.end,
            size: Math.max(0, currentChunk.end - nextStart + 1),
          };
        }

        if (outcome.status === 'done' || currentChunk.size === 0) {
          return { status: 'done', writtenInSeg: totalWrittenInSeg };
        }
        if (outcome.status === 'stop') {
          return { status: 'stop', writtenInSeg: totalWrittenInSeg };
        }
        if (outcome.status === 'hit-509') {
          return { status: 'hit-509', writtenInSeg: totalWrittenInSeg };
        }
        if (outcome.status === 'switch-proxy') {
          return { status: 'switch-proxy', writtenInSeg: totalWrittenInSeg };
        }
        if (outcome.status === 'refresh') {
          const refreshed = await refreshDownloadUrl(attemptGUrl);
          if (refreshed) {
            continue;
          }
          if (attempt + 1 >= maxDirectRetries) {
            const err = new Error(
              `Direct Mega chunk failed: HTTP ${outcome.httpStatus} (0/${currentChunk.size} bytes)`
            );
            err.status = outcome.httpStatus;
            throw err;
          }
          continue;
        }
        if (outcome.status === 'error') {
          if (attempt + 1 < maxDirectRetries) {
            continue;
          }
          throw outcome.error;
        }
        if (attempt + 1 >= maxDirectRetries) {
          const err = new Error(
            `Direct Mega chunk failed: ${outcome.status} (${outcome.received || 0}/${currentChunk.size} bytes)`
          );
          if (outcome.httpStatus) {
            err.status = outcome.httpStatus;
          }
          throw err;
        }
      }
      return { status: 'stop', writtenInSeg: totalWrittenInSeg };
    };

    const downloadChunkViaSmartProxy = async (chunk) => {
      if (
        stageMode !== 'proxy-only' &&
        !directProbeInFlight &&
        burst509Timestamp > 0 &&
        Date.now() - burst509Timestamp >= recheck509WindowMs
      ) {
        directProbeInFlight = true;
        try {
          const probeUrl = `${gUrl}/${chunk.start}-${chunk.end}`;
          const probe = await fetchDirectChunkBuffered(probeUrl, {
            fetchImpl: customFetchImpl,
            signal: runSignal,
            timeoutMs: directTimeoutMs,
          });
          if ((probe.status === 200 || probe.status === 206) && probe.body.length === chunk.size) {
            mode = 'direct';
            finalStage = 'direct';
            burst509Timestamp = 0;
            directModeLinked.cleanup();
            directModeLinked = createLinkedController(runSignal);
            await writeDecryptedChunk(chunk, probe.body);
            return 'done';
          }
          burst509Timestamp = Date.now();
        } catch {
          burst509Timestamp = Date.now();
        } finally {
          directProbeInFlight = false;
        }
      }

      const chunkExcludeSet = new Set();
      const maxAttempts = Math.max(12, (activeProxyManager.getStats().total || 0) * 3);

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (externalSignal && externalSignal.aborted) {
          throw externalSignal.reason || createAbortError();
        }
        if (shouldStop()) {
          return 'stop';
        }

        let proxy = activeProxyManager.acquireProxy(chunkExcludeSet);
        if (!proxy) {
          await activeProxyManager.ensureLoaded(externalSignal);
          proxy = activeProxyManager.acquireProxy(chunkExcludeSet);
        }
        if (!proxy && chunkExcludeSet.size > 0) {
          proxy = activeProxyManager.acquireProxy(null);
        }
        if (!proxy) {
          const err = new Error('No healthy SmartProxy instances available after 509');
          err.code = 'MEGA_NO_HEALTHY_PROXIES';
          throw err;
        }

        const attemptGUrl = gUrl;
        const chunkUrl = `${attemptGUrl}/${chunk.start}-${chunk.end}`;
        const reqStartMs = Date.now();
        let res;
        try {
          res = await activeProxyManager.fetchChunkViaProxy(chunkUrl, proxy, {
            signal: runSignal,
            timeoutMs: activeProxyManager.connectTimeoutMs,
          });
        } catch (err) {
          if (rdSucceeded) {
            return 'stop';
          }
          if (externalSignal && externalSignal.aborted) {
            throw externalSignal.reason || createAbortError();
          }
          if (err && (err.code === 'ETIMEDOUT' || err.name === 'AbortError')) {
            activeProxyManager.softExclude(proxy.key);
          } else {
            activeProxyManager.blockProxy(proxy.key, (err && err.code) || 'proxy_error');
          }
          chunkExcludeSet.add(proxy.key);
          emitProgress(false);
          continue;
        }

        const megaErr = getHeaderValue(res.headers, 'x-mega-error');
        if (res.status === 509 || String(megaErr || '') === '509') {
          activeProxyManager.blockProxy(proxy.key, 'http_509');
          chunkExcludeSet.add(proxy.key);
          emitProgress(false);
          continue;
        }

        if (res.status === 429) {
          activeProxyManager.softExclude(proxy.key);
          chunkExcludeSet.add(proxy.key);
          emitProgress(false);
          continue;
        }

        if (res.status === 403 || res.status === 404 || res.status === 410) {
          const refreshed = await refreshDownloadUrl(attemptGUrl);
          if (refreshed) {
            continue;
          }
        }

        if ((res.status === 200 || res.status === 206) && res.body.length === chunk.size) {
          if (typeof activeProxyManager.markSuccess === 'function') {
            activeProxyManager.markSuccess(proxy.key, {
              bytes: res.body.length,
              elapsedMs: Math.max(1, Date.now() - reqStartMs),
            });
          }
          await writeDecryptedChunk(chunk, res.body);
          return 'done';
        }

        activeProxyManager.blockProxy(proxy.key, `http_${res.status}`);
        chunkExcludeSet.add(proxy.key);
        emitProgress(false);
      }

      const err = new Error(`SmartProxy exhausted retries for chunk ${chunk.index}`);
      err.code = 'MEGA_PROXY_RETRIES_EXHAUSTED';
      throw err;
    };

    const workerPromises = [];
    let activeWorkers = 0;

    const spawnNeededWorkers = () => {
      const target = mode === 'proxy' ? proxyConcurrency : directConcurrency;
      const availableWork = pendingChunks.length + inFlightCount;
      const desired = Math.min(target, Math.max(1, availableWork));
      while (activeWorkers < desired && !shouldStop()) {
        activeWorkers += 1;
        workerPromises.push(runWorker());
      }
    };

    async function runWorker() {
      let workerWriteBuf = null;
      try {
        while (!shouldStop()) {
          if (externalSignal && externalSignal.aborted) {
            throw externalSignal.reason || createAbortError();
          }
          if (transitionPromise) {
            await transitionPromise;
            if (shouldStop()) {
              return;
            }
          }

          const chunk = pendingChunks.shift();
          if (!chunk) {
            if (inFlightCount === 0 && !transitionPromise) {
              return;
            }
            await new Promise((resolve) => {
              workWaiters.push(resolve);
            });
            continue;
          }

          inFlightCount += 1;
          try {
            if (mode === 'direct') {
              if (!workerWriteBuf) {
                workerWriteBuf = Buffer.allocUnsafe(writeBufferBytes);
              }
              const outcome = await downloadChunkDirect(chunk, workerWriteBuf);
              if (outcome.status === 'hit-509') {
                const remStart = chunk.start + outcome.writtenInSeg;
                if (remStart <= chunk.end) {
                  if (mode === 'proxy') {
                    enqueueRemainingForProxy(remStart, chunk.end);
                  } else {
                    pendingChunks.unshift({
                      index: chunk.index,
                      start: remStart,
                      end: chunk.end,
                      size: chunk.end - remStart + 1,
                    });
                  }
                }
                await handleDirect509();
                if (!rdSucceeded && mode === 'proxy') {
                  resplitPendingChunksForProxy();
                  spawnNeededWorkers();
                }
                continue;
              }
              if (outcome.status === 'switch-proxy') {
                const remStart = chunk.start + outcome.writtenInSeg;
                enqueueRemainingForProxy(remStart, chunk.end);
                spawnNeededWorkers();
                continue;
              }
            } else {
              await downloadChunkViaSmartProxy(chunk);
            }
          } catch (err) {
            if (rdSucceeded) {
              return;
            }
            if (!fatalError) {
              fatalError = err;
              linked.controller.abort(err);
              notifyWork();
            }
            throw err;
          } finally {
            inFlightCount -= 1;
            notifyWork();
          }
        }
      } finally {
        activeWorkers -= 1;
      }
    }

    spawnNeededWorkers();
    while (workerPromises.length > 0) {
      const batch = workerPromises.splice(0, workerPromises.length);
      await Promise.allSettled(batch);
    }

    if (externalSignal && externalSignal.aborted) {
      throw externalSignal.reason || createAbortError();
    }

    if (rdSucceeded) {
      await fileHandle.close();
      fileHandle = null;
      await unlinkIfExists(partPath);
      const rdStat = await fs.promises.stat(rdPartPath);
      if (rdStat.size !== totalBytes) {
        throw new Error(`Real-Debrid output size mismatch: ${rdStat.size} !== ${totalBytes}`);
      }
      await fs.promises.rename(rdPartPath, destPath);
      completed = true;
      return {
        filePath: destPath,
        fileSize: totalBytes,
        stage: 'real-debrid',
        stagesUsed,
      };
    }

    if (fatalError) {
      throw fatalError;
    }

    if (pendingChunks.length !== 0 || downloadedBytes !== totalBytes) {
      throw new Error(`Incomplete Mega download: ${downloadedBytes}/${totalBytes} bytes`);
    }

    emitProgress(true);

    await fileHandle.close();
    fileHandle = null;

    const partStat = await fs.promises.stat(partPath);
    if (partStat.size !== totalBytes) {
      throw new Error(`Part file size mismatch: ${partStat.size} !== ${totalBytes}`);
    }

    await fs.promises.rename(partPath, destPath);
    completed = true;

    return {
      filePath: destPath,
      fileSize: totalBytes,
      stage: finalStage,
      stagesUsed,
    };
  } finally {
    runSignal.removeEventListener('abort', onRunAbort);
    directModeLinked.cleanup();
    linked.cleanup();
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    if (!completed) {
      await unlinkIfExists(partPath);
      await unlinkIfExists(rdPartPath);
    }
    if (ownsProxyManager && activeProxyManager) {
      await activeProxyManager.close().catch(() => {});
    }
  }
}

module.exports = {
  DEFAULT_REAL_DEBRID_API_BASE,
  DEFAULT_DIRECT_CHUNK_SIZE_BYTES,
  DEFAULT_DIRECT_CONCURRENCY,
  DEFAULT_PROXY_CHUNK_SIZE_BYTES,
  DEFAULT_PROXY_CONCURRENCY,
  computeDirectChunkSize,
  ivForOffset,
  closeDirectAgent,
  decryptMegaChunk,
  unrestrictMegaViaRealDebrid,
  downloadMegaFileToPath,
};
