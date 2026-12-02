# Discovery, Compliance & Uncertainty Grounding Playbook (Bundled with `coarising-distill`)

> Load this file during **Phase 0 (Big-Picture Divergence)** and **Phase 3.5 (Packaging Decision Gate)**. It defines how to rate uncertainty across truth artifacts, close high-uncertainty gaps with authoritative evidence or human confirmation, scan industry compliance drivers, and interview PMs without exposing DDD/compiler jargon.

---

## 1. Uncertainty Rating & Evidence-Closing Protocol (不确定性评级与依据闭环)

Before writing YAML or EARS for any PRD section, classify every truth item into **L1 / L2 / L3** and apply the matching grounding rule. **NEVER fabricate high-uncertainty details to make the compiler pass.**

| Rating | Definition | Typical Truth Elements | Mandatory Grounding Action |
| :--- | :--- | :--- | :--- |
| **L1 — Low** | Directly derivable from the PRD with unambiguous business semantics | Aggregate/command/event names, basic field types, standard CRUD happy paths, direct `stateField:`/`eventField:` readModel mappings, default monolith BC draft | Draft directly; rely on `compile-v2` + Z3 to catch structural inconsistencies. |
| **L2 — Medium** | PRD is silent or brief, but safe industry defaults exist that only require PM confirmation | Batch vs. individual granularity, deadline/auto-trigger behavior, policy version snapshot freeze, stream vs. batch refresh cadence, standard role visibility, multi-slice file split | Propose concrete plain-language options (with a recommended default) via the PM Radar below; encode after confirmation. |
| **L3 — High** | **Zero-guesswork zone**: inventing values causes silent runtime bugs, protocol mismatch, legal violations, or financial loss | 1. **External wire protocols (HTTP / SFTP / MQ)** (`externContracts[].protocol`: `description`, bare config `urlKey` [NEVER literal URL/secret], `counterpartyDocRef`/`legacyAnchor`, HTTP service codes / XML-JSON envelopes / `outcomeMapping` + mandatory `default: unknown\|false`, SFTP `op` & relative `remotePath`, MQ `channel`/`direction`/`ordering`/`delivery`/`ack`/`dlq`/`outbox`/`inbox`, `idempotencyKey`, timeouts/retries)<br>2. **Derived rules & reference dictionaries** (`readModels[].fields[].examples`, `externContracts[].examples`: bank/error code lookup tables, user-facing error copy, rounding/pricing formulas, legacy quirks)<br>3. **Statutory compliance & privacy** (`compliance`: `erasureRequired`, `piiStrategy`, `dataResidency`, retention years, `legalSignoff`)<br>4. **Irreversible money / `UNKNOWN` & failure semantics** (manual-intervention dead-end vs. bubble-up fail, retry vs. reconcile, compensation red lines)<br>5. **Authorization & isolation boundaries** (`authz`, `rowScope`, org-tree `external-pdp`, `requiresEntitlement`, maker-checker / SoD)<br>6. **Unresolved PRD contradictions or Z3 A/B Clarification Cards** | **MUST close with grounded evidence BEFORE locking truth:**<br>1. **Search / cross-check first**: inspect workspace API specs, OpenAPI/WSDL/XML/MQ docs, reference-data seed files, legal policies, or legacy source code (attach `counterpartyDocRef` or `legacyAnchor` `file:line`).<br>2. **If no authoritative material exists**: STOP and ask the human via §3.1 below to **either supply the counterparty spec/table OR reply directly with the definite rule**.<br>3. **Until confirmed**: record an explicit `eventFlow.hotspots` item with `status: open, blocking: true` so the compiler blocks premature codegen (or stage confirmed-only fields with `verification: { tier: unverified }` and hand off to `coarising-extern-integrate` once counterparty docs arrive). **NEVER** invent fake `protocol` blocks, literal endpoints, fake error messages, or guessed `outcomeMapping` codes. |

### How to Request Missing L3 Evidence from the Human

Group all missing L3 items into one concise checklist (plain language, no compiler jargon):
1. **State what is uncertain and why it matters** (e.g. *"The PRD mentions notifying EAMS after SFTP upload, but does not specify the service code, XML fields, or which error code means 'already notified'"*).
2. **Offer two paths to close it**:
   - **Provide source material** (e.g., interface spec doc, SQL seed / error dictionary, existing repo path), OR
   - **Reply directly** with the exact answer (or explicitly defer as an open blocking hotspot until the partner confirms).
3. **Record the provenance**: once answered, persist the decision in `eventFlow.hotspots` (`status: resolved`, `resolution: "<date + source/decision>"`) or `compliance.obligations`.

