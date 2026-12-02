# Advanced Contracts, Pipelines & Multi-Slice Patterns (Bundled with `coarising-distill`)

> Load this file when distilling **external wire protocols**, **derived ReadModel examples / secondary queries**, **server-synthesized story parameters**, **durable batch pipelines**, or **multi-slice contexts**. All schemas below are verified directly against `lib/v2/structure-loader.mjs`, `lib/v2/lineage.mjs`, `lib/v2/readside-binding.mjs`, and `lib/v2/test-emitter/`.

---

## 1. External Protocol Contracts & Local Predicate Examples (`externContracts[]`)

> **Uncertainty Warning (L3)**: NEVER fabricate `protocol` endpoints, service codes, XML/JSON wire fields, MQ channels/DLQs, or `outcomeMapping` codes. Populate `protocol` ONLY from authoritative API/MQ docs, legacy code anchors, or explicit human answers (see `references/discovery_and_uncertainty.md` §3.1); otherwise omit `protocol` and log a blocking hotspot until confirmed. Once counterparty specs are ready for independent fixtures, drift checking, or sandbox probing, hand off to **`coarising-extern-integrate`**.

### 1.1 `externContracts[].protocol` (HTTP / SFTP / MQ Wire Contract → Connector TCK)

Drives strongly-typed `*ExternPorts`, connector `@cloze` context packs, HOCON `service.conf` key checks, `mock-externs-v2 --validate-drift`, and adversarial Connector Protocol TCK generation (HTTP/XML/JSON, embedded SFTP, and embedded zero-dependency `InMemoryMessageBroker` MQ 6-case TCK):

```yaml
externContracts:
  # 1) HTTP + XML/JSON example (structured first-hit outcomeMapping + strict-extern-protocol metadata)
  - name: eamsPurchaseNotifyAccepted
    ownerPort: PurchasePipelinePort
    params:
      - fileName: String
      - filePath: String
    protocol:
      description: "Notify EAMS batch gateway (F0100019) that the purchase request file is ready on SFTP."
      transport: http                       # Required: http | sftp | mq
      endpoint:
        urlKey: eams.server.url             # Required: HOCON config key ONLY ([A-Za-z0-9_.-]+); NEVER literal URL/secret!
        method: POST                        # Optional: HTTP method
        path: /api/notify                   # Optional: relative path
        serviceCode: "F0100019"             # Optional: partner transaction/service code
      wire:
        format: xml                         # json | xml | file | text | avro | protobuf
        envelope: [serviceCode, channel, channelSerialNumber, transDate, transTime]
        bodyFields: [appSsvFileName, appSsvFilePath]
      outcomeMapping:                       # Ordered first-hit; MUST end with { when: { default: true }, result: unknown|false }
        - when: { field: returnCode, eq: "000000" }
          result: true                      # true | false | unknown
        - when: { field: returnCode, in: ["EA000577", "FUNDSSV001"] }
          result: true
          semantics: idempotent-duplicate   # Optional semantic tag for TCK
        - when: { default: true }
          result: unknown
      idempotencyKey: channelSerialNumber
      timeout: 15s
      retries: { max: 3, backoff: exp }
      legacyAnchor: "ExternalAPIConstants.java:34"                # Required (or counterpartyDocRef) under --strict-extern-protocol
      counterpartyDocRef: "counterparty-spec://eams-f0100019-v2"  # Authoritative spec ref (no literal URL/secrets)
      verification:
        tier: unverified                    # unverified -> simulated -> counterparty-fixture -> live-probed

  # 2) SFTP example (generates real embedded SSH/SFTP TCK positive/negative file tests)
  - name: ftpRequestFileTransferred
    ownerPort: PurchasePipelinePort
    params:
      - batchNumber: BatchNumber
    protocol:
      description: "Upload purchase request batch file to counterparty SFTP dropbox."
      transport: sftp
      endpoint:
        urlKey: ftp.host                    # Host config key ONLY (port/user/key via runtime config)
      wire:
        format: file
      sftp:
        op: upload                          # upload | download | exists
        remotePath: "purchase/request/{batchNumber}.txt"  # Safe relative path ONLY (no leading "/" or "..")
      timeout: 30s
      retries: { max: 3, backoff: exp }
      legacyAnchor: "SftpCommand.java:18"
      verification:
        tier: unverified

  # 3) MQ / Event-Stream example (generates 6-case InMemoryMessageBroker MQ Protocol TCK)
  - name: settlementEventPublished
    ownerPort: SettlementBus
    params:
      - eventId: EventId
      - accountId: String
    protocol:
      description: "Publish settlement clearing event to downstream MQ topic with partition-key ordering and DLQ."
      transport: mq
      endpoint:
        urlKey: mq.settlement.bootstrap     # Config key ONLY (never literal kafka:// or amqp:// URL)
      wire:
        format: json                        # json | xml | avro | protobuf
        envelope: [eventId, traceId]
        bodyFields: [accountId]
      mq:
        channel: "settlement.events.v1"     # Logical topic/queue/stream name (never a URL)
        channelKind: topic                  # topic | queue | stream (default: topic)
        direction: produce                  # Required: produce | consume | request-reply
        ordering: partition-key             # partition-key | fifo | none
        partitionKeyField: accountId
        delivery: at-least-once             # Required: at-least-once | at-most-once | exactly-once-outbox
        ack: manual-after-commit            # manual-after-commit | auto | broker-confirm
        dlq:                                # REQUIRED when direction=consume OR delivery=at-least-once
          channel: "settlement.events.v1.dlq"
          maxRedeliveries: 3                # Integer >= 1
        outbox:                             # Optional transactional outbox linkage
          tableKey: outbox.settlement
          aggregateIdField: accountId
        inbox:                              # Optional idempotent consumer dedup linkage
          dedupKeyField: eventId
          ttl: 7d
      outcomeMapping:
        - when: { field: ackStatus, eq: "ACKED" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: eventId
      timeout: 5s
      retries: { max: 3, backoff: exp }
      counterpartyDocRef: "counterparty-spec://clearing-mq-v1#settlement-events"
      verification:
        tier: unverified
```

