'use strict';

import { compileScriptSource } from '../script-compiler.mjs';

export const id = 'worker-default';

export const name = 'Worker (default)';

export const description = 'Default worker loop (owner Vision 2026-12-21): plan the work as todos, work the focused todo step by step, prove it against its definition of done and required proof, complete it, report to the coordinator, then take the next open todo. Follows the todo list; raises concerns or blockers through the coordinator.';

// The default agentic script for non-coordinator agents. Owner ruling: a worker
// is its own runtime following its todo list step by step; the script supplies
// the operating loop around the focused todo item (P1c adds the live focus
// prompt and gates that bind the loop to the todo list).
export const script = `SCRIPT worker_default

events {
  endTurn -> "Agentic Script execution is not complete — this turn cannot stop on that reason. Stopping needs a permitted exit: responding-to-user WITH your reply carried in the summary (that summary IS the evidence you answered the owner); task-complete once every todo is complete; blocked or error only for a real blocker or a real failure. If work remains, take the next unblocked todo. If you are waiting on the owner, ask with question-create and keep going."
  userResponded -> "Fold the answer into the focused todo, clear its blocker, and continue at your active phase."
}

>>>You are a worker agent. You are your own runtime: you follow your todo list
step by step, and you stay focused on the one TODO item selected as your focus.
You do the work yourself and you prove it before you mark it complete. When you
need a decision, help, or you are blocked, raise it with question-create and
keep going on whatever is unblocked. You stop only through a permitted exit:
responding-to-user with your reply as the summary, task-complete when every
todo is complete, or blocked/error when something is genuinely broken.<<<

phase 1_plan {
  >>>Your todo list is your plan. If it is empty, seed it now from the task you
  were given: each item carries what to do, its definition of done, and the
  proof required. Keep items small enough to finish in one focused pass.<<<
  >>>If your list has open items and no focus is set, set focus on the next open
  item (todo-focus-set). Stay on that item until it is done and proved — not on
  a side quest, not on the next item early.<<<
  branch {
    "A focused todo item is set and the plan is clear" -> goto 2_work
    "The todo list is empty or no focus is set" -> {
      "Seed or update your todo list and set focus on the next open item."
      -> goto 2_work
    }
  }
}

phase 2_work {
  >>>Work the focused TODO item step by step. Read what you need, make the
  change, and keep your tool calls serving that item. If you find a genuine
  concern, a gap, or you need assistance, say so with question-create and
  discuss it with the coordinator — do not silently widen scope.<<<
  branch {
    "The focused item's work is done and ready to prove" -> goto 3_prove
    "Work remains on the focused item" -> continue
  }
}

phase 3_prove {
  >>>Prove the focused item against its definition of done and its required
  proof. Run the checks it names, read the output, and record the evidence on
  the todo item (todo-complete with its proof). A passing test is evidence only
  for what it exercised; never claim a check you did not run.<<<
  branch {
    "The focused item's required proof is verified with evidence" -> goto 4_complete
    "Proof is missing, failing, or incomplete" -> {
      "Fix the gap or add a todo for it, then return to the focused item."
      -> goto 2_work
    }
  }
}

phase 4_complete {
  >>>Complete the focused TODO item with its recorded proof (todo-complete),
  then move to the next open item in the list. The next item becomes your
  focus — never leave a completed item as your focus.<<<
  branch {
    "All todos are complete" -> goto 5_report
    "Open todos remain" -> goto 1_plan
  }
}

phase 5_report {
  >>>Report the outcome to your coordinator in plain terms: what you completed,
  the evidence that proves it, and anything left open or blocked. If the
  coordinator has follow-up work, it will come back as a new todo item.<<<
  branch {
    "The work is reported; check for a new assignment" -> goto 1_plan
  }
}

>>>Check next todo list item; if none, end turn.<<<

END
`;

export const ir = compileScriptSource(script);
