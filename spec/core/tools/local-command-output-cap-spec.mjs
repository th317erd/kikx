import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LocalCommandExecutionService } from '../../../src/core/tools/local-command-execution-service.mjs';

// Why this spec exists
// --------------------
// `exec` used to keep every chunk a child ever emitted and concatenate the lot
// at the end, so a command that streamed unbounded output grew the server
// process without limit. `/tmp` on this host is tmpfs, which means the sibling
// async path (pipe to `stdout.txt`) also spends RAM per byte. Both are now
// bounded, and the retained text says exactly how much it dropped instead of
// silently lying about the output.
//
// These tests drive a REAL child process producing REAL megabytes. An assertion
// on an injected fake stream would not tell us that the cap survives the actual
// spawn/pipe path.

const BIG_BYTES = 5 * 1024 * 1024;
// One character of output, BIG_BYTES times, with no newlines: the child must not
// be able to make the cap look effective by emitting nothing.
const EMIT_BIG = `node -e "process.stdout.write('x'.repeat(${BIG_BYTES}))"`;

function service(options = {}) {
  return new LocalCommandExecutionService({ cwd: process.cwd(), ...options });
}

test('bounded output: a 5 MB stdout is retained under the cap and reports what it dropped', async () => {
  let cap = 64 * 1024;
  let result = await service({ maxOutputBytes: cap }).exec({ command: EMIT_BIG });

  assert.equal(result.exitCode, 0);

  // The child really produced 5 MB — otherwise every assertion below is vacuous.
  assert.equal(result.stdoutBytes, BIG_BYTES, 'the child must have emitted the full 5 MB');
  assert.ok(result.stdoutDroppedBytes > 0, 'bytes above the cap must be reported as dropped');
  assert.equal(
    result.stdoutBytes,
    Buffer.byteLength(result.stdout, 'utf8') + result.stdoutDroppedBytes,
    'produced = retained + dropped',
  );
  assert.ok(
    Buffer.byteLength(result.stdout, 'utf8') <= cap,
    `retained stdout must not exceed the ${cap} byte cap, got ${Buffer.byteLength(result.stdout, 'utf8')}`,
  );
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.maxOutputBytes, cap);

  // The retained text is a real prefix, not a replacement-character soup.
  assert.ok(result.stdout.startsWith('x'), 'retained text must be the start of the stream');
  assert.ok(!result.stdout.includes('\uFFFD'), 'truncation must not leave a broken codepoint');
});

test('bounded output: the cap applies per stream, so stderr has its own budget', async () => {
  let cap = 4096;
  let command = `node -e "process.stdout.write('a'.repeat(10000)); process.stderr.write('b'.repeat(10000))"`;
  let result = await service({ maxOutputBytes: cap }).exec({ command });

  assert.equal(result.stdoutBytes, 10000);
  assert.equal(result.stderrBytes, 10000);
  assert.ok(result.stdoutDroppedBytes > 0, 'stdout must be capped');
  assert.ok(result.stderrDroppedBytes > 0, 'stderr must be capped independently');
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= cap);
  assert.ok(Buffer.byteLength(result.stderr, 'utf8') <= cap);
});

test('bounded output: an explicit sink still receives every byte the cap discarded', async () => {
  // This is the "stream to the destination" half: capping the retained buffer
  // must not cap delivery. The sink is what a caller writes to a file, so it
  // must be reachable through the real entry point (`exec`), not only through a
  // handle nobody drives.
  let cap = 4096;
  let sinkChunks = 0;
  let sinkBytes = 0;
  let result = await service({ maxOutputBytes: cap }).exec(
    { command: EMIT_BIG },
    { onStdout: (chunk) => { sinkChunks += 1; sinkBytes += chunk.length; } },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdoutBytes, BIG_BYTES, 'the child must have emitted the full 5 MB');
  assert.ok(sinkChunks > 0, 'the sink must actually be invoked');
  assert.equal(sinkBytes, BIG_BYTES, 'the sink must see every emitted byte');
  assert.ok(
    Buffer.byteLength(result.stdout, 'utf8') <= cap,
    'the retained buffer must still be capped while the sink got everything',
  );
  assert.ok(cap < BIG_BYTES, 'the cap must be far below the stream, or this proves nothing');
});

test('bounded output: maxOutputBytes=Infinity restores the unbounded behaviour on request', async () => {
  // The old behaviour is still reachable, deliberately, rather than removed:
  // a caller who needs the full text in memory can ask for it.
  let result = await service({ maxOutputBytes: Infinity }).exec({ command: EMIT_BIG });

  assert.equal(result.stdoutBytes, BIG_BYTES);
  assert.equal(result.stdoutDroppedBytes, 0);
  assert.equal(result.stdoutTruncated, false);
  assert.equal(Buffer.byteLength(result.stdout, 'utf8'), BIG_BYTES);
});

test('bounded output: the default cap is finite, so a caller who says nothing is protected', async () => {
  let svc = service();
  assert.ok(
    Number.isFinite(svc.maxOutputBytes),
    'an unconfigured service must still bound output, otherwise the hazard is only opt-in',
  );
  assert.ok(svc.maxOutputBytes >= 1024 * 1024, 'the default must be generous enough for ordinary build logs');
});

test('bounded output: an invalid cap is rejected rather than silently ignored', async () => {
  assert.throws(() => service({ maxOutputBytes: 0 }), /maxOutputBytes/);
  assert.throws(() => service({ maxOutputBytes: -1 }), /maxOutputBytes/);
  assert.throws(() => service({ maxOutputBytes: 'lots' }), /maxOutputBytes/);
});
