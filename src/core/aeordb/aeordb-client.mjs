'use strict';

import http from 'node:http';
import https from 'node:https';

import { snapshotEnvironment } from '../config/index.mjs';

const DEFAULT_TIMEOUT_MS = 15000;

export class AeorDBError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'AeorDBError';
    this.status = options.status ?? 0;
    this.body = options.body ?? null;
    this.url = options.url ?? null;
    this.cause = options.cause;
  }
}

export class AeorDBClient {
  constructor(options = {}) {
    let ambient = snapshotEnvironment();
    let {
      baseURL = ambient.AEORDB_URL,
      token = ambient.AEORDB_TOKEN ?? '',
      timeoutMS = DEFAULT_TIMEOUT_MS,
      fetchImpl = globalThis.fetch,
    } = options;

    if (!baseURL || typeof baseURL !== 'string')
      throw new TypeError('AeorDBClient requires baseURL');

    if (typeof fetchImpl !== 'function')
      throw new TypeError('AeorDBClient requires a fetch implementation');

    this.baseURL = baseURL.replace(/\/+$/g, '');
    this.token = token || '';
    this.timeoutMS = timeoutMS;
    this.fetch = fetchImpl;
  }

  withToken(token) {
    return new AeorDBClient({
      baseURL: this.baseURL,
      token,
      timeoutMS: this.timeoutMS,
      fetchImpl: this.fetch,
    });
  }

  async getFile(path, options = {}) {
    return this.request('GET', this.filePath(path), options);
  }

  async putFile(path, body, options = {}) {
    return this.request('PUT', this.filePath(path), {
      ...options,
      body,
    });
  }

