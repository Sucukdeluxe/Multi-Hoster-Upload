const fs = require('fs');
const path = require('path');
const { getRotatedLogPath } = require('./log-rotation');

const READABLE_LOGS = {
  debug: 'debug',
  fileuploader: 'fileuploader',
  uploadAudit: 'uploadAudit',
  accountRotation: 'accountRotation',
  crash: 'crashLog'
};

const QUEUE_STATUSES = ['preview', 'queued', 'getting-server', 'uploading', 'retrying', 'done', 'error', 'aborted', 'skipped'];
const MAX_REDACT_DEPTH = 20;

function createCollectors(deps) {
  const { loadConfig, loadHistory, getAllLogPaths, support, stats, appInfo, systemInfo, agentInfo } = deps;

  function _compileRedactor(cfg) {
    const config = cfg !== undefined ? cfg : loadConfig();
    if (!config || typeof config !== 'object') {
      throw new Error('Redaction configuration unavailable');
    }
    const secrets = support.collectSecretValues(config);
    if (typeof support.compileRedactor === 'function') {
      return support.compileRedactor(secrets);
    }
    return text => support.redactLogText(text, secrets);
  }

  function _deepRedact(value, redactor) {
    const redact = typeof redactor === 'function' ? redactor : _compileRedactor();
    const seen = new WeakSet();
    const walk = (v, depth) => {
      if (depth > MAX_REDACT_DEPTH) return '[redaction-depth-exceeded]';
      if (typeof v === 'string') return redact(v);
      if (!v || typeof v !== 'object') return v;
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      if (Array.isArray(v)) return v.map(item => walk(item, depth + 1));
      const o = {};
      for (const k of Object.keys(v)) o[k] = walk(v[k], depth + 1);
      return o;
    };
    try {
      return walk(value, 0);
    } catch {
      return '[redaction-error]';
    }
  }

  function _resolveLogPath(name, backup) {
    const key = READABLE_LOGS[name];
    if (!key) return null;
    const paths = getAllLogPaths();
    let p = paths[key];
    if (!p) return null;
    if (backup === 1 || backup === 2) p = getRotatedLogPath(p, backup);
    return p;
  }

  async function getSystemInfo() {
    return { app: appInfo(), system: await systemInfo(), agent: agentInfo() };
  }

  function getConfigRedacted(args) {
    const section = (args && args.section) || 'all';
    const cfg = loadConfig();
    const redactor = _compileRedactor(cfg);
    const sanitized = support.sanitizeConfig(cfg);
    let pick;
    let note;
    if (section === 'all') {
      pick = { ...sanitized };
      delete pick.history;
      note = 'history omitted from config - use get_history';
    } else {
      pick = sanitized[section] !== undefined ? sanitized[section] : null;
    }
    return { section, note, config: _deepRedact(pick, redactor) };
  }

  async function listLogs() {
    const paths = getAllLogPaths();
    const dir = paths.logDir;
    const files = [];
    const readableNames = new Set();
    for (const [name, key] of Object.entries(READABLE_LOGS)) {
      const base = paths[key];
      if (!base) continue;
      const variants = [];
      for (const backup of [0, 1, 2]) {
        const fp = backup === 0 ? base : getRotatedLogPath(base, backup);
        readableNames.add(path.basename(fp));
        try {
          const st = await fs.promises.stat(fp);
          variants.push({ backup, sizeBytes: st.size, mtime: st.mtime.toISOString() });
        } catch {}
      }
      files.push({ name, path: base, readable: true, present: variants.length > 0, variants });
    }
    let siblings = [];
    try {
      siblings = (await fs.promises.readdir(dir))
        .filter(f => /\.log(\.\d+)?$/i.test(f))
        .filter(f => !readableNames.has(f));
      const otherLogs = [];
      for (const f of siblings) {
        let size = 0, mtime = null;
        try { const st = await fs.promises.stat(path.join(dir, f)); size = st.size; mtime = st.mtime.toISOString(); } catch {}
        otherLogs.push({ name: f, readable: false, sizeBytes: size, mtime });
      }
      siblings = otherLogs;
    } catch {}
    return { dir, files, otherLogs: siblings };
  }

  async function readLog(args, context = {}) {
    const a = args || {};
    const name = a.name;
    const p = _resolveLogPath(name, a.backup);
    if (!p) return { ok: false, error: `unknown or non-readable log: ${name}` };
    const tailKb = Math.min(Math.max(Number(a.tailKb) || 256, 1), 1024);
    const redactor = _compileRedactor();
    const snapshot = await support.collectFileSnapshot(p, name, tailKb * 1024, { signal: context.signal });
    let content = redactor(snapshot.text);
    let matchedLines;
    if (a.grep && typeof a.grep === 'string' && a.grep.length <= 200) {
      const terms = a.grep.split('|').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (terms.length) {
        const lines = content.split('\n').filter(l => {
          const low = l.toLowerCase();
          return terms.some(t => low.includes(t));
        });
        matchedLines = lines.length;
        content = lines.join('\n');
      }
    }
    return { name, path: p, sizeBytes: snapshot.sizeBytes, returnedBytes: Buffer.byteLength(content), tailKb, matchedLines, content };
  }

  async function getAppEvents(args, context = {}) {
    const limit = Math.min(Math.max(Number(args && args.limit) || 50, 1), 500);
    const redactor = _compileRedactor();
    const bySource = { crash: [], debug: [] };
    for (const name of ['crash', 'debug']) {
      const p = _resolveLogPath(name);
      if (!p) continue;
      const raw = redactor(await support.collectFile(p, name, 256 * 1024, { signal: context.signal }));
      const lines = raw.split('\n').filter(l => l.trim() && !l.startsWith('==='));
      for (const line of lines.slice(-limit)) {
        bySource[name].push({ source: name, text: line });
      }
    }
    const totalAvailable = bySource.crash.length + bySource.debug.length;
    const reservedCrash = Math.min(bySource.crash.length, Math.max(1, Math.floor(limit / 2)));
    const debugAllowance = Math.max(0, limit - reservedCrash);
    const keptDebug = bySource.debug.slice(-debugAllowance);
    const remainingForCrash = Math.max(reservedCrash, limit - keptDebug.length);
    const keptCrash = bySource.crash.slice(-remainingForCrash);
    return {
      events: [...keptCrash, ...keptDebug],
      truncated: totalAvailable > limit
    };
  }

  function _historyErrors(history, opts, redactor) {
    const o = opts || {};
    const sinceMs = Number.isFinite(o.sinceMs) ? o.sinceMs : null;
    const limit = Math.min(Math.max(Number(o.limit) || 100, 1), 1000);
    const rawErrors = [];
    const byCategory = {};
    for (const batch of (Array.isArray(history) ? history : [])) {
      if (!batch || !Array.isArray(batch.files)) continue;
      const ts = batch.timestamp ? Date.parse(batch.timestamp) : null;
      if (sinceMs !== null && ts !== null && ts < sinceMs) continue;
      for (const file of batch.files) {
        if (!file || !Array.isArray(file.results)) continue;
        for (const r of file.results) {
          if (!r || r.status === 'done') continue;
          const category = stats.classifyErrorCategory(r.error);
          if (o.category && o.category !== category) continue;
          if (o.hoster && o.hoster !== r.hoster) continue;
          byCategory[category] = (byCategory[category] || 0) + 1;
          rawErrors.push({
            ts: batch.timestamp || null,
            fileName: file.name || file.fileName || '',
            hoster: r.hoster || '',
            accountId: r.accountId || undefined,
            category,
            error: String(r.error || '')
          });
        }
      }
    }
    const redact = typeof redactor === 'function' ? redactor : _compileRedactor();
    const sliced = rawErrors.slice(-limit).map(entry => ({
      ...entry,
      fileName: redact(String(entry.fileName || '')),
      error: redact(entry.error)
    }));
    return { total: rawErrors.length, errors: sliced, byCategory };
  }

  async function listErrors(args, historySnapshot, sharedCtx = null) {
    const a = args || {};
    const cfg = sharedCtx?.cfg || loadConfig();
    const redactor = sharedCtx?.redactor || _compileRedactor(cfg);
    const history = historySnapshot ?? (typeof loadHistory === 'function' ? await loadHistory() : cfg.history);
    const { total, errors, byCategory } = _historyErrors(history, a, redactor);
    const window = Number.isFinite(a.sinceMs) ? `since ${new Date(a.sinceMs).toISOString()}` : 'all history';
    return { window, total, byCategory, errors };
  }

  function getQueueState(args, sharedCtx = null) {
    const a = args || {};
    const cfg = sharedCtx?.cfg || loadConfig();
    const pending = cfg.globalSettings && cfg.globalSettings.pendingQueue;
    if (!pending || typeof pending !== 'object') {
      return { source: 'empty', stale: false, counts: {}, selectedHosters: [] };
    }
    const counts = {};
    for (const s of QUEUE_STATUSES) counts[s] = 0;
    const jobs = Array.isArray(pending.queueJobs) ? pending.queueJobs : [];
    for (const j of jobs) { if (counts[j.status] !== undefined) counts[j.status]++; }
    const result = {
      source: 'persisted',
      stale: true,
      savedAt: pending.savedAt || null,
      selectedHosters: Array.isArray(pending.selectedUploadHosters) ? pending.selectedUploadHosters : [],
      fileCount: Array.isArray(pending.selectedFiles) ? pending.selectedFiles.length : 0,
      counts
    };
    if (a.includeJobs !== false) {
      const redactor = sharedCtx?.redactor || _compileRedactor(cfg);
      const maxJobs = Math.min(Math.max(Number(a.maxJobs) || 200, 1), 2000);
      result.jobs = _deepRedact(jobs.slice(0, maxJobs).map(j => ({
        file: j.file, fileName: j.fileName, hoster: j.hoster, status: j.status, error: j.error || null
      })), redactor);
      result.jobsTruncated = jobs.length > maxJobs;
    }
    return result;
  }

  async function getHistory(args, historySnapshot, sharedCtx = null) {
    const a = args || {};
    const cfg = sharedCtx?.cfg || loadConfig();
    const history = historySnapshot ?? (typeof loadHistory === 'function'
      ? (await loadHistory() || [])
      : (Array.isArray(cfg.history) ? cfg.history : []));
    const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 200);
    const perHoster = stats.summarizePerHoster(history);
    const recent = [...history].slice(-limit).reverse();
    const redactor = a.includeFiles ? (sharedCtx?.redactor || _compileRedactor(cfg)) : null;
    const batches = recent.map(b => {
      const out = { timestamp: b.timestamp || null, fileCount: Array.isArray(b.files) ? b.files.length : 0 };
      if (a.includeFiles) {
        out.files = (b.files || []).map(f => ({
          name: redactor(String(f.name || f.fileName || '')),
          results: (f.results || []).map(r => {
            const rr = { hoster: r.hoster, status: r.status };
            if (r.error) rr.error = redactor(String(r.error));
            if (a.includeUrls && r.url) rr.url = redactor(String(r.url));
            return rr;
          })
        }));
      }
      return out;
    });
    return { totalBatches: history.length, returned: batches.length, perHoster, batches };
  }

  function getRotationState() {
    const cfg = loadConfig();
    const redactor = _compileRedactor(cfg);
    return { rotationCursors: _deepRedact(cfg.rotationCursors || {}, redactor) };
  }

  function getHealth(sharedCtx = null) {
    const cfg = sharedCtx?.cfg || loadConfig();
    const hosters = cfg.hosters && typeof cfg.hosters === 'object' ? Object.keys(cfg.hosters).filter(h => Array.isArray(cfg.hosters[h]) && cfg.hosters[h].length > 0) : [];
    return {
      reachabilityKnown: false,
      hint: 'Configured hosters with at least one account are listed. Use an explicit account check for live reachability.',
      configuredHosters: hosters
    };
  }

  async function serverHealth(args) {
    const a = args || {};
    const cfg = loadConfig();
    const sharedCtx = { cfg, redactor: _compileRedactor(cfg) };
    const errorLimit = Math.min(Math.max(Number(a.errorLimit) || 20, 1), 200);
    const errArgs = Number.isFinite(a.errorSinceMs) ? { sinceMs: a.errorSinceMs, limit: errorLimit } : { limit: errorLimit };
    const historySnapshot = typeof loadHistory === 'function' ? await loadHistory() : cfg.history;
    const errors = await listErrors(errArgs, historySnapshot, sharedCtx);
    const queue = getQueueState({ includeJobs: false }, sharedCtx);
    const history = await getHistory({ limit: 5 }, historySnapshot, sharedCtx);
    const warnings = [];
    if (queue.source === 'persisted' && queue.stale) warnings.push('queue state is from the persisted snapshot (may lag live state; UploadManager not introspected in this build).');
    if (errors.total > 0) warnings.push(`${errors.total} non-success result(s) in the error window.`);
    return {
      server: await getSystemInfo(),
      queue,
      recentBatches: history.batches,
      perHoster: history.perHoster,
      errors,
      hosters: getHealth(sharedCtx),
      logs: await listLogs(),
      warnings
    };
  }

  return {
    getSystemInfo, getConfigRedacted, listLogs, readLog, getAppEvents,
    listErrors, getQueueState, getHistory, getRotationState, getHealth, serverHealth,
    READABLE_LOGS
  };
}

module.exports = { createCollectors, READABLE_LOGS };
