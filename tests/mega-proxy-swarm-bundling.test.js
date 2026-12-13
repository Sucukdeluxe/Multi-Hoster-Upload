'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const megaSmartProxy = require('../lib/mega-smart-proxy');
const megaDownloader = require('../lib/mega-downloader');

const {
  MegaSmartProxyManager,
  parseProxyLine,
  parseProxyConfig,
} = megaSmartProxy;

const {
  ivForOffset,
  closeDirectAgent,
  downloadMegaFileToPath,
} = megaDownloader;

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) {
      resolve();
      return;
    }
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

async function waitUntil(predicate, timeoutMs = 1500, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(predicate());
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function sha256File(filePath) {
  const data = await fsp.readFile(filePath);
  return sha256Buffer(data);
}

function createEncryptedFixture(totalBytes, seed = 1) {
  const fileKey16 = Buffer.alloc(16);
  const nonce8 = Buffer.alloc(8);
  for (let i = 0; i < 16; i += 1) {
    fileKey16[i] = (seed * 37 + i * 13 + 7) & 0xff;
  }
  for (let i = 0; i < 8; i += 1) {
    nonce8[i] = (seed * 23 + i * 17 + 11) & 0xff;
  }
  const plain = Buffer.allocUnsafe(totalBytes);
  let state = (seed * 2654435761) >>> 0;
  for (let offset = 0; offset < totalBytes; offset += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const rem = totalBytes - offset;
    if (rem >= 4) {
      plain.writeUInt32LE(state, offset);
    } else {
      for (let j = 0; j < rem; j += 1) {
        plain[offset + j] = (state >>> (j * 8)) & 0xff;
      }
    }
  }
  const cipher = crypto.createCipheriv('aes-128-ctr', fileKey16, ivForOffset(nonce8, 0));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const expectedSha256 = sha256Buffer(plain);
  const meta = {
    nodeId: `SWARM${String(seed).padStart(4, '0')}`,
    fileName: `swarm_fixture_${seed}.bin`,
    fileSize: totalBytes,
    sourceKind: 'file',
    fileKey16,
    nonce8,
  };
  return { meta, plain, encrypted, expectedSha256, fileKey16, nonce8 };
}

function parseRequestedSlice(req, totalBytes) {
  const parsed = new URL(req.url, 'http://127.0.0.1');
  const suffixMatch = /\/(\d+)-(\d+)$/.exec(parsed.pathname);
  if (suffixMatch) {
    const start = Number(suffixMatch[1]);
    const end = Math.min(totalBytes - 1, Number(suffixMatch[2]));
    return { start, end, statusCode: 200 };
  }
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string') {
    const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = rangeMatch[2] ? Math.min(totalBytes - 1, Number(rangeMatch[2])) : totalBytes - 1;
      return { start, end, statusCode: 206 };
    }
  }
  return { start: 0, end: totalBytes - 1, statusCode: 200 };
}

