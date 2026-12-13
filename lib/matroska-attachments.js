const fs = require('node:fs');

const EBML_ID = 0x1A45DFA3;
const SEGMENT_ID = 0x18538067;
const SEEK_HEAD_ID = 0x114D9B74;
const SEEK_ID = 0x4DBB;
const SEEK_ID_ID = 0x53AB;
const SEEK_POSITION_ID = 0x53AC;
const ATTACHMENTS_ID = 0x1941A469;
const CLUSTER_ID = 0x1F43B675;
const VOID_ID = 0xEC;
const MAX_TOP_LEVEL_ELEMENTS = 256;
const MAX_SEEK_HEAD_BYTES = 64 * 1024;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function readVint(buffer, offset, keepMarker) {
  if (!buffer || !Number.isSafeInteger(offset) || offset < 0 || offset >= buffer.length) return null;
  const first = buffer[offset];
  if (first === undefined || first === 0) return null;
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || offset + length > buffer.length) return null;
  const maskedFirst = first & (0xFF >> length);
  let raw = BigInt(keepMarker ? first : maskedFirst);
  let allOnes = !keepMarker && maskedFirst === (0xFF >> length);
  for (let index = 1; index < length; index++) {
    const byte = buffer[offset + index];
    raw = (raw << 8n) | BigInt(byte);
    if (byte !== 0xFF) allOnes = false;
  }
  if (allOnes) return { value: 0, length, unknown: true };
  if (raw > MAX_SAFE_BIGINT) return null;
  return { value: Number(raw), length, unknown: false };
}

