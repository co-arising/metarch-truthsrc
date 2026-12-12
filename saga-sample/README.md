# saga-sample — MoneyTransfer strict saga, truth to running code

A complete, self-contained example of the co-arising truthsrc pipeline
for one participant saga: a money transfer between two `Account`
aggregates, coordinated by the strict saga coordinator in `saga-core`,
with an exactly-once reconciliation projection. Everything under
`generated-scaffold/` is generated from the truth in `truth/`; the
only handwritten Scala is the two files under `handwritten/scala/`
(plus a local dev config). Nothing here is published: see
"Known limitations" for the release-prep dependencies that keep it local
until the owner tags the Central release.

## The path: truth -> canonical -> generated -> running

1. **Truth** (`truth/`) is the only edit surface.
   - `truth/structures/model.yaml` declares the `Account` aggregate
     (state, commands, events), the value objects, and the
     `moneyTransfer` saga: two participants (`transferOut`,
     `transferIn`), each with a reservation set on the aggregate and
     prepare/confirm/cancel commands with their expected
     (`reconcileOn`) events, plus `preCheck`, `onResult`,
     `resilience`, `errorRules`, and the reconciliation business
     columns (`amount`, `currency`, `orderRef`, `counterparty`).
   - `truth/behaviors/domain/*.ears` holds the EARS behavior rules for
     the six participant commands (reserve/commit/release,
     record/commit/cancel), including the per-currency balance guard.
   - Account conservation is declared, not coded: `balance` and the
     stored `totalBalance` are per-currency maps (opening default
     `Map("CNY" -> 1000)`), and the state derived function
     `totalEquity(ccy) = balance[ccy] + sum(transferOut.values.amount
     where currency == ccy)` (truth `stateFunctions`, generated as
     `AccountStateFunctions.totalEquity`, derived and never stored)
     is tied to the stored total by the axiom
     `ALWAYS totalEquity(ccy) == account.totalBalance[ccy]`, next to
     the per-currency `balance[ccy] >= 0` axiom. The SMT gate inlines
     the derived function and proves the axiom is preserved by every
     slice's fold (reserve moves balance into a reservation, commit-out
     drops both, release returns it, commit-in credits balance and
     total together); the generated `checkAxioms`/`checkAfter` enforce
     it again at runtime. Confirm/cancel posts write the reservation
     removal honestly as `transferOut'[transactionId] = none`.
2. **Canonical** (`canonical-v2.json`) is the compiled intermediate:
   `compile-v2` parses the truth, runs the SMT (Z3) hard gate over the
   EARS rules and axioms, and emits the canonical model. It is a
   build artifact of the truth, checked in so the generated code can
   be diffed against a fixed input.
3. **Generated** (`generated-scaffold/`) is a complete Play/Akka sbt
   project emitted by `generate-v2` with the
   `scala-cqrs-play-service-v2` target: domain, application
   (aggregate protocol/behaviors, saga definition as one strict-DSL
   declaration, typed receipts, invocation face, reconciliation
   projection), infrastructure (bootstrap, persistence adapters,
   repositories), Guice modules, conf, protobuf, and the TypeScript
   projection under `generated-scaffold/ts/`. Generated files carry a
   `@generated` header with the canonical hash; do not edit them.
4. **Handwritten** (`handwritten/`) is the isolation zone the
   generator never overwrites:
   - `handwritten/scala/example/transfer/infrastructure/bootstrap/MoneyTransferReconcileAuthorizer.scala`
     — the reconcile-authorizer slot. It **denies by default**
     (fail-closed); a project implements token checking here.
   - `handwritten/scala/example/transfer/modules/HandwrittenBindingsModule.scala`
     — installs the generated bindings; override or add bindings here.
   - `handwritten/local/dev.conf` — local-only Play config (in-memory
     journal, single-node cluster, projection daemon disabled). Never
     ship it; production config is `generated-scaffold/conf/` and
     expects `PLAY_SECRET`, `MONGO_URI`, `POSTGRES_JDBC_URL`,
     `POSTGRES_USER`, `POSTGRES_PASSWORD` in the environment.
5. **Running**: the generated `BootstrapModule` (loaded by Play)
   installs `HandwrittenBindingsModule`, which installs
   `GeneratedBindingsModule`. Eager singletons mount the `Account`
   aggregate (`ApplicationBootstrap`) and the saga
   (`MoneyTransferSagaBootstrap`: coordinator entity sharding init +
   reconciliation projection daemon when a read journal is
   configured). Callers use the typed invocation face
   (`MoneyTransferInvocationFace.Client`, bound to
   `MoneyTransferSagaClient`): `start` confirms the transaction is
   durably started, `status` is polled for completion (the terminal
   status carries the `TransferCompleted` onResult event), and
   `reconcile` resumes a stuck transaction only with authorizer
   approval. There is no HTTP surface: truth declares no story routes,
   so no controller/routes suite is emitted.

## Regenerating

