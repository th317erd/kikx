'use strict';

import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TEMP_ROOT = path.join(os.tmpdir(), 'kikx-processes');
export const PROCESS_AUTHOR_ID = 'internal:process-manager';
export const DEFAULT_PROCESS_READ_BYTES = 128 * 1024;
export const DEFAULT_GREP_MATCH_LIMIT = 50;
export const DEFAULT_EXEC_GRACE_MS = 2500;
export const DEFAULT_EXIT_STDIO_GRACE_MS = 250;

// Capture files under DEFAULT_TEMP_ROOT are written by createWriteStream and are
// never capped, so a noisy command can leave a multi-gigabyte stdout.txt on disk.
// Every reader must therefore stay bounded: this is the largest capture a reader
// is willing to hold in memory at once, and the largest inline echo the completion
// path puts in a tool result. Full output stays reachable through exec-read ranges
// and exec-grep, which stream from the file, so the cap costs no data.
export const DEFAULT_MAX_CAPTURE_BYTES = 1 * 1024 * 1024;
