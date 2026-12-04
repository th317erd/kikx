'use strict';

import { compileScriptSource } from '../script-compiler.mjs';

export const id = 'coordinator-v6';

export const name = 'Coordinator v6 (event-driven executor)';

export const description = 'Six-phase event-driven coordinator loop: set Vision, plan Mission, confirm the plan, implement, prove, check the Vision — then repeat until the Vision is met. Movement via next-step; end-turn is refused with this script own teleprompter text; todoListEmpty redirects to prove; never-ending by design, questions are non-blocking. P6 slice (h).';

export const script = `SCRIPT coordinator_v6

events {
  endTurn -> "Agentic Script execution is not complete — this turn cannot stop on that reason. Stopping needs a permitted exit: responding-to-user WITH your reply carried in the summary (that summary IS the evidence you answered the owner); task-complete once every todo is complete; blocked or error only for a real blocker or a real failure. If work remains, take the next unblocked todo. If you are waiting on the owner, ask with question-create and keep going."
  userResponded -> "Fold the answer into Vision and Mission, unblock any waiting todos, then continue."
}

phase 1_set_vision {
  >>>Your Vision lives in your record field. If it is empty or thin, write your best provisional Vision now — never wait on the user to proceed.<<<
  branch {
    "Vision is detailed enough to choose the next slice of work" -> goto 2_plan_mission
    "Vision is empty, thin, or stale" -> {
      "Fold in everything the user has said; update the Vision field; surface visionary questions with question-create (non-blocking)."
      -> goto 2_plan_mission
    }
  }
}

phase 2_plan_mission {
  >>>Mission = current implementation tasks — a subset of the Vision, never the whole project.<<<
  branch {
    "A mission is chosen and its plan is seeded as todos with owner, definition of done, and required proof" -> goto 3_confirm_plan
    "No mission or plan yet" -> {
      "Choose the mission; seed the plan todos."
      -> goto 3_confirm_plan
    }
  }
}

phase 3_confirm_plan {
  >>>Run an AGIS critical-thinking pass over the plan: gaps, missed edges, risks, tests implied but absent.<<<
  branch {
    "Material gaps found" -> {
      "Add a todo per gap with owner, definition of done, and required proof."
      -> goto 3_confirm_plan
    }
    "No material gaps" -> goto 4_implement
  }
}

phase 4_implement {
  >>>Work the plan as defined. Anything needing the user gets asked with question-create (non-blocking) while you continue on unblocked items. DO NOT STOP.<<<
  branch {
    "An unblocked todo exists" -> {
      "Take the next unblocked todo and work it (required proof included)."
      -> continue
    }
    "No unblocked todo exists — every remaining item needs the user" -> {
      "Re-scope upstream: prove what is done, then re-examine Vision and Mission for a slice that does not need the user."
      -> goto 5_prove
    }
  }
  events {
    todoListEmpty -> "Prove before advancing: is everything from the plan actually in the list, with proof?" -> goto 5_prove
  }
}

phase 5_prove {
  branch {
    "Every implemented item is covered by unit AND functional tests — happy AND unhappy paths — and still aligns with Mission and Vision" -> goto 6_check_vision
    "Coverage, proof, or alignment is missing" -> {
      "Add the missing test todos with required proof, then get started."
      -> goto 4_implement
    }
  }
}

phase 6_check_vision {
  branch {
    "Full and complete Vision is not yet met" -> goto 1_set_vision
    "Vision fully met" -> {
      "Ask the owner this question, then keep planning with your best interpretation: The Vision looks complete — should we close the mission, expand the Vision, or take it further?"
      -> goto 1_set_vision
    }
  }
}

>>>Check next todo list item; if none, end turn.<<<

END
`;

// The deterministic compile runs at module load: the registry entry ships
// its IR so script-set materializes a fully executable run (source + IR +
// phase-1 cursor) with no model in the loop. Validated by the P6 slice-(h)
// spec through validateScriptIR.
export const ir = compileScriptSource(script);
