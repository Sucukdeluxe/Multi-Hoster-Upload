'use strict';

const { setMaxListeners } = require('node:events');
const net = require('node:net');
const tls = require('node:tls');
const { ProxyAgent, fetch: undiciFetch } = require('undici');

const DEFAULT_PROXY_LIST_URLS = [
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=7000&country=all&ssl=all&anonymity=all',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=7000&country=all',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
];

function safeSetUnlimitedListeners(signal) {
  if (!signal || typeof setMaxListeners !== 'function') {
    return;
  }
  try {
    setMaxListeners(0, signal);
  } catch {}
}

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function createTimeoutController(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || createAbortError());
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || createAbortError());
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Proxy request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      controller.abort(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function parseProxyLine(rawLine, defaultProtocol = 'http') {
  if (typeof rawLine !== 'string') {
    return null;
  }
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }

  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    candidate = `${defaultProtocol}://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  const rawScheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  const protocol = rawScheme === 'socks5h' || rawScheme === 'socks' ? 'socks5' : rawScheme;
  if (protocol !== 'http' && protocol !== 'https' && protocol !== 'socks5') {
    return null;
  }

  const host = parsed.hostname;
  const port = Number(parsed.port || (protocol === 'https' ? 443 : protocol === 'socks5' ? 1080 : 80));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  const username = parsed.username ? decodeURIComponent(parsed.username) : '';
  const password = parsed.password ? decodeURIComponent(parsed.password) : '';
  const authPart = username
    ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
    : '';
  const hostFormatted = host.includes(':') ? `[${host}]` : host;
  const url = `${protocol}://${authPart}${hostFormatted}:${port}`;
  const redactedUrl = `${protocol}://${hostFormatted}:${port}`;
  const key = username ? `${protocol}://${username}@${hostFormatted}:${port}` : redactedUrl;

  return {
    key,
    protocol,
    host,
    port,
    username,
    password,
    url,
    redactedUrl,
  };
}

function parseProxyConfig(rawProxyConfig) {
  const inlineProxies = [];
  const listUrls = [];
  const seenProxyKeys = new Set();
  const seenListUrls = new Set();

  const lines = Array.isArray(rawProxyConfig)
    ? rawProxyConfig.flatMap((item) => String(item || '').split(/[\r\n]+/))
    : typeof rawProxyConfig === 'string'
      ? rawProxyConfig.split(/[\r\n]+/)
      : [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (/^#https?:\/\//i.test(trimmed)) {
      const listUrl = trimmed.slice(1).trim();
      if (!seenListUrls.has(listUrl)) {
        seenListUrls.add(listUrl);
        listUrls.push(listUrl);
      }
      continue;
    }
    if (trimmed.startsWith('#')) {
      continue;
    }
    const entry = parseProxyLine(trimmed);
    if (entry && !seenProxyKeys.has(entry.key)) {
      seenProxyKeys.add(entry.key);
      inlineProxies.push(entry);
    }
  }

  return { inlineProxies, listUrls };
}

function inferDefaultProtocolForListUrl(listUrl) {
  if (/socks5/i.test(listUrl)) {
    return 'socks5';
  }
  return 'http';
}

function decodeChunkedBody(rawBuf) {
  const parts = [];
  let offset = 0;
  while (offset < rawBuf.length) {
    const lineEnd = rawBuf.indexOf('\r\n', offset);
    if (lineEnd === -1) {
      break;
    }
    const sizeText = rawBuf.subarray(offset, lineEnd).toString('ascii').split(';')[0].trim();
    const chunkLen = parseInt(sizeText, 16);
    if (!Number.isFinite(chunkLen) || chunkLen < 0) {
      throw new Error('Malformed chunked HTTP response');
    }
    offset = lineEnd + 2;
    if (chunkLen === 0) {
      break;
    }
    if (offset + chunkLen > rawBuf.length) {
      parts.push(rawBuf.subarray(offset));
      break;
    }
    parts.push(rawBuf.subarray(offset, offset + chunkLen));
    offset += chunkLen + 2;
  }
  return Buffer.concat(parts);
}