From the truthsrc repository root (the directory containing
`bin/truthsrc.js` and `saga-sample/`), with Node >= 22.13:

```bash
node bin/truthsrc.js compile-v2 --truth-root saga-sample/truth --out saga-sample/canonical-v2.json --db saga-sample/knowledge.sqlite
node bin/truthsrc.js generate-v2 --in saga-sample/canonical-v2.json --out saga-sample --target typescript,scala-cqrs-play-service-v2 --package example.transfer
```

Regeneration rewrites `generated-scaffold/` and leaves
`handwritten/` byte-identical (existing handwritten files are
reported as `skippedExisting`). `saga-sample/knowledge.sqlite` is a
local compile by-product and is git-ignored, as are all `target/`
directories.

Compiling the generated project additionally requires the two
`net.imadz` libraries named in `generated-scaffold/build.sbt`
(`common-core 0.2.2`, `saga-core 0.3.1`; publishLocal-verified,
Maven Central release pending the owner's tags) — see
"Known limitations".

```bash
cd saga-sample/generated-scaffold
sbt -batch compile
```

## Runtime probes

`probe/` contains runtime evidence harnesses, not shipped code. They
are compiled in sbt Test scope only, and their two probe-only
dependencies (embedded LevelDB journal, embedded PostgreSQL) are
injected by the runner script via sbt `set`, never written into the
generated `build.sbt`. First run downloads those artifacts (and the
embedded PostgreSQL binaries) from Maven Central.

```bash
cd saga-sample
./probe/run-probes.sh                 # all five probes
./probe/run-probes.sh StrictProbe     # or a single probe by name
```

- `StrictProbe` — strict coordinator end to end on an in-memory
  journal, single-node cluster, projection daemon disabled: start,
  succeed, idempotent repeat start, conflicting start, preCheck
  denial, terminal reconcile no-op, authorizer default-deny,
  reservations emptied, balances 1000 -> 900 / 1100.
- `AlreadyAppliedProbe` — participant phase idempotency (L2): direct
  aggregate commands prove a duplicate commit answers
  `AlreadyApplied` and does not credit twice, a duplicate prepare
  does not reserve twice, and a duplicate compensate does not
  release twice; every step asserts conservation numerically
  (`totalEquity(CNY) == totalBalance(CNY)`: reserve 900 + 100
  reserved = 1000, commit-out 900 = 900, commit-in 1100 = 1100), and
  an overdraft reserve is refused `INSUFFICIENT_BALANCE`. The guard
  is generated at every phase command's
  decide entry (prepare: reservation held; confirm/cancel:
  reservation absent, which means already closed because the
  coordinator only sends them after a confirmed prepare; no
  terminal set is kept).
- `ReconciliationProbe` — the reconciliation projection daemon really
  running: embedded LevelDB journal + read journal feeding the
  generated `ShardedDaemonProcess` exactly-once `JdbcProjection`,
  writing through the generated ScalikeJDBC repository into an
  embedded PostgreSQL. Verifies the four rows per transfer
  (prepare/confirm x transferOut/transferIn) via `byTransaction` and
  the `entries` window query, the committed projection offset,
  handler replay idempotency (same envelope replayed twice, upsert on
  the composite PK keeps one unchanged row), and a second transfer
  landing its own rows with no duplicates. LevelDB is used because
  the Akka 2.6 in-memory journal has no live `eventsByTag` read
  journal (the persistence testkit read journal implements only
  `currentEventsByTag`), and the generated daemon subscribes via
  `EventSourcedProvider.eventsByTag`. H2 was rejected for the
  reconciliation store: it does not support the generated
  `ON CONFLICT` upsert, so using it would change the sample's
  declared SQL dialect away from its production (PostgreSQL) shape.
- `ReconcileRecoveryProbe` — a non-terminal stuck transaction driven
  to completion by authorized Reconcile. The saga is started before
  the `Account` aggregate is registered with ClusterSharding, so the
  prepare ask cannot be answered and the coordinator halts in
  `RecoveryRequired` (recovery is inert; nothing re-drives it). After
  the aggregate is registered, a wrong-token reconcile is denied and
  an authorized one (approving authorizer injected in the probe; the
  handwritten cloze default still denies) queries the reservation,
  finds it safely absent, re-executes, and succeeds with correct
  balances and empty reservations. The generated bootstrap depends on
  the `ReconcileAuthorizer` trait qualified per saga
  (`@Named("MoneyTransfer")`), bound to the handwritten cloze class
  in `GeneratedBindingsModule`, so an approving implementation can be
  injected without editing handwritten code.
- `PlayAssemblyProbe` — Play/Guice full assembly really started from
  `handwritten/local/dev.conf`: Play loads the generated
  `BootstrapModule` -> handwritten -> generated bindings chain, eager
  singletons construct with no missing binding, and the saga client
  obtained from the injector runs a transfer to `Succeeded`. No HTTP
  server is bound (no HTTP surface is declared in truth).

## Directory tour

```text
saga-sample/
  truth/                  edit surface: structures/model.yaml + behaviors/domain/*.ears
  canonical-v2.json       compiled canonical model (checked-in build artifact)
  generated-scaffold/     generated Play/Akka sbt project (do not edit)
    build.sbt, checks.sbt   build + static-quality gates (wartremover/scapegoat)
    conf/                   application/cluster/persistence/projection/serialization/service conf, routes (empty: no HTTP declared)
    protobuf/               account + shared value-object protos
    scala/example/transfer/
      domain/               entities, invariants (rules/axioms), values, services
      application/          aggregates, process (saga definition/receipts/face), projection (reconciliation)
      infrastructure/       bootstrap, persistence, repositories
      modules/              BootstrapModule, GeneratedBindingsModule
    scripts/                static gate scripts (banned patterns, magic literals, complexity)
    ts/                     TypeScript projection of the same canonical model
  handwritten/            generator never overwrites
    scala/                  reconcile authorizer slot + handwritten bindings module
    local/dev.conf          local-only Play config
  probe/                  runtime probes + run-probes.sh (Test scope only)
  .github/workflows/      static-quality CI for the generated project
  .truthsrc/              generated-file manifest
```

## Known limitations

- **Release-prep dependencies**: `build.sbt` depends on
  `common-core 0.2.2` and `saga-core 0.3.1` (release prep
  2026-12-12; saga-core 0.3.1 is the owner's call, common-core
  0.2.2 suggested pending confirmation). Both are publishLocal-
  verified on the owner's machine, so the sample compiles and its
  probes pass there; neither is on Maven Central yet, so an
  external reader cannot resolve them until the owner pushes the
  release tags (common-core first, then saga-core, whose POM
  depends on common-core 0.2.2). After Central release, re-pin
  `sagaSha256` in `lib/runtime-profile.mjs` to the Central jar.
- **Saga args/context field shapes**: scalars (`String`/`Int`/
  `Decimal`/`Bool`) and nested value-object records to any depth
  (e.g. `recipient: Recipient{address: Address{geo: GeoPoint}}`).
  The args/receipt codecs generate nested play-JSON formats
  innermost-first; lineage compares nested types recursively;
  a receipt field takes a nested field whole (`recipient`) or
  extracts a leaf by path (`recipient.name`), defaulting to the
  reconciliation column paths; a reconciliation business column
  extracts one scalar leaf by path (`from: recipient.address.city`)
  and a whole-record column fails closed
  (`V2_SAGA_RECONCILIATION_COLUMN_UNSUPPORTED`). Collections, `Map`,
  `Optional`, exact-type records and recursive self-reference still
  fail closed at compile time (`V2_SAGA_ARGS_FIELD_UNSUPPORTED`,
  naming the field path). Exercised end to end by
  `nested-fixture/run-nested-fixture.sh` (generated into a temp dir,
  not part of this sample's mainline truth).
- **Two recovery modes**: a saga declares `recovery: verified|retry`
  (default `verified`, this sample: reservation query + receipt
  paradigm + authorized Reconcile). `recovery: retry` generates the
  idempotent-retry coordinator instead — no receipt codec, no
  verification command, no authorizer; it retries under the declared
  policy and the participant `AlreadyApplied` guard applies the
  effect at most once. Commit/compensate retry under the same
  `maxRetries` budget; exhaustion suspends the transaction for an
  operator (`fixStep` after an offline fix, `retryPhase` /
  `resolveSuspended` after repairing the external condition), and
  `singleStep` start pauses before every step for `proceed` —
  the legacy manual-fix/single-step operator surface. Retry-only declarations
  (`resilience.maxRetries`/`backoff`/`recovery`, `errorRules`, phase
  receipt fields) are compile errors in verified mode;
  `resilience.timeoutPerAttemptSeconds` is shared (truth > bindings
  `sagaTimeoutSeconds` > 5s default). A generated retry fixture is
  exercised by `retry-fixture/run-retry-fixture.sh` (not part of this
  sample's mainline truth).
- **Expressiveness gaps are ledgered**: what the truth language
  still cannot say (richer `where` filters, quantifiers inside state
  derived functions, record-valued post expressions, and friends) is
  recorded in `docs/expressiveness-ledger.md` in the generator repo,
  with the conservation invariant as its first, now-closed entry.
- **Authorizer and completion-surface defaults**: reconcile
  authorization denies by default until the handwritten slot is
  implemented; completion is observed by polling `status` (no
  terminal Future/bridge); `preCheck` rejection happens before
  anything is journaled. These were explicit defaults, open to
  revision.
- **Probe scope**: probes run single-node with embedded stores.
  They do not exercise MongoDB journal/read-journal, a real
  PostgreSQL deployment, multi-node cluster behavior, or an HTTP
  server (none is declared). Replay idempotency is verified at the
  handler/upsert level plus committed offset; a daemon restart
  replay against a persistent journal is not covered.
