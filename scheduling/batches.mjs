import { planChildren, summarizeBatch } from './plan.mjs';
import { ImportQueue } from './queue.mjs';
import { volumePath } from '../catalog/paths.mjs';

function normalizeOutcome(outcome) {
  if (outcome === undefined || outcome === null) return true;
  if (typeof outcome === 'boolean') return outcome;
  if (typeof outcome === 'string') return outcome !== 'failed' && outcome !== 'error';
  if (typeof outcome === 'object') return outcome.ok !== false;
  return Boolean(outcome);
}

export class PreloadDesk {
  constructor(manifest, loader, changed) {
    this.manifest = manifest;
    this.loader = loader;
    this.changed = changed;
    this.history = [];
    // Batches whose queue has not fully settled (dispatched jobs may still run
    // after the batch was withdrawn from its volume).
    this.active = new Set();
    // Most recently submitted batch, kept for the original single-batch UI.
    this.current = null;
    // Volume of the last reader page that committed successfully.
    this.currentVolume = null;
    this.transitions = [];
  }

  volumeOf(path) {
    return volumePath(path);
  }

  preview(path, options) {
    return planChildren(this.manifest, this.loader, path, options);
  }

  // Live batch staging exactly the given branch prefix, if any. A batch that
  // was withdrawn after a cross-volume leave no longer owns the branch, even
  // while its dispatched modules are still settling. The staging control uses
  // this so a new volume (or a return to the old one) can stage again.
  batchForPrefix(prefix) {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const batch = this.history[i];
      if (batch.plan.prefix === prefix && this.active.has(batch) && !batch.cancelled) {
        return batch;
      }
    }
    return null;
  }

  activeBatchesForVolume(volume) {
    return [...this.active].filter(batch => batch.volume === volumePath(volume));
  }

  submit(path, options) {
    const plan = this.preview(path, options);
    const volume = volumePath(plan.prefix);
    const batch = {
      id: this.history.length + 1,
      volume,
      plan,
      start: performance.now(),
      finish: null,
      peak: 0,
      // Set once the reader has left this batch's volume successfully.
      left: false,
      cancelled: false,
      cancelReason: '',
      jobs: plan.jobs.map(job => ({
        ...job,
        start: null,
        finish: null,
        error: '',
        status: 'waiting',
        cancelled: false,
        withdrawn: false,
      })),
    };
    this.history.push(batch);
    this.active.add(batch);
    this.current = batch;
    const queue = new ImportQueue(
      plan.settings.lanes,
      job => this.loader.load(job.entry, 'children:' + batch.id),
      () => this.changed(),
    );
    batch.queue = queue;
    for (const job of batch.jobs) queue.enqueue(job);
    this.changed();

    const run = queue.run().then(peak => {
      batch.peak = peak;
    });
    const work = run.finally(() => {
      batch.finish = performance.now();
      this.active.delete(batch);
      if (this.current === batch) {
        let latest = null;
        for (const candidate of this.history) {
          if (this.active.has(candidate)) latest = candidate;
        }
        this.current = latest;
      }
      this.changed();
    }).then(() => this.describe(batch));
    batch.work = work;
    return work;
  }

  // The reader calls this whenever a page open settles. A successful open in
  // another volume withdraws the unstarted jobs of every batch owned by the
  // volume being left; opens inside the same volume (including switches
  // between subpages) leave every batch untouched. A failed cross-volume open
  // never withdraws anything.
  handleNavigation(path, outcome = true) {
    const ok = normalizeOutcome(outcome);
    const volume = volumePath(path);
    const record = {
      seq: this.transitions.length + 1,
      path,
      volume,
      ok,
      at: performance.now(),
      withdrawnBatches: [],
    };
    this.currentVolume = volume;
    if (ok) {
      for (const batch of this.history) {
        if (!this.active.has(batch) || batch.volume === volume) continue;
        const reason = 'left-volume:' + volume;
        const withdrawn = batch.queue?.cancelPending(reason) ?? [];
        if (withdrawn.length || !batch.cancelled) {
          batch.left = true;
          batch.cancelled = true;
          batch.cancelReason = reason;
          record.withdrawnBatches.push({
            id: batch.id,
            volume: batch.volume,
            withdrawn: withdrawn.map(job => job.path),
          });
        }
      }
    }
    this.transitions.push(record);
    this.changed();
    return record;
  }

  // Explicit success-only entry points for callers that drive navigation
  // themselves rather than receiving the navigator outcome.
  noteOpen(path) {
    return this.handleNavigation(path, true);
  }

  notifyOpen(path) {
    return this.handleNavigation(path, true);
  }

  // Navigation-event aliases for integrations that use a different verb.
  navigate(path, outcome = true) {
    return this.handleNavigation(path, outcome);
  }

  onNavigate(path, outcome = true) {
    return this.handleNavigation(path, outcome);
  }

  observeNavigation(path, outcome = true) {
    return this.handleNavigation(path, outcome);
  }

  // Withdraw a single batch (e.g. an explicit operator action). Running jobs
  // are allowed to finish; only waiting jobs are revoked.
  cancelBatch(batchOrId, reason = 'cancelled') {
    const batch = typeof batchOrId === 'number'
      ? this.history.find(row => row.id === batchOrId)
      : batchOrId;
    if (!batch) throw new Error('Unknown batch');
    const withdrawn = batch.queue?.cancelPending(reason) ?? [];
    batch.cancelled = true;
    batch.cancelReason = reason;
    batch.left = true;
    this.changed();
    return withdrawn;
  }

  describe(batch = this.history.at(-1)) {
    if (!batch) return null;
    return {
      id: batch.id,
      volume: batch.volume,
      prefix: batch.plan.prefix,
      start: batch.start,
      finish: batch.finish,
      peak: batch.peak,
      left: batch.left,
      cancelled: batch.cancelled,
      cancelReason: batch.cancelReason,
      estimate: batch.plan.estimate,
      skipped: batch.plan.skipped,
      jobs: batch.jobs.map(job => ({ ...job })),
      ...summarizeBatch(batch),
    };
  }
}
