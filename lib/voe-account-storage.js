function parseLocalizedNumber(raw) {
  const str = String(raw || '').trim();
  if (!str || !/^\d[\d.,]*$/.test(str)) return null;

  const hasComma = str.includes(',');
  const hasDot = str.includes('.');
  let normalized = str;

  if (hasComma && hasDot) {
    const lastComma = str.lastIndexOf(',');
    const lastDot = str.lastIndexOf('.');
    if (lastDot > lastComma) {
      normalized = str.replace(/,/g, '');
    } else {
      normalized = str.replace(/\./g, '').replace(',', '.');
    }
  } else if (hasComma) {
    const parts = str.split(',');
    const isThousands = parts.length > 1
      && /^[1-9]\d{0,2}$/.test(parts[0])
      && parts.slice(1).every(p => p.length === 3 && /^\d{3}$/.test(p));
    if (isThousands) {
      normalized = parts.join('');
    } else if (parts.length === 2) {
      normalized = `${parts[0]}.${parts[1]}`;
    } else {
      return null;
    }
  } else if (hasDot) {
    const parts = str.split('.');
    if (parts.length > 2) {
      const isThousands = /^[1-9]\d{0,2}$/.test(parts[0])
        && parts.slice(1).every(p => p.length === 3 && /^\d{3}$/.test(p));
      if (!isThousands) return null;
      normalized = parts.join('');
    }
  }

  const value = Number(normalized);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function parseStorageAmount(html) {
  const text = String(html).replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;|&#xA0;/gi, ' ').trim();
  const match = text.match(/^([\d.,]+)\s*(B|[KMGTPE]i?B)$/i);
  if (!match) return null;
  const value = parseLocalizedNumber(match[1]);
  if (value === null) return null;
  return { value, unit: match[2].toUpperCase() };
}

function parseVoeAccountStorage(html) {
  const sidebar = String(html || '').match(/<nav\b[^>]*\bid\s*=\s*["']sidebarMenu["'][^>]*>([\s\S]*?)<\/nav\s*>/i)?.[1];
  if (!sidebar) return null;
  let fallback = null;
  let prevEnd = 0;
  for (const match of sidebar.matchAll(/<small\b[^>]*>([\s\S]*?)<\/small\s*>/gi)) {
    const matchIdx = match.index || 0;
    const matchEnd = matchIdx + match[0].length;
    const spans = [...match[1].matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span\s*>/gi)];
    if (spans.length !== 2 || !/\bfloat-end\b/.test(spans[1][1])) {
      prevEnd = matchEnd;
      continue;
    }
    const used = parseStorageAmount(spans[0][2]);
    const total = parseStorageAmount(spans[1][2]);
    if (!used || !total || total.value <= 0) {
      prevEnd = matchEnd;
      continue;
    }

    const contextStart = Math.max(prevEnd, matchIdx - 220);
    const contextRaw = sidebar.slice(contextStart, matchEnd);
    prevEnd = matchEnd;
    const contextText = contextRaw.replace(/<[^>]*>/g, ' ');
    const hasStorageContext = /\b(?:storage|disk|space|speicher)\b/i.test(contextText);
    const hasNonStorageContext = /\b(?:bandwidth|traffic|transfer|download|daily|monthly|bandbreite|datenverkehr)\b/i.test(contextText);

    if (hasNonStorageContext && !hasStorageContext) continue;
    const entry = { used, total, unitBase: 1024 };
    if (hasStorageContext) return entry;
    if (!fallback) fallback = entry;
  }
  return fallback;
}

const STORAGE_UNIT_POWERS = { B: 0, KB: 1, KIB: 1, MB: 2, MIB: 2, GB: 3, GIB: 3, TB: 4, TIB: 4, PB: 5, PIB: 5, EB: 6, EIB: 6 };

function storageAmountBytes(amount, unitBase) {
  const power = STORAGE_UNIT_POWERS[String(amount?.unit || '').toUpperCase()];
  if (power === undefined || !Number.isFinite(amount?.value)) return null;
  return amount.value * unitBase ** power;
}

function getVoeStorageBytes(storage) {
  if (!storage) return null;
  const unitBase = storage.unitBase || 1024;
  const usedBytes = storageAmountBytes(storage.used, unitBase);
  const totalBytes = storageAmountBytes(storage.total, unitBase);
  if (usedBytes === null || totalBytes === null || totalBytes <= 0) return null;
  return { usedBytes, totalBytes, freeBytes: totalBytes - usedBytes };
}

function isVoeStorageFull(storage, fileSize = 0) {
  const bytes = getVoeStorageBytes(storage);
  return bytes !== null && bytes.freeBytes < Math.max(1, Number(fileSize) || 0);
}

module.exports = { parseVoeAccountStorage, getVoeStorageBytes, isVoeStorageFull };
