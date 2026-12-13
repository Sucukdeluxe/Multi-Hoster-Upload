const { request } = require('undici');
const { isIP } = require('node:net');

const CALL_DEADLINE_MS = 60000;
const IPIFY_DEADLINE_MS = 15000;
const MAX_API_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_IPIFY_RESPONSE_BYTES = 64 * 1024;
const MAX_RETRY_AFTER_MS = 300000;

function combineSignalWithTimeout(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeoutSignal]);
  return signal;
}

function parseRetryAfterHeader(headers) {
  const raw = headers && (headers['retry-after'] || headers['Retry-After']);
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !value.trim()) return 0;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(delta)) : 0;
  }
  return 0;
}

async function readBoundedBody(body, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      if (typeof body.destroy === 'function') body.destroy();
      throw new CloudLogError('RESPONSE_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

class CloudLogError extends Error {
  constructor(code, status = 0, retryAfterMs = 0) {
    super(code);
    this.code = code;
    this.status = status;
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

class ClouddropLogApi {
  constructor(apiKey, options = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.request = options.request || request;
  }

  async call(route, { method = 'GET', body, signal, idempotencyKey } = {}) {
    const effectiveSignal = combineSignalWithTimeout(signal, CALL_DEADLINE_MS);
    const response = await this.request(`https://clouddrop.cc/api/cloud${route}`, {
      method, signal: effectiveSignal, maxRedirections: 0, headersTimeout: 20000, bodyTimeout: 20000,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Multi-Hoster-Upload Log Sync',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await readBoundedBody(response.body, MAX_API_RESPONSE_BYTES);
    let data;
    try { data = JSON.parse(text); }
    catch {
      if (response.statusCode >= 200 && response.statusCode < 300) {
        throw new CloudLogError('INVALID_RESPONSE', response.statusCode);
      }
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const retryAfterMs = (response.statusCode === 429 || response.statusCode === 503)
        ? parseRetryAfterHeader(response.headers)
        : 0;
      const code = response.statusCode === 401 ? 'INVALID_KEY'
        : response.statusCode === 403 ? 'ACCESS_DENIED'
          : response.statusCode === 404 ? 'REMOTE_NOT_FOUND'
            : response.statusCode === 429 ? 'RATE_LIMIT'
              : response.statusCode === 428 ? 'REVISION_REQUIRED'
                : response.statusCode === 423 ? 'REMOTE_FILE_LOCKED'
                  : response.statusCode === 409 && data?.code === 'CONTENT_CHANGED' ? 'REMOTE_CONTENT_CHANGED'
                    : 'REMOTE_ERROR';
      throw new CloudLogError(code, response.statusCode, retryAfterMs);
    }
    return data;
  }

  async identify(signal) {
    if (!/^cd_[a-f0-9]{32}$/.test(this.apiKey)) throw new CloudLogError('INVALID_KEY');
    const profile = await this.call('/me', { signal });
    const candidateId = (typeof profile?.id === 'string' && profile.id.trim()) || typeof profile?.id === 'number'
      ? profile.id
      : profile?.userId;
    const accountId = typeof candidateId === 'string' || typeof candidateId === 'number'
      ? String(candidateId).trim()
      : '';
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(accountId)) {
      throw new CloudLogError('INVALID_RESPONSE');
    }
    const boundTarget = typeof profile?.targetFolderId === 'string'
      ? profile.targetFolderId.trim()
      : profile?.targetFolderId;
    if (boundTarget) {
      throw new CloudLogError('UNRESTRICTED_KEY_REQUIRED', 403);
    }
    const username = typeof profile?.username === 'string' ? profile.username : '';
    const profileIp = typeof profile?.ip === 'string' ? profile.ip.trim()
      : (typeof profile?.clientIp === 'string' ? profile.clientIp.trim() : '');
    if (profileIp && isIP(profileIp)) {
      return { accountId, ip: profileIp, folderName: profileIp, username, targetFolderId: null };
    }
    for (const endpoint of ['https://api.ipify.org?format=json', 'https://api64.ipify.org?format=json']) {
      if (signal?.aborted) throw new CloudLogError('REQUEST_ABORTED');
      try {
        const effectiveSignal = combineSignalWithTimeout(signal, IPIFY_DEADLINE_MS);
        const response = await this.request(endpoint, {
          signal: effectiveSignal, maxRedirections: 0, headersTimeout: 10000, bodyTimeout: 10000,
          headers: { Accept: 'application/json' }
        });
        const text = await readBoundedBody(response.body, MAX_IPIFY_RESPONSE_BYTES);
        const ip = JSON.parse(text)?.ip;
        if (response.statusCode === 200 && isIP(ip || '')) {
          return { accountId, ip, folderName: ip, username, targetFolderId: null };
        }
      } catch {
        if (signal?.aborted) throw new CloudLogError('REQUEST_ABORTED');
      }
    }
    throw new CloudLogError('IP_UNAVAILABLE');
  }

  async ensureFolder(name, signal) {
    const folders = await this.call('/folders?limit=5000', { signal });
    if (!Array.isArray(folders)) throw new CloudLogError('INVALID_RESPONSE');
    const existing = folders.find(folder => folder.name === name && !folder.parentId);
    if (existing) return String(existing.id);
    try {
      const created = await this.call('/folder', { method: 'POST', signal, body: { name, parentId: null } });
      if (!created.id || created.parentId || created.file?.parentId) throw new CloudLogError('UNRESTRICTED_KEY_REQUIRED');
      return String(created.id);
    } catch (error) {
      if (error.status !== 409) throw error;
      const refreshed = await this.call('/folders?limit=5000', { signal });
      if (!Array.isArray(refreshed)) throw new CloudLogError('INVALID_RESPONSE');
      const folder = refreshed.find(item => item.name === name && !item.parentId);
      if (!folder) throw new CloudLogError('UNRESTRICTED_KEY_REQUIRED');
      return String(folder.id);
    }
  }

  async createFile(folderId, name, id, signal) {
    const verificationRoute = `/check-duplicate?parent=${encodeURIComponent(folderId)}&filename=${encodeURIComponent(name)}`;
    let created;
    try {
      created = await this.call('/create-file', {
        method: 'POST', signal, idempotencyKey: `mhu-log:${id}`,
        body: { parentId: folderId, name }
      });
    } catch (error) {
      if (error.status !== 409) throw error;
      const existing = await this.call(verificationRoute, { signal });
      if (!existing.exists || !existing.existingId) throw error;
      created = { id: existing.existingId, filename: name };
    }
    if (!created.id || created.filename !== name) throw new CloudLogError('INVALID_RESPONSE');
    const verification = await this.call(verificationRoute, { signal });
    if (verification.exists !== true || verification.existingId !== created.id) {
      throw new CloudLogError('UNRESTRICTED_KEY_REQUIRED');
    }
    return String(created.id);
  }

  async writeFile(id, content, signal) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.readFile(id, signal);
      if (current?.writable === false) throw new CloudLogError('ACCESS_DENIED');
      if (typeof current?.content !== 'string' || !/^[a-f0-9]{64}$/.test(current.revision || '')) {
        throw new CloudLogError('INVALID_RESPONSE');
      }
      if (!content.startsWith(current.content)) throw new CloudLogError('REMOTE_CONTENT_CHANGED');
      try {
        const data = await this.call(`/files/${encodeURIComponent(id)}/content`, {
          method: 'PUT', signal, body: { content, revision: current.revision }
        });
        if (data?.ok !== true || data.size !== Buffer.byteLength(content)) throw new CloudLogError('INVALID_RESPONSE');
        return;
      } catch (error) {
        if (error.code !== 'REMOTE_CONTENT_CHANGED' || attempt === 2) throw error;
      }
    }
  }

  async readFile(id, signal) {
    return this.call(`/files/${encodeURIComponent(id)}/content`, { signal });
  }
}

module.exports = { ClouddropLogApi, CloudLogError };
