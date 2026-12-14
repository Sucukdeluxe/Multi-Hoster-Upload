const RETRY_DELAYS = [100, 250, 500, 1000, 2000];
const RETRYABLE_WIN32_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const TERMINAL_STATUSES = new Set(['done', 'error', 'aborted', 'skipped', 'failed', 'missing-account']);
const MAX_STAGED_PATH_LENGTH = 240;
const crypto = require('node:crypto');
const { stagedSourceName, isStagedSourceFile, isMegaStagePath, normalizeFile } = require('./source-cleanup-policy');

function cloneFingerprint(fingerprint) {
  if (!fingerprint) return null;
  return {
    type: 'file',
    size: fingerprint.size,
    mtimeMs: fingerprint.mtimeMs,
    birthtimeMs: fingerprint.birthtimeMs,
    dev: fingerprint.dev,
    ino: fingerprint.ino
  };
}

function isFingerprint(fingerprint) {
  return Boolean(
    fingerprint &&
    fingerprint.type === 'file' &&
    Number.isFinite(fingerprint.size) &&
    Number.isFinite(fingerprint.mtimeMs) &&
    Number.isFinite(fingerprint.birthtimeMs) &&
    Number.isFinite(fingerprint.dev) &&
    Number.isFinite(fingerprint.ino)
  );
}

function fingerprintFromStat(stat) {
  if (!stat.isFile()) return null;
  return {
    type: 'file',
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    birthtimeMs: stat.birthtimeMs,
    dev: stat.dev,
    ino: stat.ino
  };
}

function fingerprintsMatch(left, right) {
  return Boolean(
    left &&
    right &&
    left.type === right.type &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.birthtimeMs === right.birthtimeMs &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

function fileIdentityFromStat(stat) {
  if (!stat || !stat.isFile()) return '';
  const parts = [stat.dev, stat.ino, stat.birthtimeMs, stat.ctimeMs];
  return parts.every((value) => typeof value === 'number' && Number.isFinite(value))
    ? `v1:${parts.join(':')}`
    : '';
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter((value) => typeof value === 'string' && value.length > 0))];
}