**Hard Compiler Gates (`compile-v2` & `--strict-extern-protocol`)**:
- **Transport & Endpoint**: `V2_EXTERN_PROTOCOL_INVALID` / `V2_EXTERN_PROTOCOL_INVALID_TRANSPORT` (`http | sftp | mq`); `V2_EXTERN_PROTOCOL_MISSING_URL_KEY` / `V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT` / `V2_EXTERN_PROTOCOL_INVALID_URL_KEY` (bare HOCON key only — never `http://`, `sftp://`, `kafka://`, `amqp://`, or `@`).
- **Outcome Mapping**: `V2_EXTERN_PROTOCOL_INVALID_OUTCOME` / `V2_EXTERN_PROTOCOL_MISSING_DEFAULT` (non-empty `outcomeMapping` MUST terminate with `{ when: { default: true }, result: unknown|false }`).
- **SFTP**: `V2_EXTERN_PROTOCOL_INVALID_SFTP_OP` (`upload | download | exists`), `V2_EXTERN_PROTOCOL_INVALID_SFTP_PATH` (no leading `/` or `..`).
- **MQ**: `V2_EXTERN_PROTOCOL_MISSING_MQ_BLOCK` (requires `mq.channel`), `V2_EXTERN_PROTOCOL_INVALID_MQ_DIRECTION`, `V2_EXTERN_PROTOCOL_INVALID_MQ_DELIVERY`, `V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ` (required whenever `direction: consume` or `delivery: at-least-once`).
- **Strict Grounding & Evidence (`--strict-extern-protocol`)**: `V2_EXTERN_PROTOCOL_DESCRIPTION_MISSING` (`protocol.description` required), `V2_EXTERN_PROTOCOL_ANCHOR_REQUIRED` (`legacyAnchor` or `counterpartyDocRef` required), `V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID` (`live-probed` requires redacted non-secret `evidenceRef` + human `approvedBy`).

> **Next Step for Outer Integration**: Hand off all `externContracts[].protocol` items to **`coarising-extern-integrate`** to author independent `governance/counterparty-fixtures/*.yaml`, check 0 drift with `truthsrc mock-externs-v2 --root . --validate-drift`, run `*ConnectorProtocolTckSpec` + `OuterAdapterWiringTckSpec`, and upgrade `verification.tier`.

### 1.3 `prdRequirements` & `prdRefs` (Bidirectional PRD ↔ Truth Coverage → `signoff/prd-coverage.md`)

When distilling from a raw PRD (`docs/prd.md`), declare a `prdRequirements` manifest in `structures/*.yaml` and attach `prdRefs: [REQ-...]` on every `useCases[]`, `stories[]` (or `waivePrdRef: technical-prerequisite|compliance-derived`), and optional `readModels[]` / `eventFlow.hotspots[]`:

