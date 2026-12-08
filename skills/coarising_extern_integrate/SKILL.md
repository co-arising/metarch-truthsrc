---
name: coarising-extern-integrate
description: >-
  Unified outer-adapter integration lifecycle skill for co-arising 2.0 external
  contracts (HTTP/REST/XML/JSON, SFTP/file, and MQ/event-stream). Guides agents
  from counterparty doc / legacy code discovery through inbox drafting, offline
  simulation & counterparty-fixture drift verification (mock-externs-v2 +
  OuterAdapterWiringTckSpec), optional redacted live probing, human signoff,
  and strict truth/ landing (compile-v2 --strict-extern-protocol).
---

# co-arising 2.0 External Integration Lifecycle Skill (`Counterparty -> Verified Outer Adapter`)

Use this skill whenever you need to onboard, evolve, or verify an external dependency (`externContracts[].protocol`) across **HTTP**, **SFTP**, or **MQ** without fabricating wire contracts or polluting `truth/` with literal URLs or secrets.

## Progressive Pre-Read Map (Load On Demand)

> Never guess wire fields, error codes, SFTP paths, or MQ DLQ semantics from memory. Load only the reference file matching your current phase and transport:

| Reference File | When to Load | What It Governs |
| :--- | :--- | :--- |
| **`references/http_sftp_protocol.md`** | **Phase 1–3 (`http` / `sftp`)** | `externContracts[].protocol` YAML schema for HTTP & SFTP, `outcomeMapping`, `governance/counterparty-fixtures/`, `mock-externs-v2`, and `OuterAdapterWiringTckSpec` |
| **`references/mq_protocol.md`** | **Phase 1–3 (`mq`)** | `protocol.mq` schema (`channel`, `direction`, `ordering`, `delivery`, `ack`, `dlq`, `outbox`/`inbox`), `InMemoryMessageBroker`, and 6-case MQ Protocol TCK |
| **`references/live_probe_and_gates.md`** | **Phase 4–6 (Live Probe & Land)** | `verification.tier` progression (`unverified -> simulated -> counterparty-fixture -> live-probed`), non-secret evidence receipts, redaction rules, and `--strict-extern-protocol` gate codes |

---

## Hard Red Lines (Non-Negotiable)

1. **`urlKey` Red Line (Zero Literal Endpoints or Secrets in `truth/` & Evidence)**:
   - `protocol.endpoint.urlKey` MUST be a config key path (`[A-Za-z0-9_.-]+`, e.g. `p2b.server.url`, `mq.settlement.bootstrap`) — NEVER a literal URL, IP, port, or credential (`V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT`).
   - `protocol.verification.evidenceRef` MUST be a non-secret receipt path (e.g. `.truthsrc/extern-evidence/<extern>.json`) with zero literal URLs, tokens, or passwords (`V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID`).
2. **Uncertainty Grounding (L3 = Zero Fabrication)**:
   - Wire schemas, service codes, `outcomeMapping` return codes, idempotent-duplicate codes, SFTP path templates, and MQ DLQ/ordering rules are **L3 High-Uncertainty**.
   - Every `protocol` MUST cite either `legacyAnchor` (authoritative legacy file:line) or `counterpartyDocRef` (authoritative counterparty spec ref), plus a concise `description` (`V2_EXTERN_PROTOCOL_ANCHOR_REQUIRED`, `V2_EXTERN_PROTOCOL_DESCRIPTION_MISSING`).
   - If authoritative evidence is absent, STOP and ask the human for the counterparty specification or sandbox probe approval; never invent return codes.
3. **Independent Counterparty Oracle (No Self-Mocking)**:
   - Author mock responses outside `truth/` under `governance/counterparty-fixtures/*.yaml` directly from counterparty specs, then run `truthsrc mock-externs-v2 --validate-drift` to catch truth-vs-counterparty drift before codegen.
4. **Fail-Closed Default**:
   - Every `outcomeMapping` MUST terminate with `{ when: { default: true }, result: unknown|false }` (`V2_EXTERN_PROTOCOL_MISSING_DEFAULT`). Unknown wire codes, HTTP 500s, malformed bodies, unreachable brokers, and missing SFTP files MUST fail closed (`false` or failed `Future`).
5. **Typed Outer Boundary**:
   - Declare exact `params:` on `externContracts` so generated `*ExternPorts`, `ConnectorBackedOutboundConnectors`, and `*ConnectorPort` carry concrete Scala types with zero `Any` fallbacks.
