'use strict';

// =============================================================================
// Running whisper.cpp
// =============================================================================
// Inference is a subprocess, not a Node binding, for the same reason the models are not vendored:
// whisper.cpp already exists, it is fast, and a native addon would tie Kikx's install to a compiler
// on every platform. The cost is that the binary is a deployment concern — so the path is
// configurable and its ABSENCE is a first-class state, not an exception.
//
// Two shapes of whisper.cpp CLI exist in the wild: `main` (older) and `whisper-cli` (current). Both
// take `-m <model> -f <file>` and can emit JSON with `-oj`; the runner therefore does not care which
// one it is given, only that it accepts those flags.

import { execFile } from 'node:child_process';
import { resolveWhisperBinary } from '../config/transcribe-config.mjs';

export const DEFAULT_TIMEOUT_MS = 180_000;

// Resolved once per call so an operator can point KIKX at a new build without a restart.
export function whisperBinary(env = undefined) {
  return resolveWhisperBinary(env);
}

export function buildArgs({ model, file, language = null, json = true }) {
  let args = [ '-m', model, '-f', file ];
  if (language) args.push('-l', language);
  // No timestamps: a transcript for an agent is text, and the segments add tokens for nothing.
  args.push('-nt');
  if (json) args.push('-oj', '-of', file + '.out');
  return args;
}

// Returns { ok, text, reason, raw }. `ok:false` never throws: a failed transcription must not take
// down whatever asked for it.
export function transcribeFile({ binary = whisperBinary(), model, file, language = null, timeoutMs = DEFAULT_TIMEOUT_MS, json = false } = {}) {
  return new Promise((resolve) => {
    if (!model) return resolve({ ok: false, reason: 'no model given' });
    if (!file) return resolve({ ok: false, reason: 'no audio file given' });
    let args = buildArgs({ model, file, language, json });
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      let out = String(stdout || '').trim();
      if (!error && out) return resolve({ ok: true, text: cleanTranscript(out), raw: stdout });
      if (!error) return resolve({ ok: false, reason: 'whisper produced no output' });
      if (error.killed) return resolve({ ok: false, reason: `whisper timed out after ${Math.round(timeoutMs / 1000)}s` });
      if (error.code === 'ENOENT') return resolve({ ok: false, reason: `whisper binary not found: ${binary}` });
      // stderr tail only: whisper is chatty and the first line is usually a banner.
      let tail = String(stderr || '').trim().split('\n').slice(-1)[0] || `exit ${error.code}`;
      return resolve({ ok: false, reason: tail.slice(0, 300) });
    });
  });
}

// whisper.cpp prints one segment per line as `[00:00:00.000 --> 00:00:02.000]   words` unless -nt is
// passed. Both shapes are normalised here so a caller never has to know which it got.
export function cleanTranscript(text) {
  return String(text)
    .split('\n')
    .map((line) => line.replace(/^\s*\[[0-9:.\s>-]+\]\s*/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
