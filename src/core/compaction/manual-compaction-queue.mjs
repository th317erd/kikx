'use strict';

// FIFO queue for guided `/compact <guide>` requests that arrive while another
// compaction pass is already in flight for the same session. The in-flight pass
// cannot take new instructions after it starts, so the guided request waits for
// the current pass to settle and then runs as its own manual pass.

export class ManualCompactionQueue {
  constructor() {
    this.tails = new Map();
  }

  enqueue(sessionID, previousPromise, run) {
    let previous = this.tails.get(sessionID) || previousPromise;
    let promise = previous.catch(() => null).then(run);
    let tail = promise;
    this.tails.set(sessionID, tail);

    let clear = () => {
      if (this.tails.get(sessionID) === tail)
        this.tails.delete(sessionID);
    };
    promise.then(clear, clear);
    return promise;
  }

  hasPending(sessionID) {
    return this.tails.has(sessionID);
  }
}
