---
title: Validation decision — write-up wave (six docs/reports files) + attribution artifact VERDICT.md
status: current
doc_type: validation-decision
date: 2026-12-31
author: Marie (0cab9505), coordinator-validated leg
---
# Validation decision — write-ups + attribution artifact (Kestrel GO, 2026-12-31T23:18Z)

READ-ONLY validation. Zero repo file edits by this work; all drafts live under /tmp/marie-defects/.

## Environment stamp

- `date -Is` = 2026-12-31T16:20:41-07:00 (23:20:41Z), cwd /home/wyatt/Projects/kikx-workspace/kikx
- HEAD = `d838d3dc0281adbcc2e1923d55c892c720e7704a` == ls-remote `origin refs/heads/main` (both full 40-hex, probe `proc-42b265c93deef950`)
- Porcelain BEFORE (23:20:43Z): ` M spec/ui/spike/canvas-cards/spike-results.json` + `?? MEMORY-2026-12-28.md` (2 known foreign entries; neither mine, neither touched); STAGED = 0

## Scope note — attribution measured, not assumed

The GO called these "Pulse's write-ups". Enumerating `git ls-files docs/reports/` (51 files) and mapping the recent landing commits (`git show --name-only` on `a0371c8f`, `2053d89e`, `2e5673d5`, `8b91978d`, `973e1c3d`, probe `proc-e36dc685e9ae133d`), **no file in the wave names Pulse as author**:

| File (md5-8) | Author per first-party header/provenance | Landed in |
|---|---|---|
| `2026-12-31-agent-wake-turn-conversion-failure.md` (7b761ba4) | Kestrel (self-declared in header: "written 2026-12-31 by Kestrel … on Wyatt's instruction") | `a0371c8f` |
| `questionframe-answer-timeout-2026-12-31.md` (18e826ec) | no author line; "owner report, user ask 2026-12-31T05:03Z" — draft provenance undeclared in-file | `2053d89e` |
| `client-lane-aeor-audit-2026-12-31.md` (a0d9c893) | "Requested by coordinator (Warden lane)" — Warden-lane audit | `2053d89e` |
| `scroll-lock-conditional-visibility-2026-12-30.md` (c529d5ff) | "owner ask 2026-12-30T21:26Z"; no lane named | `2e5673d5` |
| `agent-update-ids-in-tool-frames-2026-12-30.md` (8d378b26) | Provenance section: "Drafted by Rook (/tmp/rook-shot02/…)"; coordinator landing pass | `8b91978d` |
| `sse-frame-webworker-2026-12-30.md` (4673225c) | "Requested by: owner (Wyatt)"; no lane named | `973e1c3d` |

`grep -i pulse` = 0 hits in all six files. DECISION: validate all six as the current docs/reports wave regardless of lane attribution; flag to Kestrel that the "Pulse" premise is unverified.

## Per-file decisions

1. **`2026-12-31-agent-wake-turn-conversion-failure.md` — ACCEPT.**
   - House format: authority banner `**Status: current**` in lines 1–6 ✓ (greppable first-24-line rule).
   - Factual cross-check: contains no repo file:line claims to re-derive; cites durable evidence (feedback `77f26b9a…`, `f321eb65…`, `adfcc48a…`, session `d222c4ab`) — IDs quoted, not re-fetched by me (labeled: trust-not-reverified). Verdict scope ("wake fires, no turn starts") is consistent with the independent wake-defect report `feedback-b5d31545` filed from this session (Rook ×1 + MiMo ×2 receipted-zero) — corroboration, not proof.
   - Decision: ACCEPT as landed.

2. **`agent-update-ids-in-tool-frames-2026-12-30.md` — ACCEPT.**
   - House format: frontmatter `status: current` in lines 1–6 ✓.
   - Factual cross-check: Provenance section names the drafting lane (Rook), the /tmp draft md5, and the coordinator's four corrected line-number cites — audit trail is spot-checkable by construction. OCR block quotes 9 UUID summary cards + owner annotation. Diagnosis cites (`tool-frame-summary.mjs:382-383`, `:608`, `:380-381`, `:708-712`) consistent with the described DOM-free module; not independently re-grepped this pass (labeled: format+structure accepted, cites taken as landing-pass-verified per provenance note).
   - Decision: ACCEPT as landed.

3. **`client-lane-aeor-audit-2026-12-31.md` — ACCEPT (with labeled limits).**
   - House format: frontmatter `status: current (…)` in lines 1–6 ✓.
   - Factual cross-check: spec-run counts quoted verbatim from a named log (`/tmp/client-specs-1798700481.log`, tests 1638/pass 1638/fail 0) — self-reported; inference sections explicitly labeled ("not verified, labeled inference" for the disposal gap; contrast/keyed-focus "not audited"). Rule findings (innerHTML in connectedCallback at `kikx-thinking-panel.mjs:83`, reduced-motion gaps in 3 CSS files) are file:line spot-checkable — spot-checked structure, not re-run.
   - Decision: ACCEPT as landed; limits already stated in-file.

4. **`questionframe-answer-timeout-2026-12-31.md` — ACCEPT.**
   - House format: `status: current` bullet in first 6 lines ✓.
   - Factual cross-checks (mine, probe `proc-e36dc685e9ae133d`): the report's load-bearing negative — literal `"Can not send answer"` absent from `src/client` + `spec` — **reproduced: 0 hits** ✓; `"Operation timed out"` absent from src/client — **0 hits** ✓ (renderer is `Could not send the answer`, per report's `kikx-question-frame.mjs:636/645` cites). Deadline named as `DEFAULT_REQUEST_TIMEOUT_MS = 15000` / `AbortSignal.timeout` (`kikx-json-api.mjs:12-19`) with the fired-vs-inferred distinction explicitly labeled in-file.
   - Decision: ACCEPT as landed. (Note: this report covers the open todo `fc771565` on my own board — coordinator may close that item against this landed file; not self-completed here.)

