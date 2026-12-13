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
const REDACTED = '<redacted>';
const REDACTED_PROXY_URL = '<redacted-proxy-url>';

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

function addSecretIfNonTrivial(out, value) {
  if (typeof value === 'string' && value.length >= 6) out.add(value);
}

function safeDecodeSecretUri(value) {
  if (typeof value !== 'string' || !value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractUrlSecrets(rawUrl, out) {
  if (typeof rawUrl !== 'string') return;
  const trimmed = rawUrl.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return;
  addSecretIfNonTrivial(out, trimmed);
  const candidate = /^#\s*https?:\/\//i.test(trimmed) ? trimmed.replace(/^#\s*/, '').trim() : trimmed;
  if (candidate !== trimmed) addSecretIfNonTrivial(out, candidate);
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
      extractUrlSecrets(trimmed, out);
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    if (trimmed.includes(':')) addSecretIfNonTrivial(out, trimmed);
    if (/^https?:\/\//i.test(trimmed)) {
      extractUrlSecrets(trimmed, out);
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
  if (keepUsername) {
    out = out
      .replace(/(\/\/[^\s/:@]+:)[^\s/@]+(@(?!<redacted>))/g, '$1' + authReplacement + '$2')
      .replace(/(^|[\s"'`(=[,{;*])([^\s/:@"'`(=[,{;*]+:)[^\s/@"'`<>]+(@(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\]):\d{1,5}\b)/g, '$1$2' + authReplacement + '$3');
  } else {
    out = out
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@(?!<redacted>)/gi, '$1' + authReplacement + '@')
      .replace(/(^|[\s"'`(=[,{;*])([^\s/:@"'`(=[,{;*<>]+):([^\s/@"'`<>]+)@((?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost|\[[0-9a-fA-F:]+\]):\d{1,5})\b/g, '$1' + authReplacement + '@$4');
  }
  out = out.replace(
    /(^|[\s"'`(=[,{;*]|\/\/)((?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost):\d{2,5}:)[^\s"'`<>:]+:[^\s"'`<>]+/g,
    '$1$2' + REDACTED
  );
  return out;
}

function scrubInlineCredentials(value) {
  if (typeof value !== 'string' || !value) return value;
  return scrubProxyCredentials(value, { keepUsername: true })
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:file|folder)\/[A-Za-z0-9_-]+)#[^/\s"'`]+/gi, '$1#' + REDACTED)
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#F?![A-Za-z0-9_-]+)![^\s"'`]+/gi, '$1!' + REDACTED);
}

function sanitizeConfig(config) {
  if (!config || typeof config !== 'object') return config;
  const clone = JSON.parse(JSON.stringify(config));
  (function walk(o) {
    if (!o) return;
    if (Array.isArray(o)) { for (const e of o) walk(e); return; }
    if (typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      if (CRED_KEYS.has(k) && typeof o[k] === 'string' && o[k]) o[k] = REDACTED;
      else if (k === 'rawUrl' && typeof o[k] === 'string' && o[k]) o[k] = scrubInlineCredentials(o[k]);
      else walk(o[k]);
    }
  })(clone);
  return clone;
}

function collectSecretValues(config) {
  const out = new Set();
  (function walk(o) {
    if (!o) return;
    if (Array.isArray(o)) { for (const e of o) walk(e); return; }
    if (typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (CRED_KEYS.has(k) && typeof v === 'string') {
        addSecretIfNonTrivial(out, v);
        if (MULTILINE_PROXY_KEYS.has(k)) {
          extractProxyLineSecrets(v, out);
        } else if (k === 'customProxyUrlEnc') {
          extractUrlSecrets(v, out);
        }
      } else {
        walk(v);
      }
    }
  })(config);
  return Array.from(out);
}

function redactLogText(text, secrets) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  if (Array.isArray(secrets) && secrets.length > 0) {
    const ordered = secrets
      .filter((s) => typeof s === 'string' && s.length >= 6)
      .sort((a, b) => b.length - a.length);
    for (const s of ordered) {
      if (out.includes(s)) out = out.split(s).join(REDACTED);
    }
  }
  out = out
    .replace(/("(?:file|fileName|stagedFile|sourceFile|targetFile|path|[A-Za-z0-9_]*Path)"\s*:\s*")[^"]*(")/gi, '$1<redacted-path>$2')
    .replace(/\b[A-Za-z]:(?:\\+|\/+)[^\r\n"'<>|]*?(?=\s+(?:trigger|error|outcome|hoster|attempt|status|code)=|\r?\n|$|["'])/gi, '<redacted-path>')
    .replace(/\\{2,}[A-Za-z0-9._$-]+\\+[^\r\n"'<>|]*?(?=\s+(?:trigger|error|outcome|hoster|attempt|status|code)=|\r?\n|$|["'])/g, '<redacted-path>')
    .replace(/https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/gi, 'https://discord.com/api/webhooks/' + REDACTED);
  out = scrubProxyCredentials(out, { keepUsername: true })
    .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, '$1' + REDACTED)
    .replace(/\bbearer\s+[A-Za-z0-9._\-/+]{16,}/gi, 'bearer ' + REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, REDACTED)
    .replace(/([?&](?:api_?key|key|token|access_token|password|pass)=)[^\s&"'`]+/gi, '$1' + REDACTED)
    .replace(/("?\b(?:api[_-]?key|apikey|password|passwd|secret|(?:access|refresh|auth|session)[_-]?token|token|sessionid|session)"?\s*[:=]\s*"?)[A-Za-z0-9._\-/+]{8,}/gi, '$1' + REDACTED)
    .replace(/(\bset-cookie:|\bcookie:)\s*\S[^\n]*/gi, '$1 ' + REDACTED)
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/(?:file|folder)\/[A-Za-z0-9_-]+)#[^/\s"'`]+/gi, '$1#' + REDACTED)
    .replace(/(https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz|io)\/#F?![A-Za-z0-9_-]+)![^\s"'`]+/gi, '$1!' + REDACTED)
    .replace(/(\bsess(?:_?id)?\b["'=:\s]+)[A-Za-z0-9._\-]{8,}/gi, '$1' + REDACTED);
  return out;
}

function valueScrub(value, secrets) {
  if (value === null || value === undefined) return value;
  const json = JSON.stringify(value);
  let scrubbed = json;
  if (Array.isArray(secrets) && secrets.length > 0) {
    const ordered = secrets
      .filter((s) => typeof s === 'string' && s.length >= 6)
      .sort((a, b) => b.length - a.length);
    for (const s of ordered) {
      if (scrubbed.includes(s)) scrubbed = scrubbed.split(s).join(REDACTED);
    }
  }
  return JSON.parse(scrubbed);
}

async function collectFileSnapshot(filePath, label, maxBytes, options) {
  const includePath = !options || options.includePath !== false;
  const signal = options?.signal;
  if (!filePath) return { text: `=== ${label} ===\n<no path configured>\n\n`, sizeBytes: null };
  let stat;
  let file;
  try {
    signal?.throwIfAborted();
    try {
      file = await fs.promises.open(filePath, 'r');
      stat = await file.stat();
    } catch (err) {
      signal?.throwIfAborted();
      const context = includePath ? ` (${filePath})` : '';
      const message = err?.code === 'ENOENT' ? '<file does not exist yet>' : `<stat error: ${err.message}>`;
      return { text: `=== ${label}${context} ===\n${message}\n\n`, sizeBytes: null };
    }
    const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.max(1, Math.floor(maxBytes)) : 5 * 1024 * 1024;
    let content;
    try {
      signal?.throwIfAborted();
      if (!stat.isFile()) throw new Error('Not a regular file');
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
  const parts = [];
  parts.push('=== Multi-Hoster-Upload Support Bundle ===\n');
  if (header && typeof header === 'object') {
    for (const [k, v] of Object.entries(header)) parts.push(`${k}: ${v}\n`);
  }
  parts.push('\n');
  parts.push('=== Config (sanitized — password/apiKey/token/cookie/sessionId redacted) ===\n');
  parts.push(redactLogText(JSON.stringify(sanitizedConfig, null, 2), secrets));
  parts.push('\n\n');
  for (const f of (files || [])) {
    parts.push(redactLogText(await collectFile(f.path, f.label || f.path, f.maxBytes, { includePath: false }), secrets));
  }
  return parts.join('');
}

module.exports = { sanitizeConfig, collectSecretValues, redactLogText, scrubProxyCredentials, scrubInlineCredentials, valueScrub, collectFile, collectFileSnapshot, buildSupportBundleText, CRED_KEYS, REDACTED, REDACTED_PROXY_URL };
