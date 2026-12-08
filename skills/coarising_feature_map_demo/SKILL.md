---
name: coarising-feature-map-demo
description: >-
  Generate a generic Role x Stage Feature Map, cross-story wiring diagram,
  Screen Spec, and write-then-read executable demo plan from any co-arising 2.0
  truth tree, run live verification with mandatory read-back, and emit an
  independent Demo Acceptance Evidence page.
---

# Feature-Map & Executable Demo Skill (`#20`, `#21`)

Use this skill on **any** co-arising 2.0 truth tree (never hardcode a specific bounded context or business domain) to turn compiled truth (`canonical-v2.json`) into:

1. A **Role x Stage Feature Map** (`signoff/feature-map.md`, `signoff/feature-map.json`) showing chronological Event Slices, automated policy edges (`Event -> Policy`), and human-decision edges (`Event -> ReadModel -> readsViews`).
2. A **Screen Spec** (`screen-spec.json`) exposing IA + IxD contracts (visible ReadModels, fields, actions, form inputs excluding `forbiddenUntrustedFields`, reject codes) ready for UI prototyping.
3. An **Executable Write-Then-Read Demo Plan** and independent **Demo Acceptance Evidence** page (`signoff/demo-acceptance.md`).

## Five Non-Negotiable Verification Rules

1. **Never Hand Over the First Attempt**: Always run the derived write-then-read demo sequence end-to-end against the real running service (or generated HTTP suite) before presenting results to a human.
2. **Every Write Must Be Followed by a Read-Back**: Never declare a step green on HTTP `200`/`201` alone. Always query back the lineage-derived ReadModel route (`demoPlan[].readBackRoute` or `truthsrc where-read --event <Event>`) and compare expected vs actual persisted fields.
3. **Stop at the First Failing Step**: If any write or read-back assertion fails, **halt immediately** and record the exact breakpoint (written payload, HTTP statuses, read-back snapshot, expected vs actual) in `signoff/demo-acceptance.md`. Never act out a successful play past a broken step.
4. **Empty Cells Stay Empty**: Never pad or invent stories to fill empty `(Role x Stage)` cells. An empty cell (or `BLOCKED: no-readback-http-route` demo step) is a high-signal structural diagnosis for the human reviewer.
5. **Every Human Correction Becomes a Deterministic Check**: Whenever a human spots a missing read-back, unaligned timeline, wrong field, or missing `readsViews` edge during demo review, fix the root cause in `truth/` (e.g., declare `stories[].readsViews`, `journeys[].stages[].timeline`, or `readModels[].rationale`) and add a permanent automated check/test so the gap cannot recur.
6. **Query-First Low-Token Lookup Protocol (NEVER Dump Whole `canonical-v2.json`)**: Always orient via `truthsrc feature-map-v2`, `truthsrc where-read --event <Event>`, `truthsrc which-aggregates --story <Name>`, `truthsrc which-stories --aggregate <Name>`, `truthsrc state-matrix-v2`, and `truthsrc completeness-v2` rather than reading `.truthsrc/canonical-v2.json` in full.

## Procedure

### Step 1: Generate Feature Map, Screen Spec & Demo Plan

```bash
truthsrc feature-map-v2 \
  --root <project-root> \
  --out-json signoff/feature-map.json \
  --out-md signoff/feature-map.md \
  --out-screen-spec signoff/screen-spec.json \
  --format human
```

Inspect the executive summary first (~70% structural picture before live verification):
- Role x Stage grid (`populatedCells` vs `emptyCells`).
- `automatedEdges` vs `humanDecisionEdges` (if human-decision edges are `0`, check whether downstream stories declare `stories[].readsViews`).
- `runnableDemoSteps` vs `blockedDemoSteps` (`no-write-http-route`, `no-updated-readmodel`, `no-readback-http-route`).

### Step 2: Execute Write-Then-Read Demo Sequence

For each `runnable` step in `feature-map.json -> demoPlan` (in `stepNo` order):

1. Send the write request to `step.writeRoute` using valid domain inputs (excluding `forbiddenUntrustedFields`).
2. Immediately query `step.readBackRoute` (verify lineage via `truthsrc where-read --event <Event>` if needed).
3. Assert that the read-back payload reflects the written state and answers `step.rationale.question` (when declared).
4. Record `{ stepNo, story, writtenPayload, writeStatus, readBackStatus, readBackSnapshot, expected, actual, passed, note }`.
5. **Stop immediately** if `passed === false`.

### Step 3: Emit Independent Demo Acceptance Evidence

Pass the collected `stepResults` into `buildDemoAcceptanceReportV2(featureMap, stepResults)` and write `renderDemoAcceptanceMarkdownV2(report)` to `signoff/demo-acceptance.md`. Hand over **both** `signoff/feature-map.md` and `signoff/demo-acceptance.md` together — never a narrative claim without read-back evidence.