  // Stream a file body instead of handing over one already-materialised buffer.
  //
  // `putFile` requires the whole body in memory: the caller reads the file into
  // a JS string first, which costs roughly twice the file size. For a process
  // whose stdout is large that is the biggest allocation the server performs.
  //
  // This goes through node:http rather than fetch on purpose. Measured on this
  // host, uploading 240 MB from a file with the two primitives:
  //   fetch(Readable.toWeb(createReadStream()))   +299 MB peak (1.25x the file)
  //   createReadStream().pipe(http.request)        +77 MB peak (0.32x, flat)
  // fetch is not free here: undici buffers the body it is handed. Since the whole
  // point is that a big stdout must not cost a big allocation, this uses http.
  //
  // Trade-off, stated rather than hidden: it sends exactly one request with no
  // retry, where fetch would follow redirects. AeorDB is addressed directly, so a
  // redirect is a misconfiguration that should surface, not be followed silently.
  async putFileStream(path, source, options = {}) {
    let { sizeBytes = null, contentType = 'text/plain; charset=utf-8', headers = {}, timeoutMS = this.timeoutMS } = options;
    let url = this.url(this.filePath(path));
    let transport = url.protocol === 'https:' ? https : http;

    let requestHeaders = { ...headers, 'Content-Type': contentType };
    if (this.token)
      requestHeaders.Authorization = `Bearer ${this.token}`;
    if (sizeBytes != null)
      requestHeaders['Content-Length'] = String(sizeBytes);

    let response = await new Promise((resolve, reject) => {
      let settled = false;
      let finish = (fn, value) => {
        if (settled)
          return;

        settled = true;
        fn(value);
      };

      let request = transport.request({
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        method: 'PUT',
        path: `${url.pathname}${url.search}`,
        headers: requestHeaders,
      }, (res) => {
        let chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', (error) => finish(reject, new AeorDBError(`AeorDB request failed: ${error.message}`, { url: url.toString(), cause: error })));
        res.on('end', () => finish(resolve, { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });

      let timer = setTimeout(() => {
        request.destroy(new Error(`AeorDB request timed out after ${timeoutMS}ms`));
      }, timeoutMS);
      timer.unref?.();

      request.on('error', (error) => {
        clearTimeout(timer);
        finish(reject, new AeorDBError(`AeorDB request failed: ${error.message}`, { url: url.toString(), cause: error }));
      });
      request.on('close', () => clearTimeout(timer));

      // pipe() applies backpressure: the file is read at the rate the socket
      // drains it, so neither side accumulates the whole body.
      source.on('error', (error) => {
        clearTimeout(timer);
        request.destroy();
        finish(reject, new AeorDBError(`AeorDB upload source failed: ${error.message}`, { url: url.toString(), cause: error }));
      });
      source.pipe(request);
    });

    if (response.status < 200 || response.status >= 300) {
      let parsed = parseJSONOrText(response.text);
      throw new AeorDBError(
        parsed?.error?.message || parsed?.message || `AeorDB HTTP ${response.status}`,
        { status: response.status, body: parsed, url: url.toString() },
      );
    }

    return response.text;
  }

  async patchFile(path, patch, options = {}) {
    return this.request('PATCH', this.filePath(path), {
      ...options,
      body: patch,
      contentType: 'application/merge-patch+json',
    });
  }

  async deleteFile(path, options = {}) {
    return this.request('DELETE', this.filePath(path), options);
  }

  async queryFiles(query, options = {}) {
    return this.request('POST', '/files/query', {
      ...options,
      body: query,
    });
  }

  async searchFiles(search, options = {}) {
    return this.request('POST', '/files/search', {
      ...options,
      body: search,
    });
  }

  async listDirectory(path, options = {}) {
    let {
      depth,
      glob,
      limit,
      offset,
      ...requestOptions
    } = options;

    let url = this.url(this.filePath(path));

    for (let [key, value] of Object.entries({ depth, glob, limit, offset })) {
      if (value != null)
        url.searchParams.set(key, String(value));
    }

    return this.request('GET', `${url.pathname}${url.search}`, requestOptions);
  }

  async fetchFiles(paths, options = {}) {
    let {
      maxBytes,
      max_bytes: maxBytesSnake,
      ...requestOptions
    } = options;

    if (!Array.isArray(paths))
      throw new TypeError('fetchFiles() paths must be an array');

    let normalizedPaths = [];
    for (let path of paths) {
      if (!path || typeof path !== 'string')
        throw new TypeError('fetchFiles() paths must contain only non-empty strings');

      normalizedPaths.push(path);
    }

    if (normalizedPaths.length === 0)
      return {};

    let byteLimit = maxBytes ?? maxBytesSnake;
    if (byteLimit != null && (!Number.isInteger(Number(byteLimit)) || Number(byteLimit) < 1))
      throw new TypeError('fetchFiles() maxBytes must be a positive integer');

    let body = { paths: normalizedPaths };
    if (byteLimit != null)
      body.max_bytes = Number(byteLimit);

    return this.request('POST', '/files/fetch', {
      ...requestOptions,
      body,
    });
  }

  async fetchFileRanges(items, options = {}) {
    let {
      maxBytes,
      max_bytes: maxBytesSnake,
      continueOnError,
      continue_on_error: continueOnErrorSnake,
      ...requestOptions
    } = options;

    if (!Array.isArray(items))
      throw new TypeError('fetchFileRanges() items must be an array');

    let normalizedItems = items.map((item) => normalizeFetchRangeItem(item));
    if (normalizedItems.length === 0)
      return { items: [], has_errors: false };

    let byteLimit = maxBytes ?? maxBytesSnake;
    if (byteLimit != null && (!Number.isInteger(Number(byteLimit)) || Number(byteLimit) < 1))
      throw new TypeError('fetchFileRanges() maxBytes must be a positive integer');

    let body = {
      items: normalizedItems,
    };

    if (byteLimit != null)
      body.max_bytes = Number(byteLimit);

    let shouldContinue = continueOnError ?? continueOnErrorSnake;
    if (shouldContinue != null)
      body.continue_on_error = Boolean(shouldContinue);

    return this.request('POST', '/files/fetch', {
      ...requestOptions,
      body,
    });
  }

  async requestMagicLink(email, options = {}) {
    return this.request('POST', '/auth/magic-link', {
      ...options,
      body: { email },
    });
  }

  async verifyMagicLink(code, options = {}) {
    let url = this.url('/auth/magic-link/verify');
    url.searchParams.set('code', code);
    return this.request('GET', `${url.pathname}${url.search}`, options);
  }

  async exchangeAPIKey(apiKey, options = {}) {
    return this.request('POST', '/auth/token', {
      ...options,
      body: { api_key: apiKey },
    });
  }

  async refreshToken(refreshToken, options = {}) {
    return this.request('POST', '/auth/refresh', {
      ...options,
      body: { refresh_token: refreshToken },
    });
  }

  async listOwnAPIKeys(options = {}) {
    return this.request('GET', '/auth/keys', options);
  }

  async getSystemUser(userID, options = {}) {
    if (!userID || typeof userID !== 'string')
      throw new TypeError('getSystemUser() requires userID');

    return this.request('GET', `/system/users/${encodeURIComponent(userID)}`, options);
  }

  async updateSystemUser(userID, body, options = {}) {
    if (!userID || typeof userID !== 'string')
      throw new TypeError('updateSystemUser() requires userID');

    return this.request('PATCH', `/system/users/${encodeURIComponent(userID)}`, {
      ...options,
      body,
    });
  }

  eventsURL(params = {}) {
    let url = this.url('/system/events');

    for (let [key, value] of Object.entries(params)) {
      if (value == null)
        continue;

      if (Array.isArray(value))
        value = value.join(',');

      url.searchParams.set(key, String(value));
    }

    if (this.token)
      url.searchParams.set('token', this.token);

    return url.toString();
  }

  filePath(path) {
    if (!path || typeof path !== 'string')
      throw new TypeError('AeorDB file path must be a non-empty string');

    let cleanPath = path.replace(/^\/+/g, '');
    return `/files/${cleanPath}`;
  }

  url(path) {
    let normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return new URL(`${this.baseURL}${normalizedPath}`);
  }

  async request(method, path, options = {}) {
    let {
      body,
      headers = {},
      timeoutMS = this.timeoutMS,
      contentType = 'application/json',
      expectJSON = true,
    } = options;

    let url = this.url(path);
    let requestHeaders = { ...headers };
    let requestBody;

    if (this.token)
      requestHeaders.Authorization = `Bearer ${this.token}`;

    if (body !== undefined) {
      requestHeaders['Content-Type'] = contentType;
      requestBody = (contentType === 'application/json' || contentType === 'application/merge-patch+json')
        ? JSON.stringify(body)
        : body;
    }

    let response;

    try {
      response = await this.fetch(url, {
        method,
        headers: requestHeaders,
        body: requestBody,
        signal: AbortSignal.timeout(timeoutMS),
      });
    } catch (error) {
      let message = (error.name === 'AbortError' || error.name === 'TimeoutError')
        ? `AeorDB request timed out after ${timeoutMS}ms`
        : `AeorDB request failed: ${error.message}`;

      throw new AeorDBError(message, { url: url.toString(), cause: error });
    }

    let text = await response.text();

    if (!response.ok) {
      let parsed = parseJSONOrText(text);
      let message = parsed?.error?.message || parsed?.message || `AeorDB HTTP ${response.status}`;
      throw new AeorDBError(message, {
        status: response.status,
        body: parsed,
        url: url.toString(),
      });
    }

    if (expectJSON === false)
      return text;

    let parsed = null;

    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new AeorDBError('AeorDB returned a non-JSON response', {
          status: response.status,
          body: text.slice(0, 500),
          url: url.toString(),
          cause: error,
        });
      }
    }

    return parsed;
  }
}

function normalizeFetchRangeItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item))
    throw new TypeError('fetchFileRanges() items must contain objects');

  if (!item.path || typeof item.path !== 'string')
    throw new TypeError('fetchFileRanges() item.path must be a non-empty string');

  let range = normalizeFetchRange(item.range || item);
  let output = {
    path: item.path,
    range,
  };

  if (item.id != null)
    output.id = String(item.id);

  if (item.if_content_hash != null)
    output.if_content_hash = String(item.if_content_hash);
  else if (item.ifContentHash != null)
    output.if_content_hash = String(item.ifContentHash);

  if (item.if_updated_at != null)
    output.if_updated_at = normalizeInteger(item.if_updated_at, 'if_updated_at');
  else if (item.ifUpdatedAt != null)
    output.if_updated_at = normalizeInteger(item.ifUpdatedAt, 'ifUpdatedAt');

  let maxBytes = item.max_bytes ?? item.maxBytes;
  if (maxBytes != null)
    output.max_bytes = normalizePositiveInteger(maxBytes, 'maxBytes');

  return output;
}

