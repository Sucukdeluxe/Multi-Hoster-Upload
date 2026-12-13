const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const { evaluateClientAllowed, normalizeIp } = require('./ip-allowlist');

const ALLOWED_ROLES = new Set(['viewer', 'controller']);
const MAX_CONNECTIONS = 32;
const MAX_CONNECTIONS_PER_IP = 8;
const MAX_FAILED_ATTEMPTS_ENTRIES = 1024;
const FAILED_ATTEMPT_TTL_MS = 15 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 30000;

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

class RemoteServer {
  constructor() {
    this._wss = null;
    this._clients = new Map();
    this._config = null;
    this._failedAttempts = new Map();
    this._lastAccess = null;
    this._heartbeatTimer = null;
  }

  start(opts) {
    return new Promise((resolve, reject) => {
      this._config = opts;
      let settled = false;

      const wssOpts = { port: opts.port, maxPayload: 256 * 1024 };
      if (opts.host) wssOpts.host = opts.host;
      const wss = new WebSocketServer(wssOpts, () => {
        if (settled) return;
        settled = true;
        this._startHeartbeat();
        resolve();
      });
      this._wss = wss;

      wss.on('error', (err) => {
        if (!settled) {
          settled = true;
          this._stopHeartbeat();
          if (this._wss === wss) this._wss = null;
          try { wss.close(); } catch {}
          reject(err);
        }
      });

      wss.on('connection', (ws, req) => {
        this._handleConnection(ws, req);
      });
    });
  }

