import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ArchiveManifest } from '../catalog/manifest.mjs';
import { sameVolume, volumePath } from '../catalog/paths.mjs';
import { readSpecimen } from '../catalog/specimen.mjs';
import { VisitJournal } from '../evidence/journal.mjs';
import { ArchiveLoader } from '../navigation/loader.mjs';
import { RouteNavigator } from '../navigation/lifecycle.mjs';
import { PreloadDesk } from '../scheduling/batches.mjs';
import { ImportQueue } from '../scheduling/queue.mjs';

const root = new URL('../', import.meta.url);
const loadJSON = async file => JSON.parse(await readFile(new URL(file, root)));
const document = await loadJSON('build/manifest.json');
const manifest = new ArchiveManifest(document);
const specimen = readSpecimen(await loadJSON('sample/specimen.json'));
const moduleFor = async id => import(new URL('build/chunks/' + manifest.graph.asset(id).file, root));
const loopback = 'http://127.0.0.1:4172/runs/sample/chunks/';
const tick = (count = 1) => new Promise(resolve => {
  const step = n => (n <= 0 ? resolve() : setImmediate(() => step(n - 1)));
  step(count);
});

// Importer whose every module stays pending until the test resolves it.
function controlledLoader() {
  const controls = new Map();
  const loader = new ArchiveLoader(manifest, loopback, url => {
    const id = manifest.assetForResource(url, loopback).id;
    return new Promise((resolve, reject) => controls.set(id, { resolve, reject }));
  });
  return { loader, controls };
}

async function settle(controls, id) {
  const control = controls.get(id);
  assert.ok(control, 'module ' + id + ' was requested');
  control.resolve(await moduleFor(id));
  await tick(3);
}

test('volume helper groups routes by their top-level branch', () => {
  assert.equal(volumePath('/'), '/');
  assert.equal(volumePath('/survey'), '/survey');
  assert.equal(volumePath('/survey/levels'), '/survey');
  assert.equal(volumePath('/survey/transects/peg-book'), '/survey');
  assert.equal(volumePath('/sources/folios/leaf-stations'), '/sources');
  assert.equal(sameVolume('/survey/levels', '/survey/bearings'), true);
  assert.equal(sameVolume('/survey/levels', '/sources/folios'), false);
  assert.equal(sameVolume('/', '/survey'), false);
});

test('a queue withdraws waiting jobs but lets dispatched jobs finish', async () => {
  const calls = [];
  let resolveRunning;
  const queue = new ImportQueue(1, job => {
    calls.push(job.path);
    if (job.path === 'a') return new Promise(resolve => { resolveRunning = resolve; });
    return Promise.resolve();
  }, () => {});
  const jobs = ['a', 'b', 'c'].map(path => ({ path, status: 'waiting', start: null, finish: null }));
  for (const job of jobs) queue.enqueue(job);
  const done = queue.run();
  await tick();
  assert.deepEqual(calls, ['a']);
  assert.equal(jobs[0].status, 'running');

  const withdrawn = queue.cancelPending('left-volume:/sources');
  assert.deepEqual(withdrawn.map(job => job.path), ['b', 'c']);
  assert.deepEqual(jobs.map(job => job.status), ['running', 'cancelled', 'cancelled']);
  assert.equal(jobs[1].cancelReason, 'left-volume:/sources');

  resolveRunning();
  const peak = await done;
  assert.equal(peak, 1);
  await tick();
  assert.deepEqual(calls, ['a'], 'withdrawn jobs are never dispatched');
  assert.equal(jobs[0].status, 'ready');
  assert.equal(jobs[0].finish !== null, true);
});