6. **Query-First Low-Token Lookup Protocol (NEVER Dump Whole `canonical-v2.json`)**:
   - Before inspecting or wiring an external contract, use `truthsrc which-aggregates --story <Story>`, `truthsrc which-stories --aggregate <Agg>`, `truthsrc where-read --event <Event>`, and `truthsrc completeness-v2 --root . --format human` instead of reading `.truthsrc/canonical-v2.json` in full.

---

## 6-Phase Lifecycle Workflow

### Phase 1 — Discover (Authoritative Grounding)
- Collect authoritative inputs: counterparty OpenAPI/WSDL/XML/MQ spec, legacy client code (`legacyAnchor`), or sample anonymized payloads.
- Classify every field & return code as **L1 (confirmed)**, **L2 (inferred — needs human check)**, or **L3 (missing — blocking)**.
- Decide `transport` (`http` | `sftp` | `mq`), `ownerPort`, exact parameter types, `idempotencyKey`, `timeout`, `retries`, and (for MQ) `channel`, `direction`, `ordering`, `delivery`, `ack`, `dlq`.

### Phase 2 — Draft in Inbox (Non-Destructive Staging)
- Draft the candidate `externContracts` entry + `governance/counterparty-fixtures/<port>.yaml` in `.truthsrc/extern-inbox/` (or working branch) with `verification.tier: unverified`.
- Confirm every L3 item links to `legacyAnchor` or `counterpartyDocRef` and includes `description`.

### Phase 3 — Simulate & Verify (Zero Inner Akka / DB)
1. Compile with strict extern protocol gate:
   ```bash
   truthsrc compile-v2 --structures truth/<ctx>/structures --behaviors truth/<ctx>/behaviors \
     --out .truthsrc/canonical-v2.json --strict-lineage --strict-extern-protocol
   ```
2. Validate independent counterparty fixtures against canonical truth:
   ```bash
   truthsrc mock-externs-v2 --root . --validate-drift
   ```
3. Regenerate outer ports & locked tests (**NEVER** pass `--overwrite-cloze`):
   ```bash
   truthsrc generate-v2 --in .truthsrc/canonical-v2.json --out . --target scala-cqrs-play-service-v2 --package <pkg> --with-scaffold
   truthsrc emit-tests-v2 --in .truthsrc/canonical-v2.json --out . --target scala-cqrs-play-service-v2 --package <pkg>
   ```
4. Implement the connector `@cloze` slot under `handwritten/scala/<pkg>/infrastructure/connectors/<Port>ConnectorImpl.scala` and ensure `HandwrittenBindingsModule` activates `ConnectorBackedOutboundConnectors`.
5. Run fast outer-adapter TCKs in isolation (zero Akka/Mongo/PG):
   ```bash
   sbt -batch "testOnly *ConnectorProtocolTckSpec *OuterAdapterWiringTckSpec"
   ```
6. Upgrade `verification.tier` to `simulated` (or `counterparty-fixture` once `mock-externs-v2 --validate-drift` passes with 0 drift).

### Phase 4 — Optional Live Probe (Sandbox / UAT Only)
- Only when the user explicitly authorizes a sandbox/UAT probe (see `references/live_probe_and_gates.md`).
- Inject endpoints strictly via runtime config/env (`-D<urlKey>=...`), never in `truth/`.
- Write a **redacted, non-secret** JSON receipt to `.truthsrc/extern-evidence/<extern>.json` (hashes, HTTP status, matched returnCode field, timestamp — zero URLs, tokens, or PII).

### Phase 5 — Human Verdict
- Present a concise diff summary to the human reviewer:
  - `externContracts` protocol contract (`description`, `urlKey`, `outcomeMapping` / `sftp` / `mq` block)
  - Counterparty fixture drift report (`mock-externs-v2 --validate-drift`)
  - `*ConnectorProtocolTckSpec` + `OuterAdapterWiringTckSpec` pass counts
  - Redacted live-probe receipt (if `tier: live-probed`)
- Record `verification.approvedBy` and `verification.verifiedAt` ONLY after human signoff.

### Phase 6 — Land
- Move/commit the verified `externContracts` block in `truth/<ctx>/structures/*.yaml`, independent fixtures in `governance/counterparty-fixtures/`, and redacted receipt in `.truthsrc/extern-evidence/`.
- Re-run `compile-v2 --strict-lineage --strict-extern-protocol`, `verify-v2 --strict`, and `scorecard-v2`.
