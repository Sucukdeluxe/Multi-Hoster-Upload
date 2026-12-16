'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const crypto = require('node:crypto');
const hosts = ['doodstream.com', 'voe.sx', 'byse.sx'];
const MiB = 1024 ** 2;

function prepare(root, folder, count, historySize, uploadSize, groups) {
  const profile = path.join(folder, 'profile');
  const sources = path.join(folder, 'source');
  const monitor = path.join(folder, '_mkv');
  const temp = path.join(folder, 'tmp');
  for (const dir of [profile, sources, monitor, temp]) fs.mkdirSync(dir, { recursive: true });
  const common = path.join(sources, 'fixture.bin');
  const f = fs.openSync(common, 'wx');
  const prefix = Buffer.alloc(MiB, 87);
  prefix.writeUInt32BE(0x1a45dfa3);
  fs.writeSync(f, prefix);
  fs.ftruncateSync(f, uploadSize);
  fs.closeSync(f);
  const small = path.join(sources, 'small.bin');
  fs.writeFileSync(small, prefix);
  fs.truncateSync(small, 128 * MiB);
  for (let n = 0; n < count + 128; n++) fs.linkSync(n % 3 === 0 ? small : common, path.join(sources, filename(n)));
  for (let n = 0; n < groups; n++) {
    const dir = path.join(monitor, 'Season' + n);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'old-' + n + '.nfo'), prefix.subarray(0, 2048));
  }
  const settings = {
    language: 'de',
    autoHealthCheckEnabled: false,
    deleteSourceAfterSuccessfulUpload: false,
    autoStartRestoredQueue: false,
    resumeQueueOnLaunch: true,
    logFilePath: path.join(profile, 'links.txt'),
    parallelUploadCount: 75,
    removeFromQueueOnDone: false,
    globalMaxSpeedKbs: 0,
    mega: {
      tempDir: temp,
      smartProxyEnabled: false,
      downloadMode: 'direct-only',
      maxActiveMegaDownloads: 6,
      maxConcurrentFiles: 80,
      maxDiskGb: 80,
      directConcurrency: 4,
      directChunkSizeMb: 8,
      preferVoeNative: false,
      byseViaVoeChain: false
    },
    folderMonitor: {
      enabled: true,
      folderPath: monitor,
      delaySec: 1,
      recursive: true,
      includeExisting: false,
      hosters: hosts,
      skipDuplicates: true,
      extensions: 'mkv',
      autoStart: true,
      queueLimitJobs: 15000,
      paused: false
    }
  };
  const config = { globalSettings: settings, hosters: {}, hosterSettings: {} };
  for (const h of hosts) {
    config.hosters[h] = [
      { id: 'test-' + h, label: 'Test ' + h, enabled: true, authType: 'api', apiKey: 'fixture-only-' + h }
    ];
    config.hosterSettings[h] = { parallelCount: 25, timeIntervalSec: 0, retries: 0, maxSizeMb: 0, logToFile: true };
  }
  fs.writeFileSync(path.join(profile, 'electron-config.json'), JSON.stringify(config));
  const history = [];
  for (let i = 0; i < historySize; i += 50) {
    const files = [];
    for (let k = i; k < Math.min(i + 50, historySize); k++)
      files.push({
        name: 'Archiv-' + k + '.mkv',
        size: uploadSize,
        results: hosts.map((hoster, h) => ({
          hoster,
          status: 'done',
          download_url: 'https://example.invalid/' + h + '/' + k,
          file_code: 'test-' + k,
          attempt: 1,
          durationSec: 90
        }))
      });
    history.push({ id: 'test-batch-' + i, timestamp: Date.now() - i * 5000, files });
  }
  fs.writeFileSync(path.join(profile, 'electron-history.json'), JSON.stringify(history));
  return { root, folder, profile, monitor, sources, temp, common, hosts, uploadSize };
}
function filename(n) {
  return 'Archiv.Folge.' + String(n).padStart(4, '0') + '.1080p.Test.mkv';
}

