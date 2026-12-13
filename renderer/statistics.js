(() => {
  const view = document.getElementById('history-view');
  const labels = { session: 'Sitzung', today: 'Heute', last24: 'Letzte 24 Stunden', week: 'Sieben Tage', month: '30 Tage', all: 'Gesamt' };
  const byId = id => document.getElementById(id);
  const text = value => window.localizeUiText(value);
  let range = 'session';
  let generation = 0;
  let pending = false;
  let resetting = false;
  let current = null;
  let transientNotice = '';
  let dismissedPersistenceError = '';
  const rangeCache = new Map();
  let lastSpeed = 0;
  let lastSpeedAt = 0;
  const points = [];
  const MAX_POINTS = 120;
  let tickTimer = null;
  const count = value => new Intl.NumberFormat(window.getUiLocale(), { maximumFractionDigits: 0 }).format(value);
  const decimal = value => new Intl.NumberFormat(window.getUiLocale(), { maximumFractionDigits: 1 }).format(value);
  function bytes(value) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
    return decimal(value) + ' ' + units[index];
  }
  function speed(value) {
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    let index = 0;
    while (value >= 1000 && index < units.length - 1) { value /= 1000; index++; }
    return decimal(value) + ' ' + units[index];
  }
  function isRecoveryPersistenceNotice(message) {
    return /beschädigt|neu aufgebaut|wiederhergestellt|recovered|rebuilt|corrupt/i.test(String(message || ''));
  }
  function renderNotice() {
    const noticeBox = byId('statisticsNotice');
    const noticeText = byId('statisticsNoticeText');
    const retryBtn = byId('statisticsRetry');
    if (!noticeBox || !noticeText) return;
    const persistenceError = current?.persistenceError || '';
    if (!persistenceError) dismissedPersistenceError = '';
    const activePersistence = persistenceError && persistenceError !== dismissedPersistenceError ? persistenceError : '';
    const rawMessage = transientNotice || activePersistence;
    noticeBox.hidden = !rawMessage;
    noticeText.textContent = rawMessage ? text(rawMessage) : '';
    if (retryBtn) {
      const dismissible = !transientNotice && Boolean(activePersistence) && isRecoveryPersistenceNotice(activePersistence);
      retryBtn.textContent = text(dismissible ? 'Ausblenden' : 'Erneut versuchen');
      retryBtn.dataset.mode = dismissible ? 'dismiss' : 'retry';
    }
  }
  function controls(disabled) {
    view.querySelectorAll('[data-statistics-reset]').forEach(button => { button.disabled = disabled || (button.dataset.statisticsReset === 'errors' && !current?.failed); });
  }
  function render(data, targetRange = range) {
    current = data;
    rangeCache.set(targetRange, data);
    const message = data.historyImported
      ? 'Enthält vorhandenen Verlauf. Frühere Wiederholungen und aktive Uploadzeit sind nicht vollständig erfasst.'
      : 'Lokale Upload-Statistik. Wiederholungen zählen zum Datenverkehr; abgebrochene und übersprungene Uploads nicht zur Erfolgsquote.';
    byId('statisticsMessage').textContent = text(message);
    byId('statisticsProviderScope').textContent = text(labels[range]);
    const values = { bytes: bytes(data.bytes), completed: count(data.completed), successRate: data.successRate === null ? '–' : decimal(data.successRate) + ' %', averageSpeedBps: data.averageSpeedBps === null ? '–' : speed(data.averageSpeedBps), failed: count(data.failed) };
    const sources = { bytes: labels[range], completed: 'Erfolgreiche Uploads je Hoster', successRate: 'Erfolgreich / erfolgreich und fehlgeschlagen', averageSpeedBps: data.averageSpeedBps === null ? 'Keine vollständige aktive Uploadzeit verfügbar' : 'Seit Beginn der Datenverkehrserfassung', failed: 'Endgültig fehlgeschlagene Uploads' };
    for (const [key, value] of Object.entries(values)) {
      view.querySelector('[data-statistics-value="' + key + '"]').textContent = value;
      view.querySelector('[data-statistics-source="' + key + '"]').textContent = text(sources[key]);
    }
    view.querySelector('[data-statistics-card="failed"]').classList.toggle('statistics-kpi-danger', data.failed > 0);
    const providers = Array.isArray(data.providers) ? data.providers : [];
    const rows = providers.map(provider => {
      const row = document.createElement('div');
      row.className = 'statistics-provider-row';
      row.setAttribute('role', 'row');
      for (const [index, value] of [provider.label, bytes(provider.bytes), count(provider.completed) + ' ' + text('fertig') + ' · ' + count(provider.failed) + ' ' + text('Fehler')].entries()) {
        const cell = document.createElement('span');
        cell.setAttribute('role', 'cell');
        cell.textContent = value;
        if (!index) cell.className = 'statistics-provider-name';
        if (index === 2 && provider.failed) cell.className = 'statistics-provider-errors';
        row.append(cell);
      }
      return row;
    });
    if (rows.length > 0) {
      byId('statisticsProviders').replaceChildren(...rows);
    } else {
      const empty = document.createElement('div');
      empty.className = 'statistics-provider-empty';
      empty.textContent = text('Keine Hoster-Daten in diesem Zeitraum.');
      byId('statisticsProviders').replaceChildren(empty);
    }
    renderNotice();
    controls(resetting);
    draw();
  }
  async function refresh(force = false, background = false) {
    if ((!force && (!view.classList.contains('active') || !view.classList.contains('statistics-mode'))) || pending || resetting) return;
    const requestedRange = range;
    const request = ++generation;
    pending = true;
    try {
      const data = await window.api.getStatistics(requestedRange);
      if (request === generation) {
        if (!background) transientNotice = '';
        render(data, requestedRange);
      }
    } catch {
      if (request === generation) {
        if (!background || !transientNotice) {
          transientNotice = 'Statistiken konnten nicht geladen werden. Erneut versuchen.';
        }
        renderNotice();
        controls(true);
      }
    } finally { if (request === generation) pending = false; }
  }
  function selectRange(value) {
    if (!Object.hasOwn(labels, value)) return;
    generation++;
    pending = false;
    range = value;
    view.classList.add('statistics-mode');
    window.closeHistoryRetentionMenu();
    view.querySelectorAll('[data-statistics-range]').forEach(button => {
      const active = button.dataset.statisticsRange === range;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
      if (active) window._syncSidebarIndicator(button, true);
    });
    const cached = rangeCache.get(range);
    if (cached) {
      render(cached, range);
    } else {
      byId('statisticsProviderScope').textContent = text(labels[range]);
      if (!current) {
        view.querySelectorAll('[data-statistics-value]').forEach(node => { node.textContent = '–'; });
        byId('statisticsMessage').textContent = text('Statistiken werden geladen…');
        controls(true);
      }
    }
    void refresh(true);
  }
  function showHistory() {
    view.classList.remove('statistics-mode');
    view.querySelectorAll('[data-statistics-range]').forEach(button => {
      button.classList.remove('active');
      button.setAttribute('aria-pressed', 'false');
    });
  }
  async function reset(scope) {
    if (resetting) return;
    resetting = true;
    const messages = {
      session: 'Statistikwerte dieser Sitzung zurücksetzen? Uploads, Dateien und Verlauf bleiben erhalten.',
      all: 'Alle gespeicherten Statistikwerte zurücksetzen? Uploads, Dateien und Verlauf bleiben erhalten.',
      errors: 'Fehlerzähler in allen Statistikzeiträumen zurücksetzen? Uploads und Verlauf bleiben unverändert.'
    };
    try {
      if (!await window.showAppConfirm({ title: 'Statistiken zurücksetzen?', message: messages[scope], confirmText: 'Zurücksetzen', danger: true })) {
        resetting = false;
        return;
      }
      generation++;
      pending = false;
      transientNotice = '';
      renderNotice();
      controls(true);
      await window.api.resetStatistics(scope);
      rangeCache.clear();
      resetting = false;
      await refresh(true, false);
    } catch {
      resetting = false;
      transientNotice = 'Statistiken konnten nicht zurückgesetzt werden. Erneut versuchen.';
      renderNotice();
      controls(false);
    }
  }
  function draw() {
    if (!view.classList.contains('active') || !view.classList.contains('statistics-mode')) return;
    const canvas = byId('statisticsCanvas');
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.scale(dpr, dpr);
    const style = window.getComputedStyle(document.documentElement);
    const color = name => style.getPropertyValue(name).trim();
    ctx.font = '12px ' + window.getComputedStyle(document.body).fontFamily;
    const now = Date.now();
    const visible = points.filter(p => p.time >= now - 60000);
    const max = Math.max(1000000, ...visible.map(p => p.speed));
    const magnitude = Math.pow(10, Math.floor(Math.log10(max)));
    const ceiling = [1, 2, 5, 10].map(n => n * magnitude).find(n => n >= max);
    const left = Math.ceil(Math.max(...Array.from({ length: 6 }, (_, i) => ctx.measureText(speed(ceiling * i / 5)).width))) + 16;
    const chartWidth = Math.max(1, width - left - 20);
    const chartHeight = height - 50;
    ctx.strokeStyle = color('--border');
    ctx.fillStyle = color('--text-dim');
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 5; i++) {
      const y = 20 + chartHeight * i / 5;
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(width - 20, y); ctx.stroke();
      ctx.fillText(speed(ceiling * (1 - i / 5)), left - 8, y);
    }
    ctx.textAlign = 'center';
    ctx.fillText('60s', left, height - 12);
    ctx.fillText('30s', left + chartWidth / 2, height - 12);
    ctx.fillText('0s', width - 20, height - 12);
    canvas.setAttribute('aria-label', text('Upload-Bandbreitenverlauf der letzten 60 Sekunden') + ': ' + speed(lastSpeed));
    if (!visible.some(p => p.speed > 0)) {
      ctx.font = '13px ' + window.getComputedStyle(document.body).fontFamily;
      ctx.fillText(text('Kein Upload-Datenverkehr in den letzten 60 Sekunden'), left + chartWidth / 2, height / 2);
      return;
    }
    const coords = visible.map(p => ({ x: left + (p.time - now + 60000) / 60000 * chartWidth, y: 20 + chartHeight * (1 - p.speed / ceiling) }));
    ctx.beginPath();
    coords.forEach((p, index) => index ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.lineTo(coords.at(-1).x, 20 + chartHeight); ctx.lineTo(coords[0].x, 20 + chartHeight); ctx.closePath();
    ctx.save(); ctx.globalAlpha = .15; ctx.fillStyle = color('--accent'); ctx.fill(); ctx.restore();
    ctx.beginPath(); coords.forEach((p, index) => index ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.strokeStyle = color('--accent'); ctx.lineWidth = 2; ctx.stroke();
  }
  view.querySelectorAll('[data-statistics-range]').forEach(button => button.addEventListener('click', () => selectRange(button.dataset.statisticsRange)));
  view.querySelectorAll('[data-statistics-reset]').forEach(button => button.addEventListener('click', () => reset(button.dataset.statisticsReset)));
  byId('statisticsRetry').addEventListener('click', () => {
    const retryBtn = byId('statisticsRetry');
    if (retryBtn?.dataset.mode === 'dismiss' && current?.persistenceError) {
      dismissedPersistenceError = current.persistenceError;
      renderNotice();
      return;
    }
    transientNotice = '';
    renderNotice();
    void refresh(true, false);
  });
  window.api.onUploadStats(data => {
    lastSpeed = data.state === 'idle' ? 0 : Math.max(0, Number(data.globalSpeedKbs) || 0) * 1000;
    lastSpeedAt = Date.now();
  });
  function tickStatistics() {
    if (document.hidden) return;
    const now = Date.now();
    if (now - lastSpeedAt > 3000) lastSpeed = 0;
    points.push({ time: now, speed: lastSpeed });
    while (points.length && points[0].time < now - 60000) points.shift();
    while (points.length > MAX_POINTS) points.shift();
    void refresh(false, true);
    draw();
  }
  function syncTickTimer() {
    if (document.hidden) {
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      return;
    }
    if (tickTimer === null) {
      tickTimer = setInterval(tickStatistics, 1000);
    }
  }
  document.addEventListener('visibilitychange', () => {
    syncTickTimer();
    if (!document.hidden) {
      void refresh(false, true);
      draw();
    }
  });
  syncTickTimer();
  new window.ResizeObserver(draw).observe(byId('statisticsCanvas'));
  window.UploadStatisticsView = { refresh, showHistory, selectRange, localize: () => { if (current) render(current); else { renderNotice(); draw(); } } };
  controls(true);
})();