async function createMockMegaCdnServer(encryptedBuffer, options = {}) {
  const direct509AfterBytes = Number.isFinite(options.direct509AfterBytes)
    ? options.direct509AfterBytes
    : Infinity;
  const maxConcurrentPerToken = Number.isFinite(options.maxConcurrentPerToken) && options.maxConcurrentPerToken > 0
    ? options.maxConcurrentPerToken
    : Infinity;
  const responseDelayMs = Number.isFinite(options.responseDelayMs) && options.responseDelayMs > 0
    ? options.responseDelayMs
    : 0;
  const fileId = options.fileId || 'file0';
  const sockets = new Set();
  const activeTimers = new Set();
  const inFlightByToken = new Map();
  let totalInFlight = 0;
  let directBytesIssued = 0;
  const stats = {
    totalRequests: 0,
    directRequests: 0,
    directBytesServed: 0,
    direct509Count: 0,
    proxyRequests: 0,
    proxyBytesServed: 0,
    proxyIdsSeen: new Set(),
    proxyRequestCounts: new Map(),
    tokensSeen: new Set(),
    peakConcurrentByToken: new Map(),
    maxPeakConcurrentAnyToken: 0,
    peakTotalInFlight: 0,
    status429Count: 0,
  };

  const extractToken = (reqUrl) => {
    const parsed = new URL(reqUrl, 'http://127.0.0.1');
    const match = /^\/dl\/([^/]+)/.exec(parsed.pathname);
    return match ? match[1] : fileId;
  };

  const server = http.createServer((req, res) => {
    stats.totalRequests += 1;
    const proxyId = req.headers['x-mock-proxy-id'];
    const token = extractToken(req.url);
    stats.tokensSeen.add(token);

    const { start, end, statusCode } = parseRequestedSlice(req, encryptedBuffer.length);
    if (start < 0 || end < start || start >= encryptedBuffer.length) {
      res.writeHead(416, { 'Content-Length': '0', Connection: 'keep-alive' });
      res.end();
      return;
    }

    const currentForToken = (inFlightByToken.get(token) || 0) + 1;
    inFlightByToken.set(token, currentForToken);
    totalInFlight += 1;
    if (totalInFlight > stats.peakTotalInFlight) {
      stats.peakTotalInFlight = totalInFlight;
    }
    const prevPeak = stats.peakConcurrentByToken.get(token) || 0;
    if (currentForToken > prevPeak) {
      stats.peakConcurrentByToken.set(token, currentForToken);
    }
    if (currentForToken > stats.maxPeakConcurrentAnyToken) {
      stats.maxPeakConcurrentAnyToken = currentForToken;
    }

    let released = false;
    const releaseInFlight = () => {
      if (released) {
        return;
      }
      released = true;
      totalInFlight = Math.max(0, totalInFlight - 1);
      const nextCount = Math.max(0, (inFlightByToken.get(token) || 1) - 1);
      if (nextCount === 0) {
        inFlightByToken.delete(token);
      } else {
        inFlightByToken.set(token, nextCount);
      }
    };
    res.once('finish', releaseInFlight);
    res.once('close', releaseInFlight);

    if (currentForToken > maxConcurrentPerToken) {
      stats.status429Count += 1;
      res.writeHead(429, {
        'Content-Length': '0',
        Connection: 'keep-alive',
      });
      res.end();
      return;
    }

    const slice = encryptedBuffer.subarray(start, end + 1);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(slice.length),
      Connection: 'keep-alive',
    };
    if (statusCode === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${encryptedBuffer.length}`;
    }

    const sendPayload = () => {
      if (res.destroyed || res.writableEnded) {
        return;
      }
      res.writeHead(statusCode, headers);
      res.end(req.method === 'HEAD' ? undefined : slice);
    };

    const scheduleSend = () => {
      if (responseDelayMs <= 0) {
        sendPayload();
        return;
      }
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        sendPayload();
      }, responseDelayMs);
      activeTimers.add(timer);
      res.once('close', () => {
        if (!res.writableEnded) {
          clearTimeout(timer);
          activeTimers.delete(timer);
        }
      });
    };

    if (!proxyId) {
      stats.directRequests += 1;
      if (directBytesIssued >= direct509AfterBytes) {
        stats.direct509Count += 1;
        res.writeHead(509, {
          'Content-Length': '0',
          'X-Mega-Error': '509',
          Connection: 'keep-alive',
        });
        res.end();
        return;
      }
      if (req.method !== 'HEAD') {
        directBytesIssued += slice.length;
        stats.directBytesServed += slice.length;
      }
      scheduleSend();
      return;
    }

    const pid = String(proxyId);
    stats.proxyRequests += 1;
    stats.proxyIdsSeen.add(pid);
    stats.proxyRequestCounts.set(pid, (stats.proxyRequestCounts.get(pid) || 0) + 1);
    if (req.method !== 'HEAD') {
      stats.proxyBytesServed += slice.length;
    }
    scheduleSend();
  });

  server.keepAliveTimeout = 4000;
  server.headersTimeout = 10000;
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });

  const port = await listenServer(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  const downloadUrl = `${baseUrl}/dl/${fileId}`;

  return {
    server,
    port,
    baseUrl,
    downloadUrl,
    stats,
    getOpenSocketCount: () => sockets.size,
    destroyAll: async () => {
      for (const timer of activeTimers) {
        clearTimeout(timer);
      }
      activeTimers.clear();
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await closeServer(server);
    },
  };
}

async function createMockHttpForwardProxy(options = {}) {
  const id = options.id || `proxy-${Math.random().toString(36).slice(2, 8)}`;
  const username = options.username || '';
  const password = options.password || '';
  const hasAuth = Boolean(username || password);
  const expectedAuthHeader = hasAuth
    ? `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
    : null;
  const forceStatus = options.forceStatus || 0;
  const throttleBytesPerSec = Number.isFinite(options.throttleBytesPerSec) && options.throttleBytesPerSec > 0
    ? options.throttleBytesPerSec
    : 0;
  const throttleChunkBytes = options.throttleChunkBytes || 4096;
  const crashAfterBytes = Number.isFinite(options.crashAfterBytes) && options.crashAfterBytes > 0
    ? options.crashAfterBytes
    : 0;
  const freezeAfterBytes = Number.isFinite(options.freezeAfterBytes) && options.freezeAfterBytes > 0
    ? options.freezeAfterBytes
    : 0;

  const inboundSockets = new Set();
  const outboundSockets = new Set();
  const activeTimers = new Set();
  const upstreamAgent = new http.Agent({ keepAlive: false, maxSockets: 64 });

  const stats = {
    requestCount: 0,
    connectCount: 0,
    bytesForwarded: 0,
    status509Count: 0,
    status407Count: 0,
    abortedCount: 0,
    crashedCount: 0,
    frozenCount: 0,
    authValidatedCount: 0,
  };

  const isAuthValid = (req) => {
    if (!hasAuth) {
      return true;
    }
    return req.headers['proxy-authorization'] === expectedAuthHeader;
  };

  const server = http.createServer((req, res) => {
    stats.requestCount += 1;

    if (forceStatus === 407 || !isAuthValid(req)) {
      stats.status407Count += 1;
      res.writeHead(407, {
        'Proxy-Authenticate': 'Basic realm="MegaProxySwarm"',
        'Content-Length': '0',
        Connection: 'close',
      });
      res.end();
      return;
    }

    if (hasAuth) {
      stats.authValidatedCount += 1;
    }

    if (forceStatus === 509) {
      stats.status509Count += 1;
      res.writeHead(509, {
        'Content-Length': '0',
        'X-Mega-Error': '509',
        Connection: 'close',
      });
      res.end();
      return;
    }

    let target;
    try {
      target = req.url.startsWith('http://') || req.url.startsWith('https://')
        ? new URL(req.url)
        : new URL(req.url, `http://${req.headers.host}`);
    } catch {
      res.writeHead(400, { 'Content-Length': '0', Connection: 'close' });
      res.end();
      return;
    }

    const forwardHeaders = { ...req.headers };
    delete forwardHeaders['proxy-authorization'];
    delete forwardHeaders['proxy-connection'];
    forwardHeaders.host = target.host;
    forwardHeaders.connection = 'close';
    forwardHeaders['x-mock-proxy-id'] = id;

    let aborted = false;
    let trickleTimer = null;
    const stopTrickle = () => {
      if (trickleTimer) {
        clearInterval(trickleTimer);
        activeTimers.delete(trickleTimer);
        trickleTimer = null;
      }
    };

    const upReq = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port || 80),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: forwardHeaders,
        agent: upstreamAgent,
      },
      (upRes) => {
        if (aborted || res.destroyed) {
          upRes.destroy();
          return;
        }

        const outHeaders = { ...upRes.headers };
        if (crashAfterBytes > 0) {
          outHeaders.connection = 'close';
          res.writeHead(upRes.statusCode || 200, outHeaders);
          res.flushHeaders();
          let sent = 0;
          let crashed = false;
          upRes.on('data', (chunk) => {
            if (aborted || crashed || res.destroyed) {
              return;
            }
            const remainingBeforeCrash = crashAfterBytes - sent;
            if (chunk.length >= remainingBeforeCrash) {
              crashed = true;
              const part = chunk.subarray(0, Math.max(0, remainingBeforeCrash));
              const doCrash = () => {
                stats.crashedCount += 1;
                upReq.destroy();
                const crashTimer = setTimeout(() => {
                  activeTimers.delete(crashTimer);
                  if (res.socket && !res.socket.destroyed) {
                    res.socket.destroy();
                  } else if (!res.destroyed) {
                    res.destroy();
                  }
                }, 5);
                activeTimers.add(crashTimer);
              };
              if (part.length > 0) {
                sent += part.length;
                stats.bytesForwarded += part.length;
                res.write(part, doCrash);
              } else {
                doCrash();
              }
              return;
            }
            sent += chunk.length;
            stats.bytesForwarded += chunk.length;
            res.write(chunk);
          });
          upRes.on('end', () => {
            if (!crashed && !aborted && !res.destroyed && !res.writableEnded) {
              res.end();
            }
          });
          upRes.on('error', () => {
            if (!crashed && !res.destroyed) {
              res.destroy();
            }
          });
          return;
        }

        if (freezeAfterBytes > 0) {
          outHeaders.connection = 'close';
          res.writeHead(upRes.statusCode || 200, outHeaders);
          res.flushHeaders();
          let sent = 0;
          let frozen = false;
          upRes.on('data', (chunk) => {
            if (aborted || frozen || res.destroyed) {
              return;
            }
            const remainingBeforeFreeze = freezeAfterBytes - sent;
            if (chunk.length >= remainingBeforeFreeze) {
              frozen = true;
              const part = chunk.subarray(0, Math.max(0, remainingBeforeFreeze));
              if (part.length > 0) {
                sent += part.length;
                stats.bytesForwarded += part.length;
                res.write(part);
              }
              stats.frozenCount += 1;
              upRes.pause();
              return;
            }
            sent += chunk.length;
            stats.bytesForwarded += chunk.length;
            res.write(chunk);
          });
          upRes.on('end', () => {
            if (!frozen && !aborted && !res.destroyed && !res.writableEnded) {
              res.end();
            }
          });
          upRes.on('error', () => {});
          return;
        }

        if (throttleBytesPerSec > 0) {
          outHeaders.connection = 'close';
          res.writeHead(upRes.statusCode || 200, outHeaders);
          res.flushHeaders();

          const queue = [];
          let upstreamEnded = false;
          upRes.on('data', (chunk) => {
            queue.push(chunk);
          });
          upRes.on('end', () => {
            upstreamEnded = true;
          });
          upRes.on('error', () => {
            stopTrickle();
            if (!res.destroyed) {
              res.destroy();
            }
          });

          const intervalMs = Math.max(15, Math.round((throttleChunkBytes / throttleBytesPerSec) * 1000));
          const emitSlice = () => {
            if (aborted || res.destroyed || res.writableEnded) {
              stopTrickle();
              return;
            }
            if (queue.length === 0) {
              if (upstreamEnded) {
                stopTrickle();
                res.end();
              }
              return;
            }
            let remaining = throttleChunkBytes;
            const parts = [];
            while (remaining > 0 && queue.length > 0) {
              const head = queue[0];
              if (head.length <= remaining) {
                parts.push(queue.shift());
                remaining -= head.length;
              } else {
                parts.push(head.subarray(0, remaining));
                queue[0] = head.subarray(remaining);
                remaining = 0;
              }
            }
            const outBuf = parts.length === 1 ? parts[0] : Buffer.concat(parts);
            stats.bytesForwarded += outBuf.length;
            res.write(outBuf);
            if (queue.length === 0 && upstreamEnded) {
              stopTrickle();
              res.end();
            }
          };

          trickleTimer = setInterval(emitSlice, intervalMs);
          activeTimers.add(trickleTimer);
          return;
        }

        outHeaders.connection = 'keep-alive';
        res.writeHead(upRes.statusCode || 200, outHeaders);
        upRes.on('data', (chunk) => {
          stats.bytesForwarded += chunk.length;
        });
        upRes.pipe(res);
        upRes.on('error', () => {
          if (!res.destroyed) {
            res.destroy();
          }
        });
      }
    );

    upReq.on('socket', (sock) => {
      outboundSockets.add(sock);
      sock.once('close', () => outboundSockets.delete(sock));
    });

    upReq.on('error', () => {
      stopTrickle();
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'Content-Length': '0', Connection: 'close' });
        res.end();
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        aborted = true;
        stats.abortedCount += 1;
        stopTrickle();
        upReq.destroy();
      }
    });

    req.pipe(upReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    inboundSockets.add(clientSocket);
    clientSocket.once('close', () => inboundSockets.delete(clientSocket));
    clientSocket.on('error', () => {});
    stats.requestCount += 1;
    stats.connectCount += 1;

    if (forceStatus === 407 || !isAuthValid(req)) {
      stats.status407Count += 1;
      clientSocket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\n' +
        'Proxy-Authenticate: Basic realm="MegaProxySwarm"\r\n' +
        'Content-Length: 0\r\n' +
        'Connection: close\r\n\r\n'
      );
      return;
    }

    if (hasAuth) {
      stats.authValidatedCount += 1;
    }

    if (forceStatus === 509) {
      stats.status509Count += 1;
      clientSocket.end(
        'HTTP/1.1 509 Bandwidth Limit Exceeded\r\n' +
        'X-Mega-Error: 509\r\n' +
        'Content-Length: 0\r\n' +
        'Connection: close\r\n\r\n'
      );
      return;
    }

    const [host, portStr] = String(req.url || '').split(':');
    const port = Number(portStr || 80);
    const upstream = net.connect({ host, port }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.on('data', (chunk) => {
        stats.bytesForwarded += chunk.length;
      });
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    outboundSockets.add(upstream);
    upstream.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    upstream.once('close', () => {
      outboundSockets.delete(upstream);
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    clientSocket.once('close', () => {
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    });
  });

  server.keepAliveTimeout = 4000;
  server.headersTimeout = 10000;
  server.on('connection', (sock) => {
    inboundSockets.add(sock);
    sock.once('close', () => inboundSockets.delete(sock));
  });

  const port = await listenServer(server);
  const proxyLine = hasAuth ? `${username}:${password}@127.0.0.1:${port}` : `127.0.0.1:${port}`;
  const proxyUrl = hasAuth
    ? `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}`
    : `http://127.0.0.1:${port}`;

  return {
    id,
    server,
    port,
    proxyLine,
    proxyUrl,
    stats,
    getOpenSocketCount: () => inboundSockets.size,
    destroyAll: async () => {
      for (const timer of activeTimers) {
        clearInterval(timer);
      }
      activeTimers.clear();
      upstreamAgent.destroy();
      for (const sock of outboundSockets) {
        sock.destroy();
      }
      outboundSockets.clear();
      for (const sock of inboundSockets) {
        sock.destroy();
      }
      inboundSockets.clear();
      await closeServer(server);
    },
  };
}

