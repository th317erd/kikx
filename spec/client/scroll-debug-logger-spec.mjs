'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

function installLoggerGlobals(search) {
  class FakeElement {}
  let originalSetter = function(value) { this._scrollTop = value; };
  let originalGetter = function() { return this._scrollTop || 0; };
  Object.defineProperty(FakeElement.prototype, 'scrollTop', {
    configurable: true,
    enumerable: true,
    get: originalGetter,
    set: originalSetter,
  });
  FakeElement.prototype.scrollTo = function scrollTo() {};
  FakeElement.prototype.scrollBy = function scrollBy() {};
  FakeElement.prototype.scrollIntoView = function scrollIntoView() {};
  let localStorage = new Map();
  globalThis.Element = FakeElement;
  globalThis.window = globalThis;
  globalThis.location = { search, hostname: 'localhost' };
  globalThis.localStorage = {
    getItem: (key) => localStorage.get(key) ?? null,
    setItem: (key, value) => localStorage.set(key, String(value)),
    removeItem: (key) => localStorage.delete(key),
  };
  globalThis.document = {
    documentElement: {},
    addEventListener() {},
    querySelector() { return null; },
  };
  globalThis.history = { replaceState() {} };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  return { FakeElement, originalSetter };
}

test('scroll debug logger leaves Element.prototype untouched when disabled by ?scrolllog=0', async () => {
  let { FakeElement, originalSetter } = installLoggerGlobals('?scrolllog=0');
  let mod = await import('../../src/client/lib/scroll-debug-logger.mjs?case=disabled');
  mod.installScrollDebugLogger();
  assert.equal(globalThis.kikxScrollLog.enabled, false);
  let descriptor = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'scrollTop');
  assert.equal(descriptor.set, originalSetter, 'scrollTop setter trap is not installed while disabled');
  assert.equal(FakeElement.prototype.scrollTo.name, 'scrollTo', 'scrollTo wrapper is not installed while disabled');
});

test('scroll debug logger installs prototype patches only when enabled', async () => {
  let { FakeElement, originalSetter } = installLoggerGlobals('');
  let mod = await import('../../src/client/lib/scroll-debug-logger.mjs?case=enabled');
  mod.installScrollDebugLogger();
  assert.equal(globalThis.kikxScrollLog.enabled, true);
  let descriptor = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'scrollTop');
  assert.notEqual(descriptor.set, originalSetter, 'scrollTop setter trap is installed when enabled');
  assert.notEqual(FakeElement.prototype.scrollTo.name, 'scrollTo', 'scrollTo wrapper is installed when enabled');
});
