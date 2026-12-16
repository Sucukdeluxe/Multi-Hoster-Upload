'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer/app.js'), 'utf8');

function extractFunction(name) {
  const asyncPrefix = `async function ${name}(`;
  const syncPrefix = `function ${name}(`;
  let start = appSrc.indexOf(asyncPrefix);
  if (start < 0) start = appSrc.indexOf(syncPrefix);
  assert.ok(start >= 0, `Missing function ${name}`);
  const parenStart = appSrc.indexOf('(', start);
  let parenDepth = 0;
  let bodyScanStart = parenStart;
  for (let i = parenStart; i < appSrc.length; i++) {
    const ch = appSrc[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        bodyScanStart = i + 1;
        break;
      }
    }
  }
  let depth = 0;
  let opened = false;
  for (let i = bodyScanStart; i < appSrc.length; i++) {
    const ch = appSrc[i];
    if (ch === '{') {
      depth++;
      opened = true;
    } else if (ch === '}') {
      depth--;
      if (opened && depth === 0) return appSrc.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${name}`);
}

it('selects and clears only the active queue pane including grouped and virtual rows', () => {
  const state = {
    _megaTwinSplitActive: true,
    _activeQueuePane: 'queueMainPane',
    _megaTwinGroupsCache: [{ key: 'file', jobIds: ['m1', 'm2'] }],
    _sortedJobsCache: Array.from({ length: 300 }, (_, i) => ({ id: 'u' + i })),
    selectedJobIds: new Set(),
    applyQueueSelectionClasses() {},
    updateQueueActionButtons() {}
  };
  vm.runInNewContext(extractFunction('_setQueuePaneSelection'), state);
  state._setQueuePaneSelection(true);
  assert.equal(state.selectedJobIds.size, 300);
  assert.ok(state.selectedJobIds.has('u299'));
  state._activeQueuePane = 'megaTwinPane';
  state._setQueuePaneSelection(true);
  assert.equal(state.selectedJobIds.size, 302);
  state._setQueuePaneSelection(false);
  assert.equal(state.selectedJobIds.size, 300);
  assert.ok(!state.selectedJobIds.has('m1'));
  state._setQueuePaneSelection(true);
  state._activeQueuePane = 'queueMainPane';
  state._setQueuePaneSelection(false);
  assert.deepEqual([...state.selectedJobIds], ['m1', 'm2']);
  state._megaTwinSplitActive = false;
  state._activeQueuePane = 'megaTwinPane';
  state.selectedJobIds.clear();
  state._setQueuePaneSelection(true);
  assert.equal(state.selectedJobIds.size, 300);
});

function createTwinRetrySandbox(initialJobs, opts = {}) {
  const queueJobs = initialJobs.map(j => ({ ...j }));
  const jobIndexById = new Map(queueJobs.map(j => [j.id, j]));
  const jobIndexByUploadId = new Map();
  for (const j of queueJobs) {
    if (j.uploadId) jobIndexByUploadId.set(j.uploadId, j);
  }
  const selectedJobIds = new Set(opts.selectedIds || []);
  const deletedJobIds = new Set();
  const inFlightRetryJobIds = new Set();
  const inFlightRetryCounts = new Map();
  const renderHistory = [];

  const code = [
    extractFunction('_isMegaStatusDetail'),
    extractFunction('_getJobMegaPct'),
    extractFunction('_resolveJobMegaPhase'),
    extractFunction('_isMegaJob'),
    extractFunction('_getMegaFileGroupKey'),
    extractFunction('_isMegaErrorMessage'),
    extractFunction('_shouldPreferRightOnRetry'),
    extractFunction('_getMegaGroupPhaseRank'),
    extractFunction('_resolveMegaGroupMetrics'),
    extractFunction('_partitionQueueJobsForMegaSplit'),
    extractFunction('_clearJobMegaRuntimeFields'),
    extractFunction('isStartableQueueStatus'),
    extractFunction('captureUploadJobStates'),
    extractFunction('restoreUploadJobStates'),
    extractFunction('analyzeAddJobsInput'),
    extractFunction('resolveAddJobsOutcome'),
    extractFunction('applyAddJobsOutcome'),
    extractFunction('_markInFlightRetryJobs'),
    extractFunction('_releaseInFlightRetryJobs'),
    extractFunction('_handleProgressImpl'),
    extractFunction('retrySelectedJobs'),
    extractFunction('applySummaryResults')
  ].join('\n');

  const sandbox = {
    Number,
    String,
    Math,
    Map,
    Set,
    Array,
    Boolean,
    Object,
    Date,
    window: {},
    STARTABLE_QUEUE_STATUSES: new Set(['preview', 'queued', 'error', 'aborted', 'skipped']),
    queueJobs,
    selectedFiles: [],
    selectedJobIds,
    selectionAnchorJobId: null,
    uploading: Boolean(opts.uploading),
    pendingUploadStartCount: 0,
    _rendererBatchGen: 1,
    _uploadStartInFlight: false,
    _queueStructureRev: 0,
    _jobIndexById: jobIndexById,
    _jobIndexByUploadId: jobIndexByUploadId,
    _deletedJobIds: deletedJobIds,
    _inFlightRetryJobIds: inFlightRetryJobIds,
    _inFlightRetryCounts: inFlightRetryCounts,
    _completedUploadKeys: new Set(),
    _suppressedPreviewKeys: new Set(),
    _sessionTrackedJobs: new Set(),
    _sessionDoneJobs: new Set(),
    _sessionTotalBytes: 0,
    _sessionUploadedBytes: 0,
    _doneRemovalCoalescer: null,
    accountStatuses: {},
    config: { globalSettings: { removeFromQueueOnDone: false } },
    _touchJobRev: (job) => { job._rev = (job._rev || 0) + 1; },
    _normalizeQueueSelectionToVisible: () => false,
    showCopyToast: () => {},
    updateAccountCard: () => {},
    maybeAddSessionFile: () => {},
    recordSessionAutomationCompletion: () => {},
    removeJobFromIndex: () => {},
    indexJob: (job) => { jobIndexById.set(job.id, job); },
    restoreSourceCleanupStates: () => {},
    scheduleThrottledUIUpdate: () => {},
    scheduleStatusChangeUpdate: () => {},
    persistQueueStateSoon: () => {},
    updateQueueActionButtons: () => {},
    updateStatusBar: () => {},
    renderQueueTable: () => {
      renderHistory.push(sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs));
    },
    startSelectedUpload: opts.startSelectedUploadImpl || (async (jobs) => {
      for (const j of jobs) {
        const preferRight = j._megaPreferRightWhileQueued === true || sandbox._shouldPreferRightOnRetry(j);
        j.status = 'queued';
        j.error = null;
        j.uploadId = null;
        sandbox._clearJobMegaRuntimeFields(j);
        if (preferRight) j._megaPreferRightWhileQueued = true;
        sandbox._touchJobRev(j);
      }
      sandbox.renderQueueTable();
      return { ok: true, added: jobs.length, started: true };
    })
  };

  vm.runInNewContext(code, sandbox);
  return { sandbox, renderHistory };
}

describe('MEGA Twin-Table retry and partition flow', () => {
  it('counts download speed once per file even with filters and multiple hosters', () => {
    const jobs = ['a', 'a', 'b'].map((file, i) => ({
      id: String(i), file: 'mega://file/' + file, hoster: String(i),
      status: 'uploading', megaPhase: 'downloading', megaSpeedBytesPerSec: 3000000
    }));
    const { sandbox } = createTwinRetrySandbox(jobs);
    const partition = sandbox._partitionQueueJobsForMegaSplit(jobs, [jobs[0]]);
    assert.equal(partition.hasMegaDownloads, true);
    assert.equal(partition.totalLeftSpeedBps, 6000000);
    for (const job of jobs) job.megaPhase = 'staged-ready';
    assert.equal(sandbox._partitionQueueJobsForMegaSplit(jobs, jobs).hasMegaDownloads, false);
  });

  it('keeps retried right-pane hoster errors in Upload Queue without false jump to left MEGA pane when retained', async () => {
    const initialJobs = [
      {
        id: 'vm-1',
        file: 'mega://file/EP01',
        fileName: 'Parks.and.Recreation.S07E06.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'error',
        isMegaStageError: false,
        error: 'Upload zu vidmoly.me wurde nicht bestätigt',
        bytesTotal: 1_000_000_000,
        bytesUploaded: 0,
        uploadId: 'u-old-1'
      }
    ];
    const { sandbox } = createTwinRetrySandbox(initialJobs, { selectedIds: ['vm-1'], uploading: false });

    const before = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(before.totalLeftFiles, 0);
    assert.equal(before.visibleRightJobs.length, 1);

    const retryRes = await sandbox.retrySelectedJobs();
    assert.equal(retryRes.ok, true);

    const optimistic = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(optimistic.totalLeftFiles, 0);
    assert.equal(optimistic.visibleRightJobs.length, 1);
    assert.equal(sandbox.queueJobs[0].status, 'queued');
    assert.equal(sandbox.queueJobs[0]._megaPreferRightWhileQueued, true);

    sandbox._handleProgressImpl({
      jobId: 'vm-1',
      uploadId: 'u-new-1',
      fileName: 'Parks.and.Recreation.S07E06.mkv',
      hoster: 'vidmoly.me',
      status: 'queued',
      megaPhase: 'staged-ready',
      megaStage: 'staged-ready',
      megaPct: 100,
      bytesTotal: 1_000_000_000
    });

    const afterReady = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(afterReady.totalLeftFiles, 0);
    assert.equal(afterReady.visibleRightJobs.length, 1);
    assert.equal(sandbox.queueJobs[0]._megaPreferRightWhileQueued, undefined);
    assert.equal(sandbox.queueJobs[0].megaPhase, 'staged-ready');
  });

  it('moves retried job to left MEGA pane only when backend starts a real MEGA download and shows only left hosters', async () => {
    const initialJobs = [
      {
        id: 'ep1-voe',
        file: 'mega://file/EP01',
        fileName: 'Show.S01E01.mkv',
        hoster: 'voe.sx',
        sourceType: 'mega',
        status: 'done',
        bytesTotal: 800_000_000,
        bytesUploaded: 800_000_000
      },
      {
        id: 'ep1-byse',
        file: 'mega://file/EP01',
        fileName: 'Show.S01E01.mkv',
        hoster: 'byse.sx',
        sourceType: 'mega',
        status: 'done',
        bytesTotal: 800_000_000,
        bytesUploaded: 800_000_000
      },
      {
        id: 'ep1-vm',
        file: 'mega://file/EP01',
        fileName: 'Show.S01E01.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'error',
        isMegaStageError: false,
        error: 'Upload zu vidmoly.me wurde nicht bestätigt',
        bytesTotal: 800_000_000,
        bytesUploaded: 0
      }
    ];
    const { sandbox } = createTwinRetrySandbox(initialJobs, { selectedIds: ['ep1-vm'], uploading: true });

    await sandbox.retrySelectedJobs();
    const optimistic = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(optimistic.totalLeftFiles, 0);
    assert.equal(optimistic.visibleRightJobs.length, 3);

    sandbox._handleProgressImpl({
      jobId: 'ep1-vm',
      uploadId: 'u-redl-1',
      fileName: 'Show.S01E01.mkv',
      hoster: 'vidmoly.me',
      status: 'uploading',
      megaPhase: 'downloading',
      megaStage: 'hybrid',
      megaMode: 'hybrid',
      megaPct: 35,
      megaDownloadedBytes: 280_000_000,
      megaSpeedBytesPerSec: 40_000_000,
      megaStageLeader: true,
      bytesTotal: 800_000_000
    });

    const downloading = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(downloading.totalLeftFiles, 1);
    assert.equal(downloading.visibleLeftGroups.length, 1);
    assert.deepEqual([...downloading.visibleLeftGroups[0].hosters], ['vidmoly.me']);
    assert.equal(downloading.visibleRightJobs.length, 2);

    sandbox._handleProgressImpl({
      jobId: 'ep1-vm',
      uploadId: 'u-redl-1',
      fileName: 'Show.S01E01.mkv',
      hoster: 'vidmoly.me',
      status: 'getting-server',
      bytesTotal: 800_000_000
    });

    const handedOff = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(handedOff.totalLeftFiles, 0);
    assert.equal(handedOff.visibleRightJobs.length, 3);
  });

  it('keeps MEGA-stage errors in left pane on retry and preserves isMegaStageError across applySummaryResults', async () => {
    const initialJobs = [
      {
        id: 'mega-err-1',
        file: 'mega://file/BROKEN1',
        fileName: 'Broken.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'uploading',
        bytesTotal: 500_000_000,
        bytesUploaded: 0
      },
      {
        id: 'hoster-quota-1',
        file: 'mega://file/QUOTA1',
        fileName: 'HosterQuota.mkv',
        hoster: 'byse.sx',
        sourceType: 'mega',
        status: 'uploading',
        bytesTotal: 500_000_000,
        bytesUploaded: 0
      }
    ];
    const { sandbox } = createTwinRetrySandbox(initialJobs, { selectedIds: ['mega-err-1'], uploading: false });

    sandbox._handleProgressImpl({
      jobId: 'mega-err-1',
      uploadId: 'u-m1',
      fileName: 'Broken.mkv',
      hoster: 'vidmoly.me',
      status: 'error',
      error: 'Socket hang up',
      isMegaStageError: true,
      bytesTotal: 500_000_000
    });
    sandbox._handleProgressImpl({
      jobId: 'hoster-quota-1',
      uploadId: 'u-h1',
      fileName: 'HosterQuota.mkv',
      hoster: 'byse.sx',
      status: 'error',
      error: 'Account quota exceeded',
      isMegaStageError: false,
      bytesTotal: 500_000_000
    });

    const beforeSummary = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(beforeSummary.totalLeftFiles, 1);
    assert.deepEqual([...beforeSummary.allLeftJobIds], ['mega-err-1']);
    assert.deepEqual([...beforeSummary.allRightJobIds], ['hoster-quota-1']);

    sandbox.applySummaryResults({
      files: [
        {
          name: 'Broken.mkv',
          results: [{ jobId: 'mega-err-1', hoster: 'vidmoly.me', status: 'error', error: 'Socket hang up' }]
        },
        {
          name: 'HosterQuota.mkv',
          results: [{ jobId: 'hoster-quota-1', hoster: 'byse.sx', status: 'error', error: 'Account quota exceeded' }]
        }
      ]
    });

    const afterSummary = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(afterSummary.totalLeftFiles, 1);
    assert.deepEqual([...afterSummary.allLeftJobIds], ['mega-err-1']);
    assert.deepEqual([...afterSummary.allRightJobIds], ['hoster-quota-1']);

    await sandbox.retrySelectedJobs();
    const afterMegaRetry = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.equal(afterMegaRetry.totalLeftFiles, 1);
    assert.deepEqual([...afterMegaRetry.allLeftJobIds], ['mega-err-1']);
    assert.equal(sandbox.queueJobs[0]._megaPreferRightWhileQueued, undefined);
  });

  it('applyAddJobsOutcome does not overwrite jobs that already advanced during add-jobs IPC await', () => {
    const initialJobs = [
      {
        id: 'j-uploading',
        file: 'mega://file/ADV1',
        fileName: 'Adv1.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'uploading',
        uploadId: 'u-live-1',
        bytesTotal: 500_000_000,
        bytesUploaded: 120_000_000
      },
      {
        id: 'j-fast-error',
        file: 'mega://file/ADV2',
        fileName: 'Adv2.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'error',
        uploadId: 'u-live-2',
        error: 'Fast failure',
        bytesTotal: 500_000_000,
        bytesUploaded: 0
      },
      {
        id: 'j-still-queued',
        file: 'mega://file/ADV3',
        fileName: 'Adv3.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'preview',
        uploadId: null,
        bytesTotal: 500_000_000,
        bytesUploaded: 0
      }
    ];
    const { sandbox } = createTwinRetrySandbox(initialJobs, { uploading: true });

    const outcome = sandbox.applyAddJobsOutcome(
      sandbox.queueJobs,
      { added: 2, alreadyInBatchJobIds: ['j-uploading'], skippedJobs: [] }
    );

    assert.equal(outcome.consistent, true);
    assert.equal(sandbox.queueJobs[0].status, 'uploading');
    assert.equal(sandbox.queueJobs[1].status, 'error');
    assert.equal(sandbox.queueJobs[2].status, 'queued');
  });

  it('keeps skipped hoster-failed MEGA jobs in right pane on retry while new skipped jobs stay left', async () => {
    const initialJobs = [
      {
        id: 'skip-cached',
        file: 'mega://file/SK1',
        fileName: 'Anger.S02E74.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'skipped',
        isMegaStageError: false,
        error: 'Kein gültiger Account',
        bytesTotal: 850_000_000,
        bytesUploaded: 0
      },
      {
        id: 'skip-fresh',
        file: 'mega://file/SK2',
        fileName: 'Fresh.S01E01.mkv',
        hoster: 'vidmoly.me',
        sourceType: 'mega',
        status: 'skipped',
        error: 'Kein gültiger Account',
        bytesTotal: 850_000_000,
        bytesUploaded: 0
      }
    ];
    const { sandbox } = createTwinRetrySandbox(initialJobs, { selectedIds: ['skip-cached', 'skip-fresh'], uploading: false });
    assert.equal(sandbox._shouldPreferRightOnRetry(sandbox.queueJobs[0]), true);
    assert.equal(sandbox._shouldPreferRightOnRetry(sandbox.queueJobs[1]), false);

    await sandbox.retrySelectedJobs();
    const after = sandbox._partitionQueueJobsForMegaSplit(sandbox.queueJobs, sandbox.queueJobs);
    assert.deepEqual([...after.allRightJobIds], ['skip-cached']);
    assert.deepEqual([...after.allLeftJobIds], ['skip-fresh']);
  });
});
