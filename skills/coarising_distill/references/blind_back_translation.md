# Layer 1 & Layer 2 Completeness Audit — Blind Back-Translation Protocol

> Load this file during **Phase 3.2 (Completeness & Blind Back-Translation Witness)** — immediately after `compile-v2` + Z3 returns `[PASS]`, and before business signoff or code generation.
>
> **Honest Ceiling ("No Silent Gaps")**: Neither Z3 nor lineage checks can prove a PRD missed nothing — they only check rules that were *written* into `truth/`. The goal of Layer 1 + Layer 2 is to turn every unwritten or distorted requirement into a **named item with a count and an owner**.

---

## 1. Two-Layer Completeness Workflow

| Layer | Question Answered | Mechanism | Output Artifact |
| :--- | :--- | :--- | :--- |
| **Layer 1 · Structural Completeness** | Did we leave any declared command, event, state field, story, ReadModel route, waiver, or extern half-wired inside `truth/`? | Deterministic read-only `truthsrc completeness-v2` (also auto-emitted by `compile-v2 --out-signoff`) | `signoff/completeness-report.md` + `.json` |
| **Layer 2 · Blind Back-Translation** | Did distillation silently drop or distort requirements that existed in the **original PRD** (`docs/prd.md`) and never entered `truth/` at all? | Isolated blind reconstruction from PRD-stripped `signoff/blind-prd-draft.md` + clause-by-clause delta audit (`truthsrc back-translate-v2 --diff-prd`) | `signoff/blind-prd.md` + `signoff/back-translation-delta.md` |

---

## 2. Strict Anti-Leakage Protocol (Why Isolation Matters)

If the same agent that just read `docs/prd.md` tries to "pretend it forgot the PRD", hindsight bias causes it to hallucinate missing rules back into its summary — completely defeating the check.

**Non-Negotiable Isolation Rules:**
1. **Generate the sanitized blind input packet first** (strips `prdRequirements`, `prdRefs`, `prdCoverage`, `legacyAnchor`, and `counterpartyDocRef` automatically, verified by `leakCheck.passed === true`):
   ```bash
   truthsrc back-translate-v2 \
     --canonical .truthsrc/canonical-v2.json \
     --out-md signoff/blind-prd-draft.md \
     --out-json signoff/blind-prd-packet.json \
     --format human
   ```
2. **Spawn a fresh, isolated blind subagent** (zero shared chat history, zero access to `docs/prd.md`, `truth/`, or legacy code):
   - **Allowed input**: ONLY `signoff/blind-prd-draft.md` (and optionally `signoff/ac/*.md` / `signoff/tables/*.md` if checking detailed guard boundaries).
   - **Forbidden inputs**: `docs/prd.md`, `truth/structures/*.yaml`, `signoff/prd-coverage.md`, git history, or any conversation transcript from Phase 0–3.
   - **Prompt contract for the blind subagent**:
     > *"You are a product analyst who has NEVER seen the original PRD. Read ONLY `signoff/blind-prd-draft.md` and rewrite it as a concise, plain-language Business PRD (`signoff/blind-prd.md`) in the product's language (ZH or EN). Rules: (1) State ONLY behaviors, endpoints, views, rejections, and automations explicitly present in the draft. (2) Explicitly list anything marked `NOT IMPLEMENTED`, `no HTTP route`, or `open hotspot` as NOT working yet. (3) NEVER invent or extrapolate requirements that are not written in the draft."*
3. **Run the deterministic clause-by-clause delta audit** comparing the original PRD against the blind back-translated PRD:
   ```bash
   truthsrc back-translate-v2 \
     --diff-prd docs/prd.md \
     --blind-prd signoff/blind-prd.md \
     --out-md signoff/back-translation-delta.md \
     --out-json signoff/back-translation-delta.json \
     --format human
   ```
   *(Quick baseline when no subagent is available yet: omit `--blind-prd` and pass `--canonical .truthsrc/canonical-v2.json` directly to run a deterministic draft-vs-PRD diff immediately.)*

---

## 3. Five-Disposition Adjudication Rubric (Zero Silent Skips)

Walk through **every** `candidate-missing` (< 20% overlap) and `needs-review` (20%–44% overlap) clause in `signoff/back-translation-delta.md` and assign exactly one disposition:

| Disposition | Meaning | Required Follow-Up Action |
| :--- | :--- | :--- |
| **`MISSING`** | Real business requirement in `docs/prd.md` was silently dropped during distillation | Encode in `structures/*.yaml` + `behaviors/**/*.ears` and re-run `compile-v2` (Phase 3) |
| **`DISTORTED`** | Requirement entered `truth/` with wrong boundary, weakened guard, wrong role, or missing HTTP query route | Fix the `.ears` rule / `structures/*.yaml` contract and re-verify with Z3 |
| **`DEFERRED`** | Intentionally postponed to a later milestone | Mark `status: deferred` on the story / `disposition: deferred` in `prdRequirements` so `completeness-report.md` & `prd-coverage.md` record it honestly |
| **`OUT-OF-SCOPE`** | Pure UI styling, prose background, or non-functional note owned outside this Bounded Context | Record rationale in `prdRequirements` (`disposition: out-of-scope`) or signoff notes |
| **`COVERED`** | Synonym/paraphrase false positive — semantically covered by an existing rule | Cite the exact `slice#ruleId` or `story#ruleId` in the delta worksheet |

---

## 4. Plain-Language Handoff to the PM / Product Owner

When summarizing Layer 1 + Layer 2 findings to a PM, follow `references/discovery_and_uncertainty.md` §1.3 (zero compiler jargon):
- Report the **3 concrete numbers** in plain language:
  1. **Structural holes found** (e.g. *「有 10 个内部统计视图目前没有对外查询页面/接口、2 个故事尚未写入可执行规则」* — from `signoff/completeness-report.md`).
  2. **Candidate missing PRD clauses** (e.g. *「把真源盲回译成业务说明后与原 PRD 逐句比对，发现 4 处原需求未出现在当前规格中」* — from `signoff/back-translation-delta.md`).
  3. **Potential semantic drift** (e.g. *「3 处边界条件表述存在偏差，需确认以哪版为准」*).
- Never auto-close a `MISSING` or `DISTORTED` item without fixing `truth/` or obtaining an explicit PM `DEFERRED` / `OUT-OF-SCOPE` signoff.
