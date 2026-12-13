const fs = require('fs');
const path = require('path');
const { isStagedSourceFile, isMegaStagePath } = require('./source-cleanup-policy');

const PARTIAL_TEMP_SUFFIXES = ['.part', '.tmp', '.crdownload', '.filepart', '.!ut'];

function isPartialTempFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const base = filePath.split(/[\\/]/).pop().toLowerCase();
  return PARTIAL_TEMP_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

async function resolveDirKey(fsPromises, pathImpl, dirPath) {
  let resolved = dirPath;
  if (typeof fsPromises.realpath === 'function') {
    try {
      resolved = await fsPromises.realpath(dirPath);
    } catch {
      resolved = typeof pathImpl.resolve === 'function' ? pathImpl.resolve(dirPath) : dirPath;
    }
  } else if (typeof pathImpl.resolve === 'function') {
    resolved = pathImpl.resolve(dirPath);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function buildFileDescriptor(fullPath, name, stat) {
  const descriptor = {
    path: fullPath,
    name,
    size: Number(stat?.size) || 0
  };
  if (Number.isFinite(stat?.mtimeMs)) descriptor.mtimeMs = stat.mtimeMs;
  return descriptor;
}

async function walkFolderAsync(rootDir, options = {}) {
  const fsPromises = options.fsPromises || fs.promises;
  const pathImpl = options.pathImpl || path;
  const yieldFn = options.yieldFn || (() => new Promise(setImmediate));
  const recursive = options.recursive !== false;
  const files = [];
  const stack = [rootDir];
  const visitedDirs = new Set();
  visitedDirs.add(await resolveDirKey(fsPromises, pathImpl, rootDir));
  let scanned = 0;

  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === rootDir) throw error;
      continue;
    }
    for (const entry of entries) {
      const fullPath = pathImpl.join(dir, entry.name);
      if (isMegaStagePath(fullPath)) continue;
      if (entry.isDirectory()) {
        if (!recursive) continue;
        const dirKey = await resolveDirKey(fsPromises, pathImpl, fullPath);
        if (visitedDirs.has(dirKey)) continue;
        visitedDirs.add(dirKey);
        stack.push(fullPath);
      } else if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        if (isStagedSourceFile(entry.name)) continue;
        let targetStat;
        try {
          targetStat = await fsPromises.stat(fullPath);
        } catch {
          continue;
        }
        if (typeof targetStat?.isDirectory === 'function' && targetStat.isDirectory()) {
          if (!recursive) continue;
          const dirKey = await resolveDirKey(fsPromises, pathImpl, fullPath);
          if (visitedDirs.has(dirKey)) continue;
          visitedDirs.add(dirKey);
          stack.push(fullPath);
        } else if (typeof targetStat?.isFile === 'function' && targetStat.isFile()) {
          if (isPartialTempFile(entry.name)) continue;
          files.push(buildFileDescriptor(fullPath, entry.name, targetStat));
        }
      } else if (entry.isFile() && !isStagedSourceFile(entry.name) && !isPartialTempFile(entry.name)) {
        let stat;
        try {
          stat = await fsPromises.stat(fullPath);
        } catch (error) {
          if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue;
          stat = { size: 0 };
        }
        files.push(buildFileDescriptor(fullPath, entry.name, stat));
      }
    }
    scanned++;
    if (scanned % 8 === 0) await yieldFn();
  }

  return files;
}

module.exports = { walkFolderAsync, isPartialTempFile };
