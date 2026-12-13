function ipv4ToInt(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8) + v;
  }
  return n >>> 0;
}

function parseIpv6Side(part, allowIpv4Tail) {
  if (!part) return [];
  const tokens = part.split(':');
  const groups = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) return null;
    if (allowIpv4Tail && i === tokens.length - 1 && token.includes('.')) {
      const v4 = ipv4ToInt(token);
      if (v4 === null) return null;
      groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    groups.push(parseInt(token, 16));
  }
  return groups;
}

function parseIpv6Groups(ip) {
  if (typeof ip !== 'string' || !ip || !ip.includes(':') || ip.includes(':::')) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseIpv6Side(halves[0], true);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseIpv6Side(halves[0], false);
  const right = parseIpv6Side(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function formatIpv6(groups) {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map(g => g.toString(16)).join(':');
  }
  const head = groups.slice(0, bestStart).map(g => g.toString(16)).join(':');
  const tail = groups.slice(bestStart + bestLen).map(g => g.toString(16)).join(':');
  return `${head}::${tail}`;
}

function ipv6CidrMatch(clientGroups, baseGroups, bits) {
  const fullGroups = Math.floor(bits / 16);
  for (let i = 0; i < fullGroups; i++) {
    if (clientGroups[i] !== baseGroups[i]) return false;
  }
  const remainder = bits % 16;
  if (remainder === 0) return true;
  const mask = (0xffff << (16 - remainder)) & 0xffff;
  return (clientGroups[fullGroups] & mask) === (baseGroups[fullGroups] & mask);
}

function normalizeIp(ip) {
  let s = String(ip ?? '').trim();
  if (!s) return '';
  let mustBeIpv6 = false;
  if (s.startsWith('[') || s.endsWith(']')) {
    if (!s.startsWith('[') || !s.endsWith(']')) return '';
    s = s.slice(1, -1);
    if (!s || s.includes('[') || s.includes(']') || /\s/.test(s)) return '';
    const innerZone = s.indexOf('%');
    const addrPart = innerZone >= 0 ? s.slice(0, innerZone) : s;
    if (!addrPart.includes(':') || !/^[0-9a-fA-F:.]+$/.test(addrPart)) return '';
    mustBeIpv6 = true;
  }
  const zoneIndex = s.indexOf('%');
  if (zoneIndex >= 0) {
    const zone = s.slice(zoneIndex + 1);
    if (!zone || zone.includes('%') || /\s/.test(zone)) return '';
    s = s.slice(0, zoneIndex);
    if (!s.includes(':')) return '';
    mustBeIpv6 = true;
  }
  s = s.toLowerCase();
  if (!s) return '';
  if (!mustBeIpv6) {
    if (s === 'localhost') return 'localhost';
    if (ipv4ToInt(s) !== null) return s;
  }
  const groups = parseIpv6Groups(s);
  if (!groups) return '';
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return `${(groups[6] >>> 8) & 255}.${groups[6] & 255}.${(groups[7] >>> 8) & 255}.${groups[7] & 255}`;
  }
  return formatIpv6(groups);
}

function isLoopbackIp(ip) {
  const c = normalizeIp(ip);
  if (!c) return false;
  if (c === '::1' || c === 'localhost') return true;
  const v4 = ipv4ToInt(c);
  return v4 !== null && (v4 >>> 24) === 127;
}

function matchIpRule(clientIp, rule) {
  const client = normalizeIp(clientIp);
  if (!client) return false;
  const raw = String(rule ?? '').trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const slash = raw.indexOf('/');
  if (slash !== -1) {
    if (slash === 0 || raw.indexOf('/', slash + 1) !== -1) return false;
    const basePart = raw.slice(0, slash);
    const bitsStr = raw.slice(slash + 1);
    const base = normalizeIp(basePart);
    if (!base) return false;
    const baseInt = ipv4ToInt(base);
    if (baseInt !== null) {
      if (!/^\d{1,2}$/.test(bitsStr) || (bitsStr.length > 1 && bitsStr.startsWith('0'))) return false;
      const bits = Number(bitsStr);
      if (bits < 0 || bits > 32) return false;
      const clientInt = ipv4ToInt(client);
      if (clientInt === null) return false;
      if (bits === 0) return true;
      const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
      return (clientInt & mask) === (baseInt & mask);
    }
    if (!/^\d{1,3}$/.test(bitsStr) || (bitsStr.length > 1 && bitsStr.startsWith('0'))) return false;
    const bits = Number(bitsStr);
    if (bits < 0 || bits > 128) return false;
    const baseGroups = parseIpv6Groups(base);
    const clientGroups = parseIpv6Groups(client);
    if (!baseGroups || !clientGroups) return false;
    return ipv6CidrMatch(clientGroups, baseGroups, bits);
  }
  const normalizedRule = normalizeIp(raw);
  return !!normalizedRule && normalizedRule === client;
}

function evaluateClientAllowed(clientIp, rules) {
  const client = normalizeIp(clientIp);
  if (!client) return false;
  if (isLoopbackIp(client)) return true;
  const list = Array.isArray(rules) ? rules : [];
  if (list.length === 0) return false;
  return list.some((rule) => matchIpRule(client, rule));
}

module.exports = { normalizeIp, isLoopbackIp, ipv4ToInt, matchIpRule, evaluateClientAllowed };
