const dns = require('node:dns');
const { isIP } = require('node:net');
const { Agent } = require('undici');

const DISCORD_CONTENT_LIMIT = 1900;
const DISCORD_HOST_RE = /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/i;
const DISCORD_WEBHOOK_PATH_RE = /^\/api\/webhooks\/\d+\/[\w-]+\/?$/;

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(ip) {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part, allowV4) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowV4 && i === tokens.length - 1 && tok.includes('.')) {
        const octets = tok.split('.').map(Number);
        if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const groups = parsePart(halves[0], true);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parsePart(halves[0], false);
  const right = parsePart(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function ipv4FromGroups(hi, lo) {
  return `${(hi >>> 8) & 255}.${hi & 255}.${(lo >>> 8) & 255}.${lo & 255}`;
}

function isPrivateIpv6(rawIp) {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');
  const groups = parseIpv6Groups(ip);
  if (!groups) return true;
  const zeroPrefix4 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0;
  if (zeroPrefix4 && groups[4] === 0 && groups[5] === 0) return true;
  if (zeroPrefix4 && groups[4] === 0 && groups[5] === 0xffff) {
    return isPrivateIpv4(ipv4FromGroups(groups[6], groups[7]));
  }
  if (zeroPrefix4 && groups[4] === 0xffff && groups[5] === 0) return true;
  if (groups[0] === 0x0064 && groups[1] === 0xff9b
    && ((groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) || groups[2] === 1)) {
    return true;
  }
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  if (groups[0] === 0x2002 && isPrivateIpv4(ipv4FromGroups(groups[1], groups[2]))) return true;
  const head = groups[0];
  if ((head & 0xfe00) === 0xfc00) return true;
  if ((head & 0xffc0) === 0xfe80) return true;
  if ((head & 0xffc0) === 0xfec0) return true;
  if ((head & 0xff00) === 0xff00) return true;
  return false;
}

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function isPrivateOrLoopbackHost(hostname) {
  const host = normalizeHost(hostname);
  if (
    !host
    || host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) return true;
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) return isPrivateIpv6(host);
  return false;
}

function createSafeWebhookLookup(options = {}) {
  const baseLookup = typeof options.lookup === 'function' ? options.lookup : dns.lookup;
  const allowPrivate = options.allowPrivate === true;
  return function safeWebhookLookup(hostname, lookupOptions, callback) {
    let opts = lookupOptions;
    let cb = callback;
    if (typeof lookupOptions === 'function') {
      cb = lookupOptions;
      opts = {};
    }
    const wantsAll = Boolean(opts && opts.all);
    if (!allowPrivate && isPrivateOrLoopbackHost(hostname)) {
      const blocked = new Error('Lokale oder private Webhook-Ziele sind nicht zulässig');
      blocked.code = 'WEBHOOK_SSRF_BLOCKED';
      cb(blocked);
      return;
    }
    const queryOpts = { ...(opts && typeof opts === 'object' ? opts : {}), all: true };
    baseLookup(hostname, queryOpts, (err, results) => {
      if (err) {
        cb(err);
        return;
      }
      const list = Array.isArray(results)
        ? results
        : (typeof results === 'string' ? [{ address: results, family: isIP(results) || 4 }] : []);
      if (list.length === 0) {
        const notFound = new Error(`DNS-Auflösung fehlgeschlagen: ${hostname}`);
        notFound.code = 'ENOTFOUND';
        cb(notFound);
        return;
      }
      if (!allowPrivate) {
        for (const entry of list) {
          const addr = entry && typeof entry.address === 'string' ? entry.address : '';
          if (!addr || isPrivateOrLoopbackHost(addr)) {
            const blocked = new Error('Lokale oder private Webhook-Ziele sind nicht zulässig');
            blocked.code = 'WEBHOOK_SSRF_BLOCKED';
            cb(blocked);
            return;
          }
        }
      }
      if (wantsAll) {
        cb(null, list);
      } else {
        cb(null, list[0].address, list[0].family);
      }
    });
  };
}

function createSafeWebhookDispatcher(options = {}) {
  const connectOpts = {
    ...(options.connect && typeof options.connect === 'object' ? options.connect : {}),
    lookup: createSafeWebhookLookup(options)
  };
  return new Agent({
    allowH2: false,
    ...(options.agentOptions && typeof options.agentOptions === 'object' ? options.agentOptions : {}),
    connect: connectOpts
  });
}

function validateWebhookUrl(url, options = {}) {
  if (typeof url !== 'string' || !url.trim()) {
    return { ok: false, error: 'Webhook-URL fehlt', isDiscord: false };
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return { ok: false, error: 'Ungültige Webhook-URL', isDiscord: false };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Webhook-URL muss http oder https verwenden', isDiscord: false };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook-URL darf keine eingebetteten Zugangsdaten enthalten', isDiscord: false };
  }
  const normalizedHost = normalizeHost(parsed.hostname);
  const isDiscordHost = DISCORD_HOST_RE.test(normalizedHost);
  if (isDiscordHost) {
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'Discord-Webhooks erfordern https', isDiscord: false };
    }
    if (!DISCORD_WEBHOOK_PATH_RE.test(parsed.pathname)) {
      return { ok: false, error: 'Ungültiger Discord-Webhook-Pfad', isDiscord: false };
    }
    return { ok: true, url: parsed.toString(), isDiscord: true };
  }
  if (!options.allowPrivate && isPrivateOrLoopbackHost(normalizedHost)) {
    return { ok: false, error: 'Lokale oder private Webhook-Ziele sind nicht zulässig', isDiscord: false };
  }
  return { ok: true, url: parsed.toString(), isDiscord: false };
}