async function createMockAuthSocks5Proxy(options = {}) {
  const username = options.username || '';
  const password = options.password || '';
  const requireAuth = Boolean(username || password);
  const clientSockets = new Set();
  const upstreamSockets = new Set();
  const stats = {
    connectionsHandled: 0,
    authSuccessCount: 0,
    authFailureCount: 0,
    bytesRelayed: 0,
  };

  const server = net.createServer((sock) => {
    clientSockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => clientSockets.delete(sock));

    let stage = 'greeting';
    let buf = Buffer.alloc(0);

    const onData = (chunk) => {
      buf = buf.length > 0 ? Buffer.concat([buf, chunk]) : chunk;

      while (true) {
        if (stage === 'greeting') {
          if (buf.length < 2) {
            return;
          }
          if (buf[0] !== 0x05) {
            sock.destroy();
            return;
          }
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) {
            return;
          }
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          if (requireAuth) {
            if (!methods.includes(0x02)) {
              sock.end(Buffer.from([0x05, 0xff]));
              return;
            }
            sock.write(Buffer.from([0x05, 0x02]));
            stage = 'auth';
          } else {
            if (!methods.includes(0x00)) {
              sock.end(Buffer.from([0x05, 0xff]));
              return;
            }
            sock.write(Buffer.from([0x05, 0x00]));
            stage = 'connect';
          }
          continue;
        }

        if (stage === 'auth') {
          if (buf.length < 2) {
            return;
          }
          if (buf[0] !== 0x01) {
            sock.end(Buffer.from([0x01, 0x01]));
            return;
          }
          const uLen = buf[1];
          if (buf.length < 3 + uLen) {
            return;
          }
          const pLen = buf[2 + uLen];
          const totalAuthLen = 3 + uLen + pLen;
          if (buf.length < totalAuthLen) {
            return;
          }
          const gotUser = buf.subarray(2, 2 + uLen).toString('utf8');
          const gotPass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
          buf = buf.subarray(totalAuthLen);

          if (gotUser === username && gotPass === password) {
            stats.authSuccessCount += 1;
            sock.write(Buffer.from([0x01, 0x00]));
            stage = 'connect';
            continue;
          }
          stats.authFailureCount += 1;
          sock.end(Buffer.from([0x01, 0x01]));
          return;
        }

        if (stage === 'connect') {
          if (buf.length < 4) {
            return;
          }
          if (buf[0] !== 0x05 || buf[1] !== 0x01) {
            sock.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const atyp = buf[3];
          let dstHost = '';
          let dstPort = 0;
          let reqLen = 0;
          if (atyp === 0x01) {
            reqLen = 10;
            if (buf.length < reqLen) {
              return;
            }
            dstHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            dstPort = buf.readUInt16BE(8);
          } else if (atyp === 0x03) {
            if (buf.length < 5) {
              return;
            }
            const dLen = buf[4];
            reqLen = 5 + dLen + 2;
            if (buf.length < reqLen) {
              return;
            }
            dstHost = buf.subarray(5, 5 + dLen).toString('utf8');
            dstPort = buf.readUInt16BE(5 + dLen);
          } else if (atyp === 0x04) {
            reqLen = 22;
            if (buf.length < reqLen) {
              return;
            }
            const groups = [];
            for (let i = 0; i < 16; i += 2) {
              groups.push(buf.readUInt16BE(4 + i).toString(16));
            }
            dstHost = groups.join(':');
            dstPort = buf.readUInt16BE(20);
          } else {
            sock.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }

          const leftover = buf.subarray(reqLen);
          buf = Buffer.alloc(0);
          stage = 'relay';
          sock.off('data', onData);
          sock.pause();

          const upstream = net.connect({ host: dstHost, port: dstPort }, () => {
            if (sock.destroyed) {
              upstream.destroy();
              return;
            }
            stats.connectionsHandled += 1;
            sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (leftover.length > 0) {
              upstream.write(leftover);
            }
            upstream.on('data', (data) => {
              stats.bytesRelayed += data.length;
            });
            sock.pipe(upstream);
            upstream.pipe(sock);
            sock.resume();
          });

          upstreamSockets.add(upstream);
          upstream.on('error', () => {
            if (!sock.destroyed) {
              sock.destroy();
            }
          });
          upstream.once('close', () => {
            upstreamSockets.delete(upstream);
            if (!sock.destroyed) {
              sock.destroy();
            }
          });
          sock.once('close', () => {
            if (!upstream.destroyed) {
              upstream.destroy();
            }
          });
          return;
        }

        return;
      }
    };

    sock.on('data', onData);
  });

  const port = await listenServer(server);
  const proxyUrl = requireAuth
    ? `socks5://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}`
    : `socks5://127.0.0.1:${port}`;

  return {
    server,
    port,
    proxyUrl,
    stats,
    getOpenSocketCount: () => clientSockets.size + upstreamSockets.size,
    destroyAll: async () => {
      for (const sock of upstreamSockets) {
        sock.destroy();
      }
      upstreamSockets.clear();
      for (const sock of clientSockets) {
        sock.destroy();
      }
      clientSockets.clear();
      await closeServer(server);
    },
  };
}