---

## 2. Mandatory Architecture-Shaping & Industry Compliance Discovery (Phase 0)

Before authoring YAML or EARS, proactively identify **the product's industry, operating region(s), and mandatory drivers** that force costly rewrites if missed early. Always speak in **plain PM / business language**, propose industry-standard options, and flag statutory items for legal counsel confirmation:

1. **Industry & Jurisdiction Regulatory Scan (L3)**:
   - Detect industry × region (China / EU / US / Global × Finance/Wealth, Education/Certification, Media, Healthcare, HR/Enterprise, E-commerce).
   - **Personal Data & Privacy (PIPL / GDPR / CCPA)**: informed consent, minimal collection, sensitive PII (ID card, phone, bank card, biometrics, minors), masked display.
   - **CRITICAL for Event Sourcing — Deletion / Account Cancellation vs. Immutable Audit Log**:
     Ask plainly: *「如果用户以后注销账号、撤回同意、或者超过法定留存年限，系统要不要支持把个人敏感信息彻底删除或匿名化？」*
     If YES, **NEVER store raw PII inside immutable domain events** — set `compliance.erasureRequired: true` + `piiStrategy: pii-vault` (or `crypto-shredding`) and store `sensitivity: tokenized-pii` references (`piiTokenRef`) instead of raw `sensitivity: pii` (enforced by `V2_COMPLIANCE_RAW_PII_IN_IMMUTABLE_EVENT`).
   - **Data Residency & Cross-Border Transfer**: if domestic and overseas users coexist, ask whether personal data must be physically isolated by region (`dataResidency`).
   - **Industry Statutory Rules**:
     - *Finance / Payments / Wealth*: exact fixed-point conservation, AML / maker-checker, 5–10y statutory retention, never blindly compensate on `UNKNOWN`.
     - *Media / Certification / Licensing*: real-name KYC, version-pinned regulation/exam archives, tamper-proof audit trail, revocation & downstream sync.
     - *Healthcare*: clinical audit trail, patient consent revocation, break-glass access logs.
     - *HR / Enterprise*: org-hierarchy dynamic RBAC (`external-pdp`), separation of duties, statutory retention.
   - **Persist every agreed regulatory alignment** in top-level `compliance:` (`industry`, `jurisdictions`, `dataResidency`, `erasureRequired`, `piiStrategy`, `retentionPolicy`, `obligations` with `legalSignoff: pending-counsel | approved`).
2. **High-Impact Architectural Drivers**:
   - **Data Sovereignty & PII Lifecycle** (audit retention vs. right-to-erasure → PII tokenization).
   - **Irreversible Money / External Side Effects** (`three-phase-reconcile`, never auto-retry/refund on `UNKNOWN`).
   - **Concurrency & Scale Bottlenecks** (hot-aggregate 1-vs-N split, seat/inventory oversell guard, bounded chunked batch fan-out).
   - **Multi-Tenant / Org Hierarchy Isolation** (`rowScope`, `external-pdp` org-unit scoping).
   - **Legal Evidence & Non-Repudiation** (version pinning of policies/contracts/exam papers, append-only audit events).

---

## 3. PM-Language PRD Interrogation Radar (What PRDs Almost Always Omit)

Silently scan the PRD against these **10 blind-spot dimensions** (with default uncertainty ratings). Ask only about applicable items missing from the PRD, grouped into a concise numbered checklist in **plain business language** — NEVER say *"sourceAggregate"*, *"contextParams"*, *"ReadModel"*, or *"Aggregate split"*:

