'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// Document-level memoization for stamped HTML. The key includes the document's
// path + stat + text digest + static-root identity; the cache entry also keeps
// every stylesheet/font dependency discovered while stamping, so an edit to a
// linked sheet invalidates the document even when index.html itself is untouched.

export class StampedHTMLCache {
  constructor({ limit = 64 } = {}) {
    this.limit = limit;
    this.entries = new Map();
  }

  clear() {
    this.entries.clear();
  }

  async get({ filePath, text, rootsKey = '', stamp }) {
    let key = await cacheKey(filePath, text, rootsKey);
    let cached = this.entries.get(key);
    if (cached && await dependenciesUnchanged(cached.dependencies))
      return cached.html;

    let dependencies = new Map();
    let html = await stamp(dependencies);
    this.entries.set(key, { html, dependencies });
    while (this.entries.size > this.limit)
      this.entries.delete(this.entries.keys().next().value);
    return html;
  }
}

async function cacheKey(filePath, text, rootsKey) {
  let statPart = String(filePath || '');
  if (filePath) {
    try {
      let absolute = path.resolve(filePath);
      let stats = await fs.stat(absolute);
      statPart = `${absolute}\u0000${stats.mtimeMs}\u0000${stats.size}`;
    } catch (_error) {}
  }
  let textDigest = crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
  return `${statPart}\u0000${rootsKey}\u0000${textDigest}`;
}

async function dependencyFingerprint(filePath) {
  try {
    let stats = await fs.stat(filePath);
    return `${filePath}\u0000${stats.mtimeMs}\u0000${stats.size}`;
  } catch (_error) {
    return null;
  }
}

async function dependenciesUnchanged(dependencies) {
  if (!dependencies || dependencies.size === 0)
    return true;
  let entries = [ ...dependencies ];
  let current = await Promise.all(entries.map(([ filePath ]) => dependencyFingerprint(filePath)));
  return entries.every(([ , fingerprint ], index) => current[index] === fingerprint);
}
