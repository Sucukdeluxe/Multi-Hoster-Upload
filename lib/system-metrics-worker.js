const { parentPort } = require('node:worker_threads');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { performance } = require('node:perf_hooks');
const { runtimePerformance } = require('./performance-monitor');

const WINDOWS_PROBE = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $d=@(Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk | ForEach-Object { @{ Name=$_.Name; Timestamp_PerfTime=[string]$_.Timestamp_PerfTime; Frequency_PerfTime=[string]$_.Frequency_PerfTime; Timestamp_Sys100NS=[string]$_.Timestamp_Sys100NS; PercentIdleTime=[string]$_.PercentIdleTime; DiskReadBytesPersec=[string]$_.DiskReadBytesPersec; DiskWriteBytesPersec=[string]$_.DiskWriteBytesPersec; DiskReadsPersec=[string]$_.DiskReadsPersec; DiskWritesPersec=[string]$_.DiskWritesPersec; CurrentDiskQueueLength=[string]$_.CurrentDiskQueueLength } }); $v=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ DeviceID=$_.DeviceID; Size=[string]$_.Size; FreeSpace=[string]$_.FreeSpace } }); @{disks=$d;volumes=$v} | ConvertTo-Json -Depth 4 -Compress";

async function readWindowsCounters({ runner = promisify(execFile), signal } = {}) {
  const started = performance.now();
  let request;
  try {
    request = runner('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROBE],
      { windowsHide: true, shell: false, timeout: 8000, maxBuffer: 1024 * 1024, encoding: 'utf8', signal });
  } finally {
    runtimePerformance.record('host.spawn.sync', performance.now() - started);
  }
  const { stdout } = await request;
  const value = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  if (!Array.isArray(value.disks) || !Array.isArray(value.volumes) || value.disks.length > 256 || value.volumes.length > 256) throw Error('INVALID_METRICS');
  return value;
}

if (parentPort) {
  let active = null;
  parentPort.on('message', async message => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'cancel') {
      if (active?.id === message.id) active.controller.abort();
      return;
    }
    if (message.type !== 'read' || !Number.isSafeInteger(message.id) || active) return;
    const controller = new AbortController();
    active = { id: message.id, controller };
    let value;
    let error = false;
    try {
      value = await readWindowsCounters({ signal: controller.signal });
    } catch {
      error = true;
    }
    const spawnMs = runtimePerformance.operations.get('host.spawn.sync')?.lastMs;
    active = null;
    try {
      parentPort.postMessage({ id: message.id, value, error, spawnMs });
    } catch {}
  });
}

module.exports = { readWindowsCounters };