function isDiscordWebhook(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'https:'
      && DISCORD_HOST_RE.test(normalizeHost(parsed.hostname))
      && DISCORD_WEBHOOK_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function parseRetryAfterMs(headerValue, fallbackMs = 2000, maxMs = 60000) {
  const safeFallback = Number.isFinite(fallbackMs) && fallbackMs >= 0 ? fallbackMs : 2000;
  const safeMax = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : 60000;
  if (typeof headerValue !== 'string' || !headerValue.trim()) {
    return Math.min(safeMax, safeFallback);
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  let parsedMs = NaN;
  if (Number.isFinite(seconds) && seconds >= 0) {
    parsedMs = Math.ceil(seconds * 1000);
  } else {
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
      parsedMs = Math.ceil(Math.max(0, dateMs - Date.now()));
    }
  }
  if (!Number.isFinite(parsedMs)) {
    return Math.min(safeMax, safeFallback);
  }
  return Math.min(safeMax, Math.max(safeFallback, parsedMs));
}

function scrubWebhookToken(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/\/api\/webhooks\/\d+\/[\w-]+/gi, '/api/webhooks/<redacted>');
}

function clampDiscordContent(text) {
  const s = String(text || '');
  if (s.length <= DISCORD_CONTENT_LIMIT) return s;
  let end = DISCORD_CONTENT_LIMIT - 1;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  return s.slice(0, end) + '…';
}

