const { parentPort } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const { encryptChunk } = require('./clouddrop-lease-crypto');

function transferable(buffer) {
  if (buffer.byteOffset === 0 && buffer.buffer.byteLength === buffer.length) return buffer.buffer;
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length);
}

parentPort.on('message', (job) => {
  const started = performance.now();
  const returnPlain = Boolean(job && job.returnPlain && job.data instanceof ArrayBuffer && job.data.byteLength > 0);
  try {
    const { cipher, macs } = encryptChunk({
      aesKey: Buffer.from(job.aesKey),
      nonce: Buffer.from(job.nonce),
      offset: job.offset,
      data: Buffer.from(job.data, 0, job.length),
      segments: job.segments,
    });
    const cipherBuffer = transferable(cipher);
    const macBuffer = transferable(macs);
    const payload = { id: job.id, cipher: cipherBuffer, macs: macBuffer, ms: performance.now() - started };
    const transfer = [cipherBuffer, macBuffer];
    if (returnPlain && job.data instanceof ArrayBuffer) {
      payload.plain = job.data;
      transfer.push(job.data);
    }
    parentPort.postMessage(payload, transfer);
  } catch (error) {
    const payload = { id: job && job.id, error: error && error.message ? error.message : String(error) };
    const transfer = returnPlain && job.data instanceof ArrayBuffer ? [job.data] : [];
    if (transfer.length) payload.plain = job.data;
    parentPort.postMessage(payload, transfer);
  }
});
