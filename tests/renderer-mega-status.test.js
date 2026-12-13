const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const QueueStats = require('../renderer/queue-stats.js');
const I18n = require('../renderer/i18n.js');

describe('QueueStats MEGA-Hybrid phase accounting', () => {
  it('counts Vorab-Queue and staged-ready rows under waiting instead of active', () => {
    const hosters = ['voe.sx', 'byse.sx', 'vidmoly.me', 'doodstream.com'];
    const jobs = [];
    for (let ep = 1; ep <= 13; ep++) {
      for (const hoster of hosters) {
        const isDownloading = ep <= 2;
        const isStagedReady = ep >= 3 && ep <= 5;
        jobs.push({
          id: `ep${ep}-${hoster}`,
          file: `mega://file/ep${ep}`,
          fileName: `Show.S01E${String(ep).padStart(2, '0')}.mkv`,
          hoster,
          sourceType: 'mega',
          status: isDownloading ? 'uploading' : 'queued',
          megaPhase: isDownloading ? 'downloading' : (isStagedReady ? 'staged-ready' : 'queued'),
          megaPct: isDownloading ? 48 : (isStagedReady ? 100 : 0),
          bytesTotal: 1_400_000_000,
          bytesUploaded: 0
        });
      }
    }

    const stats = QueueStats.calculateQueueStats(jobs);
    assert.equal(stats.total, 52);
    assert.equal(stats.inProgress, 8);
    assert.equal(stats.remaining, 52);
    assert.equal(stats.remaining - stats.inProgress, 44);
    assert.equal(stats.bytesRemaining, 52 * 1_400_000_000);
  });

  it('keeps legacy getting-server rows with megaPhase queued in waiting', () => {
    const stats = QueueStats.calculateQueueStats([
      { status: 'getting-server', megaPhase: 'queued', bytesTotal: 100, bytesUploaded: 0 },
      { status: 'getting-server', megaPhase: 'starting', bytesTotal: 100, bytesUploaded: 0 },
      { status: 'uploading', megaPhase: null, bytesTotal: 100, bytesUploaded: 40 }
    ]);
    assert.equal(stats.inProgress, 2);
    assert.equal(stats.remaining, 3);
    assert.equal(stats.remaining - stats.inProgress, 1);
    assert.equal(stats.bytesRemaining, 260);
  });
});

describe('I18n MEGA-Hybrid and CloudDrop Bridge translations', () => {
  it('translates calm MEGA-Hybrid phases and bridge states bidirectionally', () => {
    const cases = [
      ['Vorab-Queue', 'Pre-stage queue'],
      ['MEGA startet · 0%', 'MEGA starting · 0%'],
      ['MEGA lädt · 48%', 'MEGA loading · 48%'],
      ['MEGA bereit · Wartet', 'MEGA ready · Queued'],
      ['Lädt hoch · 62%', 'Uploading · 62%'],
      ['MEGA-Vorab', 'MEGA pre-stage'],
      ['2 aktiv', '2 active'],
      ['5 bereit', '5 ready'],
      ['6 wartend', '6 waiting'],
      ['Hybrid (24 Slots)', 'Hybrid (24 slots)'],
      ['Proxy-Schwarm (16 Slots)', 'Proxy Swarm (16 slots)'],
      ['Direkt (8 Verb.)', 'Direct (8 conn.)'],
      ['Verbindung wird wiederhergestellt…', 'Reconnecting…'],
      ['4 von 4 aktiv', '4 of 4 active'],
      ['(kein Account)', '(no account)']
    ];

    for (const [de, en] of cases) {
      assert.equal(I18n.translateText(de, 'en'), en);
      assert.equal(I18n.translateText(en, 'de'), de);
    }
  });
});

describe('Renderer CSS and HTML performance and UI invariants', () => {
  const root = path.join(__dirname, '..');
  const css = fs.readFileSync(path.join(root, 'renderer/styles.css'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');

  it('places #megaStageStrip between #queueCommandBar and #queueContainer', () => {
    const cmdIdx = html.indexOf('id="queueCommandBar"');
    const stripIdx = html.indexOf('id="megaStageStrip"');
    const containerIdx = html.indexOf('id="queueContainer"');
    assert.ok(cmdIdx > 0 && stripIdx > cmdIdx && containerIdx > stripIdx);
  });

  it('removes 60Hz row hover and progress transform transitions from queue CSS', () => {
    assert.doesNotMatch(css, /\.queue-row:hover\s*\{[^}]*transition\s*:/);
    assert.doesNotMatch(css, /\.progress-bar-fill\.status-uploading\s*\{[^}]*transition\s*:/);
    assert.doesNotMatch(css, /\.progress-bar-fill\.status-mega-downloading\s*\{[^}]*transition\s*:/);
    assert.match(css, /\.queue-container\s*\{[^}]*will-change:\s*scroll-position/);
    assert.match(css, /\.queue-row\s*\{[^}]*contain:\s*layout style/);
  });

  it('defines calm reconnecting state and MEGA phases for Dark and Light themes without pill badges', () => {
    assert.match(css, /\.clouddrop-bridge-state\[data-state="reconnecting"\]/);
    assert.match(css, /\[data-theme="light"\]\s+\.clouddrop-bridge-state\[data-state="reconnecting"\]/);
    assert.match(css, /\.status-badge\.status-mega-queued/);
    assert.match(css, /\.status-badge\.status-mega-downloading/);
    assert.match(css, /\.status-badge\.status-mega-ready/);
    assert.match(css, /\[data-theme="light"\]\s+\.status-badge\.status-mega-downloading/);
    assert.doesNotMatch(css, /\.status-badge[^{]*\{[^}]*border-radius:\s*999px/);
  });
});