function formatDurationShort(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

function summarizePerHosterFromBatch(summary) {
  const out = Object.create(null);
  if (!summary || !Array.isArray(summary.files)) return out;
  for (const f of summary.files) {
    if (!f || !Array.isArray(f.results)) continue;
    for (const r of f.results) {
      if (!r || typeof r.hoster !== 'string' || !r.hoster) continue;
      const b = out[r.hoster] || (out[r.hoster] = { ok: 0, fail: 0, skipped: 0 });
      if (r.status === 'done') b.ok++;
      else if (r.status === 'skipped') b.skipped++;
      else b.fail++;
    }
  }
  return out;
}

function resolveDiscordMention(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const keyword = s.replace(/^@/, '').toLowerCase();
  if (keyword === 'here' || keyword === 'everyone') {
    return { token: `@${keyword}`, allowed: { parse: ['everyone'] } };
  }
  const roleMatch = s.match(/^(?:<@&(\d+)>|role:(\d+))$/i);
  if (roleMatch) {
    const id = roleMatch[1] || roleMatch[2];
    return { token: `<@&${id}>`, allowed: { roles: [id] } };
  }
  const userMatch = s.match(/^(?:<@!?(\d+)>|user:(\d+)|(\d{5,30}))$/i);
  if (userMatch) {
    const id = userMatch[1] || userMatch[2] || userMatch[3];
    return { token: `<@${id}>`, allowed: { users: [id] } };
  }
  return null;
}

function buildWebhookRequest(url, summary, meta) {
  const m = meta || {};
  const validated = validateWebhookUrl(url, { allowPrivate: Boolean(m.allowPrivate) });
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const language = String(m.language || 'en').toLowerCase() === 'de' ? 'de' : 'en';
  const total = Number(summary && summary.total) || 0;
  const succeeded = Number(summary && summary.succeeded) || 0;
  const failed = Number(summary && summary.failed) || 0;
  const skipped = Number(summary && summary.skipped) || 0;
  const perHoster = summarizePerHosterFromBatch(summary);
  const duration = formatDurationShort(m.durationSec);

  let body;
  if (validated.isDiscord) {
    const headline = language === 'de'
      ? (m.aborted ? 'Batch abgebrochen' : 'Batch fertig')
      : (m.aborted ? 'Batch canceled' : 'Batch completed');
    const hosterEntries = Object.entries(perHoster);
    const MAX_HOSTER_LINES = 12;
    let hosterLines = hosterEntries.slice(0, MAX_HOSTER_LINES)
      .map(([h, b]) => {
        if (b.skipped > 0) {
          const skipLabel = language === 'de' ? 'überspr.' : 'skipped';
          return `${h}: ${b.ok}/${b.ok + b.fail + b.skipped} (${b.skipped} ${skipLabel})`;
        }
        return `${h}: ${b.ok}/${b.ok + b.fail}`;
      })
      .join(' · ');
    if (hosterEntries.length > MAX_HOSTER_LINES) hosterLines += ` · …+${hosterEntries.length - MAX_HOSTER_LINES}`;
    const lines = [
      `**Multi-Hoster-Upload - ${headline}**${m.machineName ? ` (${m.machineName})` : ''}`,
      language === 'de'
        ? `✅ ${succeeded} ok · ❌ ${failed} Fehler${skipped > 0 ? ` · ⏭ ${skipped} übersprungen` : ''} · 📦 ${total} gesamt · ⏱ ${duration}`
        : `✅ ${succeeded} succeeded · ❌ ${failed} failed${skipped > 0 ? ` · ⏭ ${skipped} skipped` : ''} · 📦 ${total} total · ⏱ ${duration}`
    ];
    if (hosterLines) lines.push(hosterLines);
    const mention = resolveDiscordMention(m.mention);
    const content = clampDiscordContent((mention ? mention.token + ' ' : '') + lines.join('\n'));
    const payload = { content };
    payload.allowed_mentions = mention ? mention.allowed : { parse: [] };
    body = JSON.stringify(payload);
  } else {
    body = JSON.stringify({
      event: 'batch-done',
      app: 'multi-hoster-upload',
      version: m.appVersion || null,
      machine: m.machineName || null,
      total,
      succeeded,
      failed,
      skipped,
      durationSec: Math.round(Number(m.durationSec) || 0),
      aborted: !!m.aborted,
      perHoster,
      timestamp: m.timestamp || null
    });
  }

  return {
    url: validated.url,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body
  };
}

function isAllAborted(summary) {
  if (!summary || !Array.isArray(summary.files) || summary.files.length === 0) return false;
  let sawResult = false;
  for (const f of summary.files) {
    if (!f || !Array.isArray(f.results)) continue;
    for (const r of f.results) {
      if (!r) continue;
      sawResult = true;
      if (r.status !== 'aborted') return false;
    }
  }
  return sawResult;
}

module.exports = {
  isDiscordWebhook,
  isPrivateOrLoopbackHost,
  createSafeWebhookDispatcher,
  validateWebhookUrl,
  parseRetryAfterMs,
  scrubWebhookToken,
  formatDurationShort,
  summarizePerHosterFromBatch,
  buildWebhookRequest,
  resolveDiscordMention,
  isAllAborted,
  clampDiscordContent,
  DISCORD_CONTENT_LIMIT
};
