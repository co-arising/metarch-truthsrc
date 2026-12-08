---
name: coarising-distill
description: >-
  Distill an unstructured PRD, RFC, or requirements document into an orthogonal
  co-arising 2.0 truth source covering all 13 EventStorming/DDD stages
  (subdomain + domain-map.yaml + eventFlow/hotspots + structures/*.yaml +
  behaviors/{domain,application}/*.ears + bindings/*-{effects,readside,testing}.yaml),
  with explicit L1/L2/L3 uncertainty grounding, Z3/SMT & SQLite lineage gates,
  and read-only signoff docs + unified offline Atlas HTML viewer (signoff/atlas.html).
---

# co-arising 2.0 Truth Distillation Skill (`PRD → Verified Truth Source`)

Use this skill whenever the user hands you a PRD, user story doc, meeting notes, or requirements spec and wants to distill it into a mathematically verified `co-arising 2.0` truth source.

## Progressive Pre-Read Map (Load Only What Each Phase Needs)

> Do NOT guess YAML keys, EARS syntax, or external protocols from memory. Load the bundled reference files on demand:

| Reference File | When to Load | What It Governs |
| :--- | :--- | :--- |
| **`references/discovery_and_uncertainty.md`** | **Phase 0 & Phase 3.5** | **L1/L2/L3 Uncertainty Rating & Evidence-Closing Protocol**, Industry/Compliance Scan, 10-Dimension PM-Language PRD Radar, and Monolith vs. Multi-BC Packaging Gate |
| **`references/structures_and_bindings_schema.md`** | **Phase 1 & Phase 2** | Core YAML schemas for `structures/*.yaml`, `domain-map.yaml`, `bindings/*-{effects,readside,testing}.yaml`, authz PEP contracts, compliance, and complete compiling example |
| **`references/contracts_and_pipelines.md`** | **Phase 1 & Phase 2** (whenever external APIs/SFTP/MQ, derived ReadModels, secondary queries, pipelines, or multi-slice/batch flows exist) | `externContracts[].{protocol (http/sftp/mq, description, anchor, verification), examples}`, `readModels[].{fields[].examples, queries, cross-agg sourceEvents}`, `stories[].parameters`, `pipelines[].steps`, multi-slice splitting, global `eventFlow` coordinates, and headless batch patterns |
| **`references/ears_v2_grammar.md`** | **Phase 2 & Phase 3** | Exact EARS v2 grammar (`slice`, `story`, `expose ... as`, `succeed-empty`, `keep <boolExpr>`, `WHEN cmd AND`, `post:` rules, Z3/axiom tips) and verified diagnostic codes |
| **`references/blind_back_translation.md`** | **Phase 3.2** (after `compile-v2` passes, before signoff/codegen) | **Layer 1 & Layer 2 Completeness Audit ("No Silent Gaps")**: `completeness-v2` structural audit + isolated blind back-translation (`back-translate-v2`) & 5-disposition delta adjudication |

Also inspect any starter files already under `truth/<context>/` (created by `truthsrc init-v2`) to align naming and paths.

## Hard Rules (Non-Negotiable)

1. **Uncertainty Grounding (Zero Fabrication on High-Uncertainty Items)**:
   - Rate every requirement cluster **L1 (Low)** / **L2 (Medium)** / **L3 (High)** per `references/discovery_and_uncertainty.md` §1.
   - **L3 High-Uncertainty items** — external wire protocols (`externContracts[].protocol` across **HTTP / SFTP / MQ**: `urlKey`, service codes, `outcomeMapping`, SFTP paths, MQ `channel`/`direction`/`delivery`/`dlq`, plus `description` & `counterpartyDocRef`/`legacyAnchor`), derived lookup tables/copies (`readModels[].fields[].examples`), statutory compliance (`compliance`), money/`UNKNOWN` failure semantics, and authz/isolation rules — **MUST NEVER be guessed or fabricated**. Always cross-check authoritative docs/specs/code first; if absent, ask the human to supply source materials or reply directly (per `references/discovery_and_uncertainty.md` §3.1), and hold an `eventFlow.hotspots` entry (`status: open, blocking: true`) — or stage with `verification: { tier: unverified }` only for confirmed fields — until confirmed. NEVER put literal URLs, IPs, broker endpoints, or secrets in `truth/` (`urlKey` must be a bare config key).
2. **Orthogonal Separation**: Static nouns, narrative topology, logical `readModels`, and authz PEP contracts go ONLY in `structures/*.yaml` (NEVER `@guard`/`guardExpr` in YAML). Physical storage/materialization and side-effect protocols go ONLY in `bindings/*.yaml`.
3. **Closed Vocabularies**: Every status string, currency/unit, role, and external predicate MUST be explicitly declared (`enum:`, `units:`, `roles:`, `externContracts:`). Avoid Scala reserved keywords (`V2_RESERVED_IDENTIFIER`).
4. **Write Model vs. Read Model Discipline**:
   - **Write Model (`aggregates`)**: every numeric/exact event field MUST be consumed by a `post:` fold, an event-triggered story, or a readModel `eventField:` — OR waived with a typed `waiveLineage` (`routing-id`, `redundant-param:<p>`, `saga-trigger`, `audit-only`, `notification-only`). Note: `pin ... from (f)` does NOT count as lineage consumption!
   - **Read Model (`readModels`)**: every field MUST declare machine-checkable `source:` (`stateField:`, `eventField:`, `aggregateIdentity`, or `derived:<reason>` + `examples:`) and subscribe to every event folding its tracked `stateField:`s (`V2_READMODEL_UNSUBSCRIBED_FOLD_EVENT`).
   - **Naming Disambiguation**: CQRS projections are `readModels` (logical) and `materializedViews` (physical); human PM signoff docs live under `signoff/`.
5. **Authz PEP Boundary & Untrusted Inputs**:
   - Every inbound `Port.operation` MUST declare `callerKind` and `authz` (`auth-core | static-roles | resource-policy | external-pdp | public | internal-only`). Never expose `system`/`scheduler`/`internal-only` operations as public HTTP routes.
   - Server-enriched fields (PII tokens, partner lookups, computed dates) stay OFF inbound ports and go into `stories[].parameters` + `callerContract.forbiddenUntrustedFields` (`references/contracts_and_pipelines.md` §3).
6. **Directory-to-Layer Discipline**:
   - `behaviors/domain/*.ears` → `slice <Aggregate>.<Command>`
   - `behaviors/application/*.story.ears` → `story <Name> layer application` (inbound port workflows)
   - `behaviors/application/*.integration.ears` → `story <Name> layer application` (`WHEN event` choreography & external policies)
   - `bindings/*-{effects,readside,testing}.yaml` → Solution-space S1 effects, physical materialized views, and layered test harnesses
7. **Never Guess Away Z3 Ambiguity**: Whenever `compile-v2` / `v2_compile` returns Z3 **A/B Clarification Cards** (`gap`, `conflict`, `invariant`, `dead-rule`), ALWAYS translate them into plain business language and wait for human adjudication.
8. **Speak PM / User Language & Gap-Type-Routed Multiple-Choice Interview**: NEVER expose DDD/compiler jargon (*sourceAggregate*, *contextParams*, *ReadModel*, *Aggregate split*), and **NEVER dump a wall of open-ended multi-part questions in one big table**. Route every information gap by its **5-Archetype Gap Matrix** (`references/discovery_and_uncertainty.md` §1.1–1.2):
   - **Business rules** → progressive 1–2 atomic `A (Recommended) / B / C` choices per turn (use `ask_question` / `AskUserQuestion` when available);
   - **Legal / privacy** → **2-step Jurisdiction-First funnel** (ask target operating region(s) & minors first → then propose law-calibrated `A/B/C` options + `pending-counsel` escape hatch);
   - **External wire protocols** (rarely in PRDs) → do NOT quiz the PM for wire codes; request **technical evidence** (spec doc / legacy source / anonymized sample) from engineers while letting inner domain/app TDD proceed under `verification: { tier: unverified }` (release-gated later by `coarising-extern-integrate` + `scorecard-v2`).
   - **Honest plain-language consequences**: every option (including "defer") MUST state its concrete consequence (what works vs. what will NOT work yet, and who must supply what before launch). In Phase 4 summaries, NEVER dump raw tokens like `openHotspots` / `unverifiedExterns` / `narrativeOnlyStories` — translate every remaining item into plain business impact per `references/discovery_and_uncertainty.md` §1.3!
9. **Query-First Low-Token Lookup Protocol (NEVER Dump Whole `canonical-v2.json`)**: After `compile-v2`, **NEVER** read the entire `.truthsrc/canonical-v2.json` file into context to inspect wiring, lifecycle, or gaps. Always use targeted O(1) lookup commands first:
   - `truthsrc where-read --event <Event>` (event → ReadModel(s) + query routes + rationale)
   - `truthsrc which-aggregates --policy <Name>` / `--story <Name>` (story/policy → target aggregates)
   - `truthsrc which-stories --aggregate <Name>` (aggregate → stories & policies)
   - `truthsrc state-matrix-v2 --root . --format human` (Layer 3 exhaustive `State × Command` & `State × Event` reachability/trap/missing-fold matrix)
   - `truthsrc completeness-v2 --root . --format human` (Layer 1 structural gaps)

## Procedure (5-Phase 13/13 Event-Modeling Distillation Funnel)

### Phase 0 — Big-Picture Divergence, Compliance & Uncertainty Triage
Read **`references/discovery_and_uncertainty.md`** first.
1. **Map the Problem Space** (do NOT jump into single-aggregate fields yet):
   - Identify stable Problem-Space `subdomain`s (`core | supporting | generic`); for multi-subdomain PRDs sketch `domain-map.yaml`.
   - Sketch `eventFlow.timelines` (pivotal milestones) and record every unresolved PRD contradiction or ungrounded L3 item in `eventFlow.hotspots` (`status: open, blocking: true`).
   - Outline `roles`, `stories`, `useCases`, `journeys`, and `compliance` (regulatory/PII erasure check: if `erasureRequired: true`, enforce `tokenized-pii` instead of raw `pii` in immutable events).
2. **Run Progressive Uncertainty Interview & External Protocol Triage**: classify all L2 confirmations and L3 evidence requests (including the **HTTP / SFTP / MQ External System Protocol Collection Checklist** in `references/discovery_and_uncertainty.md` §3.1). Show a brief 1-screen agenda count first (e.g. *6 business decisions + 3 partner-doc requests*), then walk them **one-by-one (or 2 atomic multiple-choice cards per round)** with concrete `A / B / C` proposals + `(Recommended)` defaults per `references/discovery_and_uncertainty.md` §1.1 — NEVER dump a giant multi-question table all at once.

### Phase 1 — Orthogonal Write Model, Read Model, Ports & Contracts
Read **`references/structures_and_bindings_schema.md`** (and **`references/contracts_and_pipelines.md`** whenever external protocols, derived examples, secondary queries, pipelines, or multi-slice splitting apply).
1. Author `structures/*.yaml` (`prdRequirements` linking `docs/prd.md` SHA-256 + `lineRange` per `REQ-*`, `exactTypes`, `nominalTypes`, `valueObjects`, `aggregates` with `deadlines`/`relations`, `sagas`, `pipelines[].steps`, `readModels` with `source:`/`examples`/`queries`/`visibleTo`/`rowScope`/`prdRefs`, `ports` with `authz`, `externContracts` with grounded `protocol`/`examples`, `stories` with `parameters`/`callerContract`/`prdRefs`, `useCases` with `prdRefs`, `journeys`, `eventFlow`).
2. When splitting one `context` across multiple `structures/<slice>.yaml` files: declare shared `nominalTypes`/`valueObjects` once only (`V2_DUPLICATE_DECLARATION`) and partition `eventFlow` `(sequence, step)` ranges globally (`V2_EVENTFLOW_COORDINATE_COLLISION`).
3. Ensure every aggregate event is placed in `eventFlow.timelines` (zero `V2_EVENTFLOW_UNPLACED_EVENT` warnings).

### Phase 2 — Layered Behavior Authoring & Solution-Space Bindings
Read **`references/ears_v2_grammar.md`** before writing any `.ears` file.
1. Author `behaviors/domain/<agg>-<cmd>.ears` (guards, `SHALL emit` / `reject` / `succeed-empty`, `post:` folds with matching param/event names, split events instead of double-folding `V2_INCONSISTENT_EVENT_FOLD`, counter/reachable-state axioms).
2. Author `behaviors/application/<name>.story.ears` (`pin`, `dispatch`, `respond ... with`, `expose ... as`, `succeed-empty`, `reject`) and `behaviors/application/<name>.integration.ears` (`WHEN event`, `pin`, `dispatch`, `keep <boolExpr>`).
3. Author Solution-Space bindings under `truth/<context>/bindings/`:
   - `bindings/*-effects.yaml` (`co-arising.effect-binding/v2` — S1 effect protocols & `forbiddenImports`)
   - `bindings/*-readside.yaml` (`co-arising.readside-binding/v2` — physical materialized views, indexes, `refreshMode`)
   - `bindings/*-testing.yaml` (`co-arising.testing-binding/v2` — layered test harnesses & `parallelTdd.workspaceMode: share`)

### Phase 3 — Full-Chain Compiler & Z3 Hard-Gate Convergence Loop
1. Run `v2_compile` (via `truthsrc mcp`) or CLI (ALWAYS pass `--bindings` so readside bindings enter `canonical-v2.json`; add `--strict-extern-protocol` whenever `externContracts[].protocol` blocks have been grounded with counterparty docs or legacy anchors):
   ```bash
   truthsrc compile-v2 \
     --structures truth/<context>/structures \
     --behaviors truth/<context>/behaviors \
     --bindings truth/<context>/bindings \
     --out .truthsrc/canonical-v2.json \
     --db .truthsrc/knowledge.sqlite \
     --out-signoff signoff \
     --strict-lineage \
     --strict-extern-protocol \
     --strict-prd-coverage \
     --lang zh \
     --format human
   ```
2. Fix deterministic syntax/binding/lineage/authz/readside/protocol errors directly using `file:line:col` snippets.
3. For any **Z3 Clarification Card** (`V2_SMT_GATE_FAILED`), translate the counterexample and Option A / Option B into plain business language, wait for the user's decision, update `.ears`, and re-run until `[PASS]`.
4. For multi-subdomain systems (`domain-map.yaml`), also run:
   ```bash
   truthsrc audit-system-lineage-v2 --canonicals a.json,b.json --domain-map truth/domain-map.yaml --out-md signoff/system-lineage.md --strict-lineage
   truthsrc atlas-v2 --canonicals a.json,b.json --domain-map truth/domain-map.yaml --out signoff/system-atlas.html --out-dir signoff
   ```

### Phase 3.2 — Layer 1 & Layer 2 Completeness Audit (Blind Back-Translation Witness)
Read **`references/blind_back_translation.md`** after Phase 3 `[PASS]` to surface unwritten or distorted requirements before signoff:
1. **Layer 1 (Read-Only Structural Report)**: review `signoff/completeness-report.md` (or run `truthsrc completeness-v2 --canonical .truthsrc/canonical-v2.json --format human`) for unspecified commands, unemitted/orphan events, unwritten/dead state fields, unplaced stories, ReadModels with zero HTTP routes, and risky waivers.
2. **Layer 2 (Isolated Blind Back-Translation)**: hand ONLY PRD-stripped `signoff/blind-prd-draft.md` (auto-emitted in `signoff/`, or via `truthsrc back-translate-v2 --canonical .truthsrc/canonical-v2.json --out-md signoff/blind-prd-draft.md`) to a **fresh isolated blind subagent** (zero access to `docs/prd.md` or chat history) to rewrite into `signoff/blind-prd.md`, then run `truthsrc back-translate-v2 --diff-prd docs/prd.md --blind-prd signoff/blind-prd.md --out-md signoff/back-translation-delta.md --format human` and adjudicate every `candidate-missing` / `needs-review` clause (`MISSING` / `DISTORTED` / `DEFERRED` / `OUT-OF-SCOPE` / `COVERED`). Fix confirmed `MISSING` / `DISTORTED` gaps in `truth/` and re-run Phase 3 before Phase 4.

### Phase 3.5 — Context Mapping & Bounded Context Packaging Decision Gate
Before code generation, confirm Monolith (`--packaging monolith`) vs. Multi-BC split (`domain-map.yaml`) with the user/architect per **`references/discovery_and_uncertainty.md` §4**.

### Phase 4 — Business Signoff Showcase & Handoff to Implementation
1. **Present the Guided Human Signoff Pack** (do NOT just dump terminal logs — hand the user/PM these concrete files to open & review in plain language):
   - **`signoff/completeness-report.md` + `signoff/back-translation-delta.md`**: Layer 1 structural completeness ("No Silent Gaps") + Layer 2 blind back-translation delta worksheet;
   - **`signoff/prd-coverage.md`**: PRD ↔ Truth bidirectional coverage %, uncovered/deferred requirements, orphan stories, and any unmapped PRD lines for 10-second human spot-check;
   - **`signoff/use-cases.md` + `signoff/story-map.csv`**: User Stories (Role / Goal / So That), User Journeys, and Mermaid sequence diagrams;
   - **`signoff/ac/*.md` + `signoff/tables/*.md`**: Deterministic Chinese/English Acceptance Criteria & DMN decision tables;
   - **`signoff/atlas.html`**: Double-click offline HTML viewer with all 11 Problem/Solution-Space diagrams;
   - **`signoff/lineage.md`**: Authz PEP matrix, field lineage, PII/compliance obligations, and layered test plan.
2. Emit Play/Scala Onion service scaffolds, locked BDD/TCK oracles, and the derived task queue (always pass `--out .` and `--package <pkg>`, and NEVER pass `--overwrite-cloze` after slots have been filled):
   ```bash
   truthsrc generate-v2 --generator scala-cqrs-play-service-v2 --in .truthsrc/canonical-v2.json --out . --package <pkg>
   truthsrc emit-tests-v2 --target scala-cqrs-play-service-v2 --in .truthsrc/canonical-v2.json --out . --package <pkg>
   truthsrc tasks-v2 --root . --format human
   ```
   *(For TypeScript-only projects, use `--target typescript` with matching `emit-tests-v2 --target typescript`.)*
3. Hand off derived Channel 4B `@cloze` slots to `coarising-cloze-worker` (or `workflows/coarising_cloze_pipeline.py`), and whenever any `externContracts[].protocol` (HTTP / SFTP / MQ) exists, hand off outer-adapter verification to **`coarising-extern-integrate`** (author independent `governance/counterparty-fixtures/*.yaml`, verify zero drift via `truthsrc mock-externs-v2 --root . --validate-drift`, run `*ConnectorProtocolTckSpec` & `OuterAdapterWiringTckSpec`, upgrade `verification.tier` from `unverified` → `counterparty-fixture` / `live-probed`, and land under `--strict-extern-protocol`). Finally export the visual workbench (`truthsrc view-v2 --root . --out workshop.html`).