function uniqueNormalizedHosters(values) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(values) ? values : []) {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function canonicalizePath(file, platform, pathApi) {
  if (typeof file !== 'string' || !file.trim()) return '';
  if (platform === 'win32') return normalizeFile(file, 'win32');
  return pathApi.resolve(file);
}

function isPathWithinFolder(filePath, folderPath, recursive, platform, pathApi) {
  const canonicalFile = canonicalizePath(filePath, platform, pathApi);
  const canonicalFolder = canonicalizePath(folderPath, platform, pathApi);
  if (!canonicalFile || !canonicalFolder) return false;
  const separator = platform === 'win32' ? '\\' : '/';
  const trimmedFolder = canonicalFolder.length > 1 && canonicalFolder.endsWith(separator)
    ? canonicalFolder.slice(0, -1)
    : canonicalFolder;
  const prefix = trimmedFolder.endsWith(separator) ? trimmedFolder : `${trimmedFolder}${separator}`;
  if (!canonicalFile.startsWith(prefix)) return false;
  const relative = canonicalFile.slice(prefix.length);
  return relative.length > 0 && (recursive === true || !relative.includes(separator));
}

function createSourceFileCleanup(options) {
  if (!options || !options.fs || !options.path) {
    throw new TypeError('createSourceFileCleanup requires fs and path');
  }

  const fs = options.fs;
  const path = options.path;
  const platform = options.platform || process.platform;
  const isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => false;
  const audit = typeof options.audit === 'function' ? options.audit : () => {};
  const journal = options.journal || null;
  const onReady = typeof options.onReady === 'function' ? options.onReady : null;
  const wait = typeof options.wait === 'function'
    ? options.wait
    : (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const groups = new Map();
  const leases = new Map();
  let registerQueue = Promise.resolve();

  function canonicalize(file) {
    return canonicalizePath(file, platform, path);
  }

  function normalizeStatus(status) {
    return TERMINAL_STATUSES.has(status) ? status : 'pending';
  }

  function createManifest(input, canonicalFile) {
    const requiredHosters = uniqueStrings(input.requiredHosters);
    const completedHosters = new Set(uniqueStrings(input.completedHosters));
    const jobs = new Map();

    for (const job of Array.isArray(input.jobs) ? input.jobs : []) {
      if (!job || typeof job.jobId !== 'string' || typeof job.hoster !== 'string') continue;
      const status = completedHosters.has(job.hoster) ? 'done' : normalizeStatus(job.status);
      jobs.set(job.jobId, Object.freeze({
        jobId: job.jobId,
        hoster: job.hoster,
        status
      }));
    }

    for (const hoster of completedHosters) {
      if (requiredHosters.includes(hoster)) continue;
      completedHosters.delete(hoster);
    }

    return {
      token: input.token || input.sourceCleanupToken,
      file: path.resolve(input.file),
      canonicalFile,
      requiredHosters: Object.freeze(requiredHosters),
      completedHosters,
      previouslyCompletedHosters: new Set(completedHosters),
      jobs,
      suppliedFingerprint: isFingerprint(input.fingerprint) ? cloneFingerprint(input.fingerprint) : null,
      fingerprint: null,
      registrationOutcome: null,
      registrationError: null,
      audited: false,
      finalizationPromise: null
    };
  }

  async function inspectRegistration(manifest) {
    try {
      const stat = await fs.promises.lstat(manifest.file);
      const currentFingerprint = fingerprintFromStat(stat);
      if (!currentFingerprint) {
        manifest.registrationOutcome = 'unsafe-source-type';
        return;
      }
      if (manifest.suppliedFingerprint && !fingerprintsMatch(manifest.suppliedFingerprint, currentFingerprint)) {
        manifest.fingerprint = manifest.suppliedFingerprint;
        manifest.registrationOutcome = 'source-changed';
        return;
      }
      manifest.fingerprint = manifest.suppliedFingerprint || currentFingerprint;
    } catch (error) {
      manifest.registrationOutcome = error && error.code === 'ENOENT' ? 'source-missing' : 'failed';
      manifest.registrationError = error;
    }
  }

  async function registerGroupsLocked(inputGroups) {
    const fingerprints = {};
    for (const input of Array.isArray(inputGroups) ? inputGroups : []) {
      const token = input && (input.token || input.sourceCleanupToken);
      if (typeof token !== 'string' || token.length === 0 || typeof input.file !== 'string' || input.file.length === 0) {
        throw new TypeError('source cleanup groups require token and file');
      }
      const existing = groups.get(token);
      if (existing) {
        if (existing.finalizationPromise) throw new Error('source cleanup group is already finalizing');
        if (canonicalize(input.file) !== existing.canonicalFile) throw new Error('source cleanup token changed file');
        existing.requiredHosters = Object.freeze(uniqueStrings([
          ...existing.requiredHosters,
          ...uniqueStrings(input.requiredHosters)
        ]));
        if (existing.requiredHosters.length === 0 && !existing.registrationOutcome) {
          existing.registrationOutcome = 'blocked';
          existing.registrationError = new Error('no-required-hosters');
        }
        for (const hoster of uniqueStrings(input.completedHosters)) {
          if (!existing.requiredHosters.includes(hoster)) continue;
          existing.completedHosters.add(hoster);
          existing.previouslyCompletedHosters.add(hoster);
        }
        for (const job of Array.isArray(input.jobs) ? input.jobs : []) {
          if (!job || typeof job.jobId !== 'string' || typeof job.hoster !== 'string') continue;
          const previous = existing.jobs.get(job.jobId);
          const status = existing.completedHosters.has(job.hoster)
            ? 'done'
            : normalizeStatus(previous ? previous.status : job.status);
          existing.jobs.set(job.jobId, Object.freeze({ jobId: job.jobId, hoster: job.hoster, status }));
        }
        fingerprints[token] = cloneFingerprint(existing.fingerprint);
        continue;
      }

      const canonicalFile = canonicalize(input.file);
      const manifest = createManifest(input, canonicalFile);
      if (isMegaStagePath(input.file) || isStagedSourceFile(input.file)) {
        manifest.registrationOutcome = 'blocked';
        manifest.registrationError = new Error('protected-stage-path');
        groups.set(token, manifest);
        fingerprints[token] = null;
        continue;
      }
      if (manifest.requiredHosters.length === 0) {
        manifest.registrationOutcome = 'blocked';
        manifest.registrationError = new Error('no-required-hosters');
        groups.set(token, manifest);
        fingerprints[token] = null;
        continue;
      }

      const leaseToken = leases.get(canonicalFile);
      const previousOwner = leaseToken && leaseToken !== token ? groups.get(leaseToken) : null;
      if (previousOwner && previousOwner.canonicalFile === canonicalFile && canBeSuperseded(previousOwner)) {
        previousOwner.registrationOutcome = previousOwner.registrationOutcome || 'superseded';
        leases.set(canonicalFile, token);
        groups.set(token, manifest);
        await inspectRegistration(manifest);
      } else if (leaseToken && leaseToken !== token) {
        manifest.registrationOutcome = 'blocked';
        manifest.registrationError = new Error('active-source-lease');
        const leaseOwner = groups.get(leaseToken);
        if (leaseOwner) {
          leaseOwner.registrationOutcome = 'blocked';
          leaseOwner.registrationError = new Error('active-source-lease');
        }
        groups.set(token, manifest);
      } else {
        leases.set(canonicalFile, token);
        groups.set(token, manifest);
        await inspectRegistration(manifest);
      }
      fingerprints[token] = cloneFingerprint(manifest.fingerprint);
    }
    return fingerprints;
  }

  function registerGroups(inputGroups) {
    const operation = registerQueue.then(() => registerGroupsLocked(inputGroups));
    registerQueue = operation.catch(() => {});
    return operation;
  }

  function settle(event) {
    if (!event || !TERMINAL_STATUSES.has(event.status)) return false;
    const token = event.token || event.sourceCleanupToken;
    const manifest = groups.get(token);
    if (!manifest || manifest.finalizationPromise) return false;
    const job = manifest.jobs.get(event.jobId);
    if (!job || job.hoster !== event.hoster) return false;
    if (typeof event.file === 'string' && canonicalize(event.file) !== manifest.canonicalFile) return false;
    manifest.jobs.set(event.jobId, Object.freeze({ ...job, status: event.status }));
    if (event.status === 'done') manifest.completedHosters.add(event.hoster);
    if (onReady && isReady(manifest)) {
      try { onReady(manifest.token); } catch {}
    }
    return true;
  }

  function canBeSuperseded(manifest) {
    return !manifest.finalizationPromise
      && manifest.jobs.size > 0
      && [...manifest.jobs.values()].every((job) => job.status !== 'pending');
  }

  function pendingJobStatuses(manifest) {
    const pending = [];
    for (const job of manifest.jobs.values()) {
      if (job.status === 'pending') pending.push({ hoster: job.hoster, status: 'pending' });
    }
    return pending;
  }

  function isReady(manifest) {
    return !manifest.finalizationPromise
      && !manifest.registrationOutcome
      && !isMegaStagePath(manifest.file)
      && !isStagedSourceFile(manifest.file)
      && manifest.requiredHosters.length > 0
      && pendingJobStatuses(manifest).length === 0
      && blockingStatuses(manifest).length === 0;
  }

  function hasDurableResults(manifest, isDurable) {
    for (const hoster of manifest.requiredHosters) {
      if (manifest.previouslyCompletedHosters.has(hoster)) continue;
      const doneJobs = [...manifest.jobs.values()].filter((job) => job.hoster === hoster && job.status === 'done');
      if (!doneJobs.some((job) => isDurable(job))) return false;
    }
    return true;
  }

  function finalizeReady(tokens, evidence = {}) {
    const isDurable = typeof evidence.isDurable === 'function' ? evidence.isDurable : () => false;
    const onDeferred = typeof evidence.onDeferred === 'function' ? evidence.onDeferred : null;
    const pending = [];
    for (const token of Array.isArray(tokens) ? tokens : []) {
      const manifest = groups.get(token);
      if (!manifest || !isReady(manifest)) continue;
      if (!hasDurableResults(manifest, isDurable)) {
        if (onDeferred) {
          try {
            onDeferred(token, { reason: 'results-not-durable', file: manifest.file });
          } catch {}
        }
        continue;
      }
      manifest.finalizationPromise = finalize(
        manifest,
        { historyPersisted: true, queuePersisted: evidence.queuePersisted === true },
        { scope: 'file' }
      );
      pending.push(manifest.finalizationPromise);
    }
    return Promise.all(pending);
  }

  function describeToken(token) {
    const manifest = groups.get(token);
    if (!manifest) return null;
    return {
      token: manifest.token,
      file: manifest.file,
      hosters: [...manifest.requiredHosters]
    };
  }

  function hasActivePath(file) {
    const canonicalFile = canonicalize(file);
    if (!canonicalFile) return false;
    if (leases.has(canonicalFile)) return true;
    for (const manifest of groups.values()) {
      if (manifest.canonicalFile === canonicalFile) return true;
    }
    return false;
  }

  function markSkipped(jobId) {
    let changed = false;
    for (const manifest of groups.values()) {
      if (manifest.finalizationPromise) continue;
      const job = manifest.jobs.get(jobId);
      if (!job) continue;
      manifest.jobs.set(jobId, Object.freeze({ ...job, status: 'skipped' }));
      changed = true;
    }
    return changed;
  }

  function blockingStatuses(manifest) {
    const blocking = [];
    for (const hoster of manifest.requiredHosters) {
      if (manifest.completedHosters.has(hoster)) continue;
      const statuses = [...manifest.jobs.values()]
        .filter((job) => job.hoster === hoster)
        .map((job) => job.status);
      if (statuses.includes('done')) continue;
      const status = statuses.find((value) => value !== 'pending') || 'pending';
      blocking.push({ hoster, status });
    }
    return blocking;
  }

  async function emitAudit(manifest, outcome, details = {}) {
    if (manifest.audited) return;
    manifest.audited = true;
    await writeAudit(manifest, outcome, details);
  }

  async function writeAudit(manifest, outcome, details = {}) {
    const event = {
      timestamp: new Date().toISOString(),
      outcome,
      file: manifest.file,
      hosters: [...manifest.requiredHosters],
      ...details
    };
    if (event.error instanceof Error) event.error = event.error.message;
    try {
      return (await audit(event)) !== false;
    } catch {
      return false;
    }
  }

  async function currentSourceOutcome(manifest) {
    try {
      const stat = await fs.promises.lstat(manifest.file);
      const currentFingerprint = fingerprintFromStat(stat);
      if (!currentFingerprint) return { outcome: 'unsafe-source-type', trigger: 'unsafe-source-type' };
      if (!fingerprintsMatch(manifest.fingerprint, currentFingerprint)) {
        return { outcome: 'source-changed', trigger: 'source-fingerprint-mismatch' };
      }
      return null;
    } catch (error) {
      if (error && error.code === 'ENOENT') return { outcome: 'source-missing', trigger: 'source-missing' };
      return { outcome: 'failed', trigger: 'source-stat-failed', error };
    }
  }

  async function renameWithRetries(from, to, shouldAbort) {
    for (let attempts = 1; ; attempts += 1) {
      if (typeof shouldAbort === 'function' && shouldAbort()) {
        return { attempts: attempts - 1, aborted: true };
      }
      try {
        await fs.promises.rename(from, to);
        return { attempts };
      } catch (error) {
        const retryable = platform === 'win32' && error && RETRYABLE_WIN32_CODES.has(error.code);
        if (!retryable || attempts > RETRY_DELAYS.length) throw Object.assign(error, { cleanupAttempts: attempts });
        await wait(RETRY_DELAYS[attempts - 1]);
      }
    }
  }

  async function unlinkWithRetries(file) {
    for (let attempts = 1; ; attempts += 1) {
      try {
        await fs.promises.unlink(file);
        return { attempts };
      } catch (error) {
        if (error && error.code === 'ENOENT') return { attempts, alreadyRemoved: true };
        const retryable = platform === 'win32' && error && RETRYABLE_WIN32_CODES.has(error.code);
        if (!retryable || attempts > RETRY_DELAYS.length) throw Object.assign(error, { cleanupAttempts: attempts });
        await wait(RETRY_DELAYS[attempts - 1]);
      }
    }
  }

  async function restoreStagedFile(manifest, stagedFile) {
    try {
      await renameWithRetries(stagedFile, manifest.file);
      return null;
    } catch (error) {
      return error;
    }
  }

  async function clearJournal(manifest) {
    if (!journal || typeof journal.clear !== 'function') return;
    try { await journal.clear(manifest.token); } catch {}
  }

  function registrationBlockOutcome(manifest) {
    if (!manifest.registrationOutcome) return null;
    const errorTrigger = manifest.registrationError instanceof Error && manifest.registrationError.message
      ? manifest.registrationError.message
      : 'active-source-lease';
    return {
      outcome: manifest.registrationOutcome,
      trigger: manifest.registrationOutcome === 'blocked' ? errorTrigger : manifest.registrationOutcome,
      error: manifest.registrationError
    };
  }

  async function abortStagedBlock(manifest, stagedFile, blocked) {
    const restoreError = await restoreStagedFile(manifest, stagedFile);
    if (!restoreError) await clearJournal(manifest);
    return {
      ...blocked,
      ...(restoreError ? { restoreError, stagedFile } : {})
    };
  }

  async function stageSource(manifest) {
    const dir = path.dirname(manifest.file);
    const id = crypto.randomUUID();
    let stagedFile = path.join(dir, stagedSourceName(path.basename(manifest.file), id));
    if (stagedFile.length > MAX_STAGED_PATH_LENGTH) {
      stagedFile = path.join(dir, stagedSourceName('', id));
    }
    if (!journal || typeof journal.plan !== 'function') {
      return { outcome: 'blocked', trigger: 'delete-journal-unavailable' };
    }
    try {
      await journal.plan({ token: manifest.token, file: manifest.file, stagedFile });
    } catch (error) {
      return { outcome: 'blocked', trigger: 'delete-journal-write-failed', error };
    }
    const blockedBeforeRename = registrationBlockOutcome(manifest);
    if (blockedBeforeRename) {
      await clearJournal(manifest);
      return blockedBeforeRename;
    }
    let renameResult;
    try {
      renameResult = await renameWithRetries(manifest.file, stagedFile, () => Boolean(registrationBlockOutcome(manifest)));
    } catch (error) {
      await clearJournal(manifest);
      let isMissing = false;
      if (error && error.code === 'ENOENT') {
        try {
          await fs.promises.lstat(manifest.file);
        } catch (statError) {
          isMissing = Boolean(statError && statError.code === 'ENOENT');
        }
      }
      return {
        outcome: isMissing ? 'source-missing' : 'failed',
        trigger: isMissing ? 'source-missing' : 'source-stage-failed',
        error
      };
    }
    if (renameResult && renameResult.aborted) {
      await clearJournal(manifest);
      return registrationBlockOutcome(manifest) || { outcome: 'blocked', trigger: 'active-source-lease' };
    }
    const blockedAfterRename = registrationBlockOutcome(manifest);
    if (blockedAfterRename) {
      return abortStagedBlock(manifest, stagedFile, blockedAfterRename);
    }
    try {
      const stat = await fs.promises.lstat(stagedFile);
      const fingerprint = fingerprintFromStat(stat);
      if (fingerprintsMatch(manifest.fingerprint, fingerprint)) {
        const blockedAfterStat = registrationBlockOutcome(manifest);
        if (blockedAfterStat) {
          return abortStagedBlock(manifest, stagedFile, blockedAfterStat);
        }
        return { stagedFile };
      }
      const restoreError = await restoreStagedFile(manifest, stagedFile);
      if (!restoreError) await clearJournal(manifest);
      return {
        outcome: 'source-changed',
        trigger: 'source-fingerprint-mismatch-after-stage',
        error: restoreError,
        stagedFile: restoreError ? stagedFile : undefined
      };
    } catch (error) {
      const restoreError = await restoreStagedFile(manifest, stagedFile);
      if (!restoreError) await clearJournal(manifest);
      return {
        outcome: 'failed',
        trigger: 'staged-source-stat-failed',
        error,
        restoreError,
        stagedFile: restoreError ? stagedFile : undefined
      };
    }
  }

  async function finalize(manifest, barriers, scope = {}) {
    try {
      let enabled;
      try {
        enabled = Boolean(await isEnabled());
      } catch (error) {
        await emitAudit(manifest, 'failed', { trigger: 'setting-check-failed', error });
        return 'failed';
      }
      if (!enabled) {
        await emitAudit(manifest, 'setting-disabled', { trigger: 'setting-disabled' });
        return 'setting-disabled';
      }
      if (!barriers.historyPersisted || !barriers.queuePersisted) {
        await emitAudit(manifest, 'blocked', {
          trigger: 'persistence-barrier-incomplete',
          historyPersisted: Boolean(barriers.historyPersisted),
          queuePersisted: Boolean(barriers.queuePersisted)
        });
        return 'blocked';
      }
      const registrationBlocked = registrationBlockOutcome(manifest);
      if (registrationBlocked) {
        await emitAudit(manifest, registrationBlocked.outcome, registrationBlocked);
        return registrationBlocked.outcome;
      }
      if (isMegaStagePath(manifest.file) || isStagedSourceFile(manifest.file)) {
        await emitAudit(manifest, 'blocked', { trigger: 'protected-stage-path' });
        return 'blocked';
      }
      if (manifest.requiredHosters.length === 0) {
        await emitAudit(manifest, 'blocked', { trigger: 'no-required-hosters' });
        return 'blocked';
      }
      const blocking = blockingStatuses(manifest);
      if (blocking.length > 0) {
        await emitAudit(manifest, 'blocked', {
          trigger: 'required-hoster-not-done',
          blockingStatuses: blocking
        });
        return 'blocked';
      }
      const pending = pendingJobStatuses(manifest);
      if (pending.length > 0) {
        await emitAudit(manifest, 'blocked', {
          trigger: 'pending-jobs-remaining',
          blockingStatuses: pending
        });
        return 'blocked';
      }
      const sourceOutcome = await currentSourceOutcome(manifest);
      if (sourceOutcome) {
        await emitAudit(manifest, sourceOutcome.outcome, sourceOutcome);
        return sourceOutcome.outcome;
      }
      const blockedBeforeApproval = registrationBlockOutcome(manifest);
      if (blockedBeforeApproval) {
        await emitAudit(manifest, blockedBeforeApproval.outcome, blockedBeforeApproval);
        return blockedBeforeApproval.outcome;
      }
      const auditPersisted = await writeAudit(manifest, 'delete-approved', {
        trigger: 'all-selected-hosters-succeeded',
        ...scope
      });
      if (!auditPersisted) {
        await emitAudit(manifest, 'blocked', { trigger: 'audit-write-failed' });
        return 'blocked';
      }
      const blockedBeforeStage = registrationBlockOutcome(manifest);
      if (blockedBeforeStage) {
        await emitAudit(manifest, blockedBeforeStage.outcome, blockedBeforeStage);
        return blockedBeforeStage.outcome;
      }
      const staged = await stageSource(manifest);
      if (!staged.stagedFile || staged.outcome) {
        await emitAudit(manifest, staged.outcome || 'failed', staged);
        return staged.outcome || 'failed';
      }
      const commitPersisted = await writeAudit(manifest, 'source-staged', {
        trigger: 'verified-source-staged'
      });
      if (!commitPersisted) {
        const restoreError = await restoreStagedFile(manifest, staged.stagedFile);
        if (!restoreError) await clearJournal(manifest);
        await emitAudit(manifest, 'blocked', {
          trigger: 'audit-commit-write-failed',
          restoreError,
          stagedFile: restoreError ? staged.stagedFile : undefined
        });
        return 'blocked';
      }
      const blockedBeforeUnlink = registrationBlockOutcome(manifest);
      if (blockedBeforeUnlink) {
        const aborted = await abortStagedBlock(manifest, staged.stagedFile, blockedBeforeUnlink);
        await emitAudit(manifest, aborted.outcome, aborted);
        return aborted.outcome;
      }
      try {
        const result = await unlinkWithRetries(staged.stagedFile);
        await clearJournal(manifest);
        await emitAudit(manifest, 'deleted', {
          trigger: 'all-selected-hosters-succeeded',
          attempts: result.attempts,
          ...(result.alreadyRemoved ? { alreadyRemoved: true } : {}),
          ...scope
        });
        return 'deleted';
      } catch (error) {
        const restoreError = await restoreStagedFile(manifest, staged.stagedFile);
        if (!restoreError) await clearJournal(manifest);
        await emitAudit(manifest, 'failed', {
          trigger: 'unlink-failed',
          attempts: error.cleanupAttempts || 1,
          error,
          restoreError,
          stagedFile: restoreError ? staged.stagedFile : undefined
        });
        return 'failed';
      }
    } catch (error) {
      await emitAudit(manifest, 'failed', { trigger: 'cleanup-failed', error });
      return 'failed';
    } finally {
      if (leases.get(manifest.canonicalFile) === manifest.token) leases.delete(manifest.canonicalFile);
      if (groups.get(manifest.token) === manifest) groups.delete(manifest.token);
    }
  }

  async function finishBatch(barriers = {}) {
    const pending = [];
    for (const manifest of groups.values()) {
      if (!manifest.finalizationPromise) {
        manifest.finalizationPromise = finalize(manifest, {
          historyPersisted: barriers.historyPersisted === true,
          queuePersisted: barriers.queuePersisted === true
        });
      }
      pending.push(manifest.finalizationPromise);
    }
    return Promise.all(pending);
  }

  return Object.freeze({ registerGroups, settle, markSkipped, finalizeReady, finishBatch, describeToken, hasActivePath });
}

function createCompletedSourceSelfHealer(options) {
  if (!options || !options.fs || !options.path) {
    throw new TypeError('createCompletedSourceSelfHealer requires fs and path');
  }

  const fs = options.fs;
  const path = options.path;
  const platform = options.platform || process.platform;
  const isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => false;
  const audit = typeof options.audit === 'function' ? options.audit : () => {};
  const journal = options.journal || null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const minAgeMs = Number.isFinite(options.minAgeMs) ? Math.max(0, options.minAgeMs) : 120000;
  const maxPerRun = Number.isFinite(options.maxPerRun) ? Math.max(1, Math.floor(options.maxPerRun)) : 50;
  const wait = typeof options.wait === 'function'
    ? options.wait
    : (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  let running = false;

  function canonicalize(file) {
    return canonicalizePath(file, platform, path);
  }

  async function writeAudit(file, hosters, outcome, details = {}) {
    const event = {
      timestamp: new Date(now()).toISOString(),
      outcome,
      file,
      hosters: [...hosters],
      ...details
    };
    if (event.error instanceof Error) event.error = event.error.message;
    try {
      return (await audit(event)) !== false;
    } catch {
      return false;
    }
  }

  async function renameWithRetries(from, to) {
    for (let attempts = 1; ; attempts += 1) {
      try {
        await fs.promises.rename(from, to);
        return { attempts };
      } catch (error) {
        const retryable = platform === 'win32' && error && RETRYABLE_WIN32_CODES.has(error.code);
        if (!retryable || attempts > RETRY_DELAYS.length) throw Object.assign(error, { cleanupAttempts: attempts });
        await wait(RETRY_DELAYS[attempts - 1]);
      }
    }
  }

  async function unlinkWithRetries(file) {
    for (let attempts = 1; ; attempts += 1) {
      try {
        await fs.promises.unlink(file);
        return { attempts };
      } catch (error) {
        if (error && error.code === 'ENOENT') return { attempts, alreadyRemoved: true };
        const retryable = platform === 'win32' && error && RETRYABLE_WIN32_CODES.has(error.code);
        if (!retryable || attempts > RETRY_DELAYS.length) throw Object.assign(error, { cleanupAttempts: attempts });
        await wait(RETRY_DELAYS[attempts - 1]);
      }
    }
  }

  async function restoreStagedFile(originalFile, stagedFile) {
    try {
      await renameWithRetries(stagedFile, originalFile);
      return null;
    } catch (error) {
      return error;
    }
  }

  async function clearJournal(token) {
    if (!journal || typeof journal.clear !== 'function') return;
    try { await journal.clear(token); } catch {}
  }

  async function deleteVerifiedFile(resolvedFile, fingerprint, requiredHosters) {
    const token = `self-heal-${crypto.randomUUID()}`;
    const dir = path.dirname(resolvedFile);
    const id = crypto.randomUUID();
    let stagedFile = path.join(dir, stagedSourceName(path.basename(resolvedFile), id));
    if (stagedFile.length > MAX_STAGED_PATH_LENGTH) {
      stagedFile = path.join(dir, stagedSourceName('', id));
    }
    const approved = await writeAudit(resolvedFile, requiredHosters, 'delete-approved', {
      trigger: 'completed-orphan-self-heal',
      scope: 'self-heal'
    });
    if (!approved) {
      await writeAudit(resolvedFile, requiredHosters, 'blocked', { trigger: 'audit-write-failed', scope: 'self-heal' });
      return { ok: false, reason: 'audit-write-failed' };
    }
    try {
      await journal.plan({ token, file: resolvedFile, stagedFile });
    } catch (error) {
      await writeAudit(resolvedFile, requiredHosters, 'blocked', { trigger: 'delete-journal-write-failed', scope: 'self-heal', error });
      return { ok: false, reason: 'delete-journal-write-failed' };
    }
    try {
      await renameWithRetries(resolvedFile, stagedFile);
    } catch (error) {
      await clearJournal(token);
      const outcome = error && error.code === 'ENOENT' ? 'source-missing' : 'failed';
      await writeAudit(resolvedFile, requiredHosters, outcome, {
        trigger: outcome === 'source-missing' ? 'source-missing' : 'source-stage-failed',
        scope: 'self-heal',
        error
      });
      return { ok: false, reason: outcome };
    }
    try {
      const stagedStat = await fs.promises.lstat(stagedFile);
      const stagedFingerprint = fingerprintFromStat(stagedStat);
      if (!fingerprintsMatch(fingerprint, stagedFingerprint)) {
        const restoreError = await restoreStagedFile(resolvedFile, stagedFile);
        if (!restoreError) await clearJournal(token);
        await writeAudit(resolvedFile, requiredHosters, 'source-changed', {
          trigger: 'source-fingerprint-mismatch-after-stage',
          scope: 'self-heal',
          error: restoreError,
          stagedFile: restoreError ? stagedFile : undefined
        });
        return { ok: false, reason: 'source-changed' };
      }
    } catch (error) {
      const restoreError = await restoreStagedFile(resolvedFile, stagedFile);
      if (!restoreError) await clearJournal(token);
      await writeAudit(resolvedFile, requiredHosters, 'failed', {
        trigger: 'staged-source-stat-failed',
        scope: 'self-heal',
        error,
        restoreError,
        stagedFile: restoreError ? stagedFile : undefined
      });
      return { ok: false, reason: 'staged-source-stat-failed' };
    }
    const commitPersisted = await writeAudit(resolvedFile, requiredHosters, 'source-staged', {
      trigger: 'completed-orphan-self-heal',
      scope: 'self-heal'
    });
    if (!commitPersisted) {
      const restoreError = await restoreStagedFile(resolvedFile, stagedFile);
      if (!restoreError) await clearJournal(token);
      await writeAudit(resolvedFile, requiredHosters, 'blocked', {
        trigger: 'audit-commit-write-failed',
        scope: 'self-heal',
        restoreError,
        stagedFile: restoreError ? stagedFile : undefined
      });
      return { ok: false, reason: 'audit-commit-write-failed' };
    }
    try {
      const result = await unlinkWithRetries(stagedFile);
      await clearJournal(token);
      await writeAudit(resolvedFile, requiredHosters, 'deleted', {
        trigger: 'completed-orphan-self-heal',
        scope: 'self-heal',
        attempts: result.attempts,
        ...(result.alreadyRemoved ? { alreadyRemoved: true } : {})
      });
      return { ok: true };
    } catch (error) {
      const restoreError = await restoreStagedFile(resolvedFile, stagedFile);
      if (!restoreError) await clearJournal(token);
      await writeAudit(resolvedFile, requiredHosters, 'failed', {
        trigger: 'unlink-failed',
        scope: 'self-heal',
        attempts: error.cleanupAttempts || 1,
        error,
        restoreError,
        stagedFile: restoreError ? stagedFile : undefined
      });
      return { ok: false, reason: 'unlink-failed' };
    }
  }

  async function healCandidates(input = {}) {
    if (running) return { deleted: [], skipped: [{ file: '', reason: 'already-running' }] };
    running = true;
    const deleted = [];
    const skipped = [];
    try {
      if (input.queueSnapshotFresh !== true) {
        return { deleted, skipped: [{ file: '', reason: 'queue-snapshot-unavailable' }] };
      }
      if (!(await isEnabled())) {
        return { deleted, skipped: [{ file: '', reason: 'setting-disabled' }] };
      }
      const requiredHosters = uniqueNormalizedHosters(input.requiredHosters);
      if (requiredHosters.length === 0) {
        return { deleted, skipped: [{ file: '', reason: 'no-required-hosters' }] };
      }
      if (!journal || typeof journal.plan !== 'function') {
        return { deleted, skipped: [{ file: '', reason: 'delete-journal-unavailable' }] };
      }

      const folderPath = typeof input.folderPath === 'string' ? input.folderPath.trim() : '';
      const recursive = input.recursive === true;
      const openJobPaths = new Set();
      for (const job of Array.isArray(input.openQueueJobs) ? input.openQueueJobs : []) {
        if (!job || typeof job.file !== 'string' || !job.file) continue;
        if (job.status === 'done') continue;
        const key = canonicalize(job.file);
        if (key) openJobPaths.add(key);
      }
      for (const filePath of Array.isArray(input.selectedFilePaths) ? input.selectedFilePaths : []) {
        const key = canonicalize(filePath);
        if (key) openJobPaths.add(key);
      }

      const activePathSet = new Set();
      if (Array.isArray(input.activePaths) || input.activePaths instanceof Set) {
        for (const filePath of input.activePaths) {
          const key = canonicalize(filePath);
          if (key) activePathSet.add(key);
        }
      }
      const checkActivePath = (filePath, canonicalFile) => {
        if (activePathSet.has(canonicalFile)) return true;
        if (typeof input.hasActivePath === 'function') {
          try {
            if (input.hasActivePath(filePath, canonicalFile)) return true;
          } catch {
            return true;
          }
        }
        return false;
      };

      const completionIndex = new Map();
      for (const row of Array.isArray(input.completionRows) ? input.completionRows : []) {
        if (!row || typeof row.path !== 'string' || typeof row.hoster !== 'string') continue;
        const canonical = canonicalize(row.path);
        const hoster = row.hoster.trim().toLowerCase();
        if (!canonical || !hoster) continue;
        completionIndex.set(`${canonical}\u0000${hoster}`, row);
      }

      const dismissalIndex = new Map();
      for (const row of Array.isArray(input.dismissals) ? input.dismissals : []) {
        if (!row || typeof row.path !== 'string') continue;
        const canonical = canonicalize(row.path);
        if (!canonical) continue;
        dismissalIndex.set(canonical, typeof row.fileIdentity === 'string' ? row.fileIdentity : '');
      }

      const seenCandidates = new Set();
      for (const rawCandidate of Array.isArray(input.candidates) ? input.candidates : []) {
        if (deleted.length >= maxPerRun) break;
        const candidate = typeof rawCandidate === 'string' ? { path: rawCandidate } : rawCandidate;
        const filePath = typeof candidate?.path === 'string' ? candidate.path.trim() : '';
        if (!filePath) continue;
        if (candidate && candidate.filterMatched === false) {
          skipped.push({ file: filePath, reason: 'filter-rejected' });
          continue;
        }
        if (isMegaStagePath(filePath) || isStagedSourceFile(filePath)) {
          skipped.push({ file: filePath, reason: 'protected-stage-path' });
          continue;
        }
        if (folderPath && !isPathWithinFolder(filePath, folderPath, recursive, platform, path)) {
          skipped.push({ file: filePath, reason: 'outside-watched-folder' });
          continue;
        }
        const canonicalFile = canonicalize(filePath);
        if (!canonicalFile || seenCandidates.has(canonicalFile)) continue;
        seenCandidates.add(canonicalFile);

        if (openJobPaths.has(canonicalFile)) {
          skipped.push({ file: filePath, reason: 'open-queue-job' });
          continue;
        }
        if (checkActivePath(filePath, canonicalFile)) {
          skipped.push({ file: filePath, reason: 'active-upload-or-lease' });
          continue;
        }

        let stat;
        try {
          stat = await fs.promises.lstat(filePath);
        } catch (error) {
          skipped.push({ file: filePath, reason: error && error.code === 'ENOENT' ? 'source-missing' : 'source-stat-failed' });
          continue;
        }
        const fingerprint = fingerprintFromStat(stat);
        if (!fingerprint) {
          skipped.push({ file: filePath, reason: 'unsafe-source-type' });
          continue;
        }
        if (!Number.isFinite(stat.size) || stat.size <= 0) {
          skipped.push({ file: filePath, reason: 'empty-file' });
          continue;
        }

        const currentNow = now();
        if (!Number.isFinite(stat.mtimeMs) || (currentNow - stat.mtimeMs) < minAgeMs) {
          skipped.push({ file: filePath, reason: 'too-young' });
          continue;
        }
        if (Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0 && (currentNow - stat.birthtimeMs) < minAgeMs) {
          skipped.push({ file: filePath, reason: 'too-young' });
          continue;
        }

        const currentIdentity = fileIdentityFromStat(stat);
        if (dismissalIndex.has(canonicalFile)) {
          const dismissedIdentity = dismissalIndex.get(canonicalFile);
          if (!dismissedIdentity || !currentIdentity || dismissedIdentity === currentIdentity) {
            skipped.push({ file: filePath, reason: 'dismissed' });
            continue;
          }
        }

        let mismatchReason = '';
        let latestCompletedAt = 0;
        for (const hoster of requiredHosters) {
          const row = completionIndex.get(`${canonicalFile}\u0000${hoster}`);
          if (!row) {
            mismatchReason = 'missing-hoster';
            break;
          }
          const rowSize = Number(row.size);
          if (!Number.isFinite(rowSize) || rowSize <= 0 || rowSize !== stat.size) {
            mismatchReason = 'size-mismatch';
            break;
          }
          const rowMtime = Number(row.mtimeMs);
          if (!Number.isFinite(rowMtime) || Math.trunc(stat.mtimeMs) !== Math.trunc(rowMtime)) {
            mismatchReason = 'mtime-mismatch';
            break;
          }
          if (typeof row.fileIdentity === 'string' && row.fileIdentity && currentIdentity && row.fileIdentity !== currentIdentity) {
            mismatchReason = 'identity-mismatch';
            break;
          }
          const completedAt = Number(row.completedAt);
          if (Number.isFinite(completedAt) && completedAt > latestCompletedAt) {
            latestCompletedAt = completedAt;
          }
        }
        if (mismatchReason) {
          skipped.push({ file: filePath, reason: mismatchReason });
          continue;
        }
        if (latestCompletedAt > 0 && (currentNow - latestCompletedAt) < minAgeMs) {
          skipped.push({ file: filePath, reason: 'completion-too-recent' });
          continue;
        }
        if (!(await isEnabled())) {
          skipped.push({ file: filePath, reason: 'setting-disabled' });
          break;
        }
        if (checkActivePath(filePath, canonicalFile)) {
          skipped.push({ file: filePath, reason: 'active-upload-or-lease' });
          continue;
        }

        const resolvedFile = path.resolve(filePath);
        const outcome = await deleteVerifiedFile(resolvedFile, fingerprint, requiredHosters);
        if (outcome.ok) deleted.push(resolvedFile);
        else skipped.push({ file: resolvedFile, reason: outcome.reason || 'delete-failed' });
      }
      return { deleted, skipped };
    } finally {
      running = false;
    }
  }

  return Object.freeze({ healCandidates });
}

module.exports = { createSourceFileCleanup, createCompletedSourceSelfHealer };