function encodeSocks5Address(host) {
  if (net.isIPv4(host)) {
    const octets = host.split('.').map((n) => Number(n));
    return Buffer.from([0x01, ...octets]);
  }
  const hostBytes = Buffer.from(host, 'utf8');
  if (hostBytes.length > 255) {
    throw new Error('SOCKS5 hostname too long');
  }
  return Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
}

function createSocketByteReader(socket, signal) {
  let buffered = Buffer.alloc(0);
  let ended = false;
  let streamError = null;
  const waiters = [];

  const notifyWaiters = () => {
    while (waiters.length > 0) {
      const waiter = waiters[0];
      if (streamError) {
        waiters.shift();
        waiter.reject(streamError);
        continue;
      }
      if (waiter.type === 'exact') {
        if (buffered.length >= waiter.count) {
          waiters.shift();
          const out = buffered.subarray(0, waiter.count);
          buffered = buffered.subarray(waiter.count);
          waiter.resolve(out);
          continue;
        }
        if (ended) {
          waiters.shift();
          waiter.reject(new Error('Unexpected EOF on SOCKS5 socket'));
          continue;
        }
        break;
      }
      if (waiter.type === 'any') {
        if (buffered.length > 0) {
          waiters.shift();
          const out = buffered;
          buffered = Buffer.alloc(0);
          waiter.resolve(out);
          continue;
        }
        if (ended) {
          waiters.shift();
          waiter.resolve(null);
          continue;
        }
        break;
      }
    }
  };

  const onData = (chunk) => {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
    notifyWaiters();
  };
  const onEnd = () => {
    ended = true;
    notifyWaiters();
  };
  const onError = (err) => {
    streamError = err;
    notifyWaiters();
  };
  const onClose = () => {
    ended = true;
    notifyWaiters();
  };
  const onAbort = () => {
    streamError = signal.reason || createAbortError();
    socket.destroy(streamError);
    notifyWaiters();
  };

  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('error', onError);
  socket.on('close', onClose);
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  return {
    readExact(count) {
      if (streamError) {
        return Promise.reject(streamError);
      }
      if (buffered.length >= count) {
        const out = buffered.subarray(0, count);
        buffered = buffered.subarray(count);
        return Promise.resolve(out);
      }
      if (ended) {
        return Promise.reject(new Error('Unexpected EOF on SOCKS5 socket'));
      }
      return new Promise((resolve, reject) => {
        waiters.push({ type: 'exact', count, resolve, reject });
      });
    },
    readNext() {
      if (streamError) {
        return Promise.reject(streamError);
      }
      if (buffered.length > 0) {
        const out = buffered;
        buffered = Buffer.alloc(0);
        return Promise.resolve(out);
      }
      if (ended) {
        return Promise.resolve(null);
      }
      return new Promise((resolve, reject) => {
        waiters.push({ type: 'any', resolve, reject });
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      return buffered;
    },
  };
}

function writeAll(socket, data) {
  return new Promise((resolve, reject) => {
    socket.write(data, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

async function readHttpResponseFromStream(stream, initialBytes, signal) {
  const reader = createSocketByteReader(stream, signal);
  const chunks = [];
  if (initialBytes && initialBytes.length) {
    chunks.push(initialBytes);
  }
  let headerEndIdx = -1;
  let status = 0;
  let headers = {};
  let contentLength = null;
  let isChunked = false;
  let headerBuf = null;
  let bodyChunks = [];
  let bodyBytesReceived = 0;

  while (true) {
    if (headerEndIdx === -1) {
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      const marker = combined.indexOf('\r\n\r\n');
      if (marker !== -1) {
        headerEndIdx = marker;
        headerBuf = combined.subarray(0, marker);
        const remainder = combined.subarray(marker + 4);
        const headerLines = headerBuf.toString('latin1').split('\r\n');
        const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/i.exec(headerLines[0] || '');
        if (!statusMatch) {
          throw new Error('Malformed HTTP status line over SOCKS5');
        }
        status = Number(statusMatch[1]);
        headers = {};
        for (let i = 1; i < headerLines.length; i += 1) {
          const idx = headerLines[i].indexOf(':');
          if (idx === -1) {
            continue;
          }
          const name = headerLines[i].slice(0, idx).trim().toLowerCase();
          const val = headerLines[i].slice(idx + 1).trim();
          headers[name] = val;
        }
        if (headers['content-length'] !== undefined) {
          const parsedLen = Number(headers['content-length']);
          if (Number.isFinite(parsedLen) && parsedLen >= 0) {
            contentLength = parsedLen;
          }
        }
        isChunked = typeof headers['transfer-encoding'] === 'string' &&
          headers['transfer-encoding'].toLowerCase().includes('chunked');
        if (remainder.length) {
          bodyChunks.push(remainder);
          bodyBytesReceived += remainder.length;
        }
        if (contentLength !== null && bodyBytesReceived >= contentLength) {
          break;
        }
      }
    }

    const next = await reader.readNext();
    if (next === null) {
      break;
    }
    if (headerEndIdx === -1) {
      chunks.push(next);
    } else {
      bodyChunks.push(next);
      bodyBytesReceived += next.length;
      if (contentLength !== null && bodyBytesReceived >= contentLength) {
        break;
      }
    }
  }

  reader.detach();

  if (headerEndIdx === -1) {
    throw new Error('Incomplete HTTP headers over SOCKS5');
  }

  let body = Buffer.concat(bodyChunks);
  if (isChunked) {
    body = decodeChunkedBody(body);
  } else if (contentLength !== null && body.length > contentLength) {
    body = body.subarray(0, contentLength);
  }

  return { status, headers, body };
}

async function fetchViaSocks5(targetUrl, proxyEntry, options = {}) {
  const parsedTarget = new URL(targetUrl);
  const isHttps = parsedTarget.protocol === 'https:';
  const targetHost = parsedTarget.hostname;
  const targetPort = Number(parsedTarget.port || (isHttps ? 443 : 80));
  const timeoutMs = options.timeoutMs || 7000;
  const timeoutCtl = createTimeoutController(timeoutMs, options.signal);

  let rawSocket = null;
  let activeStream = null;

  try {
    const noopSocketError = () => {};
    rawSocket = await new Promise((resolve, reject) => {
      if (timeoutCtl.signal.aborted) {
        reject(timeoutCtl.signal.reason || createAbortError());
        return;
      }
      const sock = net.connect({ host: proxyEntry.host, port: proxyEntry.port });
      sock.on('error', noopSocketError);
      const onConnect = () => {
        cleanupListeners();
        resolve(sock);
      };
      const onError = (err) => {
        cleanupListeners();
        sock.destroy();
        reject(err);
      };
      const onAbort = () => {
        cleanupListeners();
        const err = timeoutCtl.signal.reason || createAbortError();
        sock.destroy();
        reject(err);
      };
      const cleanupListeners = () => {
        sock.off('connect', onConnect);
        sock.off('error', onError);
        timeoutCtl.signal.removeEventListener('abort', onAbort);
      };
      sock.once('connect', onConnect);
      sock.once('error', onError);
      timeoutCtl.signal.addEventListener('abort', onAbort, { once: true });
    });

    const reader = createSocketByteReader(rawSocket, timeoutCtl.signal);
    const hasAuth = Boolean(proxyEntry.username);
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    await writeAll(rawSocket, greeting);

    const methodReply = await reader.readExact(2);
    if (methodReply[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 version reply: ${methodReply[0]}`);
    }
    if (methodReply[1] === 0x02) {
      if (!hasAuth) {
        throw new Error('SOCKS5 proxy requested authentication');
      }
      const userBuf = Buffer.from(proxyEntry.username, 'utf8');
      const passBuf = Buffer.from(proxyEntry.password || '', 'utf8');
      const authPacket = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      await writeAll(rawSocket, authPacket);
      const authReply = await reader.readExact(2);
      if (authReply[1] !== 0x00) {
        throw new Error('SOCKS5 authentication failed');
      }
    } else if (methodReply[1] !== 0x00) {
      throw new Error(`SOCKS5 no acceptable auth method: ${methodReply[1]}`);
    }

    const addrBuf = encodeSocks5Address(targetHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const connectReq = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]);
    await writeAll(rawSocket, connectReq);

    const connectHeader = await reader.readExact(4);
    if (connectHeader[0] !== 0x05 || connectHeader[1] !== 0x00) {
      throw new Error(`SOCKS5 connect failed with code ${connectHeader[1]}`);
    }
    const atyp = connectHeader[3];
    if (atyp === 0x01) {
      await reader.readExact(6);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0] + 2);
    } else if (atyp === 0x04) {
      await reader.readExact(18);
    } else {
      throw new Error(`Unsupported SOCKS5 ATYP: ${atyp}`);
    }

    const leftover = reader.detach();

    if (isHttps) {
      activeStream = await new Promise((resolve, reject) => {
        if (timeoutCtl.signal.aborted) {
          reject(timeoutCtl.signal.reason || createAbortError());
          return;
        }
        const tlsOpts = {
          socket: rawSocket,
          servername: net.isIP(targetHost) ? undefined : targetHost,
          ...(options.requestTls || {}),
        };
        const tlsSock = tls.connect(tlsOpts);
        tlsSock.on('error', noopSocketError);
        const onSecureConnect = () => {
          cleanupTls();
          resolve(tlsSock);
        };
        const onError = (err) => {
          cleanupTls();
          tlsSock.destroy();
          reject(err);
        };
        const onAbort = () => {
          cleanupTls();
          const err = timeoutCtl.signal.reason || createAbortError();
          tlsSock.destroy();
          reject(err);
        };
        const cleanupTls = () => {
          tlsSock.off('secureConnect', onSecureConnect);
          tlsSock.off('error', onError);
          timeoutCtl.signal.removeEventListener('abort', onAbort);
        };
        tlsSock.once('secureConnect', onSecureConnect);
        tlsSock.once('error', onError);
        timeoutCtl.signal.addEventListener('abort', onAbort, { once: true });
      });
    } else {
      activeStream = rawSocket;
    }

    const requestPath = `${parsedTarget.pathname || '/'}${parsedTarget.search || ''}`;
    const hostHeader = parsedTarget.port ? `${targetHost}:${parsedTarget.port}` : targetHost;
    const httpReq =
      `GET ${requestPath} HTTP/1.1\r\n` +
      `Host: ${hostHeader}\r\n` +
      'User-Agent: Multi-Hoster-Upload\r\n' +
      'Accept: */*\r\n' +
      'Connection: close\r\n\r\n';
    await writeAll(activeStream, httpReq);

    return await readHttpResponseFromStream(activeStream, isHttps ? null : leftover, timeoutCtl.signal);
  } finally {
    timeoutCtl.cleanup();
    if (activeStream && !activeStream.destroyed) {
      activeStream.destroy();
    }
    if (rawSocket && rawSocket !== activeStream && !rawSocket.destroyed) {
      rawSocket.destroy();
    }
  }
}

async function fetchViaHttpProxy(targetUrl, proxyEntry, options = {}) {
  const timeoutMs = options.timeoutMs || 7000;
  const timeoutCtl = createTimeoutController(timeoutMs, options.signal);
  const agentCache = options.agentCache;
  const cacheKey = proxyEntry.key || proxyEntry.url;
  const maxAgentCacheSize = 128;
  let agent = agentCache ? agentCache.get(cacheKey) : null;
  let ownsAgent = false;

  if (!agent) {
    const agentOpts = {
      uri: proxyEntry.url,
      connect: { timeout: timeoutMs },
      keepAliveTimeout: 5000,
      keepAliveMaxTimeout: 10000,
    };
    if (options.requestTls) {
      agentOpts.requestTls = options.requestTls;
    }
    agent = new ProxyAgent(agentOpts);
    if (agentCache) {
      if (agentCache.size >= maxAgentCacheSize) {
        const oldestKey = agentCache.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = agentCache.get(oldestKey);
          agentCache.delete(oldestKey);
          if (evicted && typeof evicted.close === 'function') {
            evicted.close().catch(() => {});
          }
        }
      }
      agentCache.set(cacheKey, agent);
    } else {
      ownsAgent = true;
    }
  }

  try {
    const response = await undiciFetch(targetUrl, {
      method: 'GET',
      dispatcher: agent,
      signal: timeoutCtl.signal,
    });
    const body = Buffer.from(await response.arrayBuffer());
    const headers = {};
    response.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    return { status: response.status, headers, body };
  } finally {
    timeoutCtl.cleanup();
    if (ownsAgent) {
      await agent.close().catch(() => {});
    }
  }
}

async function fetchChunkViaProxy(url, proxyEntry, options = {}) {
  const entry = typeof proxyEntry === 'string' ? parseProxyLine(proxyEntry) : proxyEntry;
  if (!entry || !entry.host || !entry.port) {
    throw new Error('Invalid proxy entry');
  }
  if (entry.protocol === 'socks5') {
    return fetchViaSocks5(url, entry, options);
  }
  return fetchViaHttpProxy(url, entry, options);
}

class MegaSmartProxyManager {
  constructor(options = {}) {
    this.blockDurationMs = Number.isFinite(options.blockDurationMs) ? options.blockDurationMs : 300000;
    this.refreshIntervalMs = Number.isFinite(options.refreshIntervalMs) ? options.refreshIntervalMs : 60000;
    this.softCooldownMs = Number.isFinite(options.softCooldownMs) ? options.softCooldownMs : 15000;
    this.connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) ? options.connectTimeoutMs : 7000;
    this.maxInFlightPerProxy = Number.isFinite(options.maxInFlightPerProxy) && options.maxInFlightPerProxy >= 1
      ? Math.floor(options.maxInFlightPerProxy)
      : 2;
    this.prewarmCooldownMs = Number.isFinite(options.prewarmCooldownMs) && options.prewarmCooldownMs >= 0
      ? options.prewarmCooldownMs
      : 60000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.requestTls = options.requestTls || null;

    const { inlineProxies, listUrls } = parseProxyConfig(options.rawProxyConfig || '');
    const useDefaults = options.useDefaultProxyLists !== undefined
      ? Boolean(options.useDefaultProxyLists)
      : (inlineProxies.length === 0 && listUrls.length === 0);

    this.listUrls = [...listUrls];
    if (useDefaults) {
      for (const defaultUrl of DEFAULT_PROXY_LIST_URLS) {
        if (!this.listUrls.includes(defaultUrl)) {
          this.listUrls.push(defaultUrl);
        }
      }
    }

    this.proxies = new Map();
    for (const proxy of inlineProxies) {
      this.proxies.set(proxy.key, proxy);
    }

    this.blockedUntil = new Map();
    this.softExcludedUntil = new Map();
    this.cursor = 0;
    this.healthyPool = new Set();
    this.proxyEmaBps = new Map();
    this.inFlightCounts = new Map();
    this.lastRefreshAt = 0;
    this.lastPrewarmAt = 0;
    this.loadingPromise = null;
    this.prewarmPromise = null;
    this._activePrewarmControllers = new Set();
    this.agentCache = new Map();
  }

  purgeExpired(now = Date.now()) {
    for (const [key, entry] of this.blockedUntil.entries()) {
      if (entry.until <= now) {
        this.blockedUntil.delete(key);
      }
    }
    for (const [key, until] of this.softExcludedUntil.entries()) {
      if (until <= now) {
        this.softExcludedUntil.delete(key);
      }
    }
  }

  async ensureLoaded(signal) {
    if (signal && signal.aborted) {
      throw createAbortError();
    }
    if (!this.listUrls.length) {
      return this.getStats();
    }
    const now = Date.now();
    if (this.lastRefreshAt > 0 && now - this.lastRefreshAt < this.refreshIntervalMs && this.proxies.size > 0) {
      return this.getStats();
    }
    if (this.loadingPromise) {
      return this.loadingPromise;
    }

    this.loadingPromise = (async () => {
      const fetchFn = this.fetchImpl;
      if (typeof fetchFn !== 'function') {
        return this.getStats();
      }
      const results = await Promise.allSettled(
        this.listUrls.map(async (listUrl) => {
          const timeoutCtl = createTimeoutController(this.connectTimeoutMs, signal);
          try {
            const response = await fetchFn(listUrl, {
              method: 'GET',
              signal: timeoutCtl.signal,
            });
            if (!response.ok) {
              return [];
            }
            const text = await response.text();
            const defaultProto = inferDefaultProtocolForListUrl(listUrl);
            const parsed = [];
            for (const line of text.split(/[\r\n]+/)) {
              const entry = parseProxyLine(line, defaultProto);
              if (entry) {
                parsed.push(entry);
              }
            }
            return parsed;
          } finally {
            timeoutCtl.cleanup();
          }
        })
      );

      for (const result of results) {
        if (result.status !== 'fulfilled') {
          continue;
        }
        for (const entry of result.value) {
          if (!this.proxies.has(entry.key)) {
            this.proxies.set(entry.key, entry);
          }
        }
      }
      this.lastRefreshAt = Date.now();
      return this.getStats();
    })();

    try {
      return await this.loadingPromise;
    } finally {
      this.loadingPromise = null;
    }
  }

  getInFlightCount(proxyKey) {
    return this.inFlightCounts.get(proxyKey) || 0;
  }

  releaseProxy(proxyKey) {
    if (!proxyKey) {
      return;
    }
    const current = this.inFlightCounts.get(proxyKey) || 0;
    if (current <= 1) {
      this.inFlightCounts.delete(proxyKey);
    } else {
      this.inFlightCounts.set(proxyKey, current - 1);
    }
  }

  getActiveHealthyCount() {
    let count = 0;
    for (const key of this.healthyPool) {
      if (this.proxies.has(key) && !this.blockedUntil.has(key) && !this.softExcludedUntil.has(key)) {
        count += 1;
      }
    }
    return count;
  }

  acquireProxy(excludeSet) {
    const now = Date.now();
    this.purgeExpired(now);

    const isEligible = (key) => {
      if (this.blockedUntil.has(key) || this.softExcludedUntil.has(key)) {
        return false;
      }
      if (excludeSet && excludeSet.has(key)) {
        return false;
      }
      return true;
    };

    const claim = (candidate) => {
      const current = this.inFlightCounts.get(candidate.key) || 0;
      this.inFlightCounts.set(candidate.key, current + 1);
      return candidate;
    };

    const eligibleHealthy = [];
    if (this.healthyPool.size > 0) {
      for (const key of this.healthyPool) {
        const candidate = this.proxies.get(key);
        if (!candidate) {
          this.healthyPool.delete(key);
          continue;
        }
        if (!isEligible(key)) {
          continue;
        }
        eligibleHealthy.push(candidate);
      }

      if (eligibleHealthy.length > 0) {
        eligibleHealthy.sort((a, b) => {
          const emaDiff = (this.proxyEmaBps.get(b.key) || 0) - (this.proxyEmaBps.get(a.key) || 0);
          if (emaDiff !== 0) {
            return emaDiff;
          }
          return (this.inFlightCounts.get(a.key) || 0) - (this.inFlightCounts.get(b.key) || 0);
        });

        for (const candidate of eligibleHealthy) {
          if ((this.inFlightCounts.get(candidate.key) || 0) < this.maxInFlightPerProxy) {
            return claim(candidate);
          }
        }
      }
    }

    const list = Array.from(this.proxies.values());
    const count = list.length;
    if (count === 0) {
      return null;
    }

    for (let offset = 0; offset < count; offset += 1) {
      const idx = (this.cursor + offset) % count;
      const candidate = list[idx];
      if (this.healthyPool.has(candidate.key)) {
        continue;
      }
      if (!isEligible(candidate.key)) {
        continue;
      }
      if ((this.inFlightCounts.get(candidate.key) || 0) >= this.maxInFlightPerProxy) {
        continue;
      }
      this.cursor = (idx + 1) % count;
      return claim(candidate);
    }

    if (eligibleHealthy.length > 0) {
      eligibleHealthy.sort((a, b) => {
        const loadDiff = (this.inFlightCounts.get(a.key) || 0) - (this.inFlightCounts.get(b.key) || 0);
        if (loadDiff !== 0) {
          return loadDiff;
        }
        return (this.proxyEmaBps.get(b.key) || 0) - (this.proxyEmaBps.get(a.key) || 0);
      });
      return claim(eligibleHealthy[0]);
    }

    for (let offset = 0; offset < count; offset += 1) {
      const idx = (this.cursor + offset) % count;
      const candidate = list[idx];
      if (!isEligible(candidate.key)) {
        continue;
      }
      this.cursor = (idx + 1) % count;
      return claim(candidate);
    }

    return null;
  }

  markSuccess(proxyKey, telemetry) {
    if (!proxyKey || !this.proxies.has(proxyKey)) {
      return;
    }
    if (this.blockedUntil.has(proxyKey)) {
      return;
    }
    this.softExcludedUntil.delete(proxyKey);
    this.healthyPool.add(proxyKey);
    if (
      telemetry &&
      typeof telemetry === 'object' &&
      Number.isFinite(telemetry.bytes) &&
      telemetry.bytes > 0 &&
      Number.isFinite(telemetry.elapsedMs) &&
      telemetry.elapsedMs >= 0
    ) {
      const bps = telemetry.bytes / Math.max(0.05, telemetry.elapsedMs / 1000);
      const prevEmaBps = this.proxyEmaBps.get(proxyKey);
      const nextEmaBps = Number.isFinite(prevEmaBps)
        ? (0.4 * bps) + (0.6 * prevEmaBps)
        : bps;
      this.proxyEmaBps.set(proxyKey, nextEmaBps);
    }
  }

  blockProxy(proxyKey, reason = 'blocked') {
    if (!proxyKey) {
      return;
    }
    this.healthyPool.delete(proxyKey);
    this.proxyEmaBps.delete(proxyKey);
    this.blockedUntil.set(proxyKey, {
      until: Date.now() + this.blockDurationMs,
      reason: String(reason || 'blocked'),
    });
    this.softExcludedUntil.delete(proxyKey);
    const cachedAgent = this.agentCache.get(proxyKey);
    if (cachedAgent) {
      this.agentCache.delete(proxyKey);
      if (typeof cachedAgent.close === 'function') {
        cachedAgent.close().catch(() => {});
      }
    }
  }

  softExclude(proxyKey, durationMs = this.softCooldownMs) {
    if (!proxyKey || this.blockedUntil.has(proxyKey)) {
      return;
    }
    this.healthyPool.delete(proxyKey);
    const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : this.softCooldownMs;
    this.softExcludedUntil.set(proxyKey, Date.now() + ms);
  }

  async prewarm(
    gUrl,
    signal,
    {
      targetHealthy = 12,
      maxCandidates = 48,
      probeConcurrency = 24,
      probeTimeoutMs,
    } = {}
  ) {
    if (!gUrl || typeof gUrl !== 'string') {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), skipped: true };
    }
    if (signal && signal.aborted) {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), aborted: true };
    }
    if (this.prewarmPromise) {
      return this.prewarmPromise;
    }

    const now = Date.now();
    this.purgeExpired(now);
    const initialHealthy = this.getActiveHealthyCount();
    if (initialHealthy >= targetHealthy) {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: initialHealthy, skipped: true };
    }
    if (this.lastPrewarmAt > 0 && now - this.lastPrewarmAt < this.prewarmCooldownMs) {
      return { probed: 0, promoted: 0, blocked: 0, healthyCount: initialHealthy, skipped: true };
    }

    const effectiveTimeoutMs = Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0
      ? probeTimeoutMs
      : Math.min(3500, this.connectTimeoutMs > 0 ? this.connectTimeoutMs : 3500);
    const probeUrl = `${gUrl.replace(/\/+$/, '')}/0-4095`;

    const prewarmCtl = new AbortController();
    safeSetUnlimitedListeners(prewarmCtl.signal);
    this._activePrewarmControllers.add(prewarmCtl);

    const onExternalAbort = () => {
      prewarmCtl.abort(signal.reason || createAbortError());
    };
    if (signal) {
      if (signal.aborted) {
        prewarmCtl.abort(signal.reason || createAbortError());
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const run = (async () => {
      if (this.proxies.size === 0 && this.listUrls.length > 0) {
        await this.ensureLoaded(prewarmCtl.signal);
      }
      if (prewarmCtl.signal.aborted) {
        return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), aborted: true };
      }

      const candidates = [];
      for (const proxy of this.proxies.values()) {
        if (candidates.length >= maxCandidates) {
          break;
        }
        if (
          this.healthyPool.has(proxy.key) ||
          this.blockedUntil.has(proxy.key) ||
          this.softExcludedUntil.has(proxy.key)
        ) {
          continue;
        }
        candidates.push(proxy);
      }

      if (candidates.length === 0) {
        this.lastPrewarmAt = Date.now();
        return { probed: 0, promoted: 0, blocked: 0, healthyCount: this.getActiveHealthyCount(), skipped: false };
      }

      let nextIdx = 0;
      let probed = 0;
      let promoted = 0;
      let blocked = 0;

      const workerCount = Math.min(Math.max(1, probeConcurrency), candidates.length);
      const workers = [];
      for (let i = 0; i < workerCount; i += 1) {
        workers.push((async () => {
          while (!prewarmCtl.signal.aborted && this.getActiveHealthyCount() < targetHealthy && nextIdx < candidates.length) {
            const proxy = candidates[nextIdx];
            nextIdx += 1;
            if (
              this.healthyPool.has(proxy.key) ||
              this.blockedUntil.has(proxy.key) ||
              this.softExcludedUntil.has(proxy.key)
            ) {
              continue;
            }
            probed += 1;
            const reqStartMs = Date.now();
            try {
              const res = await fetchChunkViaProxy(probeUrl, proxy, {
                signal: prewarmCtl.signal,
                timeoutMs: effectiveTimeoutMs,
                agentCache: this.agentCache,
                requestTls: this.requestTls,
              });
              if (prewarmCtl.signal.aborted) {
                break;
              }
              const megaErr = res.headers && (res.headers['x-mega-error'] || '');
              if (res.status === 509 || String(megaErr) === '509') {
                this.blockProxy(proxy.key, '509');
                blocked += 1;
              } else if (res.status === 429) {
                this.softExclude(proxy.key);
              } else if ((res.status === 200 || res.status === 206) && res.body && res.body.length === 4096) {
                const elapsedMs = Math.max(1, Date.now() - reqStartMs);
                this.markSuccess(proxy.key, { bytes: 4096, elapsedMs });
                promoted += 1;
              } else {
                const reason = res.status === 200 || res.status === 206 ? 'probe_short_body' : `http_${res.status}`;
                this.blockProxy(proxy.key, reason);
                blocked += 1;
              }
            } catch (err) {
              if (prewarmCtl.signal.aborted) {
                break;
              }
              if (err && (err.code === 'ETIMEDOUT' || err.name === 'AbortError')) {
                this.softExclude(proxy.key);
              } else {
                this.blockProxy(proxy.key, (err && err.code) || 'probe_error');
                blocked += 1;
              }
            }
          }
        })());
      }

      await Promise.allSettled(workers);
      if (!prewarmCtl.signal.aborted) {
        this.lastPrewarmAt = Date.now();
      }
      return {
        probed,
        promoted,
        blocked,
        healthyCount: this.getActiveHealthyCount(),
        skipped: false,
      };
    })();

    this.prewarmPromise = run;
    try {
      return await run;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      this._activePrewarmControllers.delete(prewarmCtl);
      if (this.prewarmPromise === run) {
        this.prewarmPromise = null;
      }
    }
  }

  getStats() {
    this.purgeExpired();
    const total = this.proxies.size;
    let blocked = 0;
    let softExcluded = 0;
    for (const key of this.proxies.keys()) {
      if (this.blockedUntil.has(key)) {
        blocked += 1;
      } else if (this.softExcludedUntil.has(key)) {
        softExcluded += 1;
      }
    }
    const healthy = Math.max(0, total - blocked - softExcluded);
    return { total, healthy, blocked };
  }

  async fetchChunkViaProxy(url, proxyEntry, options = {}) {
    const proxyKey = typeof proxyEntry === 'string'
      ? (parseProxyLine(proxyEntry) || {}).key
      : (proxyEntry && proxyEntry.key);
    try {
      return await fetchChunkViaProxy(url, proxyEntry, {
        signal: options.signal,
        timeoutMs: options.timeoutMs || this.connectTimeoutMs,
        agentCache: this.agentCache,
        requestTls: options.requestTls || this.requestTls,
      });
    } finally {
      if (proxyKey) {
        this.releaseProxy(proxyKey);
      }
    }
  }

  async close() {
    for (const ctl of this._activePrewarmControllers) {
      ctl.abort(createAbortError('Proxy manager closed'));
    }
    this._activePrewarmControllers.clear();
    const closers = [];
    for (const agent of this.agentCache.values()) {
      closers.push(agent.close().catch(() => {}));
    }
    this.agentCache.clear();
    this.inFlightCounts.clear();
    await Promise.all(closers);
  }
}

module.exports = {
  DEFAULT_PROXY_LIST_URLS,
  MegaSmartProxyManager,
  parseProxyLine,
  parseProxyConfig,
  fetchChunkViaProxy,
};