async function createMockProxyListServer(initialBody) {
  let bodyText = initialBody;
  let requestCount = 0;
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    requestCount += 1;
    const payload = Buffer.from(bodyText, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(payload.length),
      Connection: 'close',
    });
    res.end(payload);
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });

  const port = await listenServer(server);
  const listUrl = `http://127.0.0.1:${port}/proxy/list/download/mocktoken/proxies.txt`;

  return {
    server,
    port,
    listUrl,
    getRequestCount: () => requestCount,
    setBody: (nextBody) => {
      bodyText = nextBody;
    },
    destroyAll: async () => {
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await closeServer(server);
    },
  };
}

async function assertZeroLeakedSockets(cdn, proxies, label) {
  const countOpen = () => {
    let total = cdn ? cdn.getOpenSocketCount() : 0;
    for (const p of proxies) {
      total += p.getOpenSocketCount();
    }
    return total;
  };
  const settled = await waitUntil(() => countOpen() === 0, 1500, 15);
  assert.equal(settled, true, `${label}: expected 0 open sockets after teardown, remaining=${countOpen()}`);
}

test('Scenario 1: 32-proxy parallel bandwidth bundling pulls 16 MiB AES-128-CTR file cleanly with 0 leaked sockets', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s1-'));
  const destPath = path.join(tempDir, 'bundled-16m.bin');
  const totalBytes = 16 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 101);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, { fileId: 's1' });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 32; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `p32-${i}`,
        username: `u${i}`,
        password: `pw${i}secret`,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 64,
    connectTimeoutMs: 2500,
    idleTimeoutMs: 5000,
    totalTimeoutMs: 15000,
  });

  let tokenSeq = 0;
  const startedAt = Date.now();
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 32,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokenSeq += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s1-t${tokenSeq}`,
        size: totalBytes,
      };
    },
  });
  const elapsedMs = Date.now() - startedAt;

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  assert.equal(cdn.stats.directRequests, 0);

  const authUsedProxies = proxies.filter((p) => p.stats.requestCount > 0 && p.stats.authValidatedCount > 0).length;
  assert.ok(
    cdn.stats.proxyIdsSeen.size >= 12,
    `Expected >= 12 distinct proxies at CDN, got ${cdn.stats.proxyIdsSeen.size}`
  );
  assert.ok(
    authUsedProxies >= 12,
    `Expected >= 12 authenticated proxies active, got ${authUsedProxies}`
  );
  assert.ok(elapsedMs < 10000, `Expected fast 32-proxy completion (<10s), got ${elapsedMs}ms`);

  await manager.close();
  manager = null;
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 1');
});

test('Scenario 2: real mid-file HTTP 509 failover in auto mode preserves all bytes with byte-exact SHA-256', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s2-'));
  const destPath = path.join(tempDir, 'failover-509.bin');
  const totalBytes = 12 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 202);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, {
    fileId: 's2',
    direct509AfterBytes: 4 * 1024 * 1024,
  });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await closeDirectAgent().catch(() => {});
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 8; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `pfail-${i}`,
        username: `fuser${i}`,
        password: `fpass${i}`,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
  });

  let tokenSeq = 0;
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'auto',
    directConcurrency: 2,
    directChunkSizeBytes: 2 * 1024 * 1024,
    proxyMaxParallelSlots: 8,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokenSeq += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s2-t${tokenSeq}`,
        size: totalBytes,
      };
    },
  });

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  assert.ok(
    cdn.stats.directBytesServed >= 4 * 1024 * 1024,
    `Expected direct lane to serve >= 4 MiB, got ${cdn.stats.directBytesServed}`
  );
  assert.ok(cdn.stats.direct509Count >= 1, `Expected direct HTTP 509 hit, got ${cdn.stats.direct509Count}`);
  assert.ok(
    cdn.stats.proxyBytesServed >= 8 * 1024 * 1024,
    `Expected proxy swarm to finish remaining >= 8 MiB, got ${cdn.stats.proxyBytesServed}`
  );
  assert.ok(Array.isArray(result.stagesUsed) && result.stagesUsed.includes('direct'));
  assert.ok(
    result.stagesUsed.includes('smart-proxy') || result.stagesUsed.includes('proxy-swarm'),
    `Expected proxy stage in stagesUsed, got ${JSON.stringify(result.stagesUsed)}`
  );

  await manager.close();
  manager = null;
  await closeDirectAgent();
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 2');
});

