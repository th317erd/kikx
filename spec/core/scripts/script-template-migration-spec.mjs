'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';
import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';
import { listBehaviorScripts, getBehaviorScript } from '../../../src/core/scripts/script-registry.mjs';
import { nextStallGuardState, STALL_LAP_LIMIT } from '../../../src/core/scripts/stall-guard.mjs';

// P6 template migration gate. Before this, four of the five registry templates
// (coordinator-loop, engineer, qa, design) were authored in the pre-P6
// `loop until ... { branch ... }` grammar, which compileScriptSource cannot
// parse: all four failed at their first body line. listBehaviorScripts
// advertised five scripts, but script-set on four of them stored a source with
// no IR and no program counter — the feature went inert behind a success
// response, and next-step threw. These tests make "advertised but unusable"
// impossible to reintroduce silently.

const MIGRATED = {
  'coordinator-loop': [ '1_assign', '2_monitor', '3_validate', '4_synthesize', '5_advance' ],
  'engineer': [ '1_understand', '2_implement', '3_verify', '4_report' ],
  'qa': [ '1_design', '2_execute', '3_record', '4_verdict' ],
  'design': [ '1_research', '2_diverge', '3_converge', '4_spec' ],
};

test('every advertised template compiles from its own source text', () => {
  let scripts = listBehaviorScripts();
  assert.equal(scripts.length, 7, 'registry advertises every template it ships (five migrated + the designated default + worker-default)');
  for (let entry of scripts) {
    let full = getBehaviorScript(entry.id);
    assert.doesNotThrow(
      () => compileScriptSource(full.script),
      `${entry.id} is advertised by listBehaviorScripts but its source does not compile`,
    );
  }
});

test('every advertised template ships a precompiled IR that validates', () => {
  for (let entry of listBehaviorScripts()) {
    let full = getBehaviorScript(entry.id);
    assert.ok(full.ir, `${entry.id} must ship an IR so script-set materializes an executable run`);
    let result = validateScriptIR(full.ir);
    assert.ok(result.ok, `${entry.id} IR failed validation: ${result.errors.join('; ')}`);
  }
});

test('the migrated templates declare the phases they are documented to run', () => {
  for (let [ id, phases ] of Object.entries(MIGRATED)) {
    let full = getBehaviorScript(id);
    assert.deepEqual(full.ir.phases.map((phase) => phase.id), phases, `${id} phase list changed`);
  }
});

test('migrated templates preserve their guidance as prose, phase by phase', () => {
  // Prose is the only script content the start brief renders as the active
  // phase's guidance (agent-brief-template.mjs). A migration that moved the
  // guidance into branch-arm directives would compile but show the model
  // nothing, so every phase of a MIGRATED template must carry prose.
  // coordinator-v6 is excluded: its later phases are deliberately control-flow
  // only and it is not part of this migration.
  for (let id of Object.keys(MIGRATED)) {
    let full = getBehaviorScript(id);
    for (let phase of full.ir.phases) {
      assert.ok(
        Array.isArray(phase.prose) && phase.prose.length > 0,
        `${id} phase ${phase.id} lost its guidance prose in migration`,
      );
      for (let prose of phase.prose)
        assert.notEqual(prose.trim(), '', `${id} phase ${phase.id} has empty prose`);
    }
  }
});

test('migrated templates keep every standing paragraph in the source text', () => {
  // The start brief renders the RAW SCRIPT SOURCE verbatim, plus the active
  // phase's prose as guidance — so every standing paragraph must survive in
  // the source. Two of them are deliberately top-level (`read your todo focus`
  // and the fixed terminator) and the parser does not carry top-level prose
  // into the IR, so asserting only against IR prose would be wrong.
  const REQUIRED = [
    /read your todo focus/i,
    /Sync todos now/i,
    /Questions never stall the loop/i,
    /continue-turn/i,
    /Exits — end-turn/i,
    /Check next todo list item/i,
  ];
  for (let id of Object.keys(MIGRATED)) {
    let full = getBehaviorScript(id);
    for (let pattern of REQUIRED)
      assert.match(full.script, pattern, `${id} lost a standing paragraph from its source: ${pattern}`);
  }
});

test('the phase-scoped standing paragraphs render as active-phase guidance', () => {
  // These four used to sit at the bottom of the pre-P6 loop body. They now
  // live inside the final phase of each template, which is what makes them
  // appear as guidance for the phase that carries the exits contract.
  const REQUIRED_IN_PROSE = [
    /Sync todos now/i,
    /Questions never stall the loop/i,
    /continue-turn/i,
    /Exits — end-turn/i,
  ];
  for (let id of Object.keys(MIGRATED)) {
    let full = getBehaviorScript(id);
    let prose = full.ir.phases.flatMap((phase) => phase.prose || []).join('\n');
    for (let pattern of REQUIRED_IN_PROSE)
      assert.match(prose, pattern, `${id} no longer renders this paragraph as phase guidance: ${pattern}`);
  }
});

test('migrated templates carry no loop grammar the compiler cannot parse', () => {
  for (let id of Object.keys(MIGRATED)) {
    let full = getBehaviorScript(id);
    assert.doesNotMatch(
      full.script,
      /^\s*loop\b/m,
      `${id} still uses the pre-P6 "loop until" grammar`,
    );
  }
});

test('every template still declares its terminal END trailer', () => {
  for (let entry of listBehaviorScripts()) {
    let full = getBehaviorScript(entry.id);
    assert.match(full.script, /^END\s*$/m, `${entry.id} lost its END trailer`);
  }
});

test('every template is steppable: shipped IR matches what its source compiles to', () => {
  // next-step without a target advances in document order from the PC, so a
  // template whose source and IR disagree would step somewhere unexpected.
  for (let entry of listBehaviorScripts()) {
    let full = getBehaviorScript(entry.id);
    let recompiled = compileScriptSource(full.script);
    assert.deepEqual(
      recompiled.phases.map((phase) => phase.id),
      full.ir.phases.map((phase) => phase.id),
      `${entry.id} shipped IR does not match what its source compiles to`,
    );
  }
});

test('stall guard contract: streak accumulates on zero acceptances, resets on any', () => {
  // The guard takes acceptances for THIS advance. (The caller in
  // script-step-tool.mjs currently feeds a cumulative completed-todo count
  // instead of a per-advance delta, which keeps the streak permanently at 0
  // after the first completion — tracked separately; these cases pin the
  // guard's own contract only.)
  let state = null;
  for (let lap = 1; lap < STALL_LAP_LIMIT; lap++)
    state = nextStallGuardState(state, { lap, acceptCount: 0 });
  assert.equal(state.zeroAcceptStreak, STALL_LAP_LIMIT - 1);
  assert.equal(state.stalled, false, `should not be stalled below the limit of ${STALL_LAP_LIMIT}`);

  state = nextStallGuardState(state, { lap: STALL_LAP_LIMIT, acceptCount: 0 });
  assert.equal(state.zeroAcceptStreak, STALL_LAP_LIMIT);
  assert.equal(state.stalled, true, `should stall at ${STALL_LAP_LIMIT} consecutive zero-acceptance advances`);

  let after = nextStallGuardState(state, { lap: STALL_LAP_LIMIT + 1, acceptCount: 1 });
  assert.equal(after.zeroAcceptStreak, 0, 'a single acceptance resets the streak');
  assert.equal(after.stalled, false);
});
