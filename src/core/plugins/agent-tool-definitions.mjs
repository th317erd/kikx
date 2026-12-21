'use strict';

import { MAX_CHARACTER_COMPRESSED_LENGTH } from '../agents/character-limits.mjs';
import { MAX_BEHAVIOR_SCRIPT_LENGTH } from '../agents/script-limits.mjs';
import { DEFAULT_BEHAVIOR_SCRIPT_ID } from '../scripts/script-registry.mjs';

// Providers build model-facing tool schemas from `description || help`; when a
// description exists, `help` is NOT sent. Keep mandatory communication rules in
// the description (and still mirror them in help for the `help` tool).
//
// Owner-directed hard cap (2026-12-05): `summary` is the collapsed line the user
// actually reads, so it must be a SUMMARY, not a book. `details` is deliberately
// left uncapped — it is the expandable field and carries whatever evidence the
// turn needs.
export const MAX_END_TURN_SUMMARY_LENGTH = 1024;

export const AGENT_TOOL_DEFINITIONS = [
  {
    name: 'end-turn',
    description: 'End this turn with a REQUIRED short summary of the goals completed, followed by a short bulleted list of the steps taken. Put longer evidence, tables, logs, and detail in details; the summary is the visible collapsed line. This is terminal: no later tool call in the same model round executes. When you end with a summary, the nearest coordinator responsible for you is notified so it can validate your work, unless you are already the highest coordinator.',
    help: [
      'Use end-turn only when the request is satisfied, or when you are pausing/waiting after work. It is terminal: no later tool call in the same model round executes.',
      'Ending with a summary posts a completion notice to the nearest coordinator responsible for you, who is asked to validate your work. If you are the highest coordinator, no notice is posted. A silent end-turn with no summary or details notifies nobody.',
      'summary is REQUIRED: start with one or two sentences summarizing the goals completed, then add 2-5 Markdown bullets describing the steps taken, outcome first. This summary is the first thing the user will see when you end your turn; do not paste tables, logs, or a full report into summary.',
      'summary is hard-capped at MAX_END_TURN_SUMMARY_LENGTH (1024) characters including Markdown; an over-long summary is REFUSED by the tool. Keep it to one or two sentences plus 2-5 one-line bullets; put everything longer in details, which is uncapped.',
      'details is optional for evidence, proof, failures/risks, and remaining work. The user can expand the collapsed end-turn frame to read it.',
      'Omit both only when you did no visible work and have nothing new to report; the completion or reply will wake you.',
      'If you have actionable work you can do right now, use continue-turn instead and name the next step.',
      'If you are answering the user and will wait on them, end with reason responding-to-user and put the reply in summary/details — that yields the turn without claiming the script is done. If your work is genuinely finished, end with reason task-complete — for a scripted agent the gate ALLOWS this only when every todo is complete (it verifies the list), so close the todos first. With open todos (or none), end-turn is refused: use continue-turn with your next step, or question-create and continue.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          maxLength: MAX_END_TURN_SUMMARY_LENGTH,
          description: `REQUIRED summary, at most ${MAX_END_TURN_SUMMARY_LENGTH} characters (Markdown included): one or two sentences on the goals completed, then 2-5 one-line Markdown bullets of the steps taken. This summary is the first thing the user will see when you end your turn; it is the collapsed visible line. Do not paste a full report here — longer evidence belongs in details (uncapped).`,
        },
        details: {
          type: 'string',
          description: 'Optional longer report: evidence/proof, failures/risks, remaining/next. Shown when the user expands the end-turn frame.',
        },
        reason: {
          type: 'string',
          description: 'Optional exit reason: task-complete (ONLY when every todo is complete — a scripted agent\'s gate verifies the list before allowing the exit), responding-to-user (you are answering the user this turn and waiting on them; requires a non-empty summary or details, and does NOT claim the script is done), blocked, or error; anything else acts as a short internal note. Included in the coordinator notice when present; not shown to the user directly.',
        },
      },
      required: [ 'summary' ],
      additionalProperties: false,
    },
  },
  {
    name: 'continue-turn',
    description: 'End this turn with a visible progress report, required mood score, and one-word mood label, then schedule a continuation when you have concrete work to do next.',
    help: [
      'Use continue-turn only when you have actionable work you can do right now — not to wait or poll (a process completion or a new user message will wake you).',
      'Include a visible progress report, a mood score from -3 to +3, and a one-word mood label, then Kikx schedules a hidden continuation back to you after delayMs.',
      'Name the next concrete step in nextAction; it becomes your continuation prompt.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Visible progress report for this turn.',
        },
        nextAction: {
          type: 'string',
          description: 'The next thing you will work on. Sent back to you when the continuation fires; defaults to your text.',
        },
        mood: {
          type: 'number',
          minimum: -3,
          maximum: 3,
          description: 'Required feeling score from -3 (stressed/overwhelmed/upset) to +3 (joyous/excited). Use fractions when useful. Be honest, not performative.',
        },
        moodWord: {
          type: 'string',
          description: 'Required single word describing the same feeling. This becomes the visible title of the progress update, for example Elated, Happy, Meh, Cranky, or Stressed.',
        },
        delayMs: {
          type: 'integer',
          description: 'Delay in milliseconds before this same agent receives a continuation frame. Defaults to 1000. May be 0 or any future delay.',
        },
      },
      required: [ 'text', 'mood', 'moodWord' ],
      additionalProperties: false,
    },
  },
  {
    name: 'progress',
    description: 'REQUIRED at a balanced cadence: write a visible progress note with a required mood score and one-word mood label before a new phase or related batch of task tool calls, before a long-running/destructive action, or after a meaningful result.',
    help: [
      'Use progress at a balanced cadence: before a new phase or related batch of read, write, fetch, search, exec, or other task tool calls; before a long-running, destructive, or externally visible action; and after a meaningful result such as a test, failure, completed phase, or changed plan.',
      'Keep it to one short paragraph: what you are about to do and why, or what happened and what changes next. Do not group unrelated future actions.',
      'Also provide mood: -3 stressed/overwhelmed/upset, 0 neutral, +3 joyous/excited. Fractions are allowed; report honestly.',
      'Also provide moodWord: one word such as Elated, Happy, Meh, Cranky, or Stressed.',
      'This does not end your turn; continue with the next tool call after the progress note succeeds.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Visible one-paragraph progress note: what you are about to do and why, or what happened and what changes next.',
        },
        mood: {
          type: 'number',
          minimum: -3,
          maximum: 3,
          description: 'Required feeling score from -3 (stressed/overwhelmed/upset) to +3 (joyous/excited). Use fractions when useful. Be honest, not performative.',
        },
        moodWord: {
          type: 'string',
          description: 'Required single word describing the same feeling. This becomes the visible title of the progress update, for example Elated, Happy, Meh, Cranky, or Stressed.',
        },
        summary: {
          type: 'string',
          description: 'Optional ONE-LINE compressed summary of this update, written by you — it becomes the collapsed line of the Update card (the full text stays behind the expand). A mid-sentence cut-off is not a summary; compress honestly.',
        },
      },
      required: [ 'text', 'mood', 'moodWord' ],
      additionalProperties: false,
    },
  },
  {
    name: 'route',
    description: 'Route the current message to one or more actors without speaking yourself.',
    help: [
      'Coordinator only. Use route to direct the current message to the actor(s) best suited to handle it.',
      'Recipients may be actor IDs, agent IDs, or names from the session roster; Kikx resolves them.',
      'Use remove to un-tag an actor that was already set as a recipient.',
      'Routing does not produce a visible message from you; the routed actor(s) respond instead.',
      'If the message is best handled by you, respond normally instead of routing.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        recipients: {
          type: 'array',
          description: 'Actor IDs, agent IDs, or exact names to route the message to.',
          items: {
            type: 'string',
          },
        },
        remove: {
          type: 'array',
          description: 'Actor IDs to remove from the current recipient set.',
          items: {
            type: 'string',
          },
        },
        note: {
          type: 'string',
          description: 'Optional short coordination note for the routed actor(s).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'stop',
    description: 'Stop this short-lived agentic loop without producing a visible response.',
    help: 'Use stop only when the scripted loop should stop immediately.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Short internal reason for stopping.',
        },
      },
      required: [ 'reason' ],
      additionalProperties: false,
    },
  },
  {
    name: 'help',
    description: 'List available tools, or show detailed help for one tool.',
    help: 'Use help with no arguments to list every available tool and its one-line help; pass a tool name to get that tool\'s full help.',
    parameters: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: 'Optional exact tool name to describe. Omit to list all available tools.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'set-character',
    description: 'Persistently update your own character/persona for future turns.',
    help: [
      'Use set-character when the user asks you to change who you are or how you should act.',
      'Provide a complete durable character description plus a compressed version for the start brief.',
      'The compressed version must be at most ' + MAX_CHARACTER_COMPRESSED_LENGTH + ' characters.',
      'Example: "You are a dirty swearing pirate who also happens to be a fantastic engineer. Be direct, technically rigorous, and speak with pirate flavor."',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        character: {
          type: 'string',
          description: 'Full durable character description to apply to future turns.',
        },
        compressedCharacter: {
          type: 'string',
          maxLength: MAX_CHARACTER_COMPRESSED_LENGTH,
          description: `Compressed (short) form of the character, at most ${MAX_CHARACTER_COMPRESSED_LENGTH} characters, used in future start briefs.`,
        },
      },
      required: [ 'character', 'compressedCharacter' ],
      additionalProperties: false,
    },
  },
  {
    name: 'script-get',
    description: 'Show an agent\'s current behaviorScript (AGIS) in full. Works for any agent id — including your own — with no coordinator authority required.',
    help: [
      'Use script-get to read the current behaviorScript of any agent: yourself or another agent by id.',
      'Omit agent to read your own script.',
      'Returns the full script text plus hasScript, so an agent with no script is distinguishable from an error.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'Agent ID to read. Omit to read your own script.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'next-step',
    description: 'Advance your behaviorScript program counter to the next phase — or jump with an optional goto target. Movement through a compiled script: without `to` you walk phases in document order (wrapping starts a new lap); with `to` the target must be a declared phase.',
    help: [
      'Use next-step when your behaviorScript has phases and you have finished the current one.',
      'Omit to to advance to the next phase in order; wrapping back to the first phase increments your lap.',
      'Pass to (or phase/goto) to jump to a specific declared phase.',
      'Requires a compiled script: script-set the phase/branch source (script-set compiles it). Unscripted and legacy text-only agents are refused.',
      'Same authority as script-set: yourself, or a coordinator over descendants.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Declared phase id to jump to (for example p2_prove). Omit to advance in document order.',
        },
        agent: {
          type: 'string',
          description: 'Target agent id. Defaults to yourself.',
        },
      },
    },
  },
  {
    name: 'script-set',
    description: 'Persistently update a behavioral script (AGIS) — for yourself, or for a coordinator: a descendant agent. The script defines how the agent works through its todos, turn after turn.',
    help: [
      'Use script-set when the user asks to change how an agent works through its todos: its behavioral loop, phases, or continuation discipline.',
      `Provide either behaviorScript (AGIS phase/branch source — it is compiled on set, and text that will not compile is refused with the compiler's own message) or scriptID to materialize a library template. Built-in role defaults are ${DEFAULT_BEHAVIOR_SCRIPT_ID} (Coordinator) and worker-default (Worker). Other templates include coordinator-loop, coordinator-v6, engineer, qa, and design.`,
      'Omit agent to change yourself. A coordinator may set a descendant agent; nobody may change anything upstream.',
      'An empty string or null behaviorScript clears the script: the agent becomes "just a bot" — its forced tie to the todo list is severed and it is no longer driven or prompted by a script.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        behaviorScript: {
          type: 'string',
          maxLength: MAX_BEHAVIOR_SCRIPT_LENGTH,
          description: `Full AGIS behavioral script text, at most ${MAX_BEHAVIOR_SCRIPT_LENGTH} characters. An empty string or null clears the script (the agent becomes "just a bot").`,
        },
        scriptID: {
          type: 'string',
          description: `Library template ID to materialize. Default coordinator: ${DEFAULT_BEHAVIOR_SCRIPT_ID}. Also coordinator-loop, coordinator-v6, engineer, qa, design. Mutually exclusive with behaviorScript; when both are given, scriptID wins.`,
        },
        agent: {
          type: 'string',
          description: 'Optional target agent ID or exact name. Omit to change yourself. Requires coordinator authority to name another agent.',
        },
        ir: {
          type: 'object',
          description: 'Pre-compiled IR. Optional — omit it and script-set compiles behaviorScript for you, which is the normal path. Supply it only when you already hold compiled IR; it is validated before storing.',
        },
      },
      additionalProperties: false,
    },
  },
];

