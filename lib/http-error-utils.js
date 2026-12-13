'use strict';

const UNDICI_HTTP_PARSER_SYMBOL = Symbol.for('undici.error.UND_ERR_HTTP_PARSER');
const DEFAULT_LENIENT_HOST_TTL_MS = 30 * 60 * 1000;
const MAX_LENIENT_HOSTS = 256;

const HTTP_PARSER_MSG_RE = /response does not match the http\/1(?:\.1)? protocol|missing expected cr|invalid header|parse error/i;
const CONTENT_LENGTH_MISMATCH_MSG_RE = /response body length does not match content-length header/i;
const PREMATURE_CLOSE_MSG_RE = /premature close/i;

const lenientHosts = new Map();

function isAbortLikeError(err) {
  if (!err || typeof err !== 'object') {
    return false;
  }
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

function walkErrorChain(err, predicate, maxDepth = 8) {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const seen = new Set();
  let cur = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < maxDepth && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (predicate(cur)) {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

function isHttpParserError(err) {
  if (!err || typeof err !== 'object' || isAbortLikeError(err)) {
    return false;
  }
  return walkErrorChain(err, (cur) => {
    if (cur.name === 'HTTPParserError') {
      return true;
    }
    if (cur[UNDICI_HTTP_PARSER_SYMBOL] === true) {
      return true;
    }
    if (typeof cur.code === 'string') {
      const upper = cur.code.trim().toUpperCase();
      if (upper.startsWith('HPE_') || upper === 'UND_ERR_HTTP_PARSER') {
        return true;
      }
    }
    if (typeof cur.message === 'string' && HTTP_PARSER_MSG_RE.test(cur.message)) {
      return true;
    }
    return false;
  });
}

function isContentLengthMismatchError(err) {
  if (!err || typeof err !== 'object' || isAbortLikeError(err)) {
    return false;
  }
  return walkErrorChain(err, (cur) => {
    if (cur.name === 'ResponseContentLengthMismatchError') {
      return true;
    }
    if (typeof cur.code === 'string' && cur.code.trim().toUpperCase() === 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH') {
      return true;
    }
    if (typeof cur.message === 'string' && CONTENT_LENGTH_MISMATCH_MSG_RE.test(cur.message)) {
      return true;
    }
    return false;
  });
}

function isPrematureCloseError(err) {
  if (!err || typeof err !== 'object' || isAbortLikeError(err)) {
    return false;
  }
  return walkErrorChain(err, (cur) => {
    if (typeof cur.code === 'string') {
      const upper = cur.code.trim().toUpperCase();
      if (upper === 'ERR_STREAM_PREMATURE_CLOSE' || upper === 'UND_ERR_HEADERS_OVERFLOW') {
        return true;
      }
    }
    if (typeof cur.message === 'string' && PREMATURE_CLOSE_MSG_RE.test(cur.message)) {
      return true;
    }
    return false;
  });
}

function isHttpProtocolOrLengthError(err) {
  return isHttpParserError(err) || isContentLengthMismatchError(err);
}

function extractHostKey(urlOrHost) {
  if (typeof urlOrHost !== 'string') {
    return '';
  }
  const trimmed = urlOrHost.trim();
  if (!trimmed) {
    return '';
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return String(parsed.host || '').toLowerCase();
    } catch {
      return '';
    }
  }
  return trimmed.toLowerCase();
}

function markLenientHttpHost(urlOrHost, ttlMs = DEFAULT_LENIENT_HOST_TTL_MS) {
  const key = extractHostKey(urlOrHost);
  if (!key) {
    return false;
  }
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_LENIENT_HOST_TTL_MS;
  const expiresAt = Date.now() + effectiveTtl;
  if (lenientHosts.has(key)) {
    lenientHosts.delete(key);
  } else if (lenientHosts.size >= MAX_LENIENT_HOSTS) {
    const oldestKey = lenientHosts.keys().next().value;
    if (oldestKey !== undefined) {
      lenientHosts.delete(oldestKey);
    }
  }
  lenientHosts.set(key, expiresAt);
  return true;
}

function isLenientHttpHost(urlOrHost) {
  const key = extractHostKey(urlOrHost);
  if (!key) {
    return false;
  }
  const expiresAt = lenientHosts.get(key);
  if (expiresAt === undefined) {
    return false;
  }
  if (Date.now() >= expiresAt) {
    lenientHosts.delete(key);
    return false;
  }
  return true;
}

function clearLenientHttpHosts() {
  lenientHosts.clear();
}

function getLenientHttpHostsCount() {
  const now = Date.now();
  for (const [k, exp] of lenientHosts.entries()) {
    if (now >= exp) {
      lenientHosts.delete(k);
    }
  }
  return lenientHosts.size;
}

module.exports = {
  UNDICI_HTTP_PARSER_SYMBOL,
  DEFAULT_LENIENT_HOST_TTL_MS,
  walkErrorChain,
  isHttpParserError,
  isContentLengthMismatchError,
  isPrematureCloseError,
  isHttpProtocolOrLengthError,
  extractHostKey,
  markLenientHttpHost,
  isLenientHttpHost,
  clearLenientHttpHosts,
  getLenientHttpHostsCount,
};
