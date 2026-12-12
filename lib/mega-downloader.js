'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { decodeMegaKey, requestMegaDownloadUrl } = require('./mega-metadata');
const { MegaSmartProxyManager } = require('./mega-smart-proxy');

const DEFAULT_REAL_DEBRID_API_BASE = 'https://api.real-debrid.com/rest/1.0';
const DEFAULT_CHUNK_SIZE_BYTES = 2 * 1024 * 1024;
const DEFAULT_DIRECT_CONCURRENCY = 4;
const DEFAULT_PROXY_CONCURRENCY = 10;
const DEFAULT_RECHECK_509_WINDOW_MS = 3600000;
const DEFAULT_DIRECT_TIMEOUT_MS = 30000;

function createAbortError(message = 'Download aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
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

function decryptMegaChunk(cipherBuf, fileKey16, nonce8, byteOffset = 0) {
  const key16 = normalizeKey16(fileKey16);
  const nonce = normalizeNonce8(nonce8);
  const input = Buffer.isBuffer(cipherBuf) ? cipherBuf : Buffer.from(cipherBuf);
  if (input.length === 0) {
    return Buffer.alloc(0);
  }
  const offsetBig = typeof byteOffset === 'bigint'
    ? byteOffset
    : BigInt(Math.max(0, Math.floor(Number(byteOffset) || 0)));
  const blockIndex = offsetBig / 16n;
  const intraBlockOffset = Number(offsetBig % 16n);

  const iv = Buffer.alloc(16);
  nonce.copy(iv, 0, 0, 8);
  iv.writeBigUInt64BE(blockIndex, 8);

  const decipher = crypto.createDecipheriv('aes-128-ctr', key16, iv);
  if (intraBlockOffset > 0) {
    decipher.update(Buffer.alloc(intraBlockOffset));
  }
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

async function fetchDirectChunk(chunkUrl, fetchFn, signal, timeoutMs = DEFAULT_DIRECT_TIMEOUT_MS) {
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
    const response = await fetchFn(chunkUrl, {
      method: 'GET',
      signal: controller.signal,
    });
    const body = Buffer.from(await response.arrayBuffer());
    const megaErrHeader = response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('x-mega-error')
      : null;
    const status = megaErrHeader === '509' ? 509 : response.status;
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

    fileHandle = await fs.promises.open(rdPartPath, 'w');

    if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      for await (const rawChunk of response.body) {
        if (options.signal && options.signal.aborted) {
          throw createAbortError();
        }
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (buf.length > 0) {
          await fileHandle.write(buf, 0, buf.length, downloadedBytes);
          downloadedBytes += buf.length;
          if (typeof options.onProgress === 'function') {
            const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
            options.onProgress({
              stage: 'real-debrid',
              downloadedBytes,
              totalBytes: expectedTotal || downloadedBytes,
              speedBps: Math.round(downloadedBytes / elapsedSec),
              activeProxies: 0,
              blockedProxies: 0,
            });
          }
        }
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > 0) {
        await fileHandle.write(buf, 0, buf.length, 0);
        downloadedBytes = buf.length;
      }
      if (typeof options.onProgress === 'function') {
        const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
        options.onProgress({
          stage: 'real-debrid',
          downloadedBytes,
          totalBytes: expectedTotal || downloadedBytes,
          speedBps: Math.round(downloadedBytes / elapsedSec),
          activeProxies: 0,
          blockedProxies: 0,
        });
      }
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

function buildChunkPlan(totalBytes, chunkSizeBytes) {
  const safeChunkSize = Math.max(16, Math.floor(chunkSizeBytes / 16) * 16);
  const chunks = [];
  let offset = 0;
  let index = 0;
  while (offset < totalBytes) {
    const end = Math.min(totalBytes - 1, offset + safeChunkSize - 1);
    chunks.push({
      index,
      start: offset,
      end,
      size: end - offset + 1,
    });
    offset = end + 1;
    index += 1;
  }
  return chunks;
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

  const fetchFn = options.fetchImpl || globalThis.fetch;
  const requestDownloadUrlFn = options.requestDownloadUrlImpl || requestMegaDownloadUrl;
  const realDebridApiKey = typeof options.realDebridApiKey === 'string' ? options.realDebridApiKey.trim() : '';
  const stageMode = options.stageMode || 'auto';
  const chunkSizeBytes = Number.isFinite(options.chunkSizeBytes) && options.chunkSizeBytes > 0
    ? options.chunkSizeBytes
    : DEFAULT_CHUNK_SIZE_BYTES;
  const directConcurrency = Math.max(1, Number(options.directConcurrency) || DEFAULT_DIRECT_CONCURRENCY);
  const proxyConcurrency = Math.max(1, Number(options.proxyConcurrency) || DEFAULT_PROXY_CONCURRENCY);
  const recheck509WindowMs = Number.isFinite(options.recheck509WindowMs)
    ? options.recheck509WindowMs
    : DEFAULT_RECHECK_509_WINDOW_MS;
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
    fileHandle = await fs.promises.open(partPath, 'w');

    const pendingChunks = buildChunkPlan(totalBytes, chunkSizeBytes);
    const totalChunks = pendingChunks.length;
    let completedChunks = 0;
    let downloadedBytes = 0;
    const startMs = Date.now();

    let mode = stageMode === 'proxy-only' ? 'proxy' : 'direct';
    let burst509Timestamp = mode === 'proxy' ? Date.now() : 0;
    let directProbeInFlight = false;
    let transitionPromise = null;
    let fatalError = null;
    let finalStage = mode === 'proxy' ? 'smart-proxy' : 'direct';

    if (mode === 'proxy') {
      recordStage('smart-proxy');
      await ensureProxyManagerLoaded();
    } else {
      recordStage('direct');
    }

    const emitProgress = () => {
      if (!onProgress) {
        return;
      }
      const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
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

    const handleDirect509 = async () => {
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
            return 'real-debrid';
          }
        }

        await ensureProxyManagerLoaded();
        mode = 'proxy';
        finalStage = 'smart-proxy';
        recordStage('smart-proxy');
        emitProgress();
        return 'smart-proxy';
      })();

      try {
        return await transitionPromise;
      } finally {
        transitionPromise = null;
      }
    };

    const writeDecryptedChunk = async (chunk, cipherBuf) => {
      const plainBuf = decryptMegaChunk(cipherBuf, fileKey16, nonce8, chunk.start);
      await fileHandle.write(plainBuf, 0, plainBuf.length, chunk.start);
      downloadedBytes += plainBuf.length;
      completedChunks += 1;
      emitProgress();
    };

    const downloadChunkDirect = async (chunk) => {
      const maxDirectRetries = 3;
      for (let attempt = 0; attempt < maxDirectRetries; attempt += 1) {
        if (externalSignal && externalSignal.aborted) {
          throw externalSignal.reason || createAbortError();
        }
        if (rdSucceeded || fatalError) {
          return 'stop';
        }
        if (mode === 'proxy') {
          return 'switch-proxy';
        }
        const attemptGUrl = gUrl;
        const chunkUrl = `${attemptGUrl}/${chunk.start}-${chunk.end}`;
        let res;
        try {
          res = await fetchDirectChunk(chunkUrl, fetchFn, runSignal);
        } catch (err) {
          if (rdSucceeded) {
            return 'stop';
          }
          if (externalSignal && externalSignal.aborted) {
            throw externalSignal.reason || createAbortError();
          }
          if (attempt + 1 < maxDirectRetries) {
            continue;
          }
          throw err;
        }

        if (res.status === 509) {
          return 'hit-509';
        }
        if (res.status === 403 || res.status === 404 || res.status === 410) {
          const refreshed = await refreshDownloadUrl(attemptGUrl);
          if (refreshed) {
            continue;
          }
        }
        if ((res.status === 200 || res.status === 206) && res.body.length === chunk.size) {
          await writeDecryptedChunk(chunk, res.body);
          return 'done';
        }
        if (attempt + 1 >= maxDirectRetries) {
          const err = new Error(`Direct Mega chunk failed: HTTP ${res.status} (${res.body.length}/${chunk.size} bytes)`);
          err.status = res.status;
          throw err;
        }
      }
      return 'stop';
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
          const probe = await fetchDirectChunk(probeUrl, fetchFn, runSignal);
          if ((probe.status === 200 || probe.status === 206) && probe.body.length === chunk.size) {
            mode = 'direct';
            finalStage = 'direct';
            burst509Timestamp = 0;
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
        if (rdSucceeded || fatalError) {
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
          emitProgress();
          continue;
        }

        if (res.status === 509 || (res.headers && res.headers['x-mega-error'] === '509')) {
          activeProxyManager.blockProxy(proxy.key, 'http_509');
          chunkExcludeSet.add(proxy.key);
          emitProgress();
          continue;
        }

        if (res.status === 429) {
          activeProxyManager.softExclude(proxy.key);
          chunkExcludeSet.add(proxy.key);
          emitProgress();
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
            activeProxyManager.markSuccess(proxy.key);
          }
          await writeDecryptedChunk(chunk, res.body);
          return 'done';
        }

        activeProxyManager.blockProxy(proxy.key, `http_${res.status}`);
        chunkExcludeSet.add(proxy.key);
        emitProgress();
      }

      const err = new Error(`SmartProxy exhausted retries for chunk ${chunk.index}`);
      err.code = 'MEGA_PROXY_RETRIES_EXHAUSTED';
      throw err;
    };

    const workerPromises = [];
    let spawnedWorkers = 0;

    const shouldStop = () => Boolean(fatalError) || rdSucceeded;

    const spawnNeededWorkers = () => {
      const target = mode === 'proxy' ? proxyConcurrency : directConcurrency;
      const desired = Math.min(target, totalChunks);
      while (spawnedWorkers < desired && !shouldStop()) {
        spawnedWorkers += 1;
        workerPromises.push(runWorker());
      }
    };

    async function runWorker() {
      while (!shouldStop()) {
        if (externalSignal && externalSignal.aborted) {
          throw externalSignal.reason || createAbortError();
        }
        if (transitionPromise) {
          await transitionPromise;
          if (rdSucceeded || fatalError) {
            return;
          }
        }
        const chunk = pendingChunks.shift();
        if (!chunk) {
          return;
        }

        try {
          if (mode === 'direct') {
            const outcome = await downloadChunkDirect(chunk);
            if (outcome === 'hit-509') {
              pendingChunks.unshift(chunk);
              await handleDirect509();
              if (!rdSucceeded && mode === 'proxy') {
                spawnNeededWorkers();
              }
              continue;
            }
            if (outcome === 'switch-proxy') {
              pendingChunks.unshift(chunk);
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
          }
          throw err;
        }
      }
    }

    spawnNeededWorkers();
    while (true) {
      const batch = workerPromises.splice(0, workerPromises.length);
      if (batch.length === 0) {
        break;
      }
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

    if (completedChunks !== totalChunks || downloadedBytes !== totalBytes) {
      throw new Error(`Incomplete Mega download: ${downloadedBytes}/${totalBytes} bytes`);
    }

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
  decryptMegaChunk,
  unrestrictMegaViaRealDebrid,
  downloadMegaFileToPath,
};
