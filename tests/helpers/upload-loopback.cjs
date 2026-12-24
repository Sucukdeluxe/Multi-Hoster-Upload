'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Agent, buildConnector } = require('undici');

const WORKER_PATH = path.join(__dirname, '..', '..', 'lib', 'upload-stream-worker.js');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

const cleanups = new WeakMap();

function cleanUp(t, action) {
  if (!cleanups.has(t)) {
    const actions = [];
    cleanups.set(t, actions);
    t.after(async () => {
      while (actions.length > 0) await actions.pop()();
    });
  }
  cleanups.get(t).push(action);
}

function createDeferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await wait(10);
  }
  throw new Error('Condition timed out');
}

async function settlesWithin(promise, timeoutMs) {
  const startedAt = performance.now();
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  const outcome = await Promise.race([
    Promise.resolve(promise).then(value => ({ value }), error => ({ error })),
    timeout
  ]);
  clearTimeout(timer);
  return { ...outcome, elapsedMs: performance.now() - startedAt };
}

function createSelfSignedTlsCredentials() {
  const asnLen = (n) => {
    if (n < 128) return Buffer.from([n]);
    const bytes = [];
    let rem = n;
    while (rem > 0) {
      bytes.unshift(rem & 0xff);
      rem >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (tag, val) => Buffer.concat([Buffer.from([tag]), asnLen(val.length), val]);
  const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
  const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sha256Rsa = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), Buffer.from([0x05, 0x00]));
  const cn = seq(tlv(0x31, seq(oid([0x55, 0x04, 0x03]), tlv(0x13, Buffer.from('127.0.0.1')))));
  const validity = seq(tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('350101000000Z')));
  const tbs = seq(tlv(0x02, Buffer.from([0x01])), sha256Rsa, cn, validity, cn, spki);
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, sha256Rsa, tlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const cert = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { key, cert };
}

async function createTempDir(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mhu-upw-reg-'));
  cleanUp(t, () => fsp.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

async function writeRandomFile(dir, name, size) {
  const payload = crypto.randomBytes(size);
  const filePath = path.join(dir, name);
  await fsp.writeFile(filePath, payload);
  return { filePath, payload, fileSize: size };
}

async function listen(t, server, protocol) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanUp(t, () => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  return `${protocol}://127.0.0.1:${server.address().port}`;
}

let tlsCredentials = null;

function startServer(t, handler) {
  return listen(t, http.createServer(handler), 'http');
}

function startTlsServer(t, handler) {
  tlsCredentials ||= createSelfSignedTlsCredentials();
  return listen(t, https.createServer(tlsCredentials, handler), 'https');
}

function startRawServer(t, onSocket) {
  return listen(t, net.createServer(onSocket), 'http');
}

function createLoopbackAgent(t, url) {
  const { port } = new URL(url);
  const connect = buildConnector({ rejectUnauthorized: false });
  const agent = new Agent({
    connect: (options, callback) => connect({ ...options, hostname: '127.0.0.1', port }, callback)
  });
  cleanUp(t, () => agent.destroy());
  return agent;
}

function answerAfterRequest(socket, answer) {
  let head = Buffer.alloc(0);
  let missing = null;
  socket.on('data', chunk => {
    if (missing === null) {
      head = Buffer.concat([head, chunk]);
      const headerEnd = head.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const length = Number(/content-length: *(\d+)/i.exec(head.toString('latin1', 0, headerEnd))[1]);
      missing = length - (head.length - headerEnd - 4);
    } else {
      missing -= chunk.length;
    }
    if (missing <= 0) answer(socket);
  });
}

function multipartFraming(name = 'video.bin') {
  const boundary = '----MhuRegressionBoundary';
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n` +
    'Content-Type: application/octet-stream\r\n\r\n'
  );
  return { boundary, preamble, epilogue: Buffer.from(`\r\n--${boundary}--\r\n`) };
}

function multipartOptions(url, { filePath, fileSize }) {
  const { boundary, preamble, epilogue } = multipartFraming(path.basename(filePath));
  return {
    url,
    method: 'POST',
    mode: 'multipart',
    filePath,
    fileSize,
    preamble,
    epilogue,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(preamble.length + fileSize + epilogue.length)
    }
  };
}

function rawOptions(url, { filePath, fileSize }) {
  return {
    url,
    method: 'PUT',
    mode: 'raw',
    filePath,
    fileSize,
    headers: { 'Content-Length': String(fileSize) }
  };
}

async function writeWorkerScript(dir, prelude) {
  const scriptPath = path.join(dir, `worker-${crypto.randomUUID()}.js`);
  await fsp.writeFile(scriptPath, `'use strict';\n${prelude}\nrequire(${JSON.stringify(WORKER_PATH)});\n`);
  return scriptPath;
}

async function hangingReadWorker(t, dir, { fromOffset = 0 } = {}) {
  const releaseFile = path.join(dir, 'release-reads');
  const hangingFile = path.join(dir, 'hanging-reads');
  const workerPath = await writeWorkerScript(dir, `
    const fs = require('node:fs');
    const originalOpen = fs.promises.open;
    fs.promises.open = async (file, ...rest) => {
      const handle = await originalOpen(file, ...rest);
      if (!String(file).includes('hang')) return handle;
      const originalRead = handle.read.bind(handle);
      handle.read = async (...args) => {
        if (args[3] < ${fromOffset}) return originalRead(...args);
        fs.writeFileSync(${JSON.stringify(hangingFile)}, '');
        while (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return originalRead(...args);
      };
      return handle;
    };
  `);
  const release = () => fsp.writeFile(releaseFile, '');
  cleanUp(t, release);
  return {
    workerPath,
    release,
    waitUntilHanging: () => waitFor(() => fsp.access(hangingFile).then(() => true, () => false))
  };
}

module.exports = {
  WORKER_PATH,
  wait,
  sha256,
  cleanUp,
  createDeferred,
  waitFor,
  settlesWithin,
  createTempDir,
  writeRandomFile,
  startServer,
  startTlsServer,
  startRawServer,
  createLoopbackAgent,
  answerAfterRequest,
  multipartFraming,
  multipartOptions,
  rawOptions,
  writeWorkerScript,
  hangingReadWorker
};
