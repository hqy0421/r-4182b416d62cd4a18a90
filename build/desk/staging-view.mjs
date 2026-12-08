import { preloadOptions } from '../scheduling/plan.mjs';
import { dispatchView } from './dispatch-view.mjs';
import {
  element, heading, note, button, field, table, metrics, formatBytes,
  integerInput, formatTime, form, panel,
} from './elements.mjs';

function batchHeadingStatus(batch) {
  if (batch.complete) {
    return batch.counts.cancelled > 0 ? 'Closed with withdrawn pages' : 'Completed';
  }
  if (batch.cancelled) return 'Closing after leaving volume';
  return 'Running';
}

function batchDetail(batch) {
  if (!batch) return note('No child imports staged yet.');
  const rows = batch.jobs.map(job => [
    job.title,
    job.status,
    formatBytes(job.bytes),
    job.finish === null || job.start === null ? '—' : formatTime(job.finish - job.start),
    job.status === 'cancelled' ? (job.cancelReason || 'withdrawn before dispatch') : (job.error || '—'),
  ]);
  const status = batchHeadingStatus(batch);
  const volumeNote = batch.cancelled
    ? 'Volume ' + batch.volume + ' · batch withdrawn when the reader opened ' +
      (batch.cancelReason.replace(/^left-volume:/, '') || 'another volume') +
      ' · ' + batch.counts.ready + ' ready · ' + batch.counts.failed + ' failed · ' +
      batch.counts.cancelled + ' withdrawn · ' + batch.counts.skipped + ' skipped'
    : 'Volume ' + batch.volume + ' · Branch ' + batch.prefix + ' · ' +
      batch.counts.ready + ' ready · ' + batch.counts.failed + ' failed · ' +
      batch.counts.cancelled + ' withdrawn · ' + batch.counts.skipped + ' skipped';
  return panel(
    heading(status + ' batch ' + batch.id),
    note(volumeNote),
    table(['Sheet', 'State', 'Planned', 'Import time', 'Error / withdrawal'], rows, 'Dispatch ledger'),
  );
}

export function stagingView(desk, run) {
  const parent = desk.reader.current;
  if (!parent) return panel(note('Open a branch to inspect its child entries.'));
  const plan = desk.preload.preview(parent.path, desk.planOptions);
  const options = form([
    field('Parallel imports', integerInput('lanes', plan.settings.lanes, 1, 4)),
    field('Maximum bytes per page', integerInput('perPage', plan.settings.perPage, 0, 2 ** 24)),
  ], 'Apply limits', data => run(() => {
    desk.planOptions = preloadOptions({
      lanes: Number(data.get('lanes')),
      perPage: Number(data.get('perPage')),
    });
    desk.refresh();
  }));
  const all = [
    ...plan.jobs.map(job => ({ ...job, outcome: 'queued on submit' })),
    ...plan.skipped.map(job => ({ ...job, outcome: job.reason })),
  ];
  const rows = all.map(job => [
    job.title,
    job.entry,
    job.state,
    job.missing.join(', ') || '—',
    formatBytes(job.bytes),
    job.outcome,
  ]);
  const last = desk.preload.history.at(-1);
  // Only a live batch for this exact branch blocks staging again. A batch left
  // behind in another volume must not block the new volume's own batch.
  const liveHere = desk.preload.batchForPrefix(parent.path);
  const crossVolumeLeaving = last && last.cancelled && !last.complete &&
    last.volume !== desk.preload.volumeOf(parent.path);
  return element('article', {},
    heading('Stage child sheets', 1),
    note('Direct children of ' + parent.title + ' · ' + parent.path +
      ' · volume ' + desk.preload.volumeOf(parent.path)),
    metrics([
      { label: 'Eligible', value: plan.jobs.length },
      { label: 'Distinct new modules', value: plan.distinct.length },
      { label: 'Cold module bytes', value: formatBytes(plan.estimate) },
    ]),
    options,
    table(['Sheet', 'Entry', 'Local state', 'Cold closure', 'Size', 'Disposition'], rows, 'Dispatch preview'),
    button('Stage children', () => run(() => desk.submitBatch()), {
      'data-action': 'stage',
      disabled: !!liveHere || !plan.jobs.length,
    }),
    crossVolumeLeaving
      ? note('The previous batch for volume ' + last.volume +
        ' is closing out its dispatched modules; its unstarted pages were withdrawn.')
      : null,
    batchDetail(desk.preload.describe()),
    last && last.finish !== null ? dispatchView(desk, last) : null,
    ...desk.preload.history.slice(0, -1).reverse().map(batch =>
      element('details', {},
        element('summary', { text: 'Batch ' + batch.id + ' · ' + batch.plan.prefix + ' · volume ' + batch.volume }),
        batchDetail(desk.preload.describe(batch)),
        dispatchView(desk, batch),
      ),
    ),
  );
}
