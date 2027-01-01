'use strict';

// Deterministic fake MessagePort/Worker for worker-client unit specs. Records
// every posted envelope, lets the spec deliver response/error events, and
// tracks listener cleanup/termination so bounded-lifecycle assertions are exact.
export class FakeMessagePort {
  constructor() {
    this.sent = [];
    this.listeners = new Map();
    this.started = false;
    this.closed = false;
    this.onmessage = null;
    this.onerror = null;
    this.onPost = null;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type))
      this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    let list = this.listeners.get(type);
    if (!list)
      return;
    let index = list.indexOf(listener);
    if (index >= 0)
      list.splice(index, 1);
  }

  start() {
    this.started = true;
  }

  postMessage(message) {
    if (this.closed)
      throw new Error('FakeMessagePort is closed');
    this.sent.push(message);
    if (typeof this.onPost === 'function')
      this.onPost(message);
  }

  emitMessage(data) {
    if (this.onmessage)
      this.onmessage({ data });
    for (let listener of [ ...(this.listeners.get('message') || []) ])
      listener({ data });
  }

  emitError(error) {
    if (this.onerror)
      this.onerror({ error });
    for (let listener of [ ...(this.listeners.get('error') || []) ])
      listener({ error });
  }

  emitMessageError(error) {
    for (let listener of [ ...(this.listeners.get('messageerror') || []) ])
      listener({ error });
  }

  close() {
    this.closed = true;
  }

  terminate() {
    this.closed = true;
  }

  sentOfKind(kind) {
    return this.sent.filter((message) => message?.kind === kind);
  }

  listenerCount(type) {
    return (this.listeners.get(type) || []).length;
  }
}
