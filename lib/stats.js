(function (root) {
  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function hasControlChar(text) {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
  }

  function sanitizeHttpUrl(rawUrl) {
    const trimmed = String(rawUrl === undefined || rawUrl === null ? '' : rawUrl).trim();
    if (!trimmed || hasControlChar(trimmed)) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  function formatCsvCell(value) {
    let text = value === undefined || value === null ? '' : String(value);
    if (/^[\t\r\n]|^\s*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function summarizePerHoster(history, opts) {
    const out = {};
    if (!Array.isArray(history)) return out;
    const cutoff = opts && Number.isFinite(opts.sinceMs) ? opts.sinceMs : null;
    const limitBatches = opts && Number.isFinite(opts.lastNBatches) && opts.lastNBatches > 0 ? Math.floor(opts.lastNBatches) : null;

    let batches;
    if (limitBatches) {
      const keyed = history.map(batch => ({
        batch,
        ts: batch && batch.timestamp ? (Date.parse(batch.timestamp) || 0) : 0
      }));
      keyed.sort((a, b) => b.ts - a.ts);
      batches = keyed.slice(0, limitBatches);
    } else {
      batches = null;
    }

    const iterate = batches || history;
    for (const entry of iterate) {
      const batch = batches ? entry.batch : entry;
      if (!batch || !Array.isArray(batch.files)) continue;
      if (cutoff !== null) {
        const ts = batches ? entry.ts : (batch.timestamp ? Date.parse(batch.timestamp) : 0);
        if (!ts || ts < cutoff) continue;
      }
      for (const file of batch.files) {
        if (!file || !Array.isArray(file.results)) continue;
        for (const r of file.results) {
          if (!r || typeof r.hoster !== 'string' || !r.hoster) continue;
          const bucket = Object.prototype.hasOwnProperty.call(out, r.hoster)
            ? out[r.hoster]
            : (out[r.hoster] = { ok: 0, fail: 0, skipped: 0, aborted: 0, total: 0 });
          bucket.total++;
          if (r.status === 'done') bucket.ok++;
          else if (r.status === 'skipped') bucket.skipped++;
          else if (r.status === 'aborted') bucket.aborted++;
          else bucket.fail++;
        }
      }
    }
    for (const h of Object.keys(out)) {
      const b = out[h];
      const attempted = b.ok + b.fail;
      b.rate = attempted > 0 ? b.ok / attempted : null;
    }
    return out;
  }

  function classifyErrorCategory(err) {
    if (!err || typeof err !== 'string') return 'unknown';
    const s = err.toLowerCase();
    if (/automatik-abschlussnachweis.*nicht gespeichert|automation completion evidence.*not saved/.test(s)) return 'local-persistence';
    if (/keine datenübertragung|keine übertragungsaktivität|aborted due to timeout|zeitüberschreitung|timeout/.test(s)) return 'network';
    if (/abgebrochen|aborted|cancel/.test(s)) return 'aborted';
    if (/not video file format|kein videoformat|file type not allowed|unsupported file type|invalid file|wrong format|duplicate|already exists|file too (small|big|large)|datei zu (gro|klein)/.test(s)) return 'file-rejected';
    if (/mega_eoverquota|mega.*bandwidth|http 509|\(-17\)|cloudflare-schutzseite|cloudflare challenge|response does not match the http\/1(?:\.1)? protocol|und_err_res_content_length_mismatch|missing expected cr/.test(s)) return 'network';
    if (/quota|maximum storage space|storage (full|exhausted|voll|limit)|account[- ]?(full|voll|speicher)|speicher(?:platz)?\s*(?:voll|erschöpft|aufgebraucht)|disk (space )?full|disk[_-]full|insufficient (disk )?(space|storage)|not enough (disk )?(space|storage)|alle accounts.*pausiert|accounts?.*pausiert|konto (nicht verfügbar|fehlt|gesperrt|deaktiviert)|kein gültiger account|(account|user) (full|banned|suspended|disabled|gesperrt)|account deaktiviert|upload für diesen account deaktiviert|falscher (user|username|passwort)|incorrect (login|password)|invalid (credentials|api[- ]?key|key|token)|wrong auth|unauthori[sz]ed|not authorized|forbidden|api[- ]?key (fehlt|prüfen)|missing api[- ]?key|(?:^|[^a-z])otp(?:$|[^a-z])|two[- ]?factor|verification code|rate[- ]?limit|too many requests|(?:\b(?:http|status|code|fehler|error)\s*[:/-]?\s*|\()(?:401|403|429|507)\b|\b(?:401|403|429|507)\s+(?:unauthori[sz]ed|forbidden|wrong auth|invalid|denied|too many|rate|insufficient)/.test(s)) return 'account-error';
    if (/csrf|kein upload-server|server.*?(busy|unavailable|try again)|no servers available|filecode|kein filecode|empty.*?(form|response)/.test(s)) return 'hoster-transient';
    if (/econnreset|enotfound|fetch failed|network|socket hang up|abort/.test(s)) return 'network';
    return 'unknown';
  }

  function summarizeBatchErrors(batchSummary) {
    const buckets = {
      'file-rejected': [],
      'account-error': [],
      'hoster-transient': [],
      'network': [],
      'unknown': [],
      'local-persistence': [],
      'aborted': []
    };
    if (!batchSummary || !Array.isArray(batchSummary.files)) return buckets;
    for (const f of batchSummary.files) {
      if (!f || !Array.isArray(f.results)) continue;
      for (const r of f.results) {
        if (!r || r.status === 'done' || r.status === 'skipped') continue;
        const cat = classifyErrorCategory(r.error);
        buckets[cat].push({
          fileName: f.name || f.fileName || '',
          hoster: r.hoster || '',
          error: r.error || '',
          jobId: r.jobId || null
        });
      }
    }
    return buckets;
  }

  function mergeSkippedIntoSummary(summary, skippedJobs) {
    const source = summary && typeof summary === 'object' ? summary : {};
    const merged = {
      ...source,
      files: Array.isArray(source.files)
        ? source.files.map(file => ({ ...file, results: Array.isArray(file.results) ? [...file.results] : [] }))
        : []
    };
    const existingJobIds = new Set();
    const filesByName = new Map();
    for (const file of merged.files) {
      filesByName.set(String(file.name || file.fileName || ''), file);
      for (const result of file.results) {
        if (result?.jobId) existingJobIds.add(result.jobId);
      }
    }
    let added = 0;
    for (const skipped of Array.isArray(skippedJobs) ? skippedJobs : []) {
      if (!skipped || (skipped.jobId && existingJobIds.has(skipped.jobId))) continue;
      const fileName = String(skipped.fileName || skipped.file || '').split(/[\\/]/).pop() || '';
      let file = filesByName.get(fileName);
      if (!file) {
        file = { name: fileName, size: Number(skipped.size) || 0, results: [] };
        merged.files.push(file);
        filesByName.set(fileName, file);
      }
      file.results.push({
        jobId: skipped.jobId || null,
        hoster: skipped.hoster || '',
        status: 'skipped',
        error: skipped.reason || 'Übersprungen'
      });
      if (skipped.jobId) existingJobIds.add(skipped.jobId);
      added++;
    }
    merged.total = (Number(source.total) || 0) + added;
    merged.succeeded = Number(source.succeeded) || 0;
    merged.failed = Number(source.failed) || 0;
    merged.skipped = (Number(source.skipped) || 0) + added;
    return merged;
  }

  const RETRYABLE_CATEGORIES = new Set(['hoster-transient', 'network', 'unknown']);
  function isRetryableCategory(cat) {
    return RETRYABLE_CATEGORIES.has(cat);
  }

  const CATEGORY_LABELS = {
    'file-rejected': 'Datei abgelehnt',
    'account-error': 'Account-Problem',
    'hoster-transient': 'Hoster-Flake',
    'network': 'Netzwerk',
    'unknown': 'Unbekannt',
    'local-persistence': 'Lokale Speicherung',
    'aborted': 'Abgebrochen'
  };

  function escapeMarkdownLabel(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/[\r\n]+/g, ' ')
      .replace(/([\\[\]])/g, '\\$1');
  }

  function escapeMarkdownUrl(value) {
    return String(value === undefined || value === null ? '' : value)
      .trim()
      .replace(/[\r\n]+/g, '')
      .replace(/[()\s<>]/g, ch => (ch === '(' ? '%28' : (ch === ')' ? '%29' : encodeURIComponent(ch))));
  }

  function escapeBbcodeUrl(value) {
    return String(value === undefined || value === null ? '' : value)
      .trim()
      .replace(/[\r\n]+/g, '')
      .replace(/[[\]\s]/g, ch => encodeURIComponent(ch));
  }

  function escapeBbcodeLabel(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/[\r\n]+/g, ' ')
      .replace(/\[(\s*\/?\s*url\b[^\]]*)\]/gi, '($1)');
  }

  function formatLinks(rows, format) {
    if (!Array.isArray(rows)) return '';
    const safe = rows.filter(r => r && r.url);
    if (safe.length === 0) return '';
    switch (format) {
      case 'plain':
        return safe.map(r => r.url).join('\n');
      case 'bbcode':
        return safe.map(r => {
          const label = escapeBbcodeLabel(r.fileName || r.hoster || r.url);
          const url = escapeBbcodeUrl(r.url);
          return `[url=${url}]${label}[/url]`;
        }).join('\n');
      case 'markdown':
        return safe.map(r => {
          const label = escapeMarkdownLabel(r.fileName || r.hoster || r.url);
          const url = escapeMarkdownUrl(r.url);
          return `- [${label}](${url})`;
        }).join('\n');
      case 'html':
        return safe.map(r => {
          const label = r.fileName || r.hoster || r.url;
          const safeUrl = sanitizeHttpUrl(r.url);
          if (!safeUrl) return `<span>${escapeHtml(label)}</span>`;
          return `<a href="${escapeHtml(safeUrl)}">${escapeHtml(label)}</a>`;
        }).join('\n');
      case 'csv': {
        const head = 'fileName,hoster,url\n';
        return head + safe.map(r => (
          [formatCsvCell(r.fileName), formatCsvCell(r.hoster), formatCsvCell(r.url)].join(',')
        )).join('\n');
      }
      case 'json':
        return JSON.stringify(safe.map(r => ({ fileName: r.fileName || '', hoster: r.hoster || '', url: r.url })), null, 2);
      default:
        return safe.map(r => r.url).join('\n');
    }
  }

  const api = {
    summarizePerHoster,
    classifyErrorCategory,
    summarizeBatchErrors,
    mergeSkippedIntoSummary,
    isRetryableCategory,
    RETRYABLE_CATEGORIES,
    CATEGORY_LABELS,
    formatLinks
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.Stats = api;
  }
})(typeof window !== 'undefined' ? window : this);