function buildJobs(info, files, downloads) {
  const queue = [];
  for (let i = 0; i < files + downloads; i++) {
    const mega = i >= files,
      name = filename(i);
    const file = mega ? 'mega://file/F' + i : path.join(info.sources, name);
    const size = mega ? info.downloadSize : i % 3 === 0 ? 128 * MiB : info.uploadSize;
    for (const hoster of hosts) {
      queue.push({
        id: 'job-' + queue.length,
        file,
        fileName: name,
        hoster,
        bytesTotal: size,
        bytesUploaded: 0,
        speedKbs: 0,
        progress: 0,
        status: 'queued',
        elapsed: 0,
        remaining: 0,
        attempt: 0,
        ...(mega
          ? {
              sourceType: 'mega',
              megaMeta: {
                sourceKind: 'file',
                nodeId: 'F' + i,
                canonicalFileKey: file,
                fileName: name,
                fileSize: size,
                fileKeyHex: '00'.repeat(16),
                nonceHex: '00'.repeat(8)
              }
            }
          : { sourceSize: size })
      });
    }
  }
  return queue;
}

async function startServer(downMB, relays = 0) {
  const stats = { up: 0, down: 0, finished: 0, open: 0, downloads: 0, peak: 0, failed: 0, maxDown: 0 };
  const block = Buffer.alloc(256 * 1024, 73);
  let next = 0;
  const receive = async (req, res) => {
    res.on('error', () => {});
    req.on('error', () => {});
    if (req.method === 'POST' && req.url === '/upload') {
      stats.open++;
      stats.peak = Math.max(stats.peak, stats.open);
      req.on('data', (chunk) => {
        stats.up += chunk.length;
      });
      req.once('close', () => stats.open--);
      req.once('end', () => {
        stats.finished++;
        res.end('ok');
      });
      return;
    }
    const requestPath = req.url.startsWith('http://127.0.0.1:') ? new URL(req.url).pathname : req.url;
    const match = requestPath.match(/^\/file\/[a-zA-Z0-9]+\/(\d+)-(\d+)$/);
    if (!match) {
      stats.failed++;
      res.writeHead(404);
      res.end();
      return;
    }
    const start = Number(match[1]),
      end = Number(match[2]);
    if (end < start || end - start > 64 * MiB) {
      stats.failed++;
      res.writeHead(416);
      res.end();
      return;
    }
    stats.downloads++;
    stats.maxDown = Math.max(stats.maxDown, stats.downloads);
    res.writeHead(200, { 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream' });
    try {
      for (let pos = start; pos <= end; ) {
        if (res.destroyed) break;
        const n = Math.min(block.length, end - pos + 1);
        const now = performance.now();
        next = Math.max(next, now - 6) + n / (1000 * downMB);
        if (next > now + 0.5) await delay(next - now);
        if (res.destroyed) break;
        const ok = res.write(block.subarray(0, n));
        stats.down += n;
        pos += n;
        if (!ok)
          await new Promise((resolve) => {
            const end = () => {
              res.off('drain', end);
              res.off('close', end);
              resolve();
            };
            res.once('drain', end);
            res.once('close', end);
          });
      }
      if (!res.destroyed) res.end();
    } finally {
      stats.downloads--;
    }
  };
  const endpoints = [];
  const listen = async () => {
    const server = http.createServer(receive);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    endpoints.push(server);
    return 'http://127.0.0.1:' + server.address().port;
  };
  const url = await listen();
  const proxies = [];
  for (let i = 0; i < relays; i++) proxies.push(await listen());
  return {
    url, proxies, stats,
    stop: () => {
      for (const server of endpoints) {
        server.closeAllConnections();
        server.close();
      }
    }
  };
}
function opaqueId() {
  return crypto.randomBytes(5).toString('hex');
}
module.exports = { prepare, buildJobs, filename, startServer, opaqueId, MiB };
