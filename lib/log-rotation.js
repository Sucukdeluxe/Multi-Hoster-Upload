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

function restoreIfMissingSync(src, dest) {
  try {
    if (!fs.existsSync(dest)) fs.renameSync(src, dest);
  } catch {}
}

async function restoreIfMissingAsync(src, dest) {
  try {
    await fs.promises.access(dest);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      try { await fs.promises.rename(src, dest); } catch {}
    }
  }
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

    const stagedBackups = new Map();
    const restoreStagedBackups = () => {
      for (let j = backups; j >= 1; j--) {
        const stagedPath = stagedBackups.get(j);
        if (!stagedPath) continue;
        restoreIfMissingSync(stagedPath, getRotatedLogPath(filePath, j));
      }
    };

    for (let i = 1; i <= backups; i++) {
      const origPath = getRotatedLogPath(filePath, i);
      const stagedPath = createStagingPath(origPath);
      try {
        fs.renameSync(origPath, stagedPath);
        stagedBackups.set(i, stagedPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        log(`logRotation: stage backup ${origPath} failed: ${err.message}`);
        restoreStagedBackups();
        restoreIfMissingSync(stagingPath, filePath);
        return false;
      }
    }

    const placed = [];
    const backupPath = getRotatedLogPath(filePath, 1);
    try {
      fs.renameSync(stagingPath, backupPath);
      placed.push({ from: stagingPath, to: backupPath });
      for (let i = 1; i <= backups - 1; i++) {
        const stagedPath = stagedBackups.get(i);
        if (!stagedPath) continue;
        const targetPath = getRotatedLogPath(filePath, i + 1);
        fs.renameSync(stagedPath, targetPath);
        placed.push({ from: stagedPath, to: targetPath });
      }
    } catch (err) {
      log(`logRotation: rename ${stagingPath} -> ${backupPath} failed: ${err.message}`);
      for (let k = placed.length - 1; k >= 0; k--) {
        try { fs.renameSync(placed[k].to, placed[k].from); } catch {}
      }
      restoreStagedBackups();
      restoreIfMissingSync(stagingPath, filePath);
      return false;
    }

    const expiredPath = stagedBackups.get(backups);
    if (expiredPath) {
      try { fs.unlinkSync(expiredPath); } catch {}
    }
    log(`logRotation: rotated ${filePath} (${(size / 1024 / 1024).toFixed(1)} MB) -> ${backupPath}`);
    return true;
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

  const stagedBackups = new Map();
  const restoreStagedBackups = async () => {
    for (let j = backups; j >= 1; j--) {
      const stagedPath = stagedBackups.get(j);
      if (!stagedPath) continue;
      await restoreIfMissingAsync(stagedPath, getRotatedLogPath(filePath, j));
    }
  };

  for (let i = 1; i <= backups; i++) {
    const origPath = getRotatedLogPath(filePath, i);
    const stagedPath = createStagingPath(origPath);
    try {
      await fs.promises.rename(origPath, stagedPath);
      stagedBackups.set(i, stagedPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      log(`logRotation: stage backup ${origPath} failed: ${error.message}`);
      await restoreStagedBackups();
      await restoreIfMissingAsync(stagingPath, filePath);
      return false;
    }
  }

  const placed = [];
  const backupPath = getRotatedLogPath(filePath, 1);
  try {
    await fs.promises.rename(stagingPath, backupPath);
    placed.push({ from: stagingPath, to: backupPath });
    for (let i = 1; i <= backups - 1; i++) {
      const stagedPath = stagedBackups.get(i);
      if (!stagedPath) continue;
      const targetPath = getRotatedLogPath(filePath, i + 1);
      await fs.promises.rename(stagedPath, targetPath);
      placed.push({ from: stagedPath, to: targetPath });
    }
  } catch (error) {
    log(`logRotation: rename ${stagingPath} -> ${backupPath} failed: ${error.message}`);
    for (let k = placed.length - 1; k >= 0; k--) {
      try { await fs.promises.rename(placed[k].to, placed[k].from); } catch {}
    }
    await restoreStagedBackups();
    await restoreIfMissingAsync(stagingPath, filePath);
    return false;
  }

  const expiredPath = stagedBackups.get(backups);
  if (expiredPath) {
    try { await fs.promises.unlink(expiredPath); } catch {}
  }
  log(`logRotation: rotated ${filePath} (${(size / 1024 / 1024).toFixed(1)} MB) -> ${backupPath}`);
  return true;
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
