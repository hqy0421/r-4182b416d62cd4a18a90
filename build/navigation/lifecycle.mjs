import { materializePage, ReadingCursor } from './reader.mjs';

export class RouteNavigator {
  constructor({
    manifest, loader, history, specimen, journal, changed,
    onNavigate = null, preload = null,
  }) {
    this.manifest = manifest;
    this.loader = loader;
    this.history = history;
    this.specimen = specimen;
    this.journal = journal;
    this.changed = changed;
    // Optional observer of committed navigation outcomes. The workbench wires
    // this to the volume-scoped preload desk; tests may pass a callback or a
    // preload desk exposing handleNavigation/noteOpen.
    this.onNavigate = typeof onNavigate === 'function'
      ? onNavigate
      : preload
        ? (path, outcome) => {
            if (typeof preload.handleNavigation === 'function') {
              return preload.handleNavigation(path, outcome);
            }
            if (outcome === true && typeof preload.noteOpen === 'function') {
              return preload.noteOpen(path);
            }
            return null;
          }
        : null;
    this.current = null;
    this.pending = null;
    this.sequence = 0;
    this.cursor = null;
  }

  notifyNavigation(path, outcome) {
    if (!this.onNavigate) return null;
    try {
      return this.onNavigate(path, outcome);
    } catch (error) {
      // Coordination observers must not turn a committed reader open into a
      // navigation failure; report through the standard change channel.
      this.changed?.();
      return null;
    }
  }

  async open(path, mode = 'push') {
    const tree = this.manifest.tree;
    const route = tree.get(path);
    const visit = this.journal.begin({
      path: route.path,
      from: this.current?.path ?? null,
      mode,
      entry: route.entry,
      initial: this.loader.state(route.entry),
    });
    const ticket = ++this.sequence;
    this.pending = route.path;
    this.changed();
    try {
      const module = await this.loader.load(route.entry, 'read');
      if (ticket !== this.sequence) {
        this.journal.finish(visit, 'superseded');
        return null;
      }
      const page = materializePage(route, module, this.specimen, tree);
      this.history.write(route.path, mode);
      this.current = page;
      this.cursor = new ReadingCursor(page);
      this.journal.finish(visit, 'opened');
      this.notifyNavigation(route.path, true);
      return page;
    } catch (error) {
      this.journal.finish(visit, 'failed', error.message);
      this.notifyNavigation(route.path, { ok: false, error: error.message });
      throw error;
    } finally {
      if (ticket === this.sequence) this.pending = null;
      this.changed();
    }
  }

  start() {
    return this.open(this.history.read(), 'replace');
  }

  adjacent(direction) {
    if (!this.current) throw new Error('Open a page first');
    const route = this.current.neighbors[direction];
    if (!route) return Promise.resolve(null);
    return this.open(route.path);
  }
}