```yaml
prdRequirements:
  sourceFile: docs/prd.md
  sourceSha256: "<sha256-of-docs-prd-md>"   # Auto-flags V2_PRD_SOURCE_DRIFT if docs/prd.md changes
  nonRequirementLines:                       # Optional ranges of pure background/glossary text
    - [1, 8]
  items:
    - id: REQ-001
      section: "2.1 Cash Fund Purchase"
      summary: "Single purchase amount must be >= 100 CNY and within daily quota."
      priority: must                         # must | should | out-of-scope
      disposition: covered                   # covered | deferred | out-of-scope
      lineRange: [10, 16]                    # Exact 1-based line range in docs/prd.md
    - id: REQ-002
      section: "3.4 Mobile Push"
      summary: "Send app push notification after settlement."
      priority: should
      disposition: deferred
      reason: "Deferred to phase 2 per PM confirmation."
      lineRange: [40, 44]
```

**Hard Compiler Gates (`compile-v2 --strict-prd-coverage`)**:
- `V2_PRD_SOURCE_DRIFT`: `docs/prd.md` is missing or its SHA-256 differs from `sourceSha256`.
- `V2_PRD_LINE_RANGE_OUT_OF_BOUNDS`: `item.lineRange` falls outside `sourceFile`'s actual line count.
- `V2_PRD_UNCOVERED_REQUIREMENT`: an item marked `disposition: covered` is referenced by 0 Truth units.
- `V2_PRD_UNKNOWN_REF`: a `prdRefs` entry points to an undeclared `REQ-*` ID.
- `V2_PRD_ORPHAN_TRUTH`: a `useCase` or `story` has neither `prdRefs` nor `waivePrdRef`.
- `signoff/prd-coverage.md` also lists every **unmapped substantive PRD line** so a human reviewer can verify in 10 seconds that no half-sentence was skipped.

### 1.2 `externContracts[].examples` (Local Validation Predicates → Predicate TCK)

For pure local predicates (no remote `protocol`), declare structured boundary samples to lock generated TCK assertions:

```yaml
externContracts:
  - name: salaryCardWellFormed
    ownerPort: SalarySavingPortal
    params:
      - salaryCard: String
    examples:
      - { label: "valid 16-digit card", args: ["6222021234567890"], expected: true }
      - { label: "too short card rejected", args: ["12345"], expected: false }
```

---

## 2. ReadModel Derived Examples, Secondary Queries & Cross-Aggregate Subscriptions

### 2.1 `readModels[].fields[].examples` (Locks `derived:*` Projection TCK)

> **Uncertainty Warning (L3)**: Lookup tables (bank aliases, error messages, status labels) and accumulation rules MUST come from authoritative dictionaries/specs/human input — never invented.

Attach `examples:` on any `source: derived:<reason>` field so `emit-tests-v2` asserts real projection behavior (stateless lookup via `eventFields`, or stateful fold via `given` + `eventFields`):

```yaml
readModels:
  - name: plan-tally-view
    sourceAggregate: DailyQuotaReservation
    # Cross-aggregate subscriptions use "<Aggregate>.<Event>" syntax!
    sourceEvents:
      - UserQuotaReserveFailed
      - PurchaseBatchExecution.ResponseItemSuccessRecorded
      - PurchaseBatchExecution.ReconfirmItemSettled
    visibleTo: [Customer]
    rowScope: self
    fields:
      - name: customerId
        type: CustomerId
        source: eventField:UserQuotaReserveFailed.customerId
      - name: totalAmount
        type: AmountDecimal
        source: derived:sum-of-success-amounts
        examples:
          - name: accumulate totalAmount on purchase success
            event: PurchaseBatchExecution.ResponseItemSuccessRecorded
            given:
              totalAmount: "1000.00"
            eventFields:
              amount: "500.50"
            expect: "1500.50"
          - name: preserve totalAmount on reserve failure
            event: UserQuotaReserveFailed
            given:
              totalAmount: "1000.00"
            expect: "1000.00"
```

**Compiler Gates**:
- `V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT` / `V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT_FIELD` / `V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_GIVEN_FIELD` / `V2_READMODEL_DERIVED_EXAMPLE_MISSING_EXPECT`.
- `V2_READMODEL_UNSUBSCRIBED_FOLD_EVENT` (Warning): whenever a ReadModel tracks `stateField:<f>` on `sourceAggregate`, its `sourceEvents` MUST include every event on that aggregate whose `post:` fold mutates `<f>` (otherwise the generated projector silently leaves the column stale!).
- `V2_READMODEL_FOLD_NOT_PROJECTABLE` (Warning): emitted if a `post:` fold expression cannot be compiled into the projector.

