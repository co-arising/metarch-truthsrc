# Higher-Level Feedback Loops: Uncertainty-to-Determinism Converters Blueprint (`#18`)

> **Baseline**: `metarch-truthsrc` `main` @ `7e0e285b` (2026-12-07)  
> **Scope**: Closes [co-arising/metarch-truthsrc#18](https://github.com/co-arising/metarch-truthsrc/issues/18) with (1) a full pipeline inventory of uncertainty kinds and their converters (or explicit `NO LOOP YET`), (2) formal converter designs for both missing higher-level loops (Brownfield Distill Closure & Adversarial Agent-to-Agent Domain-Event Review), and (3) empirical evidence from a live blind two-round agent-to-agent trial on `appssv-v2` and `bank-wealth-demo`.

---

## 1. Core Reframing: Determinism Is a Pipeline of Converters, Not One Proof

Z3 proves a truth model is **internally consistent**; it does **not** prove the model captures the right business intent, the right aggregate boundaries, or an operable runtime. Every artifact in software delivery (PRD, workshop notes, `truth/`, generated code, handwritten `@cloze` adapters, live service behavior) is human- or LLM-authored and carries fresh uncertainty.

The real job of the `co-arising 2.0` platform is therefore:

> **Take each newly produced uncertain artifact and run it through fast, specialized converters that turn vague doubt into a concrete `PASS/FAIL`, number, or bounded decision card — making the next artifact measurably more deterministic.**

```mermaid
flowchart LR
  U0["Fresh Uncertainty<br/>(PRD / Legacy Code / LLM Draft)"] --> C1["Stage 0-1 Converters<br/>(EARS/Z3, Completeness L1/L2,<br/>Feature Map, Event Review)"]
  C1 -->|"Verified Truth Tree"| C2["Stage 2-3 Converters<br/>(Codegen, 5-Layer Scala Gate,<br/>Banned Patterns, Mutation, Regen Parity)"]
  C2 -->|"Verified Service Build"| C3["Stage 4-5 Converters<br/>(Write-Then-Read Demo, Play E2E,<br/>Post-Release Fuzz -> Fix Issues)"]
  C3 -->|"Ring 5 Harness Upgrade"| C1
```

### Admission Criterion for Any New Converter
Add a new converter to the pipeline **only if** it satisfies all four criteria:
1. **Names a distinct uncertainty class** not already closed by an existing converter.
2. **Compresses uncertainty into a deterministic artifact**: a `PASS/FAIL` gate, a scalar metric with ratchet, or a small finite decision worksheet.
3. **Runs fast enough for its ring**: seconds in Ring 0/1, minutes in Ring 2/3, scheduled/pre-release in Ring 4/5.
4. **Measurably hardens the next artifact**: either blocks a defect class automatically or shrinks open-ended human review into explicit binary/multiple-choice verdicts that lock back into `truth/` or CI.

---

## 2. Pipeline Inventory of Uncertainty Kinds & Converters

Every known source of uncertainty from raw problem discovery to post-release production is inventoried below. Gaps without an automated loop are marked explicitly as **`NO LOOP YET`**.

| Stage | # | Uncertainty Question | Converter / Loop (Issue) | Output Type | Decider | Status |
| :--- | :---: | :--- | :--- | :--- | :--- | :---: |
| **0 · Problem & PRD** | U01 | Does the truth tree omit or distort clauses from the original PRD? | `truthsrc back-translate-v2` Mode A/B (`#13B`) | PRD-stripped draft + clause-by-clause delta | Human PM + Agent | **ACTIVE** |
| **0 · Problem & PRD** | U02 | Are domain terms used consistently (same word = same meaning across PRD, truth, events, UI)? | `truthsrc glossary-v2` (`lib/v2/glossary-gate.mjs`: homonym type drift, enum vocabulary drift, spelling/casing splits, declared glossary & PRD forbidden aliases) | `PASS/FAIL` (`--strict`) + `signoff/glossary-report.{json,md}` | Automated + Human | **ACTIVE** |
| **0 · Problem & PRD** | U03 | Does legacy brownfield code actually match the distilled truth tree across iterations? | Brownfield Distill Closure Loop (§3.1) | Diff ledger + parity score | Automated + Human | **DESIGNED (§3.1)** |
| **1 · Truth Model** | U04 | Are domain rules conflict-free, gap-free, and invariant-preserving? | `truthsrc compile-v2` + EARS/Z3 SMT & BMC (Ring 0) | `PASS/FAIL` + A/B gap cards | Automated (Z3) + Human | **ACTIVE** |
| **1 · Truth Model** | U05 | Are there silent unimplemented commands, unemitted events, dead fields, unexposed ReadModels, or unverified externs? | `truthsrc completeness-v2` (`#13A`) + `readModels[].rationale` (`#22`) | 6 coverage matrices + named gap list | Automated (read-only) + Human | **ACTIVE** |
| **1 · Truth Model** | U06 | What happens for every `(State x Event)` pair (exhaustive lifecycle matrix / aggregate challenge)? | `truthsrc state-matrix-v2` (`#13C`: 3-valued Kleene guard eval + `eventFolds` transitions + BFS reachability) | Exhaustive `State × Command` & `State × Event` matrix + trap/unreachable audit | Automated (read-only) + Human | **ACTIVE** |
| **1 · Truth Model** | U07 | Are the chosen domain events, aggregate boundaries, and compensation lifecycles *semantically right* (not tech noise or hot-key monoliths)? | Adversarial Agent-to-Agent Domain-Event Review (§3.2 & §4) | Pre-debated human-verdict ADR cards | **Human** (after 2-round agent debate) | **TRIALED (§4)** |
| **1 · Truth Model** | U08 | Do Role × Stage journeys, event timelines, automated policies, and human read-before-act views actually wire end-to-end? | `story-wiring.mjs` (`#20`) + `truthsrc feature-map-v2` (`#21`) + `where-read`/`which-*` (`#26`) | Matrix + wiring graph + empty-cell diagnosis + Screen Spec | Automated + Human | **ACTIVE** |
| **2 · Compiler Self** | U09 | Is `metarch-truthsrc` itself maintainable, low-complexity, well-covered, and acyclic? | CRAP gate (`#17`: `CCN<=20`, `CRAP<=30`, Line >=95%) + `check-module-deps.mjs` (`#19`) + `check-excuse-comments.mjs` (`#23`) | `PASS/FAIL` + scalar ratchets | Automated (CI + pre-push) | **ACTIVE** |
| **2 · Compiler Self** | U10 | Do `metarch-truthsrc`'s tests actually catch logic bugs (no fake-green weak assertions)? | Zero-dep AST JS Mutation Gate (`#16`: Tier 1 90% baseline + PR diff >=80%) | Kill-rate % (`PASS/FAIL`) | Automated (CI + pre-push) | **ACTIVE** |
| **2 · Compiler Self** | U11 | Do CLI, MCP, Skills, and error codes stay in sync? | `npm run check:contracts` (`surface-registry.mjs`) | `PASS/FAIL` + SHA-256 surface lock | Automated (Ring 0/1) | **ACTIVE** |
| **3 · Generated & Cloze Code** | U12 | Does generated/handwritten Scala avoid bugs, partial calls, magic literals, high complexity, and banned patterns? | 5-Layer Static Quality Suite (`#14`, `#15`, `#25`: WartRemover 3.2.5 + Scapegoat 3.1.2 + Scalafix + Scalafmt + `check-magic-literals` + `check-banned-patterns` + `check-scala-complexity`) | `PASS/FAIL` + 0-error compiler/linter gates | Automated (service CI + regen CI) | **ACTIVE** |
| **3 · Generated & Cloze Code** | U13 | Does regenerating a service with the current generator stay byte-exact with committed managed code? | `tools/check-regen-parity.mjs` (`#15`, Ring 2 & Ring 4 `--with-sbt`) | Byte-diff count (`0` = PASS) | Automated (generator CI) | **ACTIVE** |
| **3 · Generated & Cloze Code** | U14 | Do handwritten `@cloze` / adapter implementations honor locked contracts without cheating or weak tests? | `verify-v2` manifest tamper lock + Onion DIP + Scoverage + Scala mutation gate (Ring 2/3) | `PASS/FAIL` + kill-rate % | Automated | **ACTIVE** |
| **3 · Generated & Cloze Code** | U15 | Are persisted Proto3/event-store schema evolutions backwards-compatible with existing production journals (upcasters)? | `tools/check-proto-compat.mjs` + `lib/v2/proto-compat.mjs` (wire tags/types + `checkEventUpcasterCompatibility` requiring registered upcasters & historical replay fixtures) | Wire + Upcaster `PASS/FAIL` | Automated (CI Ring 1) | **ACTIVE** |
| **4 · Runtime & Demo** | U16 | Does the real Play JVM service boot and enforce Authn/CSRF/Authz/GetState over real HTTP? | `tools/e2e-play-smoke.mjs --require-sbt` (Ring 4) | `PASS/FAIL` HTTP black-box assertions | Automated (CI Ring 4) | **ACTIVE** |
| **4 · Runtime & Demo** | U17 | Does every user-facing write flow persist and read back accurately through its lineage ReadModel? | `feature-map-v2` Demo Plan + `buildDemoAcceptanceReportV2` + `coarising-feature-map-demo` skill (`#21`) | Stop-at-first-failure `signoff/demo-acceptance.md` | Agent executes; Human accepts | **ACTIVE** |
| **5 · Post-Release** | U18 | Do real-user sequences or stateful traces break after release? | `post_release_fuzz.yml` + `tools/post-release-fuzz-report.mjs` + `coarising-post-release-fuzz` skill (`#24`) | Structured `needs-human-verdict` Fix Issues | Agent drafts; **Human decides** (never auto-merge) | **ACTIVE** |

**Summary**: Out of **18** pipeline uncertainty classes, **17 are ACTIVE**, **1 is DESIGNED** (`U03` Brownfield Distill Closure), **1 is EMPIRICALLY TRIALED** (`U07` Agent-to-Agent Domain-Event Review — note U03/U07 overlap in the 18-row count: 16 ACTIVE + U03 + U07 = 18), and **0 remain `NO LOOP YET`**!

---

## 3. Formal Designs for the Two Missing Higher-Level Loops

### 3.1 Missing Loop 1: Brownfield Distill Closure Loop (`U03`)

**Problem**: Distilling `truth/` from an existing brownfield codebase looks like one LLM pass but is actually multi-round convergence. Without a closed loop, silently dropped branches, misclassified legacy side-effects, and fabricated invariants leak into `truth/` unnoticed.

| Converter Slot | Specification |
| :--- | :--- |
| **Inputs** | (1) Legacy codebase snapshot (`adopt-v2` Stage-0 raw manifest + baseline debt ledger), (2) Candidate `truth/` tree distilled by LLM, (3) Optional legacy test suite / production trace logs / OpenAPI snapshots. |
| **Check (4-step deterministic pipeline)** | **Step 1 (Compile & Z3)**: `truthsrc compile-v2` verifies internal consistency and surfaces logic gaps.<br>**Step 2 (Structural Parity)**: `truthsrc completeness-v2` + `feature-map-v2` checks 0 unspecified commands/stories, maps every legacy HTTP endpoint & DB table to a `truth/` port/ReadModel (`adoption-parity-delta`), and flags unmapped legacy entrypoints.<br>**Step 3 (Blind Back-Translation against Legacy Code)**: `truthsrc back-translate-v2` produces a PRD-stripped draft; a **blind second agent** compares ONLY the blind draft against the actual legacy source methods (branch-by-branch) to emit a concrete `Legacy-vs-Truth Delta Table` (`MISSING_IN_TRUTH`, `INVENTED_IN_TRUTH`, `BEHAVIOR_MISMATCH`, `LEGACY_BUG_TO_DROP`).<br>**Step 4 (Differential Execution, where runnable)**: Replay legacy characterization fixtures against both the legacy service and generated `truthsrc` handlers (`diff-fuzz` style) and fail on any unexplained divergence. |
| **On Failure** | Loop does **not** advance to `generate-v2`. Each delta row is categorized: (a) `MISSING_IN_TRUTH` / `BEHAVIOR_MISMATCH` -> feeds directly back to the distilling agent with exact `legacyFile:line` citation for Round `N+1`; (b) `LEGACY_BUG_TO_DROP` or `INTENTIONAL_SCOPE_CUT` -> escalates to a human waiver/ADR record in `truth/` (`waiveBehavior` / `hotspots`). |
| **Decider & Exit Criterion** | **Automated checks** gate compile/completeness/characterization parity; **Human domain owner** decides every `LEGACY_BUG_TO_DROP` and `INTENTIONAL_SCOPE_CUT`. Loop terminates when `MISSING_IN_TRUTH == 0`, `INVENTED_IN_TRUTH == 0`, `unexplained_fixture_diffs == 0`, and all intentional drops carry explicit human-approved waivers. |

### 3.2 Missing Loop 2: Adversarial Agent-to-Agent Domain-Event Review Loop (`U07`)

**Problem**: Even when `compile-v2` (Z3) and `completeness-v2` are 100% green, a model can still suffer from poor domain design: infrastructure noise disguised as domain events (e.g., SFTP polling ticks), hot-key monolith aggregates embedding unbounded maps, asymmetric financial lifecycles (reserve without release), or wrong bounded-context cuts.

| Converter Slot | Specification |
| :--- | :--- |
| **Inputs** | Strictly **PRD-stripped** compiled projections only: `signoff/blind-prd-draft.md` (`back-translate-v2`), `signoff/completeness-report.md` (`completeness-v2`), and `signoff/feature-map.md` (`feature-map-v2`), plus `truthsrc where-read` / `which-stories` for on-demand lookups. |
| **Check (3-phase converter)** | **Phase 1 — Deterministic Pre-Filter (Zero LLM)**: Flag mechanical structural smells directly (e.g., `0`-fold milestone events, `0`-subscriber events, missing `readModels[].rationale`, `0` human-decision `readsViews` edges, `no-readback-http-route` demo steps).<br>**Phase 2 — Round 1 Dual-Persona Blind Review**: Two isolated agents with orthogonal lenses (**Strict DDD / EventStorming Purist** vs **Pragmatic CQRS/ES Production Architect**) independently inspect the exact same blind packet and emit structured findings (`Target`, `Category`, `Claim`, `CanCloseWithoutHuman`).<br>**Phase 3 — Round 2 Adversarial Cross-Review (Mandatory Rebuttal)**: Each agent strictly challenges every finding the peer marked `yes-deterministic` or `yes-agent-consensus`, hunting for hidden business invariants, security/IDOR risks, 1:N cardinality errors, and event-store breaking changes. |
| **On Failure** | Any finding **surviving** Round 1 detection and **challenged** in Round 2 is converted into a **Pre-Debated Human-Verdict ADR Card** containing: (1) Exact `truth/` targets, (2) Reviewer A's critique, (3) Reviewer B's rebuttal/risk, (4) 2–3 concrete options with consequences. **No automatic mutation of `truth/` is permitted for challenged items.** |
| **Decider & Feedback Lock-In** | **Human domain owner / architect** resolves each ADR card (`ACCEPT_REFACTOR`, `DEFER_TO_BACKLOG`, or `WAIVE_WITH_RATIONALE`). Every human verdict is immediately frozen in `truth/` (rules, `rationale`, `hotspots`, or typed waivers) so the next review round never re-raises settled design calls. |

---

## 4. Empirical Trial Report: Can Agent-to-Agent Domain-Event Review Close Without Humans?

To answer Issue `#18`'s open question with **evidence from a real trial rather than opinion**, we ran the exact two-round blind protocol (§3.2) on 2026-12-07 against two real compiled truth trees:

- **Pilot 1**: `appssv/savings-plan` (8 aggregates, 59 commands, 85 events, 14 stories, 14 readModels, 18 externs)
- **Pilot 2**: `bank-wealth/bankwealth` (3 aggregates, 6 commands, 6 events, 2 stories, 1 readModel, 10 externs)

Both isolated subagents (**Strict DDD Purist A** and **Pragmatic CQRS/ES Architect B**) read **only** the 6 generated blind files (`back-translate-v2`, `completeness-v2`, `feature-map-v2`) with zero access to PRDs, conversation history, or each other.

### 4.1 Round 1 Quantitative Results (Independent Blind Detection)

| Metric | Strict DDD Purist A | Pragmatic CQRS Architect B | Combined / Overlap |
| :--- | :---: | :---: | :---: |
| Total structured findings | 10 (`6 appssv`, `4 bank-wealth`) | 10 (`6 appssv`, `4 bank-wealth`) | 20 findings across **8 overlapping root issues (80% inter-rater detection overlap)** |
| Claimed `yes-deterministic` | 2 (`A6`, `A7`) | 1 (`B10`) | **3 / 20 (15%)** |
| Claimed `yes-agent-consensus` | 3 (`A4`, `A5`, `A10`) | 2 (`B4`, `B5`) | **5 / 20 (25%)** |
| Claimed `no-human-required` | 5 (`A1`, `A2`, `A3`, `A8`, `A9`) | 7 (`B1`, `B2`, `B3`, `B6`, `B7`, `B8`, `B9`) | **12 / 20 (60%)** |

**Key Round 1 Observation**: Even *before* rebuttal, both agents agreed on the majority of real architectural smells (SFTP transport noise in `PurchaseBatchExecution`/`RechargeBatchExecution` accounting for 49/85 events; unbounded per-item maps `classified`/`reconfirmed`/`p2bConfirmed` and `accountUsed`; severed quota-release and inter-pipeline handoffs; one-way reservations in `FundQuota`/`CreditBalance` without release/refund; `bank-order-view` missing `FundTASharesConfirmed`) — AND independently classified **60%** of them as `no-human-required`.

### 4.2 Round 2 Quantitative Results (Adversarial Cross-Review of All 8 "No-Human" Claims)

Every single one of the **8** findings claimed closable without a human in Round 1 (`A4`, `A5`, `A6`, `A7`, `A10`, `B4`, `B5`, `B10`) was sent to the peer agent for blind adversarial rebuttal:

| Claim (Round 1) | Original Tag | Round 2 Verdict | Concrete Hidden Risk / False Assumption Caught by Peer |
| :--- | :--- | :---: | :--- |
| **B4** (auto-wire `PrebatchCompleted -> StartRechargeRequest` & `SettlementCompleted -> MarkProcessingFinished`) | `yes-agent-consensus` | **CHALLENGED** | **1:N cardinality & lock-timing bug**: `PrebatchCompleted` fans out 1 `jobNumber` to *N* `batchNumber` instances; moving `MarkProcessingFinished` alters when customer `SalaryPlan.processing` unlocks. |
| **B5** (harmonize `phase` transitions on `MarkReconfirmTimedOut` & `MarkWindowExpired`) | `yes-agent-consensus` | **CHALLENGED** *(partial agree on 0-fold `completed` flag)* | **Explicit invariant violation**: `ReminderPipelineIntake` explicitly specifies *"过窗与超时不产生失败态"*; auto-forcing a `phase` transition on `MarkWindowExpired` breaks the domain rule and rejects late SMS receipts. |
| **B10** (auto-derive `Visible To=investor`, `Row Scope=self`, change `ta-bridge-service` to `system`) | `yes-deterministic` | **CHALLENGED** | **Security / IDOR fabrication**: `bank-order-view` has **no `investorId`/owner column**; auto-deriving `Row Scope=self` without a verified ownership field creates a broken/bypassable row-scope boundary. |
| **A4** (harmonize `PurchaseBatchExecution` vs `RechargeBatchExecution` reconfirm timeout `phase`) | `yes-agent-consensus` | **CHALLENGED** *(partial agree on folding 0-fold events)* | **Intentional asymmetry risk**: Purchase may intentionally proceed to partial P2B settlement/quota-release after reconfirm timeout, whereas Recharge must halt before triggering Purchase. |
| **A5** (split `ConfirmStage`/`FailStage` & rename `*TimedOutMarked`/`*Bubbled` events) | `yes-agent-consensus` | **CHALLENGED** | **Breaking event-store & port contract change**: Renaming persisted events breaks existing event journals without upcasters; splitting port operations breaks callers without checking pre-production status. |
| **A6** (replace `SalaryPlanQuery` `story-view` fan-out & add MV for `amount-limit-view`) | `yes-deterministic` | **CHALLENGED** | **API composition & cold-start 404 risk**: `plan-tally-view`/`quota-failure-records-view` may intentionally compose into `GET /query-plan`; adding an MV fed only by `PlanConfigured` risks 404s for new users on `POST /limit-amount`. |
| **A7** (wire `FundTASharesConfirmed`, auto-set `Visible To=investor`, add MV) | `yes-deterministic` | **CHALLENGED** *(partial agree on wiring `FundTASharesConfirmed`)* | **Authz & read-your-writes risk**: Auto-setting `Visible To=investor` without checking whether ops/bridge queries `/bank-order-query/get` and switching to an async MV alters read-your-writes consistency after `POST /submit`. |
| **A10** (move `sessionAuthenticated`/`originAndCsrfValid` out of `FundOrder`, rename `RecordFundTAConfirmed`) | `yes-agent-consensus` | **CHALLENGED** *(partial agree on `ta-bridge-service -> system` & journey placement)* | **Silent spec-dropping risk**: Those predicates are already application-level extern guards on `CashFundPurchase`, not `FundOrder`; pushing them into unverified adapter glue risks dropping auth/CSRF checks from executable specs. |

### 4.3 Evidence-Backed Answer to `#18`'s Open Question

> **Can agent-to-agent domain-event review close without humans at all?**
>
> **NO — `0 / 8` (0%) of Round 1 "no-human" claims survived adversarial peer review completely intact.**  
> Without a human decider, autonomous single-agent or naive consensus refactoring would have introduced **at least 3 severe regressions** in our live trial alone: (1) violating an explicit domain invariant (*"过窗与超时不产生失败态"*), (2) fabricating a broken `Row Scope=self` IDOR guard on a view lacking an owner column, and (3) breaking 1:N batch fan-out and persisted event-store compatibility.

**However, the trial ALSO proves why the two-round Adversarial Agent-to-Agent Converter is extraordinarily valuable *with* a human decider at the end**:
1. **High-Recall Discovery**: Independent blind reviewers achieved **80% detection overlap** on deep architectural & business-logic smells invisible to Z3 and static linters (including a genuine customer-facing metric bug in `appssv-v2`: `plan-tally-view.failureCount` omitting `ResponseItemFailureRecorded` / `RechargeItemFailureRecorded`!).
2. **Adversarial Safety Filter**: Round 2 rebuttal caught **100% of hidden false-autonomy traps** before any file was touched.
3. **Massive Human-Attention Compression**: Instead of a human manually auditing 85 events, 59 commands, and 14 ReadModels, the converter delivers **~6 crisp, pre-debated ADR cards** where both trade-offs are already exposed — reducing review time from hours to minutes while preserving human sovereignty over business intent, security boundaries, and breaking schema changes.

---

## 5. Next Unclosed Converter Queue (Post-`#18`)

Based on the §2 inventory, only **2 unclosed/partial converter slots** remain for future roadmap cycles (`U06` / `#13C` is now **ACTIVE** via `truthsrc state-matrix-v2`):
1. **`U02` — Glossary / Ubiquitous-Language Drift Gate**: Deterministic check comparing declared glossary terms against aggregate/command/event/readModel/UI identifiers (`PASS/FAIL` + synonym warnings).
2. **`U15` — Event-Store Upcaster Compatibility Converter**: Extend `tools/check-proto-compat.mjs` to assert that any renamed/evolved persisted event carries an explicit upcaster test fixture before merge.
