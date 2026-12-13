const fs = require('fs');
const path = require('path');

const activeRotations = new Set();
const asyncRotationChains = new Map();
let rotationSeq = 0;

function getLockKey(filePath) {
  const resolved = path.resolve(String(filePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getRotatedLogPath(filePath, backup) {
  const index = Number(backup);
  if (!Number.isInteger(index) || index < 1) return filePath;
  const ext = path.extname(filePath);
  const base = filePath.slice(0, filePath.length - ext.length);
  return `${base}.${index}${ext}`;
}

function clampBackups(maxBackups) {
  return Math.max(1, Math.floor(Number(maxBackups) || 0));
}

function createStagingPath(filePath) {
  rotationSeq = (rotationSeq + 1) % 1000000;
  return `${filePath}.rotating-${process.pid}-${Date.now()}-${rotationSeq}`;
}

function maybeRotateLogFile(filePath, maxBytes, maxBackups = 3, log = () => {}) {
  if (!filePath || !Number.isFinite(maxBytes) || maxBytes <= 0) return false;
  const lockKey = getLockKey(filePath);
  if (activeRotations.has(lockKey)) return false;
  const backups = clampBackups(maxBackups);
  activeRotations.add(lockKey);
  try {
    let size = 0;
    try {
      const st = fs.statSync(filePath);
      size = st.size;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        log(`logRotation: stat ${filePath} failed: ${err.message}`);
      }
      return false;
    }
    if (size <= maxBytes) return false;

    const stagingPath = createStagingPath(filePath);
    try {
      fs.renameSync(filePath, stagingPath);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        log(`logRotation: stage rename ${filePath} failed: ${err.message}`);
      }
      return false;
    }

    try { fs.unlinkSync(getRotatedLogPath(filePath, backups)); } catch {}
    for (let i = backups - 1; i >= 1; i--) {
      try { fs.renameSync(getRotatedLogPath(filePath, i), getRotatedLogPath(filePath, i + 1)); } catch {}
    }

    const backupPath = getRotatedLogPath(filePath, 1);
    try {
      fs.renameSync(stagingPath, backupPath);
      log(`logRotation: rotated ${filePath} (${(size / 1024 / 1024).toFixed(1)} MB) -> ${backupPath}`);
      return true;
    } catch (err) {
      log(`logRotation: rename ${stagingPath} -> ${backupPath} failed: ${err.message}`);
      try {
        if (!fs.existsSync(filePath)) fs.renameSync(stagingPath, filePath);
      } catch {}
      return false;
    }
  } finally {
    activeRotations.delete(lockKey);
  }
}

async function rotateLogFileAsyncUnlocked(filePath, maxBytes, backups, log) {
  let size;
  try {
    size = (await fs.promises.stat(filePath)).size;
  } catch (error) {
    if (error && error.code !== 'ENOENT') log(`logRotation: stat ${filePath} failed: ${error.message}`);
    return false;
  }
  if (size <= maxBytes) return false;

  const stagingPath = createStagingPath(filePath);
  try {
    await fs.promises.rename(filePath, stagingPath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log(`logRotation: stage rename ${filePath} failed: ${error.message}`);
    }
    return false;
  }

  try { await fs.promises.unlink(getRotatedLogPath(filePath, backups)); } catch {}
  for (let i = backups - 1; i >= 1; i--) {
    try { await fs.promises.rename(getRotatedLogPath(filePath, i), getRotatedLogPath(filePath, i + 1)); } catch {}
  }

  const backupPath = getRotatedLogPath(filePath, 1);
  try {
    await fs.promises.rename(stagingPath, backupPath);
    log(`logRotation: rotated ${filePath} (${(size / 1024 / 1024).toFixed(1)} MB) -> ${backupPath}`);
    return true;
  } catch (error) {
    log(`logRotation: rename ${stagingPath} -> ${backupPath} failed: ${error.message}`);
    try {
      await fs.promises.access(filePath);
    } catch {
      try { await fs.promises.rename(stagingPath, filePath); } catch {}
    }
    return false;
  }
}

function maybeRotateLogFileAsync(filePath, maxBytes, maxBackups = 3, log = () => {}) {
  if (!filePath || !Number.isFinite(maxBytes) || maxBytes <= 0) return Promise.resolve(false);
  const lockKey = getLockKey(filePath);
  const backups = clampBackups(maxBackups);
  const previous = asyncRotationChains.get(lockKey) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    activeRotations.add(lockKey);
    try {
      return await rotateLogFileAsyncUnlocked(filePath, maxBytes, backups, log);
    } finally {
      activeRotations.delete(lockKey);
    }
  });
  const tracked = current.finally(() => {
    if (asyncRotationChains.get(lockKey) === tracked) {
      asyncRotationChains.delete(lockKey);
    }
  });
  asyncRotationChains.set(lockKey, tracked);
  return current;
}

module.exports = { getRotatedLogPath, maybeRotateLogFile, maybeRotateLogFileAsync };