test('Scenario 3: per-proxy HTTP 509 6-hour ban isolates 4 failing proxies while 12 healthy proxies finish cleanly', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s3-'));
  const destPath = path.join(tempDir, 'ban-isolation.bin');
  const totalBytes = 12 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 303);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, { fileId: 's3' });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 16; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `pban-${i}`,
        username: `buser${i}`,
        password: `bpass${i}`,
        forceStatus: i < 4 ? 509 : 0,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
  });

  let tokenSeq = 0;
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 16,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokenSeq += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s3-t${tokenSeq}`,
        size: totalBytes,
      };
    },
  });

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);

  const stats = manager.getStats();
  assert.equal(stats.banned509, 4, `Expected exactly 4 proxies banned for 509, got ${JSON.stringify(stats)}`);

  const now = Date.now();
  let sixHourBans = 0;
  for (const [, entry] of manager.blockedUntil.entries()) {
    const remainingMs = entry.until - now;
    if (remainingMs >= SIX_HOURS_MS - 120000 && remainingMs <= SIX_HOURS_MS + 120000) {
      sixHourBans += 1;
    }
  }
  assert.equal(sixHourBans, 4, `Expected 4 active ~6h bans, found ${sixHourBans}`);

  for (let i = 0; i < 4; i += 1) {
    assert.ok(proxies[i].stats.status509Count >= 1);
    assert.equal(cdn.stats.proxyIdsSeen.has(`pban-${i}`), false);
  }
  assert.ok(cdn.stats.proxyIdsSeen.size >= 8);

  await manager.close();
  manager = null;
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 3');
});

test('Scenario 4: hedged speculative retry and trickle eviction beat 32 KiB/s slow proxy in < 4s', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s4-'));
  const destPath = path.join(tempDir, 'hedged-tail.bin');
  const totalBytes = 16 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 404);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, { fileId: 's4' });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const slowProxy = await createMockHttpForwardProxy({
    id: 'pslow-0',
    username: 'slow0',
    password: 'pw0',
    throttleBytesPerSec: 32 * 1024,
  });
  proxies.push(slowProxy);

  for (let i = 1; i < 16; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `pfast-${i}`,
        username: `fast${i}`,
        password: `pw${i}`,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
  });

  let tokenSeq = 0;
  const startedAt = Date.now();
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 16,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokenSeq += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s4-t${tokenSeq}`,
        size: totalBytes,
      };
    },
  });
  const elapsedMs = Date.now() - startedAt;

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  assert.ok(slowProxy.stats.requestCount >= 1, 'Expected slow trickle proxy to receive at least 1 chunk');
  assert.ok(elapsedMs < 4000, `Expected hedged/evicted completion < 4000ms, got ${elapsedMs}ms`);

  await manager.close();
  manager = null;
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 4');
});

