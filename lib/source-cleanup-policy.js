(function (root) {
  'use strict';

  const pathApi = typeof require === 'function' ? require('path') : null;
  const protectedStatuses = new Set(['done', 'error', 'aborted', 'skipped']);
  const legacyStagedSourcePattern = /^\..+\.mhu-delete-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const shortStagedSourcePattern = /^\.mhu-delete-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const megaStageSegmentPattern = /^\.?mhu-mega-stage(?:-|$)/i;
  const MAX_STAGED_FILENAME_LENGTH = 200;

  function stagedSourceName(fileName, id) {
    const suffix = `.mhu-delete-${id}`;
    if (typeof fileName === 'string' && fileName.length > 0 && fileName.length + 1 + suffix.length <= MAX_STAGED_FILENAME_LENGTH) {
      return `.${fileName}${suffix}`;
    }
    return suffix;
  }

  function isStagedSourceFile(file) {
    if (typeof file !== 'string' || !file) return false;
    const base = file.split(/[\\/]/).pop();
    return shortStagedSourcePattern.test(base) || legacyStagedSourcePattern.test(base);
  }

  function isMegaStagePath(file) {
    if (typeof file !== 'string') return false;
    const trimmed = file.trim();
    if (!trimmed) return false;
    if (/^mega:\/\//i.test(trimmed)) return true;
    const segments = trimmed.split(/[\\/]/);
    for (const segment of segments) {
      if (megaStageSegmentPattern.test(segment)) return true;
    }
    return false;
  }

  function stripWin32ExtendedPrefix(value) {
    const uncMatch = value.match(/^[\\/]{2}\?[\\/]UNC[\\/]/i);
    if (uncMatch) return `\\\\${value.slice(uncMatch[0].length)}`;
    const driveMatch = value.match(/^[\\/]{2}\?[\\/](?=[A-Za-z]:[\\/])/);
    if (driveMatch) return value.slice(driveMatch[0].length);
    return value;
  }

  function resolvePathSegments(segments, isAbsolute) {
    const stack = [];
    for (const segment of segments) {
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
        else if (!isAbsolute) stack.push('..');
      } else {
        stack.push(segment);
      }
    }
    return stack;
  }

  function normalizeWin32Path(value) {
    const stripped = stripWin32ExtendedPrefix(value);
    if (pathApi) return pathApi.win32.resolve(stripped).toLowerCase();
    const converted = stripped.replace(/\//g, '\\');
    if (converted.startsWith('\\\\')) {
      const parts = converted.slice(2).split('\\').filter(Boolean);
      if (parts.length >= 2) {
        const rootDir = `\\\\${parts[0]}\\${parts[1]}`;
        const resolved = resolvePathSegments(parts.slice(2), true);
        return (resolved.length > 0 ? `${rootDir}\\${resolved.join('\\')}` : `${rootDir}\\`).toLowerCase();
      }
      return `\\\\${parts.join('\\')}`.toLowerCase();
    }
    if (/^[A-Za-z]:/.test(converted)) {
      const drive = converted.slice(0, 2);
      const rest = converted.slice(2);
      const isAbsolute = rest.startsWith('\\');
      const resolved = resolvePathSegments(rest.split('\\'), isAbsolute);
      if (isAbsolute) {
        return (resolved.length > 0 ? `${drive}\\${resolved.join('\\')}` : `${drive}\\`).toLowerCase();
      }
      return `${drive}${resolved.join('\\')}`.toLowerCase();
    }
    const isRootRelative = converted.startsWith('\\');
    const resolved = resolvePathSegments(converted.split('\\'), isRootRelative);
    return (isRootRelative ? `\\${resolved.join('\\')}` : resolved.join('\\')).toLowerCase();
  }

  function normalizeFile(file, platform) {
    const value = typeof file === 'string' ? file.trim() : '';
    if (!value) return '';
    if (platform === 'win32') return normalizeWin32Path(value);
    if (pathApi) return pathApi.resolve(value);
    const isAbsolute = value.startsWith('/');
    const resolved = resolvePathSegments(value.split('/'), isAbsolute);
    return isAbsolute ? `/${resolved.join('/')}` : resolved.join('/');
  }

  function normalizeHoster(hoster) {
    return typeof hoster === 'string' ? hoster.trim().toLowerCase() : '';
  }

  function uniqueHosters(values) {
    const hosters = [];
    const seen = new Set();
    for (const value of values) {
      const hoster = normalizeHoster(value);
      if (!hoster || seen.has(hoster)) continue;
      seen.add(hoster);
      hosters.push(hoster);
    }
    return hosters;
  }

  function cloneFingerprint(fingerprint) {
    if (!fingerprint || typeof fingerprint !== 'object' || Array.isArray(fingerprint)) return null;
    return { ...fingerprint };
  }

  function isRemoteSourceJob(job) {
    return Boolean(job && (job.sourceType === 'mega' || isMegaStagePath(job.file)));
  }

  function localSourceKey(job, platform, paths) {
    if (!job || job.sourceType === 'mega') return null;
    const file = job.file;
    const cached = paths?.get(file);
    if (cached !== undefined) return cached;
    const key = isMegaStagePath(file) ? null : normalizeFile(file, platform);
    paths?.set(file, key);
    return key;
  }

  function relatedJobs(queueJobs, job, platform, paths) {
    if (!Array.isArray(queueJobs)) return [];
    const file = localSourceKey(job, platform, paths);
    if (file === null) return [];
    const token = typeof job.sourceCleanupToken === 'string' && job.sourceCleanupToken
      ? job.sourceCleanupToken
      : null;
    return queueJobs.filter((candidate) => {
      const other = localSourceKey(candidate, platform, paths);
      if (other === null) return false;
      if (file && other === file) return true;
      return token !== null && candidate.sourceCleanupToken === token;
    });
  }

  function storedRequiredHosters(jobs) {
    const values = [];
    for (const job of jobs) {
      if (Array.isArray(job.sourceCleanupRequiredHosters)) {
        values.push(...job.sourceCleanupRequiredHosters);
      }
    }
    return uniqueHosters(values);
  }

  function completedHosters(jobs, requiredHosters) {
    const values = [];
    for (const job of jobs) {
      if (Array.isArray(job.sourceCleanupCompletedHosters)) {
        values.push(...job.sourceCleanupCompletedHosters);
      }
    }
    for (const job of jobs) {
      if (job.status === 'done') values.push(job.hoster);
    }
    const completed = new Set(uniqueHosters(values));
    return requiredHosters.filter((hoster) => completed.has(hoster));
  }

  function storedToken(jobs) {
    for (const job of jobs) {
      if (typeof job.sourceCleanupToken === 'string' && job.sourceCleanupToken) {
        return job.sourceCleanupToken;
      }
    }
    return null;
  }

  function storedFingerprint(jobs) {
    for (const job of jobs) {
      const fingerprint = cloneFingerprint(job.sourceCleanupFingerprint);
      if (fingerprint) return fingerprint;
    }
    return null;
  }

  function assignMetadata(jobs, token, requiredHosters, completed, fingerprint, touchedJobs, touchedSet) {
    for (const job of jobs) {
      job.sourceCleanupToken = token;
      job.sourceCleanupRequiredHosters = [...requiredHosters];
      job.sourceCleanupCompletedHosters = [...completed];
      job.sourceCleanupFingerprint = cloneFingerprint(fingerprint);
      if (!touchedSet.has(job)) {
        touchedSet.add(job);
        touchedJobs.push(job);
      }
    }
  }

  function prepareGroups(queueJobs, jobsToStart, createToken, platform) {
    const groups = [];
    const touchedJobs = [];
    const touchedSet = new Set();
    const preparedFiles = new Set();
    if (!Array.isArray(queueJobs) || !Array.isArray(jobsToStart)) return { groups, touchedJobs };

    for (const selectedJob of jobsToStart) {
      if (isRemoteSourceJob(selectedJob)) continue;
      const file = normalizeFile(selectedJob && selectedJob.file, platform);
      if (!file || preparedFiles.has(file)) continue;
      const siblings = relatedJobs(queueJobs, selectedJob, platform);
      if (siblings.length === 0) continue;
      preparedFiles.add(file);

      const token = storedToken(siblings) || (typeof createToken === 'function' ? createToken(file) : null);
      if (typeof token !== 'string' || !token) continue;
      const persistedRequired = storedRequiredHosters(siblings);
      const requiredHosters = uniqueHosters([
        ...persistedRequired,
        ...siblings.map((job) => job.hoster)
      ]);
      const completed = completedHosters(siblings, requiredHosters);
      const fingerprint = storedFingerprint(siblings);

      assignMetadata(
        siblings,
        token,
        requiredHosters,
        completed,
        fingerprint,
        touchedJobs,
        touchedSet
      );

      groups.push({
        token,
        file: selectedJob.file,
        requiredHosters: [...requiredHosters],
        completedHosters: [...completed],
        fingerprint: cloneFingerprint(fingerprint),
        jobs: siblings.map((job) => ({
          jobId: job.id,
          hoster: normalizeHoster(job.hoster),
          status: job.status
        }))
      });
    }

    return { groups, touchedJobs };
  }

  function markCompleted(queueJobs, job, platform) {
    return markSiblings(relatedJobs(queueJobs, job, platform), job);
  }

  function createCompletionBatch(platform) {
    const paths = new Map();
    return (queueJobs, job) => markSiblings(relatedJobs(queueJobs, job, platform, paths), job);
  }

  function markSiblings(siblings, job) {
    if (siblings.length === 0) return [];
    const requiredHosters = storedRequiredHosters(siblings);
    const completed = new Set(completedHosters(siblings, requiredHosters));
    const hoster = normalizeHoster(job.hoster);
    if (requiredHosters.includes(hoster)) completed.add(hoster);
    const orderedCompleted = requiredHosters.filter((required) => completed.has(required));
    for (const sibling of siblings) {
      sibling.sourceCleanupCompletedHosters = [...orderedCompleted];
    }
    return siblings;
  }

  function removeRequirement(queueJobs, job, platform) {
    if (!job || isRemoteSourceJob(job) || protectedStatuses.has(job.status)) return [];
    const siblings = relatedJobs(queueJobs, job, platform);
    const removedHoster = normalizeHoster(job.hoster);
    const hasDuplicateHoster = siblings.some((sibling) =>
      sibling !== job
      && !(job.id && sibling.id === job.id)
      && normalizeHoster(sibling.hoster) === removedHoster
    );
    if (hasDuplicateHoster) return siblings;
    for (const sibling of siblings) {
      const required = Array.isArray(sibling.sourceCleanupRequiredHosters)
        ? sibling.sourceCleanupRequiredHosters
        : [];
      const completed = Array.isArray(sibling.sourceCleanupCompletedHosters)
        ? sibling.sourceCleanupCompletedHosters
        : [];
      sibling.sourceCleanupRequiredHosters = uniqueHosters(required)
        .filter((hoster) => hoster !== removedHoster);
      sibling.sourceCleanupCompletedHosters = uniqueHosters(completed)
        .filter((hoster) => hoster !== removedHoster);
    }
    return siblings;
  }

  function fingerprintFor(fingerprints, token) {
    if (fingerprints instanceof Map) return fingerprints.get(token);
    if (!fingerprints || typeof fingerprints !== 'object') return undefined;
    return Object.prototype.hasOwnProperty.call(fingerprints, token)
      ? fingerprints[token]
      : undefined;
  }

  function applyFingerprints(queueJobs, fingerprints) {
    if (!Array.isArray(queueJobs)) return [];
    const touchedJobs = [];
    for (const job of queueJobs) {
      if (!job || isRemoteSourceJob(job) || typeof job.sourceCleanupToken !== 'string' || !job.sourceCleanupToken) continue;
      const fingerprint = fingerprintFor(fingerprints, job.sourceCleanupToken);
      if (fingerprint === undefined) continue;
      job.sourceCleanupFingerprint = cloneFingerprint(fingerprint);
      touchedJobs.push(job);
    }
    return touchedJobs;
  }

  const api = {
    prepareGroups,
    markCompleted,
    createCompletionBatch,
    removeRequirement,
    applyFingerprints,
    stagedSourceName,
    isStagedSourceFile,
    isMegaStagePath,
    normalizeFile
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.SourceCleanupPolicy = api;
  }
})(typeof window !== 'undefined' ? window : this);
