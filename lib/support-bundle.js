const fs = require('fs');

const CRED_KEYS = new Set([
  'password',
  'apiKey',
  'realDebridApiKey',
  'customProxiesEnc',
  'customProxyUrlEnc',
  'smartProxyConfig',
  'fileKeyHex',
  'nonceHex',
  'token',
  'cookie',
  'sessionId',
  'webhookUrl',
  'diagToken'
]);
const SENSITIVE_KEY_RE = /password|passwd|api[_-]?key|token|cookie|sess(?:ion)?(?:id|_id)?|secret|authorization|credential|connectioncode|webhookurl|encryptedkey|privatekey|customproxiesenc|customproxyurlenc|smartproxyconfig|filekeyhex|noncehex|^key$/i;
const REDACTED = '<redacted>';
const REDACTED_PROXY_URL = '<redacted-proxy-url>';
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const COMPILED_REDACTOR_SYMBOL = Symbol.for('mhu.supportBundle.compiledRedactor');

const MULTILINE_PROXY_KEYS = new Set(['customProxiesEnc', 'smartProxyConfig']);
const URL_SECRET_QUERY_PARAMS = new Set([
  'key',
  'api_key',
  'apikey',
  'token',
  'access_token',
  'auth',
  'password',
  'pass',
  'secret'
]);

function isSensitiveKey(key) {
  return typeof key === 'string' && (CRED_KEYS.has(key) || SENSITIVE_KEY_RE.test(key));
}

function addSecretIfNonTrivial(out, value) {
  if (typeof value === 'string' && value.length >= 6) {
    out.add(value);
    if (value.includes('"') || value.includes('\\')) {
      const escaped = JSON.stringify(value).slice(1, -1);
      if (escaped.length >= 6) out.add(escaped);
    }
  }
}