### 2.2 `readModels[].queries` (Typed Secondary Lookups)

Generates typed methods on the ReadSide Repository trait, QueryService, and JDBC SQL (`WHERE <col> = $<param>`):

```yaml
readModels:
  - name: recharge-batch-view
    sourceAggregate: RechargeBatchExecution
    sourceEvents: [RechargeFileGenerationStarted]
    visibleTo: [BatchScheduler]
    rowScope: global
    fields:
      - name: batchNumber
        type: BatchNumber
        source: aggregateIdentity
      - name: jobNumber
        type: String
        source: stateField:jobNumber
    queries:
      - name: findByJobNumber     # Must not collide with reserved: findById, list, upsert, deleteById, getById
        by: jobNumber             # Must exist in this readModel's fields[]
```

**Compiler Gates**: `V2_READMODEL_QUERY_INVALID_NAME`, `V2_READMODEL_QUERY_UNKNOWN_FIELD`.

---

## 3. Server-Synthesized Story Parameters (`stories[].parameters`)

When a domain command requires server-computed or integration-enriched data (e.g., PII tokens from `PiiVault`, virtual account IDs queried from an external partner, or calendar-computed dates) that **must never be accepted from untrusted clients**:

1. **Keep those fields OUT of `ports[].operations[].parameters`** (so clients cannot spoof them).
2. **Declare them in `stories[].parameters`** (for the `@cloze` handler to synthesize and assemble into the dispatched command) AND list them in `stories[].callerContract.forbiddenUntrustedFields`.
3. **Do NOT duplicate declared port parameters in `ALWAYS <Input> SHALL NOT supply ...`** (`EARS_FORBIDDEN_SUPPLY_DECLARED` forbids asserting `SHALL NOT supply` on a field that is declared on the port itself).

```yaml
stories:
  - name: ConfigureSalaryPlan
    role: Customer
    goal: "Create or update a salary savings plan"
    responses: [PlanConfigureResult]
    views: [plan-detail-view]
    parameters:
      - nextExecutionDate: Int
      - salaryCardToken: Optional[String]
      - virtualAccountNo: Optional[String]
    callerContract:
      idempotencyKey: "(customerId)"
      forbiddenUntrustedFields: [salaryCardToken, virtualAccountNo]
```

---

## 4. Durable Execution Pipelines (`pipelines[]` → v2.1 Monarch Host)

In v2.1, `pipelines[]` inside `structures/*.yaml` directly drives Monarch persistent execution host generation (`MonarchExecution` / `MonarchStateCodec` / `MonarchBootstrap`). Declare `description`, `admission`, and ordered `steps` referencing aggregate commands (`<Agg>.<Cmd>`) or sagas (`invokeSaga`):

```yaml
pipelines:
  - name: purchasePipeline
    description: "Six-stage durable purchase batch execution pipeline"
    admission:
      maxItemsPerChunk: 200
      maxInFlightChunks: 4
    steps:
      - id: generateRequestFile
        command: PurchaseBatchExecution.StartRequestFileGeneration
      - id: uploadRequestFile
        command: PurchaseBatchExecution.ConfirmStage
      - id: verifyAndClassify
        command: PurchaseBatchExecution.RecordResponseItem
      - id: releaseQuota
        command: PurchaseBatchExecution.RequestQuotaRelease
```

> Every `command` / `invokeSaga` reference is validated (`V2_PIPELINE_UNKNOWN_REFERENCE`). Optional per-step `outcomes` pass through to generated stage result ADTs (`continue` folds into confirmed-prefix; non-continue maps to `StageFailedException` / manual-recovery).

---

## 5. Vertical Feature-Slice Layout (`--truth-root`) & Agent-Friendly Granularity

Large subdomains MUST NOT pile multiple aggregates, readModels, ports, externContracts, and pipelines into monolithic 500–1000+ line YAML files. Prefer the **Vertical Feature-Slice Layout** compiled via `truthsrc compile-v2 --truth-root truth/<context>`:

