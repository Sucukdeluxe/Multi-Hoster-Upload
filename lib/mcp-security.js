const { McpAccessError } = require('./mcp-access');
const { collectSecretValues, scrubInlineCredentials } = require('./support-bundle');

const SKIPPED_CONFIG_KEYS = new Set(['pendingQueue', 'uploadRecovery', 'history']);
const SENSITIVE_KEY = /password|passwd|api.?key|token|cookie|sess(?:ion)?(?:id|_id)?|secret|authorization|credential|connectionCode|webhookUrl|customProxiesEnc|customProxyUrlEnc|smartProxyConfig|fileKeyHex|nonceHex|rawUrl|^key$/i;

function configForSecretScan(config) {
  const out = {};
  for (const [key, value] of Object.entries(config)) {
    if (SKIPPED_CONFIG_KEYS.has(key)) continue;
    if (key === 'globalSettings' && value && typeof value === 'object' && !Array.isArray(value)) {
      const gs = {};
      for (const [gk, gv] of Object.entries(value)) {
        if (!SKIPPED_CONFIG_KEYS.has(gk)) gs[gk] = gv;
      }
      out[key] = gs;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function createMcpSanitizer(loadConfig) {
  return value => {
    const config = loadConfig();
    if (!config || typeof config !== 'object') throw new McpAccessError('REDACTION_UNAVAILABLE');
    const scanTarget = configForSecretScan(config);
    const secrets = new Set(collectSecretValues(scanTarget).filter(item => typeof item === 'string' && item.length >= 6));
    const gather = node => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const entry of node) gather(entry);
        return;
      }
      for (const [key, item] of Object.entries(node)) {
        if (SKIPPED_CONFIG_KEYS.has(key)) continue;
        if (SENSITIVE_KEY.test(key) && typeof item === 'string' && item.length >= 6) secrets.add(item);
        else if (item && typeof item === 'object') gather(item);
      }
    };
    gather(scanTarget);
    const values = [...secrets].sort((a, b) => b.length - a.length);
    const visit = (node, depth = 0) => {
      if (depth > 16) throw new McpAccessError('RESULT_TOO_LARGE');
      if (typeof node === 'string') {
        let result = scrubInlineCredentials(node)
          .replace(/https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/gi, 'https://discord.com/api/webhooks/\0')
          .replace(/(?:(?:Bearer|Basic)\s+\S+|media-mcp:v1:[A-Za-z0-9_-]+|MHU[12]-[A-Za-z0-9_-]+|cdmhu_[A-Za-z0-9_-]{12,})/gi, '\0')
          .replace(/(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1\0')
          .replace(/([?&](?:api_?key|key|token|access_token|auth|password|pass|secret)=)[^\s&"'`]+/gi, '$1\0')
          .replace(/((?:password|passwd|api[_-]?key|access[_-]?token|secret|sess_id)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1\0');
        for (const secret of values) {
          if (result.includes(secret)) result = result.split(secret).join('\0');
        }
        return result.replaceAll('\0', '[REDACTED]');
      }
      if (Array.isArray(node)) return node.map(item => visit(item, depth + 1));
      if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, SENSITIVE_KEY.test(key) ? '[REDACTED]' : visit(item, depth + 1)]));
      return node;
    };
    return visit(value);
  };
}

function createMcpConfirmation({ dialog, getWindow, getName, sanitize, now = Date.now, ttl = 60000 }) {
  let queue = Promise.resolve();
  return ({ tool, args, context }) => {
    if (context.signal?.aborted || now() >= Math.min(context.deadline, now() + ttl)) return Promise.resolve(false);
    const run = async () => {
      if (context.signal?.aborted) return false;
      const until = Math.min(context.deadline, now() + ttl);
      if (until <= now()) return false;
      const abort = new AbortController();
      const cancel = () => abort.abort();
      context.signal?.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(cancel, Math.max(1, until - now()));
      try {
        const details = JSON.stringify(sanitize(args), null, 2).slice(0, 3000);
        const options = {
          type: 'warning', title: 'MCP - Lokale Freigabe / Local approval',
          message: `${getName()}\n${tool}`,
          detail: `Diese konkrete Fernaktion ausführen? / Run this exact remote action?\n${details}\n\nDie Freigabe läuft nach spätestens 60 Sekunden ab. / Approval expires within 60 seconds.`,
          buttons: ['Abbrechen / Cancel', 'Einmal erlauben / Allow once'], defaultId: 0, cancelId: 0, noLink: true, signal: abort.signal
        };
        const window = getWindow();
        const result = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
        return result.response === 1 && !abort.signal.aborted && now() < until;
      } catch { return false; }
      finally { clearTimeout(timer); context.signal?.removeEventListener('abort', cancel); }
    };
    const task = queue.then(run, run);
    queue = task.then(() => undefined, () => undefined);
    return task;
  };
}

module.exports = { createMcpSanitizer, createMcpConfirmation };