function safeDecodeSecretUri(value) {
  if (typeof value !== 'string' || !value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractMegaFragmentSecrets(rawText, out) {
  if (typeof rawText !== 'string' || !rawText) return;
  const modernRe = /(?:https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:file|folder|embed)\/[A-Za-z0-9_-]+|mega:\/\/[^\s"'`<>#]+)#([^/\s"'`<>]+)/gi;
  let match;
  while ((match = modernRe.exec(rawText)) !== null) {
    addSecretIfNonTrivial(out, match[1]);
  }
  const legacyRe = /https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#F?![A-Za-z0-9_-]+!([^\s"'`<>]+)/gi;
  while ((match = legacyRe.exec(rawText)) !== null) {
    addSecretIfNonTrivial(out, match[1]);
  }
}

function extractUrlSecrets(rawUrl, out, includeWholeUrl = true) {
  if (typeof rawUrl !== 'string') return;
  const trimmed = rawUrl.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return;
  if (includeWholeUrl) addSecretIfNonTrivial(out, trimmed);
  const candidate = /^#\s*https?:\/\//i.test(trimmed) ? trimmed.replace(/^#\s*/, '').trim() : trimmed;
  if (includeWholeUrl && candidate !== trimmed) addSecretIfNonTrivial(out, candidate);
  extractMegaFragmentSecrets(candidate, out);
  try {
    const parsed = new URL(candidate);
    if (parsed.password) {
      addSecretIfNonTrivial(out, parsed.password);
      addSecretIfNonTrivial(out, safeDecodeSecretUri(parsed.password));
    }
    for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
      if (URL_SECRET_QUERY_PARAMS.has(String(paramKey || '').toLowerCase())) {
        addSecretIfNonTrivial(out, paramValue);
      }
    }
  } catch {}
}

function extractProxyLineSecrets(rawText, out) {
  if (typeof rawText !== 'string' || !rawText) return;
  const lines = rawText.replace(/^\uFEFF/, '').split(/[\r\n]+/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#\s*https?:\/\//i.test(trimmed)) {
      extractUrlSecrets(trimmed, out, true);
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    if (/^https?:\/\//i.test(trimmed)) {
      let isFeedUrl = false;
      try {
        const parsed = new URL(trimmed);
        isFeedUrl = Boolean((parsed.pathname && parsed.pathname !== '/') || parsed.search);
      } catch {}
      extractUrlSecrets(trimmed, out, isFeedUrl);
    }
    let rest = trimmed;
    if (rest.startsWith('*')) {
      rest = rest.slice(1);
    } else {
      const schemeIdx = rest.indexOf('://');
      if (schemeIdx > 0) {
        rest = rest.slice(schemeIdx + 3);
        if (rest.endsWith('/')) rest = rest.slice(0, -1);
      }
    }
    if (!rest) continue;
    if (rest.includes('@')) {
      const lastAt = rest.lastIndexOf('@');
      const leftOfLast = rest.slice(0, lastAt);
      const rightOfLast = rest.slice(lastAt + 1);
      if (/^(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/.test(rightOfLast)) {
        const colonIdx = leftOfLast.indexOf(':');
        if (colonIdx >= 0) {
          const rawPass = leftOfLast.slice(colonIdx + 1);
          addSecretIfNonTrivial(out, rawPass);
          addSecretIfNonTrivial(out, safeDecodeSecretUri(rawPass));
        }
      } else {
        const firstAt = rest.indexOf('@');
        const rightOfFirst = rest.slice(firstAt + 1);
        const authColonIdx = rightOfFirst.indexOf(':');
        if (authColonIdx >= 0) {
          addSecretIfNonTrivial(out, rightOfFirst);
          const b64Pass = rightOfFirst.slice(authColonIdx + 1);
          addSecretIfNonTrivial(out, b64Pass);
          if (b64Pass && /^[A-Za-z0-9+/=_-]+$/.test(b64Pass)) {
            try {
              const decoded = Buffer.from(b64Pass.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
              addSecretIfNonTrivial(out, decoded);
            } catch {}
          }
        }
      }
    } else if (!rest.startsWith('[')) {
      const parts = rest.split(':');
      if (parts.length >= 4 && /^\d{1,5}$/.test(parts[1])) {
        const pass = parts.slice(3).join(':');
        addSecretIfNonTrivial(out, `${parts[2]}:${pass}`);
        addSecretIfNonTrivial(out, pass);
      }
    }
  }
}

function buildSecretMatcher(secrets) {
  const unique = [];
  const seen = new Set();
  if (secrets && typeof secrets[Symbol.iterator] === 'function') {
    for (const s of secrets) {
      if (typeof s === 'string' && s.length >= 6 && !seen.has(s)) {
        seen.add(s);
        unique.push(s);
      }
    }
  }
  if (unique.length === 0) return null;

  const edgeCode = [-1];
  const edgeNext = [0];
  const edgeMap = [null];
  const matchLen = [0];

  const getChild = (state, code) => {
    const ec = edgeCode[state];
    if (ec === code) return edgeNext[state];
    if (ec === -2) return edgeMap[state].get(code);
    return undefined;
  };

  const setChild = (state, code, nextState) => {
    const ec = edgeCode[state];
    if (ec === -1) {
      edgeCode[state] = code;
      edgeNext[state] = nextState;
      return;
    }
    if (ec === -2) {
      edgeMap[state].set(code, nextState);
      return;
    }
    const map = new Map();
    map.set(ec, edgeNext[state]);
    map.set(code, nextState);
    edgeCode[state] = -2;
    edgeNext[state] = 0;
    edgeMap[state] = map;
  };

  for (const secret of unique) {
    let state = 0;
    for (let i = 0; i < secret.length; i++) {
      const code = secret.charCodeAt(i);
      let nextState = getChild(state, code);
      if (nextState === undefined) {
        nextState = edgeCode.length;
        setChild(state, code, nextState);
        edgeCode.push(-1);
        edgeNext.push(0);
        edgeMap.push(null);
        matchLen.push(0);
      }
      state = nextState;
    }
    if (secret.length > matchLen[state]) {
      matchLen[state] = secret.length;
    }
  }

  const nodeCount = edgeCode.length;
  const fail = new Int32Array(nodeCount);
  const outLen = Int32Array.from(matchLen);
  const queue = [];
  let qHead = 0;

  const rootAscii = new Int32Array(128);
  const rootOther = new Map();
  const rootEc = edgeCode[0];
  if (rootEc === -2) {
    for (const [code, nextState] of edgeMap[0]) {
      fail[nextState] = 0;
      queue.push(nextState);
      if (code < 128) rootAscii[code] = nextState;
      else rootOther.set(code, nextState);
    }
  } else if (rootEc >= 0) {
    const nextState = edgeNext[0];
    fail[nextState] = 0;
    queue.push(nextState);
    if (rootEc < 128) rootAscii[rootEc] = nextState;
    else rootOther.set(rootEc, nextState);
  }

  const linkChild = (current, code, nextState) => {
    let fallback = fail[current];
    while (fallback !== 0 && getChild(fallback, code) === undefined) {
      fallback = fail[fallback];
    }
    const target = fallback === 0
      ? (code < 128 ? rootAscii[code] : (rootOther.get(code) || 0))
      : (getChild(fallback, code) || 0);
    fail[nextState] = target;
    if (outLen[target] > outLen[nextState]) {
      outLen[nextState] = outLen[target];
    }
    queue.push(nextState);
  };

  while (qHead < queue.length) {
    const current = queue[qHead++];
    const ec = edgeCode[current];
    if (ec === -2) {
      for (const [code, nextState] of edgeMap[current]) {
        linkChild(current, code, nextState);
      }
    } else if (ec >= 0) {
      linkChild(current, ec, edgeNext[current]);
    }
  }

  return function replaceSecrets(text, replacement = REDACTED) {
    if (typeof text !== 'string' || text.length < 6) return text;
    let state = 0;
    let intervals = null;
    const len = text.length;
    for (let i = 0; i < len; i++) {
      const code = text.charCodeAt(i);
      if (state === 0) {
        state = code < 128 ? rootAscii[code] : (rootOther.get(code) || 0);
      } else {
        let nextState = getChild(state, code);
        while (nextState === undefined && state !== 0) {
          state = fail[state];
          if (state === 0) {
            nextState = code < 128 ? rootAscii[code] : (rootOther.get(code) || 0);
            break;
          }
          nextState = getChild(state, code);
        }
        state = nextState || 0;
      }
      const mLen = outLen[state];
      if (mLen > 0) {
        const start = i - mLen + 1;
        const end = i + 1;
        if (intervals === null) {
          intervals = [start, end];
        } else {
          let lastIdx = intervals.length - 2;
          if (start < intervals[lastIdx + 1]) {
            while (lastIdx >= 0 && start < intervals[lastIdx]) {
              intervals.pop();
              intervals.pop();
              lastIdx -= 2;
            }
            if (lastIdx >= 0 && start < intervals[lastIdx + 1]) {
              if (end > intervals[lastIdx + 1]) intervals[lastIdx + 1] = end;
            } else {
              intervals.push(start, end);
            }
          } else {
            intervals.push(start, end);
          }
        }
      }
    }
    if (intervals === null) return text;
    let out = '';
    let cursor = 0;
    for (let j = 0; j < intervals.length; j += 2) {
      const start = intervals[j];
      const end = intervals[j + 1];
      if (start > cursor) out += text.slice(cursor, start);
      out += replacement;
      cursor = end;
    }
    if (cursor < len) out += text.slice(cursor);
    return out;
  };
}

const HOST_EXACT_RE = /^(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;
const HOST_PREFIX_RE = /^(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\])(?::\d{1,5})?(?:[/?#)\]},;'"`]|$)/;
const HOST_PORT_SLASH_RE = /^(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\]):\d{1,5}\//;

function scrubSingleAtCandidate(segment, keepUsername, authReplacement) {
  if (!segment.includes('@')) return segment;
  const schemeIdx = segment.indexOf('://');
  if (schemeIdx > 0) {
    let schemeStart = schemeIdx;
    while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(segment[schemeStart - 1])) {
      schemeStart--;
    }
    if (schemeStart < schemeIdx && /[A-Za-z]/.test(segment[schemeStart])) {
      const prefix = segment.slice(0, schemeStart);
      const scheme = segment.slice(schemeStart, schemeIdx + 3);
      const rest = segment.slice(schemeIdx + 3);
      for (let atIdx = rest.lastIndexOf('@'); atIdx > 0; atIdx = rest.lastIndexOf('@', atIdx - 1)) {
        const left = rest.slice(0, atIdx);
        const right = rest.slice(atIdx + 1);
        if (right.startsWith('<redacted>') || !HOST_PREFIX_RE.test(right)) continue;
        if (HOST_PORT_SLASH_RE.test(left)) continue;
        const slashIdx = left.indexOf('/');
        const colonIdx = left.indexOf(':');
        if (slashIdx >= 0 && (colonIdx < 0 || colonIdx > slashIdx)) continue;
        if (keepUsername) {
          if (colonIdx >= 0) {
            return `${prefix}${scheme}${left.slice(0, colonIdx + 1)}${authReplacement}@${right}`;
          }
        } else {
          return `${prefix}${scheme}${authReplacement}@${right}`;
        }
      }
      return segment;
    }
  }

  let leadLen = 0;
  while (leadLen < segment.length && '("\'[{;*,'.includes(segment[leadLen])) {
    leadLen++;
  }
  let prefix = segment.slice(0, leadLen);
  let rest = segment.slice(leadLen);
  const eqIdx = rest.indexOf('=');
  const firstColonIdx = rest.indexOf(':');
  if (eqIdx > 0 && (firstColonIdx < 0 || eqIdx < firstColonIdx) && /^[A-Za-z0-9_.-]+$/.test(rest.slice(0, eqIdx))) {
    prefix += rest.slice(0, eqIdx + 1);
    rest = rest.slice(eqIdx + 1);
  }
  let tailStart = rest.length;
  while (tailStart > 0 && ')]},;\'"`'.includes(rest[tailStart - 1])) {
    tailStart--;
  }
  const suffix = rest.slice(tailStart);
  const core = rest.slice(0, tailStart);
  const atIdx = core.lastIndexOf('@');
  if (atIdx <= 0) return segment;
  const left = core.slice(0, atIdx);
  const right = core.slice(atIdx + 1);
  if (!HOST_EXACT_RE.test(right)) return segment;
  const colonIdx = left.indexOf(':');
  if (colonIdx <= 0) return segment;
  const user = left.slice(0, colonIdx);
  if (user.includes('/') || user.includes('@') || /\s/.test(user)) return segment;
  if (keepUsername) {
    return `${prefix}${left.slice(0, colonIdx + 1)}${authReplacement}@${right}${suffix}`;
  }
  return `${prefix}${authReplacement}@${right}${suffix}`;
}

function scrubAtProxyToken(token, keepUsername, authReplacement) {
  if (!token.includes('@')) return token;
  if (token.includes(',')) {
    const parts = token.split(',');
    const atCount = parts.filter(part => part.includes('@')).length;
    if (atCount > 1) {
      return parts.map(part => scrubSingleAtCandidate(part, keepUsername, authReplacement)).join(',');
    }
  }
  return scrubSingleAtCandidate(token, keepUsername, authReplacement);
}

function scrubProxyCredentials(value, options = {}) {
  if (typeof value !== 'string' || !value) return value;
  const keepUsername = options.keepUsername === true;
  const authReplacement = typeof options.authReplacement === 'string' && options.authReplacement
    ? options.authReplacement
    : REDACTED;
  const proxyUrls = Array.isArray(options.proxyUrls) ? options.proxyUrls : [];
  let out = value;
  for (const rawUrl of proxyUrls) {
    if (typeof rawUrl !== 'string') continue;
    const trimmed = rawUrl.trim();
    if (trimmed.length >= 8 && out.includes(trimmed)) {
      out = out.split(trimmed).join(REDACTED_PROXY_URL);
    }
    if (trimmed.startsWith('#')) {
      const stripped = trimmed.replace(/^#\s*/, '').trim();
      if (stripped.length >= 8 && out.includes(stripped)) {
        out = out.split(stripped).join(REDACTED_PROXY_URL);
      }
    }
  }
  out = out
    .replace(/https?:\/\/[^\s"'`<>]+/gi, (match) => (
      /\/proxy\/list\/download|download_proxies/i.test(match) ? REDACTED_PROXY_URL : match
    ))
    .replace(
      /(^|[\s"'`(=[,{;*]|\/\/)((?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\]):\d{2,5})@[A-Za-z0-9+/=_-]*:[A-Za-z0-9+/=_-]+(?=$|[\s"'`<>)\]},;])/g,
      '$1$2@' + REDACTED
    );
  if (out.includes('@')) {
    out = out.replace(/(^|[:=([,{;\s])"((?:\\.|[^"\\\r\n])*)"/g, (full, p1, inner) => {
      if (!inner.includes('@')) return full;
      const singleScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(inner) && inner.indexOf('://') === inner.lastIndexOf('://');
      const noSpace = !/\s/.test(inner);
      const bareHostTail = !inner.includes('://') && /@(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/.test(inner);
      if (noSpace || singleScheme || bareHostTail) {
        return `${p1}"${scrubAtProxyToken(inner, keepUsername, authReplacement)}"`;
      }
      return full;
    });
    out = out.replace(/[^\s<>]+/g, token => scrubAtProxyToken(token, keepUsername, authReplacement));
    out = out.replace(
      /(^|[\s"'`(=[,{;])([a-z][a-z0-9+.-]*:\/\/)([^\s/:@"'`<>]+:)([^\r\n<>]*?)(@(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\]):\d{1,5})(?=$|[\s"'`<>)\]},;/])/gi,
      (match, p1, scheme, userColon, pass, hostAt) => {
        if (pass.includes('://') || pass.includes(authReplacement) || pass.includes(REDACTED)) return match;
        if (/^\d{1,5}(?:[\s/]|$)/.test(pass)) return match;
        return keepUsername
          ? `${p1}${scheme}${userColon}${authReplacement}${hostAt}`
          : `${p1}${scheme}${authReplacement}${hostAt}`;
      }
    );
  }
  out = out
    .replace(
      /(")((?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost):\d{2,5}:)[^\s"\\<>:]+:(?:\\.|[^"\\\r\n<>])+(")/g,
      '$1$2' + REDACTED + '$3'
    )
    .replace(
      /(')((?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost):\d{2,5}:)[^\s'\\<>:]+:(?:\\.|[^'\\\r\n<>])+(')/g,
      '$1$2' + REDACTED + '$3'
    )
    .replace(
      /(^|[\s(`=[,{;*]|\/\/)((?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost):\d{2,5}:)[^\s<>:]+:[^\s<>]+/g,
      (match, p1, p2) => {
        const tailMatch = match.match(/(?:(?<!\\)["'`][)\]},;]*|[)\]},;]+)$/);
        const tail = tailMatch ? tailMatch[0] : '';
        return `${p1}${p2}${REDACTED}${tail}`;
      }
    );
  return out;
}

function scrubInlineCredentials(value) {
  if (typeof value !== 'string' || !value) return value;
  return scrubProxyCredentials(value, { keepUsername: true })
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:file|folder|embed)\/[A-Za-z0-9_-]+)#[^/\s"'`<>]+/gi, '$1#' + REDACTED)
    .replace(/(mega:\/\/[^\s"'`<>#]+)#[^/\s"'`<>]+/gi, '$1#' + REDACTED)
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#F?![A-Za-z0-9_-]+)![^\s"'`<>]+/gi, '$1!' + REDACTED);
}

function applyPatternRedaction(text, options = {}) {
  if (typeof text !== 'string' || !text) return text;
  const keepUsername = options.keepUsername !== false;
  const redactPaths = options.redactPaths !== false;
  let out = text;
  if (redactPaths) {
    out = out
      .replace(/("(?:file|fileName|stagedFile|sourceFile|targetFile|path|[A-Za-z0-9_]*Path)"\s*:\s*")[^"]*(")/gi, '$1<redacted-path>$2')
      .replace(/\b[A-Za-z]:(?:\\+|\/+)[^\r\n"'<>|]*?(?=\s+(?:trigger|error|outcome|hoster|attempt|status|code)=|\r?\n|$|["'])/gi, '<redacted-path>')
      .replace(/\\{2,}[A-Za-z0-9._$-]+\\+[^\r\n"'<>|]*?(?=\s+(?:trigger|error|outcome|hoster|attempt|status|code)=|\r?\n|$|["'])/g, '<redacted-path>');
  }
  out = out.replace(/https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/gi, 'https://discord.com/api/webhooks/' + REDACTED);
  out = scrubProxyCredentials(out, { keepUsername })
    .replace(/cdmhu_[A-Za-z0-9_-]{12,}/gi, 'cdmhu_' + REDACTED)
    .replace(/\bcd_[A-Za-z0-9_-]{12,}\b/gi, 'cd_' + REDACTED)
    .replace(/media-mcp:v1:[A-Za-z0-9_-]+/gi, REDACTED)
    .replace(/\bMHU[12][:-][A-Za-z0-9+/=_-]{6,}/g, REDACTED)
    .replace(/\benc:v1:[A-Za-z0-9+/=_-]+/g, REDACTED)
    .replace(/("authorization"\s*:\s*"(?:bearer|basic)\s+)(?:\\.|[^"\\])+(")/gi, '$1' + REDACTED + '$2')
    .replace(/(authorization\s*:\s*(?:bearer|basic)\s+)\S+/gi, '$1' + REDACTED)
    .replace(/\b(bearer|basic)\s+(?!<redacted>|cdmhu_<redacted>)\S+/gi, '$1 ' + REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED)
    .replace(/([?&](?:api_?key|key|token|access_token|password|pass|secret|auth)=)[^\s&"'`]+/gi, '$1' + REDACTED)
    .replace(/("?\b(?:api[_-]?key|apikey|password|passwd|secret|(?:access|refresh|auth|session)[_-]?token|token|sessionid|session|connectioncode|encryptedkey|privatekey)"?\s*[:=]\s*")(?!<redacted>|cdmhu_<redacted>|cd_<redacted>|<redacted-proxy-url>)(?:\\.|[^"\\\r\n]){6,}(")/gi, '$1' + REDACTED + '$2')
    .replace(/('?\b(?:api[_-]?key|apikey|password|passwd|secret|(?:access|refresh|auth|session)[_-]?token|token|sessionid|session|connectioncode|encryptedkey|privatekey)'?\s*[:=]\s*')(?!<redacted>|cdmhu_<redacted>|cd_<redacted>|<redacted-proxy-url>)(?:\\.|[^'\\\r\n]){6,}(')/gi, '$1' + REDACTED + '$2')
    .replace(/(\b(?:api[_-]?key|apikey|password|passwd|secret|(?:access|refresh|auth|session)[_-]?token|token|sessionid|session|connectioncode|encryptedkey|privatekey)\s*[:=]\s*)(?!<redacted>|cdmhu_<redacted>|cd_<redacted>|<redacted-proxy-url>|["'])[^\s,;}"'\r\n]{6,}/gi, '$1' + REDACTED)
    .replace(/(\bset-cookie:|\bcookie:)\s*\S[^\n]*/gi, '$1 ' + REDACTED)
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:file|folder|embed)\/[A-Za-z0-9_-]+)#[^/\s"'`<>]+/gi, '$1#' + REDACTED)
    .replace(/(mega:\/\/[^\s"'`<>#]+)#[^/\s"'`<>]+/gi, '$1#' + REDACTED)
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#F?![A-Za-z0-9_-]+)![^\s"'`<>]+/gi, '$1!' + REDACTED)
    .replace(/(\bsess(?:_?id)?\b["'=:\s]+)[A-Za-z0-9._\-]{8,}/gi, '$1' + REDACTED);
  return out;
}

function compileRedactor(secrets, options = {}) {
  if (typeof secrets === 'function' && secrets[COMPILED_REDACTOR_SYMBOL]) {
    return secrets;
  }
  const replaceSecrets = buildSecretMatcher(secrets);
  const redactText = (text) => {
    if (typeof text !== 'string' || !text) return text;
    const afterSecrets = replaceSecrets ? replaceSecrets(text, REDACTED) : text;
    return applyPatternRedaction(afterSecrets, options);
  };
  redactText[COMPILED_REDACTOR_SYMBOL] = true;
  redactText.replaceSecrets = replaceSecrets || ((text) => text);
  redactText.redactText = redactText;
  return redactText;
}

function sanitizeConfig(config) {
  if (!config || typeof config !== 'object') return config;
  const clone = JSON.parse(JSON.stringify(config));
  const scrubOpts = { redactPaths: false };
  (function walk(o) {
    if (!o) return;
    if (Array.isArray(o)) {
      for (let i = 0; i < o.length; i++) {
        if (typeof o[i] === 'string' && o[i]) o[i] = applyPatternRedaction(o[i], scrubOpts);
        else walk(o[i]);
      }
      return;
    }
    if (typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      if (isSensitiveKey(k) && typeof o[k] === 'string' && o[k]) o[k] = REDACTED;
      else if (typeof o[k] === 'string' && o[k]) o[k] = applyPatternRedaction(o[k], scrubOpts);
      else walk(o[k]);
    }
  })(clone);
  return clone;
}

function collectSecretValues(config) {
  const out = new Set();
  const seen = new WeakSet();
  (function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 24) return;
    if (seen.has(o)) return;
    seen.add(o);
    if (Array.isArray(o)) {
      for (const e of o) walk(e, depth + 1);
      return;
    }
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (isSensitiveKey(k) && typeof v === 'string') {
        if (MULTILINE_PROXY_KEYS.has(k)) {
          if (v.length <= 512) addSecretIfNonTrivial(out, v);
          extractProxyLineSecrets(v, out);
        } else {
          addSecretIfNonTrivial(out, v);
          if (k === 'customProxyUrlEnc' || k === 'webhookUrl') {
            extractUrlSecrets(v, out, true);
          }
        }
      } else if (k === 'rawUrl' && typeof v === 'string') {
        extractUrlSecrets(v, out, false);
        extractProxyLineSecrets(v, out);
      } else {
        walk(v, depth + 1);
      }
    }
  })(config, 0);
  return Array.from(out);
}

function redactLogText(text, secrets, options = {}) {
  if (typeof text !== 'string' || !text) return text;
  if (typeof secrets === 'function' && secrets[COMPILED_REDACTOR_SYMBOL]) {
    return secrets(text);
  }
  const redact = compileRedactor(secrets, options);
  return redact(text);
}

function valueScrub(value, secrets) {
  if (value === null || value === undefined) return value;
  const compiled = compileRedactor(secrets);
  const replaceSecrets = compiled.replaceSecrets;
  const scrubOpts = { redactPaths: false };
  const seen = new WeakSet();
  const walk = (node, depth) => {
    if (depth > 24) return '[truncated]';
    if (typeof node === 'string') return applyPatternRedaction(replaceSecrets(node, REDACTED), scrubOpts);
    if (!node || typeof node !== 'object') return node;
    if (seen.has(node)) return '[circular]';
    seen.add(node);
    if (Array.isArray(node)) {
      return node.map(item => walk(item, depth + 1));
    }
    const out = {};
    for (const key of Object.keys(node)) {
      out[key] = walk(node[key], depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

async function collectFileSnapshot(filePath, label, maxBytes, options) {
  const includePath = !options || options.includePath !== false;
  const signal = options?.signal;
  if (!filePath) return { text: `=== ${label} ===\n<no path configured>\n\n`, sizeBytes: null };
  let stat;
  let file;
  try {
    signal?.throwIfAborted();
    let lstat;
    try {
      lstat = await fs.promises.lstat(filePath);
    } catch (err) {
      signal?.throwIfAborted();
      const context = includePath ? ` (${filePath})` : '';
      const message = err?.code === 'ENOENT' ? '<file does not exist yet>' : `<stat error: ${err.message}>`;
      return { text: `=== ${label}${context} ===\n${message}\n\n`, sizeBytes: null };
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      const context = includePath ? ` (${filePath})` : '';
      const message = lstat.isSymbolicLink() ? '<read error: Symbolic links are not allowed>' : '<read error: Not a regular file>';
      return { text: `=== ${label}${context} ===\n${message}\n\n`, sizeBytes: null };
    }
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      file = await fs.promises.open(filePath, openFlags);
      stat = await file.stat();
    } catch (err) {
      signal?.throwIfAborted();
      const context = includePath ? ` (${filePath})` : '';
      const message = err?.code === 'ENOENT' ? '<file does not exist yet>' : `<stat error: ${err.message}>`;
      return { text: `=== ${label}${context} ===\n${message}\n\n`, sizeBytes: null };
    }
    const cap = Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.min(MAX_SNAPSHOT_BYTES, Math.max(1, Math.floor(maxBytes)))
      : 5 * 1024 * 1024;
    let content;
    try {
      signal?.throwIfAborted();
      if (!stat.isFile()) throw new Error('Not a regular file');
      if (lstat.ino && stat.ino && (stat.ino !== lstat.ino || stat.dev !== lstat.dev)) {
        throw new Error('File identity changed during open');
      }
      const size = Math.min(stat.size, cap);
      const start = Math.max(0, stat.size - size);
      const buffer = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(buffer, offset, Math.min(size - offset, 256 * 1024), start + offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      signal?.throwIfAborted();
      content = (start > 0 ? `<truncated: skipped first ${start} bytes; showing last ${size} bytes of ${stat.size}>\n` : '') + buffer.subarray(0, offset).toString('utf-8');
    } catch (err) {
      signal?.throwIfAborted();
      content = `<read error: ${err.message}>`;
    }
    const metadata = includePath ? `${filePath}, size=${stat.size} bytes` : `size=${stat.size} bytes`;
    return { text: `=== ${label} (${metadata}) ===\n${content}\n\n`, sizeBytes: stat.size };
  } finally {
    await file?.close().catch(() => {});
  }
}

async function collectFile(filePath, label, maxBytes, options) {
  return (await collectFileSnapshot(filePath, label, maxBytes, options)).text;
}

async function buildSupportBundleText({ header, sanitizedConfig, files, secrets }) {
  const redact = compileRedactor(secrets);
  const parts = [];
  parts.push('=== Multi-Hoster-Upload Support Bundle ===\n');
  if (header && typeof header === 'object') {
    for (const [k, v] of Object.entries(header)) {
      parts.push(`${k}: ${redact(String(v === undefined || v === null ? '' : v))}\n`);
    }
  }
  parts.push('\n');
  parts.push('=== Config (sanitized - password/apiKey/token/cookie/sessionId redacted) ===\n');
  parts.push(redact(JSON.stringify(sanitizedConfig, null, 2)));
  parts.push('\n\n');
  for (const f of (files || [])) {
    parts.push(redact(await collectFile(f.path, f.label || f.path, f.maxBytes, { includePath: false })));
  }
  return parts.join('');
}

module.exports = {
  sanitizeConfig,
  collectSecretValues,
  compileRedactor,
  createSecretRedactor: compileRedactor,
  redactLogText,
  applyPatternRedaction,
  scrubProxyCredentials,
  scrubInlineCredentials,
  valueScrub,
  collectFile,
  collectFileSnapshot,
  buildSupportBundleText,
  CRED_KEYS,
  REDACTED,
  REDACTED_PROXY_URL
};