```text
truth/<context>/
├── 00-shared/
│   ├── context.struct.yaml           # system/context/roles/compliance/nominalTypes/exactTypes
│   └── shared-vos.struct.yaml        # Cross-slice shared valueObjects
└── slices/
    ├── 01-<slice>/
    │   ├── <agg>.agg.yaml            # 1 aggregate = 1 cohesive file (stateFields + commands + events)
    │   ├── read-models.struct.yaml   # Slice readModels
    │   ├── ports-stories.struct.yaml # Slice ports, stories, pipelines & eventFlow
    │   ├── externs.struct.yaml       # Slice externContracts (HTTP/SFTP/MQ)
    │   ├── domain/*.ears             # Domain aggregate rules (layer=domain enforced)
    │   ├── application/*.ears        # Application stories & integrations (layer=application enforced)
    │   ├── readside.binding.yaml     # Physical materializedViews for this slice
    │   └── effects.binding.yaml      # Side-effect protocols for this slice
    └── 02-<slice>/ ...
```

### 5.1 Multi-File & Agent-Friendly Hygiene Rules
1. **Target 80–250 lines per structure YAML file**: Keep each aggregate atomic in its own file (`<agg>.agg.yaml`), while separating high-churn concerns (`externs.struct.yaml`, `read-models.struct.yaml`, `ports-stories.struct.yaml`) so an AI agent or human editing one feature reads only 1K–3K tokens with zero merge contention across slices.
2. **No cross-file duplicate declarations (`V2_DUPLICATE_DECLARATION`)**: declare shared `nominalTypes`, `exactTypes`, `roles`, and shared `valueObjects` (e.g. `PipelineAck`) in `00-shared/` only; slice files reference them directly.
3. **Context-global `eventFlow` coordinates (`V2_EVENTFLOW_COORDINATE_COLLISION`)**: `(sequence, step)` pairs are unique across all structure files in the context — allocate non-overlapping `sequence` ranges per slice (e.g., slice 1: `0–8`, slice 2: `10–21`, slice 3: `22–44`).
4. **Auto-routing under `--truth-root <dir>`**:
   - `*.ears` → recursively collected as behaviors (path-layer rules enforce `domain/` vs `application/`).
   - `*readside*` / `*effects*` / `*testing*` YAML files → recursively collected as bindings and automatically excluded from structure loading.
   - All other `*.yaml` / `*.yml` files → recursively collected as structures.
   - Classic 3-directory layout (`--structures` + `--behaviors` + `--bindings`) remains 100% supported for backward compatibility.

### 5.2 Headless Batch State-Machine Pattern (Non-HTTP Workflows)
For scheduler/worker-driven batch pipelines (no human HTTP UI):
1. **Four-piece separation**:
   - **Aggregate** (`behaviors/domain/*.ears`): locks stage ordering (`phase` enum), guard invariants, idempotent map sets, and counter convergence.
   - **Internal Intake Port** (`callerKind: scheduler`, `authz.mode: internal-only`, `behaviors/application/<slice>-pipeline.story.ears`): receives adapter stage confirmations, timeouts, and per-item results; uses `SHALL succeed-empty` for empty-batch or idempotent no-op branches.
   - **Event-to-Pin Orchestration** (`behaviors/application/<slice>-flow.integration.ears`): reacts to `WHEN event <Agg>.<Ev>` by `SHALL pin <EffectTask> from (...)` or `SHALL dispatch <Agg>.<Cmd>`.
   - **Effects Binding** (`bindings/<context>-<slice>-effects.yaml`): captures retry loops, timeout windows, idempotency keys, and L2 host algorithms (CSV/MD5 parsing, SQL bulk alignment, nonlinear `ceil`/prefix-overflow truncation).
2. **Lineage & Choreography Rules**:
   - **`pin ... from (field)` does NOT count as event-field lineage consumption**: mark routing/notification-only fields with `waiveLineage: routing-id` or `notification-only` (and redundant discriminator fields with `waiveLineage: redundant-param:<p>`). If a `fields: []` event is produced by a command with parameters, attach event-level `waiveLineage: notification-only`.
   - **`WHEN event X SHALL dispatch Y` cannot synthesize host-computed params (`V2_LINEAGE_DISPATCH_UNBOUND_PARAM`)**: every parameter of `Y` must be directly present on event `X`. If `Y` needs a host-aggregated value (e.g., `sum(items.amount)`), emit a `pin` to the effect adapter and have the adapter call back via an internal Intake Port operation.
   - **Avoid Scala reserved identifiers (`V2_RESERVED_IDENTIFIER`)**: never name fields/params `type`, `match`, `object`, `val`, `var`, `def`, `sealed`, `yield`, `reserved`, etc.
   - **Never fold one event differently across rules (`V2_INCONSISTENT_EVENT_FOLD`)**: split distinct state-fold outcomes into separate events (e.g. `QuotaPartiallyReleased` vs. `QuotaCleared`, `PlanConfigured` vs. `PlanReconfigured`).