test('Scenario 5: hybrid mode pulls concurrently via direct and 12 proxies then finishes seamlessly after direct 509', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s5-'));
  const destPath = path.join(tempDir, 'hybrid-509.bin');
  const totalBytes = 16 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 505);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, {
    fileId: 's5',
    direct509AfterBytes: 4 * 1024 * 1024,
  });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await closeDirectAgent().catch(() => {});
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 12; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `phyb-${i}`,
        username: `huser${i}`,
        password: `hpass${i}`,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
  });

  let tokenSeq = 0;
  const progressModes = new Set();
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'hybrid',
    directConcurrency: 4,
    directChunkSizeBytes: 2 * 1024 * 1024,
    proxyMaxParallelSlots: 12,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokenSeq += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s5-t${tokenSeq}`,
        size: totalBytes,
      };
    },
    onProgress: (ev) => {
      if (ev && ev.mode) {
        progressModes.add(ev.mode);
      }
    },
  });

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  assert.ok(cdn.stats.directBytesServed > 0, 'Expected direct lane to transfer bytes in hybrid mode');
  assert.ok(cdn.stats.direct509Count >= 1, 'Expected direct lane to hit mid-file 509 in hybrid mode');
  assert.ok(cdn.stats.proxyBytesServed > 0, 'Expected proxies to transfer bytes in hybrid mode');
  assert.ok(cdn.stats.proxyIdsSeen.size >= 4, `Expected >= 4 proxies active in hybrid mode, got ${cdn.stats.proxyIdsSeen.size}`);

  await manager.close();
  manager = null;
  await closeDirectAgent();
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 5');
});

test('Scenario 6: HTTP 407 Proxy Authentication Required triggers fast whitelist diagnostics in testProxies and downloader', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s6-'));
  const destPath = path.join(tempDir, 'auth-407.bin');
  const totalBytes = 4 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 606);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, { fileId: 's6' });
  const proxies = [];
  const managers = [];

  t.after(async () => {
    await Promise.all(managers.map((m) => m.close().catch(() => {})));
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 12; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `p407-${i}`,
        forceStatus: 407,
      })
    );
  }

  const customProxies = proxies.map((p) => `127.0.0.1:${p.port}`).join('\n');

  const testManager = new MegaSmartProxyManager({
    customProxies,
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
  });
  managers.push(testManager);

  const testStart = Date.now();
  const testResult = await testManager.testProxies({
    sampleSize: 12,
    probeUrl: `${cdn.downloadUrl}/0-65535`,
  });
  const testElapsedMs = Date.now() - testStart;

  assert.equal(testResult.authErrorDetected, true);
  assert.ok(testResult.authFailed >= 1, `Expected authFailed >= 1, got ${testResult.authFailed}`);
  assert.equal(testResult.active, 0);
  assert.ok(testElapsedMs < 4000, `Expected fast testProxies 407 detection (<4s), got ${testElapsedMs}ms`);

  const dlManager = new MegaSmartProxyManager({
    customProxies,
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
  });
  managers.push(dlManager);

  const dlStart = Date.now();
  await assert.rejects(
    () => downloadMegaFileToPath(fixture.meta, destPath, {
      downloadMode: 'proxy-swarm',
      proxyMaxParallelSlots: 12,
      proxyManager: dlManager,
      requestDownloadUrlImpl: async () => ({
        downloadUrl: cdn.downloadUrl,
        size: totalBytes,
      }),
    }),
    (err) => err && err.code === 'MEGA_PROXY_AUTH_REQUIRED'
  );
  const dlElapsedMs = Date.now() - dlStart;

  assert.equal(dlManager.getStats().authErrorDetected, true);
  assert.ok(dlElapsedMs < 5000, `Expected fast downloader 407 fail-fast (<5s), got ${dlElapsedMs}ms`);

  await Promise.all(managers.splice(0, managers.length).map((m) => m.close()));
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 6');
});

test('Scenario 7: universal proxy parser handles all formats and list refresh preserves active 509 bans', async (t) => {
  const b64User = Buffer.from('legacyUser', 'utf8').toString('base64');
  const b64Pass = Buffer.from('legacyPass', 'utf8').toString('base64');

  const p1 = parseProxyLine('198.51.100.1:8080');
  assert.equal(p1.protocol, 'http');
  assert.equal(p1.host, '198.51.100.1');
  assert.equal(p1.port, 8080);

  const p2 = parseProxyLine('alice:s3cr3t@198.51.100.2:3129');
  assert.equal(p2.protocol, 'http');
  assert.equal(p2.host, '198.51.100.2');
  assert.equal(p2.port, 3129);
  assert.equal(p2.username, 'alice');
  assert.equal(p2.password, 's3cr3t');

  const p3 = parseProxyLine('198.51.100.3:3129:bob:pass456');
  assert.equal(p3.protocol, 'http');
  assert.equal(p3.host, '198.51.100.3');
  assert.equal(p3.port, 3129);
  assert.equal(p3.username, 'bob');
  assert.equal(p3.password, 'pass456');

  const p4 = parseProxyLine('socks5://carol:pw99@198.51.100.4:1080');
  assert.equal(p4.protocol, 'socks5');
  assert.equal(p4.host, '198.51.100.4');
  assert.equal(p4.port, 1080);
  assert.equal(p4.username, 'carol');
  assert.equal(p4.password, 'pw99');

  const p5 = parseProxyLine('*198.51.100.5:1080');
  assert.equal(p5.protocol, 'socks5');
  assert.equal(p5.host, '198.51.100.5');
  assert.equal(p5.port, 1080);

  const p6 = parseProxyLine(`198.51.100.6:8080@${b64User}:${b64Pass}`);
  assert.equal(p6.protocol, 'http');
  assert.equal(p6.host, '198.51.100.6');
  assert.equal(p6.port, 8080);
  assert.equal(p6.username, 'legacyUser');
  assert.equal(p6.password, 'legacyPass');

  const parsedConfig = parseProxyConfig([
    '198.51.100.1:8080',
    'alice:s3cr3t@198.51.100.2:3129',
    '198.51.100.3:3129:bob:pass456',
    'socks5://carol:pw99@198.51.100.4:1080',
    '*198.51.100.5:1080',
    `198.51.100.6:8080@${b64User}:${b64Pass}`,
    '#https://proxies.example.test/list-a.txt',
    'https://proxy.webshare.io/api/v2/proxy/list/download/tok123/any/any/direct/-/',
  ].join('\n'));

  assert.equal(parsedConfig.inlineProxies.length, 6);
  assert.deepEqual(parsedConfig.listUrls, [
    'https://proxies.example.test/list-a.txt',
    'https://proxy.webshare.io/api/v2/proxy/list/download/tok123/any/any/direct/-/',
  ]);

  const listServer = await createMockProxyListServer([
    'u1:p1@198.51.100.11:3129',
    'u2:p2@198.51.100.12:3129',
    'u3:p3@198.51.100.13:3129',
  ].join('\n'));
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await listServer.destroyAll();
  });

  manager = new MegaSmartProxyManager({
    customProxyUrl: listServer.listUrl,
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
  });

  await manager.ensureLoaded();
  assert.equal(manager.proxies.size, 3);

  const bannedProxy = Array.from(manager.proxies.values()).find((p) => p.host === '198.51.100.11');
  assert.ok(bannedProxy);
  manager.blockProxy(bannedProxy.key, 'http_509');

  const banBefore = manager.blockedUntil.get(bannedProxy.key);
  assert.ok(banBefore && banBefore.until - Date.now() >= SIX_HOURS_MS - 120000);
  assert.equal(manager.getStats().banned509, 1);

  listServer.setBody([
    'u1:p1@198.51.100.11:3129',
    'u2:p2@198.51.100.12:3129',
    'u3:p3@198.51.100.13:3129',
    'u4:p4@198.51.100.14:3129',
    'u5:p5@198.51.100.15:3129',
  ].join('\n'));

  await manager.refreshCustomProxyUrl();

  assert.equal(manager.proxies.size, 5);
  assert.equal(manager.getStats().banned509, 1);
  const banAfter = manager.blockedUntil.get(bannedProxy.key);
  assert.ok(banAfter && banAfter.until === banBefore.until);

  for (let i = 0; i < 20; i += 1) {
    const acquired = manager.acquireProxy();
    assert.ok(acquired);
    assert.notEqual(acquired.key, bannedProxy.key);
  }

  await manager.close();
  manager = null;
});

test('Scenario 8: authenticated RFC 1928 + RFC 1929 SOCKS5 proxy downloads encrypted file with byte-exact SHA-256', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s8-'));
  const destPath = path.join(tempDir, 'socks5-auth.bin');
  const totalBytes = 4 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 808);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, { fileId: 's8' });
  const socksProxy = await createMockAuthSocks5Proxy({
    username: 'socksUser',
    password: 'socksSecret42',
  });
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await socksProxy.destroyAll();
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const badAuthRes = await megaSmartProxy.fetchChunkViaProxy(
    `${cdn.downloadUrl}/0-65535`,
    `socks5://socksUser:wrongPassword@127.0.0.1:${socksProxy.port}`,
    { connectTimeoutMs: 2500, idleTimeoutMs: 2500, totalTimeoutMs: 5000 }
  );
  assert.equal(badAuthRes.status, 407);
  assert.equal(badAuthRes.isProxyAuthError, true);
  assert.ok(socksProxy.stats.authFailureCount >= 1);

  manager = new MegaSmartProxyManager({
    customProxies: socksProxy.proxyUrl,
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 16,
  });

  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 4,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => ({
      downloadUrl: cdn.downloadUrl,
      size: totalBytes,
    }),
  });

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  assert.ok(socksProxy.stats.authSuccessCount >= 1);
  assert.ok(socksProxy.stats.connectionsHandled >= 1);
  assert.ok(socksProxy.stats.bytesRelayed >= totalBytes);

  await manager.close();
  manager = null;
  await assertZeroLeakedSockets(cdn, [socksProxy], 'Scenario 8');
});