5. **`scroll-lock-conditional-visibility-2026-12-30.md` — ACCEPT.**
   - House format: frontmatter `status: current` ✓.
   - Factual cross-check: style anchor corroborated — `src/client/styles/app-workspace.css:368` "Session toolbar: currently the scroll-lock toggle" exists (my grep); owner spec quoted verbatim in-file; spec re-rule list (scroll-lock-spec :62-94, scroll-lock-paint-spec, stylesheet-links-spec :259-262, icons-spec :13) concrete and spot-checkable; geometry untouched claim consistent (no CSS edit proposed).
   - Decision: ACCEPT as landed.

6. **`sse-frame-webworker-2026-12-30.md` — ACCEPT.**
   - House format: frontmatter `status: current (investigation complete…)` ✓.
   - Factual cross-checks (mine): `src/client/components/runtime-events-connection.mjs:120` = `let source = new globalThis.EventSource(EVENT_SOURCE_ROUTE);` — **reproduced exactly** ✓. Zero-worker claim stated as grep result in-file (new Worker = 0); not re-grepped (labeled). Spec-coverage counts (6/16/4 files) self-reported from cited probes.
   - Decision: ACCEPT as landed; implementation explicitly out of scope per its own status line.

## Artifact validation — /tmp/pulse-suite-attrib/VERDICT.md (step 2)

**The GO's expected values (3074 B / 34 lines / md5 `8baa8ac5…`, verdict UNDETERMINED) no longer describe VERDICT.md.** Measured 23:20:43Z (probe `proc-1704603f68d45aa7`, full read `8B347B21A2F22A82`):

- **Current VERDICT.md**: 5,391 B / 63 lines / md5 `7cabcd35043f28aa6385c07de3ee00ff`, mtime **23:18:16.137Z** — rewritten by coordinator Kestrel 19 s before the GO dispatch ("by coordinator Kestrel after worker Tempo's execution died at the provider (Ollama 600 s stall)").
- **Tempo's Phase-2 artifact is preserved, not destroyed**: `/tmp/pulse-suite-attrib/VERDICT.phase2-undetermined-8baa8ac5.md` = 3,074 B / md5 `8baa8ac5e663beb38cfbf56470f18587` — byte-exact match to the GO's expected values ✓ (it was renamed, superseded).
- **Retracted copy status**: the 4,046 B / md5 `756d34d3514a137069d5322c94ffdbca` cross-commit copy exists only as `VERDICT.retracted-756d34d3.md` (explicitly labeled "retracted"); as VERDICT.md it is GONE — `OLD_4046_COUNT=0` for the VERDICT.md name. The brief's "push back loudly if 4046 B on disk" condition: satisfied in substance (no retracted copy masquerades as the current verdict), but the file does persist under a retraction-labeled name — stated, not glossed.
- **Both SHAs**: 3 unique 40-hex strings in the file, all `d838d3dc0281adbcc2e1923d55c892c720e7704a` (dirty repo HEAD, ls-remote, clean clone `/tmp/pulse-same-1798756885`) — zero cross-commit residue ✓. TARGET_SHA_COUNT=3.
- **Verdict line (quoted verbatim)**: "VERDICT LINE: 0 of 2 observable failures are DIRTY-WT-CAUSED; both are PRE-EXISTS-AT-SAME-COMMIT (fail in dirty full suite AND clean targeted rerun at the identical commit d838d3dc). dirty-only: none; clean-only: none ⇒ no FLAKE-NOTE rows."
- **Underlying logs verified first-party** (probe `proc-5325fe2394ed6f1a`): dirty log `/tmp/dirty-run-same-1798756854.log` = 719,288 B / md5 `f1249e454dc260b7498ce45f70a25159` (matches file), counts `tests 4848 / pass 4814 / fail 1` + `tests 37 / pass 36 / fail 1`, 2 distinct `✖` names verbatim; clean log `/tmp/clean-run-same-1798757389.log` = 8,949 B / md5 `d7ea69b312d59fa9e77c3b1c7a6299c5` (matches), `tests 3 / pass 1 / fail 2`, same two names verbatim; clone `/tmp/pulse-same-1798756885` HEAD = `d838d3dc…` ✓.
- **Verdict-word divergence (labeled)**: brief expected `UNDETERMINED`; current file's verdict is `PRE-EXISTS-AT-SAME-COMMIT ×2 / 0 DIRTY-WT-CAUSED` — a strictly stronger same-commit three-way comparison (Tempo's UNDETERMINED is quoted as superseded archive). Decision: **ACCEPT current VERDICT.md** as the same-commit artifact; the brief's step-2 numbers describe the archived `VERDICT.phase2-undetermined-8baa8ac5.md`, whose identity I verified byte-exact.

**Decision: artifact VALIDATED** — md5/wc/log-claims/SHAs all reproduced; old retracted copy not presentable as current verdict.

## Stated limits

- Six write-ups validated for house format + spot-checked load-bearing claims; not every file:line re-derived (per-file labels above).
- "Pulse authored the wave" premise unverified — measured attribution differs (table above).
- Artifact accepted at md5 `7cabcd35…`; if it changes again before Kestrel's landing, re-measure (self-hash deliberately lives in the checkpoint message, per the file's own note).
