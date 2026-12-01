'use strict';

// One place that decides whether a script set is executable.
//
// Both doors into an agent record — the script-set tool and
// PATCH /api/v1/agents/:id — must reach the same verdict, or the weaker door
// becomes the way in. Defect 1 (tool) and defect 2 (route) were exactly that:
// each accepted source it could not compile and reported success.
//
// Contract:
//   - a cleared script ('') legitimately has no IR;
//   - an explicitly supplied IR wins (the manager validates it);
//   - a template's shipped IR wins over compilation;
//   - otherwise the source IS the authority, so compile it, validate it, and
//     refuse with the compiler's own message when it will not run.

import { compileScriptSource } from './script-compiler.mjs';
import { validateScriptIR } from './script-ir.mjs';

function describe(error) {
  if (error && typeof error.message === 'string' && error.message !== '')
    return error.message;
  return String(error);
}

export function resolveScriptIRForSet({ source, ir, templateIR } = {}) {
  let text = typeof source === 'string' ? source : '';

  if (text.trim() === '')
    return { ir: null, irCompiled: false };

  if (ir !== undefined && ir !== null)
    return { ir, irCompiled: false };

  if (templateIR !== undefined && templateIR !== null)
    return { ir: templateIR, irCompiled: false };

  let compiled;
  try {
    compiled = compileScriptSource(text);
  } catch (error) {
    throw new TypeError(
      `behaviorScript could not be compiled: ${describe(error)} Authored scripts must be `
      + 'AGIS phase/branch source starting with "SCRIPT <name>" and declaring at least one '
      + 'phase; use a library template ID instead when you do not want to author one.',
    );
  }

  let validation = validateScriptIR(compiled);
  if (!validation.ok)
    throw new TypeError(`compiled script IR is invalid: ${validation.errors.join('; ')}`);

  return { ir: compiled, irCompiled: true };
}