function normalizeFetchRange(range) {
  if (!range || typeof range !== 'object' || Array.isArray(range))
    throw new TypeError('fetchFileRanges() item.range must be an object');

  let mode = normalizeRangeMode(range.mode || range.type);
  let output = { mode };

  if (mode === 'json_pointer') {
    let pointer = range.pointer ?? range.json_pointer ?? range.jsonPointer;
    if (typeof pointer !== 'string' || pointer === '')
      throw new TypeError('json_pointer range requires pointer');

    output.pointer = pointer;
    return output;
  }

  if (range.start != null)
    output.start = normalizeNonNegativeInteger(range.start, 'start');

  if (range.end != null)
    output.end = mode === 'lines'
      ? normalizePositiveInteger(range.end, 'end')
      : normalizeNonNegativeInteger(range.end, 'end');

  return output;
}

function normalizeRangeMode(value) {
  let mode = String(value || '').trim();
  if (mode === 'line')
    mode = 'lines';
  if (mode === 'char')
    mode = 'chars';
  if (mode === 'byte')
    mode = 'bytes';
  if (mode === 'jsonPointer')
    mode = 'json_pointer';

  if (![ 'lines', 'chars', 'bytes', 'json_pointer' ].includes(mode))
    throw new TypeError('range.mode must be lines, chars, bytes, or json_pointer');

  return mode;
}

function normalizeInteger(value, fieldName) {
  let number = Number(value);
  if (!Number.isInteger(number))
    throw new TypeError(`${fieldName} must be an integer`);

  return number;
}

function normalizePositiveInteger(value, fieldName) {
  let number = normalizeInteger(value, fieldName);
  if (number < 1)
    throw new TypeError(`${fieldName} must be a positive integer`);

  return number;
}

function normalizeNonNegativeInteger(value, fieldName) {
  let number = normalizeInteger(value, fieldName);
  if (number < 0)
    throw new TypeError(`${fieldName} must be a non-negative integer`);

  return number;
}

function parseJSONOrText(text) {
  if (!text)
    return null;

  try {
    return JSON.parse(text);
  } catch (_error) {
    return text;
  }
}