test('same-volume and subpage navigation keeps the original batch running', async () => {
  const { loader, controls } = controlledLoader();
  const desk = new PreloadDesk(manifest, loader, () => {});
  const work = desk.submit('/survey', { lanes: 1 });
  await tick();
  assert.deepEqual([...controls.keys()], ['transects']);

  // Switching between the volume register and deep subpages must not touch it.
  const first = desk.handleNavigation('/survey/levels');
  assert.equal(first.seq, 1);
  assert.equal(first.volume, '/survey');
  assert.equal(first.ok, true);
  assert.equal(first.withdrawnBatches.length, 0);
  desk.handleNavigation('/survey/transects/peg-book', true);
  assert.equal(desk.transitions[1].withdrawnBatches.length, 0);
  assert.equal(desk.history[0].cancelled, false);
  assert.equal(desk.history[0].jobs.map(job => job.status).join(','),
    'running,waiting,waiting');

  await settle(controls, 'transects');
  assert.deepEqual([...controls.keys()], ['transects', 'levels']);
  await settle(controls, 'levels');
  assert.deepEqual([...controls.keys()], ['transects', 'levels', 'bearings']);
  await settle(controls, 'bearings');

  const batch = await work;
  assert.equal(batch.complete, true);
  assert.equal(batch.volume, '/survey');
  assert.equal(batch.cancelled, false);
  assert.equal(batch.counts.ready, 3);
  assert.equal(batch.counts.cancelled, 0);
  assert.deepEqual(batch.jobs.map(job => job.status), ['ready', 'ready', 'ready']);
  assert.equal(loader.inventory().attempts.length, 3);
});

test('successful cross-volume open withdraws pending jobs and frees the new volume to submit', async () => {
  const { loader, controls } = controlledLoader();
  const desk = new PreloadDesk(manifest, loader, () => {});
  const workA = desk.submit('/survey', { lanes: 1 });
  await tick();
  assert.deepEqual([...controls.keys()], ['transects']);

  const transition = desk.handleNavigation('/sources/folios');
  assert.equal(transition.ok, true);
  assert.equal(transition.volume, '/sources');
  assert.deepEqual(transition.withdrawnBatches.map(row => row.id), [1]);
  assert.deepEqual(transition.withdrawnBatches[0].withdrawn,
    ['/survey/levels', '/survey/bearings']);

  const batchA = desk.history[0];
  assert.equal(batchA.cancelled, true);
  assert.equal(batchA.queue.waiting.length, 0);
  assert.deepEqual(batchA.jobs.map(job => job.status),
    ['running', 'cancelled', 'cancelled']);
  assert.deepEqual([...controls.keys()], ['transects']);

  // The new volume submits its own batch immediately, even though the old
  // dispatched module is still settling on its lane.
  const workB = desk.submit('/sources', { lanes: 1 });
  await tick();
  assert.deepEqual([...controls.keys()], ['transects', 'citations']);
  assert.equal(desk.current.id, 2);
  assert.equal(desk.batchForPrefix('/sources').id, 2);
  assert.equal(desk.batchForPrefix('/survey'), null);

  // The dispatched old module closes out and releases its capacity.
  await settle(controls, 'transects');
  const descA = await workA;
  assert.equal(descA.complete, true);
  assert.equal(descA.cancelled, true);
  assert.equal(descA.counts.ready, 1);
  assert.equal(descA.counts.cancelled, 2);
  assert.equal(descA.counts.failed, 0);
  assert.deepEqual(descA.jobs.map(job => job.status),
    ['ready', 'cancelled', 'cancelled']);
  assert.equal(loader.state('transects'), 'ready');

  // The new batch then drains through its own capacity.
  await settle(controls, 'citations');
  assert.deepEqual([...controls.keys()], ['transects', 'citations', 'folios']);
  await settle(controls, 'folios');
  await settle(controls, 'witnesses');
  const descB = await workB;
  assert.equal(descB.volume, '/sources');
  assert.equal(descB.complete, true);
  assert.equal(descB.counts.ready, 3);
  assert.equal(descB.counts.cancelled, 0);

  // Withdrawn survey pages were never requested by the loader.
  const requested = loader.inventory().attempts.map(attempt => attempt.entry);
  assert.deepEqual(requested, ['transects', 'citations', 'folios', 'witnesses']);
  assert(!requested.includes('levels'));
  assert(!requested.includes('bearings'));
});

