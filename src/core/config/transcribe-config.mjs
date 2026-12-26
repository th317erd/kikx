'use strict';

// Transcription configuration helpers. This module lives under src/core/config/
// because it is the only place raw process.env reads are permitted; the
// transcribe modules import these helpers instead of reading the environment
// themselves (spec/core/config/no-process-env-spec.mjs).

import path from 'node:path';

export function processEnvironment() {
  return process.env;
}

export function defaultWhisperModelDirectory(env = process.env) {
  let base = env?.KIKX_TRANSCRIBE_MODEL_DIR;
  if (base) return base;
  let home = env?.HOME || env?.USERPROFILE || '.';
  return path.join(home, '.cache', 'kikx', 'whisper');
}

export function resolveWhisperBinary(env = process.env) {
  return env?.KIKX_WHISPER_BIN || 'whisper-cli';
}