function encodeVint(value, length) {
  if (!Number.isSafeInteger(value) || value < 0 || length < 1 || length > 8) return null;
  if (value >= 2 ** (7 * length) - 1) return null;
  const bytes = Buffer.alloc(length);
  let rest = value;
  for (let index = length - 1; index >= 0; index--) {
    bytes[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  bytes[0] |= 0x80 >> (length - 1);
  return bytes;
}

function voidHeader(headerLength, payloadLength) {
  const single = encodeVint(payloadLength, headerLength - 1);
  if (single) return Buffer.concat([Buffer.from([VOID_ID]), single]);
  for (let sizeLength = 8; sizeLength >= 1; sizeLength--) {
    const filler = headerLength - 2 - 1 - sizeLength;
    if (filler < 0 || filler > 126) continue;
    const size = encodeVint(payloadLength, sizeLength);
    if (!size) continue;
    return Buffer.concat([Buffer.from([VOID_ID, 0x80 | filler]), Buffer.alloc(filler), Buffer.from([VOID_ID]), size]);
  }
  return null;
}

async function readAt(handle, position, length) {
  if (!Number.isSafeInteger(position) || position < 0) return Buffer.alloc(0);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_SEEK_HEAD_BYTES) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function readElementHeader(handle, position, limit = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(position) || position < 0 || position >= limit) return null;
  const maxBytes = Math.min(12, limit - position);
  if (maxBytes <= 0) return null;
  const buffer = await readAt(handle, position, maxBytes);
  const id = readVint(buffer, 0, true);
  if (!id || id.length > 4) return null;
  const size = readVint(buffer, id.length, false);
  if (!size) return null;
  return { id: id.value, position, headerLength: id.length + size.length, size: size.unknown ? null : size.value };
}

function readSafeUint(buffer, start, end) {
  if (end < start || end - start > 8 || end > buffer.length) return null;
  let raw = 0n;
  for (let index = start; index < end; index++) raw = (raw << 8n) | BigInt(buffer[index]);
  if (raw > MAX_SAFE_BIGINT) return null;
  return Number(raw);
}

function seekTargets(buffer, segmentDataStart, segmentEnd) {
  const attachments = [];
  const seekHeads = [];
  let offset = 0;
  while (offset < buffer.length) {
    const id = readVint(buffer, offset, true);
    const size = id && readVint(buffer, offset + id.length, false);
    if (!id || !size || size.unknown) break;
    const start = offset + id.length + size.length;
    const end = start + size.value;
    if (!Number.isSafeInteger(end) || end > buffer.length) break;
    if (id.value === SEEK_ID) {
      let inner = start;
      let seekId = null;
      let seekPosition = null;
      while (inner < end) {
        const childId = readVint(buffer, inner, true);
        const childSize = childId && readVint(buffer, inner + childId.length, false);
        if (!childId || !childSize || childSize.unknown) break;
        const valueStart = inner + childId.length + childSize.length;
        const valueEnd = valueStart + childSize.value;
        if (!Number.isSafeInteger(valueEnd) || valueEnd > end) break;
        const value = readSafeUint(buffer, valueStart, valueEnd);
        if (childId.value === SEEK_ID_ID) seekId = value;
        if (childId.value === SEEK_POSITION_ID) seekPosition = value;
        inner = valueEnd;
      }
      if (seekPosition !== null && seekPosition >= 0) {
        const target = segmentDataStart + seekPosition;
        if (Number.isSafeInteger(target) && target >= segmentDataStart && target < segmentEnd) {
          if (seekId === ATTACHMENTS_ID) attachments.push(target);
          else if (seekId === SEEK_HEAD_ID) seekHeads.push(target);
        }
      }
    }
    offset = end;
  }
  return { attachments, seekHeads };
}

async function findAttachmentVoidPatches(filePath, { open = file => fs.promises.open(file, 'r') } = {}) {
  const handle = await open(filePath);
  try {
    const { size: fileSize } = await handle.stat();
    if (!Number.isSafeInteger(fileSize) || fileSize <= 0) return [];
    const ebml = await readElementHeader(handle, 0, fileSize);
    if (!ebml || ebml.id !== EBML_ID || ebml.size === null) return [];
    const segmentOffset = ebml.headerLength + ebml.size;
    if (!Number.isSafeInteger(segmentOffset) || segmentOffset >= fileSize) return [];
    const segment = await readElementHeader(handle, segmentOffset, fileSize);
    if (!segment || segment.id !== SEGMENT_ID) return [];
    const segmentDataStart = segment.position + segment.headerLength;
    if (!Number.isSafeInteger(segmentDataStart) || segmentDataStart > fileSize) return [];
    const rawSegmentEnd = segment.size === null ? fileSize : segmentDataStart + segment.size;
    const segmentEnd = Number.isSafeInteger(rawSegmentEnd) && rawSegmentEnd >= segmentDataStart
      ? Math.min(fileSize, rawSegmentEnd)
      : fileSize;
    const candidates = new Set();
    const seenSeekHeads = new Set();
    const chainedSeekHeads = [];
    let position = segmentDataStart;
    for (let count = 0; count < MAX_TOP_LEVEL_ELEMENTS && position < segmentEnd; count++) {
      let element;
      try {
        element = await readElementHeader(handle, position, segmentEnd);
      } catch {
        break;
      }
      if (!element || element.size === null || element.id === CLUSTER_ID) break;
      const elementEnd = position + element.headerLength + element.size;
      if (!Number.isSafeInteger(elementEnd) || elementEnd <= position) break;
      if (element.id === ATTACHMENTS_ID) candidates.add(position);
      if (element.id === SEEK_HEAD_ID && element.size <= MAX_SEEK_HEAD_BYTES && elementEnd <= segmentEnd) {
        seenSeekHeads.add(position);
        try {
          const content = await readAt(handle, position + element.headerLength, element.size);
          const found = seekTargets(content, segmentDataStart, segmentEnd);
          for (const target of found.attachments) candidates.add(target);
          for (const target of found.seekHeads) {
            if (!seenSeekHeads.has(target)) chainedSeekHeads.push(target);
          }
        } catch {}
      }
      if (elementEnd > segmentEnd) break;
      position = elementEnd;
    }
    for (const chainedOffset of chainedSeekHeads) {
      if (seenSeekHeads.has(chainedOffset)) continue;
      seenSeekHeads.add(chainedOffset);
      try {
        const chained = await readElementHeader(handle, chainedOffset, segmentEnd);
        if (!chained || chained.id !== SEEK_HEAD_ID || chained.size === null || chained.size > MAX_SEEK_HEAD_BYTES) continue;
        const chainedEnd = chainedOffset + chained.headerLength + chained.size;
        if (!Number.isSafeInteger(chainedEnd) || chainedEnd > segmentEnd) continue;
        const content = await readAt(handle, chainedOffset + chained.headerLength, chained.size);
        const found = seekTargets(content, segmentDataStart, segmentEnd);
        for (const target of found.attachments) candidates.add(target);
      } catch {}
      break;
    }
    const patches = [];
    let lastPatchedEnd = -1;
    for (const candidate of [...candidates].sort((a, b) => a - b)) {
      if (!Number.isSafeInteger(candidate) || candidate < segmentDataStart || candidate >= segmentEnd) continue;
      if (candidate < lastPatchedEnd) continue;
      let element;
      try {
        element = await readElementHeader(handle, candidate, segmentEnd);
      } catch {
        continue;
      }
      if (!element || element.id !== ATTACHMENTS_ID || element.size === null) continue;
      const elementEnd = candidate + element.headerLength + element.size;
      if (!Number.isSafeInteger(elementEnd) || elementEnd > segmentEnd) continue;
      const bytes = voidHeader(element.headerLength, element.size);
      if (bytes && bytes.length === element.headerLength) {
        patches.push({ offset: candidate, bytes });
        lastPatchedEnd = elementEnd;
      }
    }
    return patches;
  } finally {
    await handle.close();
  }
}

function applyPatches(chunk, chunkOffset, patches) {
  let patched = chunk;
  for (const patch of patches) {
    const start = Math.max(patch.offset, chunkOffset);
    const end = Math.min(patch.offset + patch.bytes.length, chunkOffset + chunk.length);
    if (start >= end) continue;
    if (patched === chunk) patched = Buffer.from(chunk);
    patch.bytes.copy(patched, start - chunkOffset, start - patch.offset, end - patch.offset);
  }
  return patched;
}

module.exports = { findAttachmentVoidPatches, applyPatches, __test: { readVint, encodeVint, voidHeader } };