  stop() {
    this._stopHeartbeat();
    const wss = this._wss;
    this._wss = null;
    let hadCaptureClient = false;
    for (const [ws, client] of this._clients) {
      if (client.authTimeout) clearTimeout(client.authTimeout);
      if (client.authenticated) hadCaptureClient = true;
      try { ws.close(1000, 'Server shutting down'); } catch {}
      try { ws.terminate(); } catch {}
    }
    this._clients.clear();
    this._failedAttempts.clear();
    if (hadCaptureClient && this._config && !this._config.diagnosticMode) {
      this._config.onDestroyCaptureWindow?.();
    }
    if (!wss) return Promise.resolve();
    return new Promise((resolve) => {
      try { wss.close(() => resolve()); }
      catch { resolve(); }
    });
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      for (const [ws, client] of this._clients) {
        if (!client.isAlive) {
          try { ws.terminate(); } catch {}
          this._cleanupClient(ws);
          continue;
        }
        client.isAlive = false;
        try { ws.ping(); } catch {}
      }
    }, HEARTBEAT_INTERVAL_MS);
    this._heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  getClientCount() {
    let count = 0;
    for (const [, client] of this._clients) {
      if (client.authenticated) count++;
    }
    return count;
  }

  getPort() {
    if (this._wss && this._wss.address()) {
      return this._wss.address().port;
    }
    return null;
  }

  _countConnectionsForIp(ipKey) {
    let count = 0;
    for (const [, client] of this._clients) {
      if (client.ip === ipKey) count++;
    }
    return count;
  }

  _resolveRole(requestedRole) {
    if (this._config?.diagnosticMode) return 'diagnostic';
    const permitted = Array.isArray(this._config?.allowedRoles)
      ? new Set(this._config.allowedRoles.filter((role) => ALLOWED_ROLES.has(role)))
      : new Set(this._config?.allowControl === true ? ['viewer', 'controller'] : ['viewer']);
    if (permitted.size === 0) return null;
    const candidate = typeof requestedRole === 'string' && ALLOWED_ROLES.has(requestedRole) ? requestedRole : 'viewer';
    if (permitted.has(candidate)) return candidate;
    return permitted.has('viewer') ? 'viewer' : null;
  }

  _cleanupClient(ws) {
    const client = this._clients.get(ws);
    if (!client) return;
    if (client.authTimeout) clearTimeout(client.authTimeout);
    const wasAuthenticated = client.authenticated;
    this._clients.delete(ws);

    if (wasAuthenticated && this._config && !this._config.diagnosticMode) {
      this._config.onSignalingToCapture?.({
        type: 'client-disconnected',
        clientId: client.id
      });

      if (this.getClientCount() === 0) {
        this._config.onDestroyCaptureWindow?.();
      }
    }
  }

  _handleConnection(ws, req) {
    const rawIp = req?.socket?.remoteAddress || '';
    const ipKey = normalizeIp(rawIp) || 'unknown';

    if (this._isBlocked(ipKey)) {
      ws.close(4003, 'Too many failed attempts');
      return;
    }

    if (Array.isArray(this._config?.allowlist) && !evaluateClientAllowed(rawIp, this._config.allowlist)) {
      ws.close(4005, 'Client IP not allowed');
      return;
    }

    if (this._clients.size >= MAX_CONNECTIONS || this._countConnectionsForIp(ipKey) >= MAX_CONNECTIONS_PER_IP) {
      ws.close(4008, 'Too many connections');
      return;
    }

    const clientId = crypto.randomUUID();
    const clientRecord = { id: clientId, ip: ipKey, role: null, authenticated: false, isAlive: true, authTimeout: null };
    this._clients.set(ws, clientRecord);

    let authReceived = false;
    clientRecord.authTimeout = setTimeout(() => {
      if (!authReceived) {
        this._clients.delete(ws);
        try { ws.close(4001, 'Auth timeout'); } catch {}
      }
    }, 5000);
    clientRecord.authTimeout.unref?.();

    ws.on('pong', () => {
      const current = this._clients.get(ws);
      if (current) current.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

      const client = this._clients.get(ws);
      if (!client) return;

      if (!client.authenticated) {
        authReceived = true;
        clearTimeout(client.authTimeout);
        client.authTimeout = null;

        if (this._isBlocked(ipKey)) {
          this._clients.delete(ws);
          ws.close(4003, 'Too many failed attempts');
          return;
        }

        const role = this._resolveRole(msg.role);
        if (msg.type === 'auth' && role && timingSafeEqualStr(msg.token, this._config?.token)) {
          client.authenticated = true;
          client.role = role;
          this._lastAccess = Date.now();
          ws.send(JSON.stringify({ type: 'auth-ok', clientId, role }));

          if (!this._config.diagnosticMode && this.getClientCount() === 1) {
            this._config.onCreateCaptureWindow?.();
          }
        } else {
          this._recordFailedAttempt(ipKey);
          this._clients.delete(ws);
          ws.close(4002, 'Invalid token');
        }
        return;
      }

      if (this._config?.diagnosticMode) {
        if (msg.type === 'diag-request' && typeof this._config.onDiagnosticRequest === 'function') {
          this._lastAccess = Date.now();
          this._config.onDiagnosticRequest(msg, client, (payload) => {
            this.sendToClient(client.id, { type: 'diag-response', reqId: msg.reqId, ...payload });
          });
        }
        return;
      }

      if (msg.type === 'offer' || msg.type === 'ice-candidate') {
        msg.clientId = client.id;
        msg.role = client.role;
        this._config?.onSignalingToCapture?.(msg);
      }
    });

    ws.on('close', () => {
      this._cleanupClient(ws);
    });

    ws.on('error', () => {
      this._cleanupClient(ws);
    });
  }

  getLastAccess() {
    return this._lastAccess;
  }

  sendToClient(clientId, data) {
    for (const [ws, client] of this._clients) {
      if (client.id === clientId && client.authenticated) {
        if (ws.readyState === 1) {
          try { ws.send(JSON.stringify(data)); } catch {}
        }
        break;
      }
    }
  }

  broadcast(data) {
    const msg = JSON.stringify(data);
    for (const [ws, client] of this._clients) {
      if (client.authenticated && ws.readyState === 1) {
        try { ws.send(msg); } catch {}
      }
    }
  }

  _pruneFailedAttempts(now = Date.now()) {
    for (const [key, entry] of this._failedAttempts) {
      if (entry.blockedUntil) {
        if (now >= entry.blockedUntil) this._failedAttempts.delete(key);
      } else if (now - entry.lastAttemptAt >= FAILED_ATTEMPT_TTL_MS) {
        this._failedAttempts.delete(key);
      }
    }
  }

  _isBlocked(ip) {
    const now = Date.now();
    const entry = this._failedAttempts.get(ip);
    if (!entry) return false;
    if (entry.blockedUntil && now < entry.blockedUntil) return true;
    if (entry.blockedUntil && now >= entry.blockedUntil) {
      this._failedAttempts.delete(ip);
      return false;
    }
    if (now - entry.lastAttemptAt >= FAILED_ATTEMPT_TTL_MS) {
      this._failedAttempts.delete(ip);
      return false;
    }
    return false;
  }

  _recordFailedAttempt(ip) {
    const now = Date.now();
    this._pruneFailedAttempts(now);
    const existing = this._failedAttempts.get(ip);
    const entry = existing || { count: 0, blockedUntil: null, lastAttemptAt: now };
    if (existing) this._failedAttempts.delete(ip);
    entry.count++;
    entry.lastAttemptAt = now;
    if (entry.count >= 5) {
      entry.blockedUntil = now + 60000;
    }
    while (this._failedAttempts.size >= MAX_FAILED_ATTEMPTS_ENTRIES) {
      this._failedAttempts.delete(this._failedAttempts.keys().next().value);
    }
    this._failedAttempts.set(ip, entry);
  }
}

module.exports = RemoteServer;
