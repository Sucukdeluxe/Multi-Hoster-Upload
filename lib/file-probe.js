const fs = require('fs');

const DEFAULT_PROBE_BYTES = 512;
const MAX_PROBE_BYTES = 65536;
const THEORA_MAGIC = Buffer.from([0x80, 0x74, 0x68, 0x65, 0x6F, 0x72, 0x61]);
const VP8_OGG_MAGIC = Buffer.from('OVP80', 'ascii');
const DIRAC_OGG_MAGIC = Buffer.from('BBCD', 'ascii');

const SIGNATURES = [
  { kind: 'mp4-iso', test: (b) => b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp' },
  { kind: 'matroska', test: (b) => b.length >= 4 && b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3 },
  { kind: 'avi', test: (b) => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'AVI ' },
  { kind: 'wav', test: (b) => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WAVE' },
  { kind: 'flv', test: (b) => b.length >= 3 && b.subarray(0, 3).toString('ascii') === 'FLV' },
  { kind: 'asf-wmv', test: (b) => b.length >= 4 && b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xB2 && b[3] === 0x75 },
  { kind: 'mpeg-ps', test: (b) => b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && (b[3] === 0xBA || b[3] === 0xB3) },
  { kind: 'gif', test: (b) => b.length >= 6 && (b.subarray(0, 6).toString('ascii') === 'GIF87a' || b.subarray(0, 6).toString('ascii') === 'GIF89a') },
  { kind: 'mpeg-ts', test: (b) => (b.length >= 377 && b[0] === 0x47 && b[188] === 0x47 && b[376] === 0x47) || (b.length >= 389 && b[4] === 0x47 && b[196] === 0x47 && b[388] === 0x47) },
  { kind: 'mp3', test: (b) => b.length >= 3 && (b.subarray(0, 3).toString('ascii') === 'ID3' || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0)) },
  { kind: 'ogg-video', test: (b) => b.length >= 4 && b.subarray(0, 4).toString('ascii') === 'OggS' && (b.includes(THEORA_MAGIC) || b.includes(VP8_OGG_MAGIC) || b.includes(DIRAC_OGG_MAGIC)) },
  { kind: 'ogg', test: (b) => b.length >= 4 && b.subarray(0, 4).toString('ascii') === 'OggS' },
  { kind: 'jpeg', test: (b) => b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF },
  { kind: 'png', test: (b) => b.length >= 8 && b[0] === 0x89 && b.subarray(1, 4).toString('ascii') === 'PNG' },
  { kind: 'pdf', test: (b) => b.length >= 5 && b.subarray(0, 5).toString('ascii') === '%PDF-' },
  { kind: 'zip', test: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4B && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07) },
  { kind: 'html', test: (b) => {
    const s = b.toString('ascii', 0, Math.min(b.length, 64)).trimStart().toLowerCase();
    return s.startsWith('<!doctype html') || s.startsWith('<html');
  } }
];

const VIDEO_KINDS = new Set(['mp4-iso', 'matroska', 'avi', 'flv', 'asf-wmv', 'mpeg-ps', 'mpeg-ts', 'ogg-video']);

function detectKind(buf) {
  if (!buf || buf.length === 0) return 'empty';
  for (const sig of SIGNATURES) {
    try { if (sig.test(buf)) return sig.kind; } catch {}
  }
  return 'unknown';
}

function isVideoLikeKind(kind) {
  return VIDEO_KINDS.has(kind);
}

async function probeFileHead(filePath, bytes) {
  const want = Number.isFinite(bytes) && bytes > 0
    ? Math.min(MAX_PROBE_BYTES, Math.max(1, Math.floor(bytes)))
    : DEFAULT_PROBE_BYTES;
  let handle = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(want);
    const { bytesRead } = await handle.read(buf, 0, want, 0);
    const slice = buf.subarray(0, bytesRead);
    const kind = detectKind(slice);
    const isVideoLike = isVideoLikeKind(kind) || (kind === 'ogg' && /\.ogv$/i.test(String(filePath || '')));
    return {
      ok: true,
      bytesRead,
      kind,
      isVideoLike,
      headHex: slice.toString('hex')
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err), kind: 'unreadable' };
  } finally {
    if (handle) {
      try { await handle.close(); } catch {}
    }
  }
}

function summarizeFileStat(filePath) {
  try {
    const st = fs.statSync(filePath);
    return {
      size: st.size,
      mtime: st.mtime.toISOString(),
      isFile: st.isFile()
    };
  } catch (err) {
    return { error: err.message };
  }
}

module.exports = { detectKind, isVideoLikeKind, probeFileHead, summarizeFileStat, VIDEO_KINDS, SIGNATURES };