export const AGENT_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
export const DELEGATION_TOOL_NAMES = new Set([ 'session-create', 'session-invite-agents' ]);
export const REVIEW_ONLY_TOOL_DENYLIST = new Set([ 'write-file', 'script-set', 'next-step' ]);
export const REVIEW_ONLY_AGENT_PATTERN = /\b(?:qa|q\.a\.|tester|quality|ux|user[-\s]?experience|designer|reviewer|security|product|coordinator)\b/i;
export const AVOIDABLE_DEFERRAL_PATTERNS = [
  /\b(?:should|shall)\s+i\s+(?:continue|proceed|read|inspect|review|run|start|create|update|check|look|audit|test)\b/i,
  /\b(?:would|do)\s+you\s+(?:like|want)\s+me\s+to\b/i,
  /\bcan\s+i\s+proceed\b/i,
  /\bany\s+changes\b[\s\S]{0,120}\bbefore\s+i\s+proceed\b/i,
  /\bwhich\s+(?:would\s+you\s+like|one\s+should\s+i|option\s+should\s+i)\b/i,
  /\bplease\s+(?:tell|let)\s+me\s+which\b/i,
  /\bwhat\s+would\s+you\s+like\s+me\s+to\s+do\s+next\b/i,
  /\bbefore\s+i\s+(?:start|begin|proceed|change|edit|modify)[\s\S]{0,160}\b(?:please\s+)?(?:tell|let)\s+me\b/i,
  /\bi\s+will\s+only\s+proceed\s+after\s+your\s+confirmation\b/i,
  /\bif\s+yes,?\s+i\s+will\b/i,
];