test('failed cross-volume open keeps the original batch running', async () => {
  const controls = new Map();
  const loader = new ArchiveLoader(manifest, loopback, url => {
    const id = manifest.assetForResource(url, loopback).id;
    if (id === 'citations') return Promise.reject(new Error('Catalogue page is unavailable'));
    return new Promise((resolve, reject) => controls.set(id, { resolve, reject }));
  });
  const desk = new PreloadDesk(manifest, loader, () => {});
  const journal = new VisitJournal();
  const nav = new RouteNavigator({
    manifest, specimen, journal, loader,
    history: { write() {} },
    changed: () => {},
    preload: desk,
  });

  const workA = desk.submit('/survey', { lanes: 1 });
  await tick();
  assert.deepEqual([...controls.keys()], ['transects']);

  await assert.rejects(() => nav.open('/sources/citations'), /Catalogue page is unavailable/);
  await tick();
  assert.equal(journal.snapshot().at(-1).status, 'failed');
  assert.equal(desk.history[0].cancelled, false);
  assert.equal(desk.transitions.at(-1).ok, false);
  assert.deepEqual(desk.history[0].jobs.map(job => job.status),
    ['running', 'waiting', 'waiting']);
  assert.deepEqual([...controls.keys()], ['transects']);

  await settle(controls, 'transects');
  await settle(controls, 'levels');
  await settle(controls, 'bearings');
  const batch = await workA;
  assert.equal(batch.complete, true);
  assert.equal(batch.cancelled, false);
  assert.equal(batch.counts.ready, 3);
  assert.equal(batch.counts.cancelled, 0);
});

test('successful cross-volume open through the navigator withdraws the batch', async () => {
  const controls = new Map();
  const loader = new ArchiveLoader(manifest, loopback, url => {
    const id = manifest.assetForResource(url, loopback).id;
    if (['transects', 'levels', 'bearings'].includes(id)) {
      return new Promise((resolve, reject) => controls.set(id, { resolve, reject }));
    }
    return moduleFor(id);
  });
  const desk = new PreloadDesk(manifest, loader, () => {});
  const journal = new VisitJournal();
  const written = [];
  const nav = new RouteNavigator({
    manifest, specimen, journal, loader,
    history: { write: path => written.push(path) },
    changed: () => {},
    preload: desk,
  });

  const workA = desk.submit('/survey', { lanes: 1 });
  await tick();
  assert.deepEqual([...controls.keys()], ['transects']);

  const page = await nav.open('/sources/folios');
  assert.equal(page.title, 'Folio concordance');
  assert.equal(nav.current.path, '/sources/folios');
  assert.deepEqual(written, ['/sources/folios']);
  assert.equal(journal.snapshot().at(-1).status, 'opened');

  const batchA = desk.history[0];
  assert.equal(batchA.cancelled, true);
  assert.deepEqual(batchA.jobs.map(job => job.status),
    ['running', 'cancelled', 'cancelled']);
  assert.deepEqual([...controls.keys()], ['transects']);

  await settle(controls, 'transects');
  const descA = await workA;
  assert.equal(descA.counts.ready, 1);
  assert.equal(descA.counts.cancelled, 2);

  // The new volume can stage its own children; folios is already resident from
  // the foreground open and is reported as a resident skip.
  const workB = desk.submit('/sources', { lanes: 2 });
  const descB = await workB;
  assert.equal(descB.volume, '/sources');
  assert.equal(descB.counts.ready, 2);
  assert.deepEqual(descB.skipped.map(row => [row.path, row.reason]),
    [['/sources/folios', 'resident']]);
});

test('cancelBatch withdraws a single batch and is idempotent for pending', async () => {
  const { loader, controls } = controlledLoader();
  const desk = new PreloadDesk(manifest, loader, () => {});
  const work = desk.submit('/sources', { lanes: 1 });
  await tick();
  assert.deepEqual([...controls.keys()], ['citations']);
  const withdrawn = desk.cancelBatch(1, 'operator');
  assert.deepEqual(withdrawn.map(job => job.path), ['/sources/folios', '/sources/witnesses']);
  const again = desk.cancelBatch(1, 'operator');
  assert.deepEqual(again, []);
  await settle(controls, 'citations');
  const desc = await work;
  assert.equal(desc.counts.ready, 1);
  assert.equal(desc.counts.cancelled, 2);
  assert.equal(desc.complete, true);
});
