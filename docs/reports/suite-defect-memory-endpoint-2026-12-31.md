---
title: Defect A — spec/server/memory-endpoint-spec.mjs:29 fails at clean HEAD (pre-existing at d838d3dc)
status: current
doc_type: defect-writeup
date: 2026-12-31
---
# Defect A — `GET /api/v1/infra/memory reports the disabled default without auth` fails at same commit

## Symptom

Targeted spec run at the clean clone of commit `d838d3dc` fails 1 of 2 tests:

```
✖ GET /api/v1/infra/memory reports the disabled default without auth (118.152238ms)   [clean run]
✖ GET /api/v1/infra/memory reports the disabled default without auth (227.282839ms)   [dirty full-suite run]
```

Node summary, both runs: **tests 2 / pass 1 / fail 1** for this file (clean targeted) and **tests 4848 / pass 4814 / fail 1** (unit lane of the dirty full suite) — this test is the only unit-lane failure in each.

## Exact clone-only repro

```sh
cd /tmp/pulse-suite-attrib-1798756523 && timeout 300 node --test spec/server/memory-endpoint-spec.mjs
# observed: tests 2 / pass 1 / fail 1, rc 1  (≤300 s bound; actual ~0.1–0.2 s per test)
```

Runs inside the clone only — the real repo is never touched by this repro.

## Observed vs expected

- **Expected (per spec name):** the endpoint reports the *disabled* default state without requiring auth.
- **Observed:** the assertion at `spec/server/memory-endpoint-spec.mjs:29` fails in BOTH the dirty full-suite run at `d838d3dc` and the clean targeted rerun at the identical commit → attribution row **PRE-EXISTS-AT-SAME-COMMIT** (0 of 2 observable failures are DIRTY-WT-CAUSED).
- Coordinator's artifact note on probable mechanism: "stub-store TypeTypes at boot" (quoted from `/tmp/pulse-suite-attrib/VERDICT.md`; mechanism NOT independently diagnosed in this write-up — labeled).
- Cross-link (measured earlier this session): `docs/operations/observability.md:14` claims `GET /api/v1/infra/memory` is the "same unauthenticated infra surface as /health" and was verified CURRENT by live curl (200, unauthenticated) in my two-claim audit (todo `f053e11d` proof). The spec's *disabled-default* assertion is a different claim from the *unauthenticated-reachability* doc claim — the doc claim passes live; the spec row fails. Not contradictory, but linkage noted.

## Environment stamps

- dirty HEAD = ls-remote HEAD = clean clone HEAD = `d838d3dc0281adbcc2e1923d55c892c720e7704a` (three-way identical, all 40-hex)
- porcelain BEFORE 2026-12-31T15:40:40-07:00 and AFTER 16:15:05-07:00 (coordinator stamps): STAGED=0; ` M spec/ui/spike/canvas-cards/spike-results.json` + `?? MEMORY-2026-12-28.md` — identical before/after; no repo file written by any run
- Logs: dirty `/tmp/dirty-run-same-1798756854.log` 719,288 B md5 `f1249e454dc260b7498ce45f70a25159`; clean `/tmp/clean-run-same-1798757389.log` 8,949 B md5 `d7ea69b312d59fa9e77c3b1c7a6299c5` (both md5-verified by Marie 23:21:38Z)

## Stated limits

- 6 of the original Pulse "dirty-8" test names were never persisted and are unrecoverable (prior coordinator ruling: acknowledge-and-ignore echo searches); this write-up covers only the 2 currently observable failures.
- Artifact verdict context: current `VERDICT.md` (md5 `7cabcd35…`) attributes **0 of 2** observable failures to the dirty worktree — a "PRE-EXISTS-AT-SAME-COMMIT" row must NOT be read as "the dirty-run 8 are explained".
- Known-red status: left as filed by coordinator authority (not a regression introduced by current work); no source/spec edit proposed here.
- Root cause of the failing assertion not diagnosed — labeled; suggested direction belongs to the owner's fix pass.