test('Scenario 9: multi-gUrl token pool caps concurrent connections per token <= 7 across 32 proxies with 0 HTTP 429', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s9-'));
  const destPath = path.join(tempDir, 'multi-gurl-32p.bin');
  const totalBytes = 16 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 909);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, {
    fileId: 's9',
    maxConcurrentPerToken: 8,
    responseDelayMs: 45,
  });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 32; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `ptok-${i}`,
        username: `tuser${i}`,
        password: `tpass${i}`,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 64,
    connectTimeoutMs: 2500,
    idleTimeoutMs: 5000,
    totalTimeoutMs: 15000,
  });

  let tokensIssued = 0;
  const startedAt = Date.now();
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 32,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokensIssued += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s9-token-${tokensIssued}`,
        size: totalBytes,
      };
    },
  });
  const elapsedMs = Date.now() - startedAt;

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  assert.equal(cdn.stats.status429Count, 0, `Expected 0 HTTP 429 errors, got ${cdn.stats.status429Count}`);
  assert.ok(
    cdn.stats.tokensSeen.size >= 4,
    `Expected >= 4 distinct gUrl tokens used across 32 proxies, got ${cdn.stats.tokensSeen.size}`
  );
  assert.ok(
    cdn.stats.maxPeakConcurrentAnyToken <= 7,
    `Expected <= 7 concurrent connections per token, observed peak=${cdn.stats.maxPeakConcurrentAnyToken}`
  );
  assert.ok(
    cdn.stats.peakTotalInFlight >= 12,
    `Expected high parallel concurrency across tokens (>= 12 in-flight), got ${cdn.stats.peakTotalInFlight}`
  );
  assert.ok(elapsedMs < 10000, `Expected fast multi-token completion (<10s), got ${elapsedMs}ms`);

  await manager.close();
  manager = null;
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 9');
});

test('Scenario 10: mid-chunk hard proxy crash (socket.destroy / TCP RST) recovers cleanly with 0 lost bytes and 0 uncaught errors', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s10-'));
  const destPath = path.join(tempDir, 'mid-chunk-crash.bin');
  const totalBytes = 12 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 1010);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, { fileId: 's10' });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 12; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `pcrash-${i}`,
        username: `cuser${i}`,
        password: `cpass${i}`,
        crashAfterBytes: i < 3 ? 300 * 1024 + 13 : 0,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
    connectTimeoutMs: 2500,
    idleTimeoutMs: 3000,
    totalTimeoutMs: 12000,
  });

  let tokenSeq = 0;
  const startedAt = Date.now();
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 12,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokenSeq += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s10-t${tokenSeq}`,
        size: totalBytes,
      };
    },
  });
  const elapsedMs = Date.now() - startedAt;

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  const totalCrashes = proxies.slice(0, 3).reduce((sum, p) => sum + p.stats.crashedCount, 0);
  assert.ok(totalCrashes >= 1, `Expected >= 1 mid-chunk hard TCP crash, got ${totalCrashes}`);
  assert.ok(elapsedMs < 6000, `Expected fast recovery from mid-chunk hard crash (<6s), got ${elapsedMs}ms`);

  await manager.close();
  manager = null;
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 10');
});