| # | Blind Spot Dimension | Uncertainty | Ask the PM / User in Plain Language | Where You Encode the Answer |
| :--- | :--- | :---: | :--- | :--- |
| **1** | **Batch vs. Individual & Partial Failure** | L2–L3 | 「一个批次涉及多个人/多笔单时，是各自独立推进和重试，还是整批绑定？如果 500 条里 2 条失败、1 条超时未知，要不要只单独补发或查证那几条？」 | Split batch vs. item aggregates or batch counters; `pipelines.admission`; `failed`/`pending` events |
| **2** | **Deadlines, Timezones & Auto-Triggers** | L2 | 「有哪些事不是人点按钮，而是到点自动发生（截止关闭、提前提醒、超时收口）？超时后是整批失败、还是停在人工核实？跨时区按什么口径？」 | `roles` (`kind: scheduler`); `aggregates.deadlines` or effect-clamped timeout commands; injected clock (`today`/UTC epoch ms) |
| **3** | **Policy / Version Snapshot Freeze** | L2 | 「规则、费率、考卷或限额以后改版时，已经发布/成交的旧批次是按『当时发布的老标准』留档，还是跟着新标准变？」 | Immutable version/snapshot fields on aggregate/event (`regulationVersion`, `passingScore`) |
| **4** | **Screen Data Provenance & Lookup Copies** | L2–L3 | 「页面/报表上展示的每一列数字、状态、简称和失败文案分别是哪一步产生的？银行简称、错误提示语等字典有没有权威对照表？」 | `readModels[*].fields[*].source` + `examples` (for `derived:*`) + `readModels[*].queries` |
| **5** | **Real-Time vs. Cut-off Batch Cadence** | L2 | 「哪些结果需要用户操作完秒级立刻看到，哪些是集中跑批（如批量导入、日终切批、T+1 对账上报）？」 | `bindings/*-readside.yaml` (`refreshMode: stream \| batch \| hybrid`); `pipelines` |
| **6** | **Privacy, Anti-Leak & Role Visibility** | L3 | 「哪些信息属于个人隐私（身份证/银行卡/手机号）或机密？哪些页面或公开查询口绝不能透出这些字段？」 | `readModels.visibleTo`, `rowScope`, `fields[*].sensitivity` (`public \| internal \| pii \| secret \| tokenized-pii`) |
| **7** | **Authorization, SoD & Org Isolation** | L3 | 「按钮是固定角色就能点，还是按机构/归属或动态规则判断？有没有『自己不能审自己 / 超额需复核 / 必须持证才能发』的硬规矩？」 | `ports.operations.authz` (`auth-core`/`resource-policy`/`external-pdp`/`requiresEntitlement`); maker-checker rules in `.ears` |
| **8** | **Audit Trail, `UNKNOWN` & Revocation** | L3 | 「监管抽查需要追溯哪些留痕？外部系统超时没返回时是先标『待查证』还是重试？事后发现误发能否吊销/冲正（保留痕迹不物理删除）？」 | Append-only audit events (`waiveLineage: audit-only`); `three-phase-reconcile`; `Revoke*` commands |
| **9** | **External Interface Wire Contracts (HTTP / SFTP / MQ)** | **L3** | 「对接外部系统（如银行/EAMS/SFTP/三方支付/消息队列）的接口文档或协议规范有吗？传输走 HTTP、SFTP 还是 MQ？具体怎么判定成功、重复提交算不算成功、超时和未知码怎么处理？若走 MQ，Topic/死信队列与顺序/至少一次语义是什么？」 | `externContracts[].protocol`（按 §3.1 清单采集：`description`, `transport`, `urlKey`, `wire`, `sftp`, `mq`, `outcomeMapping`, `idempotencyKey`, `counterpartyDocRef`/`legacyAnchor`, `verification`）+ `bindings/*-effects.yaml`；深化与对手方 Fixture 对齐交 `coarising-extern-integrate` |
| **10** | **Headless Batch & Legacy Quirks** | **L3** | 「后台跑批流程里有没有已知的历史特殊约定（如特定短信标题、空批怎么收口、部分渠道特殊字段或排序截断规则）？是要原样保留还是顺便修正？」 | `eventFlow.hotspots` (record decision); `behaviors/application/*.{story,integration}.ears`; L2 effects/clozes |

### 3.1 External System Protocol Collection Checklist (`HTTP / SFTP / MQ`, L3 Zero-Fabrication)

Whenever the PRD mentions calling, uploading to, or exchanging events with any external system, collect this minimum inventory **before locking Phase 1** (ask in plain language; if counterparty docs are still pending, record a blocking `eventFlow.hotspots` entry and do NOT guess wire codes):

1. **Common Grounding (Required for every `externContracts[].protocol`)**:
   - **Business purpose (`description`)**: 1-sentence summary of what this external call/file/message does (mandatory under `--strict-extern-protocol`).
   - **Authoritative source (`counterpartyDocRef` or `legacyAnchor`)**: interface spec version/URL-free doc ID (e.g. `counterparty-spec://partner-v2.1`) or legacy `file:line` (mandatory under `--strict-extern-protocol`).
   - **Config key only (`endpoint.urlKey`)**: HOCON config key name (e.g. `eams.server.url`, `ftp.host`, `mq.settlement.bootstrap`) — **NEVER** paste literal URLs, IPs, ports, or credentials into `truth/`.
   - **Typed parameters (`params`)**, **`idempotencyKey`**, **`timeout`**, **`retries`** (`max`, `backoff`), and initial **`verification: { tier: unverified }`** (upgraded later by `coarising-extern-integrate`).
