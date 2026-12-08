export class ImportQueue {
  constructor(lanes, invoke, change) {
    this.lanes = lanes;
    this.invoke = invoke;
    this.change = change;
    this.waiting = [];
    this.running = new Set();
    this.highWater = 0;
    this.closed = false;
    this.settled = null;
    this.cancelled = false;
  }

  enqueue(job) {
    if (this.closed) throw new Error('Batch already started');
    this.waiting.push(job);
  }

  run() {
    if (this.closed) throw new Error('Batch cannot be submitted twice');
    this.closed = true;
    return new Promise(resolve => {
      this.settled = resolve;
      this.pump();
    });
  }

  // Withdraw every job that has not started yet. The jobs already dispatched
  // keep running: their imports cannot be aborted and their modules stay in the
  // loader cache, so they can still be closed out when they settle.
  cancelPending(reason = 'superseded') {
    const withdrawn = this.waiting.splice(0, this.waiting.length);
    for (const job of withdrawn) {
      job.status = 'cancelled';
      job.cancelled = true;
      job.withdrawn = true;
      job.cancelReason = reason;
    }
    if (withdrawn.length) {
      this.cancelled = true;
      this.change();
      this.pump();
    }
    return withdrawn;
  }

  // Alias used by callers that describe the operation as a withdrawal.
  withdraw(reason) {
    return this.cancelPending(reason ?? 'withdrawn');
  }

  // Generic cancellation entry point: only not-yet-started jobs are revoked;
  // dispatched jobs settle naturally and release their lanes.
  cancel(reason) {
    return this.cancelPending(reason ?? 'cancelled');
  }

  pump() {
    while (this.waiting.length && this.running.size < this.lanes) {
      const job = this.waiting.shift();
      if (job.status === 'cancelled') continue;
      job.status = 'running';
      job.start = performance.now();
      this.running.add(job);
      this.highWater = Math.max(this.highWater, this.running.size);
      this.change();
      Promise.resolve()
        .then(() => this.invoke(job))
        .then(() => {
          job.status = 'ready';
        }, error => {
          job.status = 'failed';
          job.error = String(error.message);
        })
        .finally(() => {
          job.finish = performance.now();
          this.running.delete(job);
          this.change();
          this.pump();
        });
    }
    if (this.running.size === 0 && this.waiting.length === 0 && this.settled) {
      const resolve = this.settled;
      this.settled = null;
      resolve(this.highWater);
    }
  }
}