test('Scenario 11: mid-chunk silent freeze (blackhole after 256 KiB) is evicted and finished cleanly without hanging', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-swarm-s11-'));
  const destPath = path.join(tempDir, 'mid-chunk-freeze.bin');
  const totalBytes = 12 * 1024 * 1024;
  const fixture = createEncryptedFixture(totalBytes, 1111);
  const cdn = await createMockMegaCdnServer(fixture.encrypted, { fileId: 's11' });
  const proxies = [];
  let manager = null;

  t.after(async () => {
    if (manager) {
      await manager.close().catch(() => {});
    }
    await Promise.all(proxies.map((p) => p.destroyAll()));
    await cdn.destroyAll();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  for (let i = 0; i < 12; i += 1) {
    proxies.push(
      await createMockHttpForwardProxy({
        id: `pfreeze-${i}`,
        username: `zuser${i}`,
        password: `zpass${i}`,
        freezeAfterBytes: i < 2 ? 256 * 1024 : 0,
      })
    );
  }

  manager = new MegaSmartProxyManager({
    customProxies: proxies.map((p) => p.proxyLine).join('\n'),
    usePublicProxyFallback: false,
    useDefaultProxyLists: false,
    maxPortsPerIp: 32,
    connectTimeoutMs: 2500,
    idleTimeoutMs: 2500,
    totalTimeoutMs: 12000,
  });

  let tokenSeq = 0;
  const startedAt = Date.now();
  const result = await downloadMegaFileToPath(fixture.meta, destPath, {
    downloadMode: 'proxy-swarm',
    proxyMaxParallelSlots: 12,
    proxyManager: manager,
    requestDownloadUrlImpl: async () => {
      tokenSeq += 1;
      return {
        downloadUrl: `${cdn.baseUrl}/dl/s11-t${tokenSeq}`,
        size: totalBytes,
      };
    },
  });
  const elapsedMs = Date.now() - startedAt;

  const actualSha = await sha256File(destPath);
  assert.equal(actualSha, fixture.expectedSha256);
  assert.equal(result.fileSize, totalBytes);
  const totalFreezes = proxies.slice(0, 2).reduce((sum, p) => sum + p.stats.frozenCount, 0);
  assert.ok(totalFreezes >= 1, `Expected >= 1 mid-chunk silent freeze, got ${totalFreezes}`);
  assert.ok(elapsedMs < 6000, `Expected fast recovery from silent freeze (<6s), got ${elapsedMs}ms`);

  await manager.close();
  manager = null;
  await assertZeroLeakedSockets(cdn, proxies, 'Scenario 11');
});