2. **If `transport: http` (REST / JSON / XML / SOAP)**:
   - HTTP `method`, relative `path` or partner `serviceCode`, `wire.format` (`json | xml | text`), `wire.envelope` & `wire.bodyFields`.
   - Ordered first-hit `outcomeMapping`: primary success code (`result: true`), **idempotent-duplicate code** (`result: true, semantics: idempotent-duplicate`), explicit business rejection codes (`result: false`), and **mandatory fail-closed terminator** `{ when: { default: true }, result: unknown | false }`.
3. **If `transport: sftp` (Batch File Exchange)**:
   - `sftp.op` (`upload | download | exists`), safe relative `sftp.remotePath` template (no leading `/` or `..`), file format (`wire.format: file`), delimiter/encoding/empty-file convention.
4. **If `transport: mq` (Kafka / RabbitMQ / RocketMQ / Event Stream)**:
   - `mq.channel` (logical topic/queue/stream name — never a broker URL), `mq.channelKind` (`topic | queue | stream`), `mq.direction` (`produce | consume | request-reply`).
   - `mq.ordering` (`partition-key | fifo | none`) + `mq.partitionKeyField`, `mq.delivery` (`at-least-once | at-most-once | exactly-once-outbox`), `mq.ack` (`manual-after-commit | auto | broker-confirm`).
   - **`mq.dlq`** (`{ channel, maxRedeliveries >= 1 }`) — **mandatory** whenever `direction: consume` or `delivery: at-least-once`.
   - Optional `mq.outbox` (`tableKey`, `aggregateIdField`) / `mq.inbox` (`dedupKeyField`, `ttl`) + `outcomeMapping` for broker acks.
5. **Two-Stage Handoff (`coarising-distill` → `coarising-extern-integrate`)**:
   - **During PRD distillation (`coarising-distill`)**: capture confirmed protocol contracts in `truth/<ctx>/structures/*.yaml` with `verification: { tier: unverified }`, or log open blocking `hotspots` where counterparty specs are missing.
   - **After counterparty specs arrive (`coarising-extern-integrate`)**: author independent `governance/counterparty-fixtures/*.yaml`, verify 0 drift via `truthsrc mock-externs-v2 --root . --validate-drift`, run `*ConnectorProtocolTckSpec` + `OuterAdapterWiringTckSpec`, upgrade `verification.tier` (`simulated` → `counterparty-fixture` → optional redacted `live-probed`), and land with `compile-v2 --strict-extern-protocol`.

---

## 4. Phase 3.5 — Context Mapping & Bounded Context Packaging Gate

**NEVER jump straight from Subdomain truth to `truthsrc generate-v2` without confirming how Subdomains map to deployable Bounded Contexts (services).** Translate the trade-off into team ownership, release cadence, and failure isolation:

1. **Option A — All-in-One Monolith (Default for MVP, Pilot & Small Teams)**:
   - Package all subdomains into **1 single deployable Play/sbt service** (`--packaging monolith --bc <appName> --canonicals a.json,b.json,...`), sharing one `ApplicationBootstrap` / `conf/routes` / `build.sbt` with zero cross-service RPC/ACL overhead. Subdomain truth remains cleanly separated in `truth/<subdomain>/` for future splitting with zero truth rewrites.
   ```bash
   truthsrc generate-v2 --generator scala-cqrs-play-service-v2 --packaging monolith --bc <appName> --canonicals a.json,b.json,... --out . --package <pkg>
   truthsrc emit-tests-v2 --target scala-cqrs-play-service-v2 --in .truthsrc/bc-<appName>-canonical-v2.json --out . --package <pkg>
   ```
2. **Option B — Multi-BC Split (For Multi-Team / Independent Scaling)**:
   - Group subdomains into separate `boundedContexts` in `truth/domain-map.yaml` and confirm every cross-BC integration pattern (`ACL` default, `OHS/PL`, `Conformist`, or `Shared Kernel`).
   ```bash
   truthsrc generate-v2 --generator scala-cqrs-play-service-v2 --domain-map truth/domain-map.yaml --bc <bcName> --canonicals a.json,b.json --out services/<bcName> --package <pkg>
   ```
3. **Single-Subdomain Project**:
   ```bash
   truthsrc generate-v2 --generator scala-cqrs-play-service-v2 --in .truthsrc/canonical-v2.json --out . --package <pkg>
   truthsrc emit-tests-v2 --target scala-cqrs-play-service-v2 --in .truthsrc/canonical-v2.json --out . --package <pkg>
   ```
