// Participant saga generation (H-22, Barry model 2026-12-11).
//
// A saga that declares `args` + complete participant wiring metadata
// (context/reservation/entity/direction/expects/reconcileOn, validated in
// lib/v2/saga-participant.mjs) generates real code instead of the
// string-fold shadow module:
// - <Flow>SagaDefinition.scala: ONE strict DSL declaration (scheme C,
//   Barry 2026-12-11) — StrictSaga.builder with preCheck slot and
//   StrictSagaStep/StrictPhase per participant; the library assembles
//   PhasePorts (execute ask + reservation query polarity + receipt codec).
//   No legacy definition/register double-write, no ParticipantPorts
//   anonymous boilerplate, command construction exactly once. The
//   declaration is wiring only (Barry 2026-12-12): phase stated once
//   by the builder slot + same-named StrictPhase entry, no type
//   parameter list, command/mapReply/reservationQuery are named functions
//   beside the declaration. No
//   terminal reservation: prepare reservation-held = confirmed, absent = not executed
//   (fenced by the aggregate AlreadyApplied guard); confirm/cancel
//   reservation-held = still pending, absent = already closed (the coordinator
//   only sends confirm/cancel after a confirmed prepare in its own
//   process record, so absence has no ambiguity).
// - <Flow>InvocationFace.scala + infrastructure <Flow>SagaClient: the
//   entry face wired to the strict coordinator entity (start/status/
//   reconcile, identity exposed for ops Reconcile). onResult lives on
//   the completion surface (status terminal carries the business
//   event), never silently dropped. Bootstrap sharding-inits the
//   coordinator entity; ReconcileAuthorizer is a handwritten cloze
//   slot defaulting to deny (fail-closed).
// - <Flow>Reconciliation.scala: reconciliation read-model interface,
//   entry/table shape (framework fixed columns + declared business
//   columns, composite PK transactionId+role+phase for idempotent
//   upsert) and, for derived binding, a handler whose subscription set
//   is derived from participant reconcileOn metadata. Explicit binding
//   is the declared override: no derived handler is emitted and the
//   override is named in the generated code, never silent.
//
// Expected events are references to aggregate-defined events; the
// adapter validates the Accepted reply actually carries them before
// confirming a receipt.
//
// Receipt paradigm (Barry 2026-12-11 late): a phase receipt is
// persisted evidence with two sources — the events the command
// caused (execute, full information) or after-the-fact confirmation
// (AlreadyApplied / query, the event-building scene is gone, may
// carry less). events => receipt is an explicit generated helper
// (<Flow>Receipts, per role/phase fromEvents + fromConfirmation,
// same receipt type), like command helper: the conversion is a
// first-class, reviewable step because the aggregate may not want
// to expose the whole event. The confirmation source being poorer
// never degrades the execute source. Receipt fields default to the
// reconciliation business columns (+ transactionId + aggregateId);
// a phase may declare receipt: { fields: [...] } to narrow.
import crypto from 'node:crypto';
import { toCamel, toPascal } from '../../codegen/onion-routes.mjs';
import { buildNominalIndex, scalaTypeOf } from '../../codegen/scala-type-system.mjs';
import { valueObjectTypeQualifier } from '../../../derivation/value-object-package.mjs';
import { reconciliationProjectionFile, reconciliationRepositoryImplFile, sagaBootstrapFile } from './saga-reconciliation-runtime.mjs';
import { resolveSqlDialect } from './sql-dialect.mjs';
import { resolveSagaTimeoutSeconds } from '../../runtime-binding.mjs';
import { receiptEventName, receiptHelperName, receiptsFile } from './saga-receipts.mjs';
import { authorizerClozeFile, invocationFaceFile, sagaClientFile } from './saga-entry-face.mjs';

const PHASES = [
  { key: 'prepare', strict: 'Prepare', builder: 'prepare', status: 'pending' },
  { key: 'confirm', strict: 'Commit', builder: 'commit', status: 'confirmed' },
  { key: 'cancel', strict: 'Compensate', builder: 'compensate', status: 'cancelled' },
];

function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();
}

// Decimal column scale when the truth type declares none: 2 is the
// money convention; declared scale always wins (single source here,
// generated DDL carries the provenance comment).
const DEFAULT_DECIMAL_SCALE = 2;

function sqlType(rt) {
  switch (rt?.kind) {
    case 'int': return 'BIGINT';
    case 'decimal': return `DECIMAL(38, ${rt.scale ?? DEFAULT_DECIMAL_SCALE})`;
    case 'bool': return 'BOOLEAN';
    default: return 'VARCHAR(512)';
  }
}

/** Participant sagas with complete wiring metadata (args declared). */
export function participantSagas(canonicalV2) {
  const explicit = canonicalV2.structures?.sagas ?? canonicalV2.sagas ?? [];
  return explicit.filter(s => s.args && (s.participants ?? []).length > 0
    && s.participants.every(p => p.context && p.reservation && p.entity
      && PHASES.every(ph => p[ph.key]?.command && p[ph.key]?.expects)));
}

function sagaContext(canonicalV2, saga, packageName) {
  const aggregates = new Map((canonicalV2.structures?.aggregates ?? []).map(a => [a.name, a]));
  const valueObjects = new Map((canonicalV2.structures?.valueObjects ?? []).map(v => [v.name, v]));
  const nominalIdx = buildNominalIndex(canonicalV2);
  const flow = toPascal(saga.name);
  const argsType = valueObjectTypeQualifier(packageName, saga.args);
  const argsSimple = saga.args;
  const participants = saga.participants.map(p => {
    const agg = aggregates.get(p.aggregate);
    const contextVo = valueObjects.get(p.context);
    return {
      ...p,
      agg,
      contextVo,
      contextType: valueObjectTypeQualifier(packageName, p.context),
      repoField: `${toCamel(p.aggregate)}Repository`,
      repoType: `${packageName}.application.aggregates.repository.${p.aggregate}Repository`,
      protocol: `${p.aggregate}Protocol`,
      entityType: `${p.aggregate}Entity`,
    };
  });
  const repos = [...new Map(participants.map(p => [p.aggregate, p])).values()];
  return { flow, argsType, argsSimple, participants, repos, nominalIdx, aggregates, valueObjects };
}

function payloadExpr(p, argsVar) {
  const fields = (p.contextVo?.fields ?? []).map(f => `${f.name} = ${argsVar}.${p.contextFrom?.[f.name] ?? f.name}`);
  return `${p.context}(${fields.join(', ')})`;
}

function commandExpr(p, phase, txVar, argsVar, replyVar) {
  // The command carries TxContext[Payload] whole (Barry 2026-12-11
  // 17:25): construct the context and pass it as-is, never unpack it
  // into flat command fields.
  return `${p.protocol}.${p[phase.key].command}(context = TxContext[${p.context}](${txVar}, ${payloadExpr(p, argsVar)}), replyTo = ${replyVar})`;
}

function contextShape(ctx) {
  // DSL wiring context C: the single repository, or a tuple of them.
  const { repos } = ctx;
  if (repos.length === 1) {
    return {
      type: `${repos[0].aggregate}Repository`,
      buildArg: repos[0].repoField,
      repoExpr: () => 'repository',
    };
  }
  return {
    type: `(${repos.map(r => `${r.aggregate}Repository`).join(', ')})`,
    buildArg: `(${repos.map(r => r.repoField).join(', ')})`,
    repoExpr: p => `repositories._${repos.findIndex(r => r.aggregate === p.aggregate) + 1}`,
  };
}

function commandFnNames(participants) {
  // Command constructors are named after the command (reserveTransferOut);
  // a name reused across participants gets its role as prefix so the
  // wiring functions never collide.
  const counts = new Map();
  for (const p of participants) {
    for (const ph of PHASES) {
      const name = toCamel(p[ph.key].command);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const names = new Map();
  for (const p of participants) {
    for (const ph of PHASES) {
      const base = toCamel(p[ph.key].command);
      names.set(`${p.name}:${ph.key}`,
        counts.get(base) > 1 ? `${toCamel(p.name)}${p[ph.key].command}` : base);
    }
  }
  return names;
}

/** Named wiring functions beside the declaration (Barry 2026-12-12):
  * per-role ref/aggregateId/reservationQuery shared by the three phases,
  * per-phase command constructors, and one generic mapReply helper per
  * aggregate. Explicit signatures are what let the DSL declaration omit
  * its seven type parameters (Scala infers them here); aggregateId is a
  * named function because an underscore lambda cannot infer the args
  * type at that slot. */
function wiringFunctions({ ctx, shape, timeoutSeconds, cmdNames }) {
  const { argsSimple, participants } = ctx;
  const ctxVar = ctx.repos.length === 1 ? 'repository' : 'repositories';
  const lines = [
    '  // ---- wiring functions: the declaration above only references',
    '  // these; command construction, reply mapping and the reservation',
    '  // query live here, named, once each. ----',
    '',
  ];
  for (const p of participants) {
    const role = toCamel(p.name);
    const repo = shape.repoExpr(p);
    const queryCmd = `Query${toPascal(p.reservation)}Reservation`;
    lines.push(
      `  private def ${role}Ref(${ctxVar}: ${shape.type}, args: ${argsSimple}): EntityRef[${p.protocol}.Command] =`,
      `    ${repo}.entityRefFor(args.${p.entity})`,
      '',
      `  private def ${role}AggregateId(args: ${argsSimple}): String = args.${p.entity}`,
      '',
      `  private def ${role}ReservationQuery(${ctxVar}: ${shape.type}, args: ${argsSimple}, txId: String): Future[Option[${p.context}]] =`,
      `    ${role}Ref(${ctxVar}, args)`,
      `      .ask[Option[${p.context}]](replyTo => ${p.protocol}.${queryCmd}(txId, replyTo))(Timeout(${timeoutSeconds}.seconds))`,
      '',
    );
    for (const ph of PHASES) {
      lines.push(
        `  private def ${cmdNames.get(`${p.name}:${ph.key}`)}(args: ${argsSimple}, txId: String, replyTo: ActorRef[${p.protocol}.Reply]): ${p.protocol}.Command =`,
        `    ${commandExpr(p, ph, 'txId', 'args', 'replyTo')}`,
        '',
      );
    }
  }
  for (const p of ctx.repos) {
    lines.push(
      `  /** Reply mapping for ${p.aggregate} participants, shared by every`,
      '    * phase: AlreadyApplied confirms from confirmation (the',
      '    * event-building scene is gone, receipt honestly poorer); an',
      '    * Accepted reply must actually carry the expected event, else',
      '    * Unknown — never fabricate a receipt; Refused is Rejected. */',
      `  private def map${p.aggregate}Reply[R, Reservation](`,
      `      receiptHelper: ReceiptHelper[${p.entityType}.Event, Reservation, R],`,
      `      aggregateId: ${argsSimple} => String,`,
      `      expectedEvent: String): (OperationRequest[${argsSimple}], ${p.protocol}.Reply) => PhaseOutcome[R] =`,
      '    (request, reply) => reply match {',
      `      case ${p.protocol}.Accepted(_, Disposition.AlreadyApplied) =>`,
      '        ConfirmedReceipt(request.identity, receiptHelper.fromConfirmation(',
      '          request.identity.transaction.transactionId, aggregateId(request.args), None))',
      `      case ${p.protocol}.Accepted(events, _) =>`,
      '        receiptHelper.fromEvents(aggregateId(request.args))(events) match {',
      '          case Some(receipt) => ConfirmedReceipt(request.identity, receipt)',
      '          case None => Unknown(request.identity,',
      '            s"expected event $expectedEvent not present in aggregate reply")',
      '        }',
      `      case ${p.protocol}.Refused(error) =>`,
      '        Rejected(request.identity, s"${error.code}: ${error.message}")',
      '    }',
      '',
    );
  }
  return lines;
}

function definitionFile({ saga, ctx, packageName, docId, rp, timeoutSeconds }) {
  const { flow, argsSimple, participants, repos } = ctx;
  const digest = 'sha256:' + crypto.createHash('sha256')
    .update(JSON.stringify({ name: saga.name, version: saga.version, args: saga.args, participants: saga.participants }))
    .digest('hex');
  const shape = contextShape(ctx);
  const cmdNames = commandFnNames(participants);
  const imports = new Set([
    'import akka.actor.typed.{ActorRef, Scheduler}',
    'import akka.cluster.sharding.typed.scaladsl.{EntityRef, EntityTypeKey}',
    'import akka.persistence.typed.PersistenceId',
    'import akka.util.Timeout',
    'import com.google.protobuf.ByteString',
    'import play.api.libs.json.{Format, Json}',
    'import scala.concurrent.{ExecutionContext, Future}',
    'import scala.concurrent.duration._',
    'import scala.util.Try',
    `import ${rp.commonPackage}.{Disposition, TxContext}`,
    `import ${rp.strictSagaPackage}.{CodecPin, ConfirmedReceipt, OperationRequest, PayloadCodec, PhaseOutcome, ReceiptHelper, Rejected, StrictPhase, StrictSaga, StrictSagaCoordinator, StrictSagaDefinition, StrictSagaStep, Unknown}`,
    `import ${ctx.argsType}`,
  ]);
  for (const p of participants) {
    imports.add(`import ${packageName}.application.aggregates.${p.protocol}`);
    imports.add(`import ${packageName}.domain.entities.${p.entityType}`);
    imports.add(`import ${p.contextType}`);
  }
  for (const r of repos) imports.add(`import ${r.repoType}`);

  // Declaration = wiring only (Barry 2026-12-12): phase stated once by
  // the builder slot and the same-named StrictPhase entry, no type
  // parameter list (inferred from the named wiring functions below),
  // each line names the role/phase/command/receipt correspondence.
  const phaseDecl = (p, ph) => {
    const role = toCamel(p.name);
    const helper = `${flow}Receipts.${receiptHelperName(p, ph)}`;
    return [
      `        .${ph.builder}(StrictPhase.${ph.builder}(`,
      `          ref = ${role}Ref,`,
      `          command = ${cmdNames.get(`${p.name}:${ph.key}`)},`,
      `          mapReply = map${p.aggregate}Reply(`,
      `            ${helper}, ${role}AggregateId, ${JSON.stringify(receiptEventName(p, ph))}),`,
      `          receipt = ${helper},`,
      `          reservationQuery = ${role}ReservationQuery,`,
      `          `,
      `          aggregateId = ${role}AggregateId,`,
      `          timeout = ${timeoutSeconds}.seconds))`,
    ].join('\n');
  };

  const steps = participants.map(p => [
    `      .step(StrictSagaStep.builder[${argsSimple}, ${shape.type}](`,
    `          ${JSON.stringify(p.name)}, participantId = ${JSON.stringify(p.name)}, resource = _.${p.entity})`,
    ...PHASES.map(ph => phaseDecl(p, ph)),
    '        )',
  ].join('\n')).join('\n');

  const preCheckExprs = (saga.preCheck ?? []).map(check => check.positive
    ? `Either.cond(args.${check.positive} > 0, args, "${check.positive} must be positive")`
    : `Either.cond(args.${check.distinct[0]} != args.${check.distinct[1]}, args, "${check.distinct[0]} and ${check.distinct[1]} must differ")`);
  const preCheckLines = preCheckExprs.length === 0 ? [] : [
    '      .preCheck(args => ' + preCheckExprs[0] +
      preCheckExprs.slice(1).map(e => `\n        .flatMap(_ => ${e})`).join('') + ')',
  ];

  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    ...[...imports].sort(),
    '',
    `/** [generated] Strict saga declaration for sagas.${saga.name} (scheme C):`,
    '  * one DSL declaration builds the StrictSagaDefinition the strict',
    '  * coordinator runs. The participant is the aggregate entity itself;',
    '  * the adapter only wires entity asks into the saga framework and',
    '  * answers query via the aggregate dedicated reservation verification',
    '  * command (polarity owned by the library, no terminal reservation).',
    '  * Receipts are built by ' + flow + 'Receipts helpers (fromEvents on',
    '  * execute, fromConfirmation on AlreadyApplied/query). preCheck is',
    '  * enforced by the coordinator before Started is persisted. The',
    '  * declaration is wiring only; command construction, reply mapping',
    '  * and reservation queries are the named functions below it.',
    '  * Do not hand-edit; change the truth. */',
    `object ${flow}SagaDefinition {`,
    '',
    '  /** Coordinator entity type: one entity per transactionId. */',
    `  val CoordinatorEntityKey: EntityTypeKey[StrictSagaCoordinator.Command] =`,
    `    EntityTypeKey[StrictSagaCoordinator.Command](${JSON.stringify(`strict-saga-${saga.name}`)})`,
    '',
    '  /** Strict persistence namespace — never an existing legacy journal. */',
    '  def persistenceId(transactionId: String): PersistenceId =',
    `    PersistenceId.ofUniqueId(s"strict-saga|${saga.name}|$transactionId")`,
    '',
    `  private implicit val argsFormat: Format[${argsSimple}] = Json.format[${argsSimple}]`,
    '',
    `  val argsCodec: PayloadCodec[${argsSimple}] = new PayloadCodec[${argsSimple}] {`,
    `    def pin: CodecPin = CodecPin(${JSON.stringify(`${snake(flow)}-args`)}, ${saga.version})`,
    `    def encode(value: ${argsSimple}): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))`,
    `    def decode(bytes: ByteString): Try[${argsSimple}] = Try(Json.parse(bytes.toStringUtf8).as[${argsSimple}])`,
    '  }',
    '',
    `  /** Declared in truth sagas.${saga.name}: version ${saga.version} (canonical`,
    '    * default 1 when undeclared), resilience ' +
      `maxRetries=${saga.resilience?.maxRetries}, recovery=${saga.resilience?.recovery}` +
      `${(saga.errorRules?.nonRetryable ?? []).length ? `, nonRetryable=${saga.errorRules.nonRetryable.join('/')}` : ''}.`,
    '    * The strict coordinator has no retry/recovery slot (recovery is',
    '    * authorized Reconcile only), so resilience/errorRules are surfaced',
    '    * here rather than silently dropped; timeout is consumed below. */',
    `  def definition(${repos.map(r => `${r.repoField}: ${r.aggregate}Repository`).join(', ')})`,
    `      (implicit ec: ExecutionContext, scheduler: Scheduler): StrictSagaDefinition[${argsSimple}] =`,
    `    StrictSaga.builder[${argsSimple}, ${shape.type}](`,
    `      name = ${JSON.stringify(saga.name)},`,
    `      version = ${saga.version},`,
    `      definitionDigest = ${JSON.stringify(digest)},`,
    '      argsCodec = argsCodec)',
    ...preCheckLines,
    steps,
    `      .build(${shape.buildArg})`,
    '',
    ...wiringFunctions({ ctx, shape, timeoutSeconds, cmdNames }),
    '}',
    '',
  ].join('\n');
}

function reconciliationFile({ saga, ctx, packageName, docId }) {
  const { flow, participants, nominalIdx } = ctx;
  // Undeclared reconciliation still derives the fixed-column
  // projection (paradigm default, SAGA_DEFAULTS.reconciliationBinding).
  const rec = saga.reconciliation ?? { binding: 'derived', columns: [] };
  const columns = rec.columns ?? [];
  const bindings = [];
  for (const p of participants) {
    for (const ph of PHASES) {
      for (const evName of p[ph.key].reconcileOn ?? []) {
        bindings.push({ p, ph, evName });
      }
    }
  }
  const subscribed = [...new Set(bindings.map(b => b.evName))].sort();
  const entryFields = [
    '    transactionId: String,',
    '    saga: String,',
    '    participantRole: String,',
    '    aggregateId: String,',
    '    phase: String,',
    '    eventType: String,',
    '    direction: String,',
    '    occurredAt: Instant,',
    '    status: String' + (columns.length ? ',' : ''),
    ...columns.map((c, i) => `    ${c.name}: ${scalaTypeOf(c.resolvedType, nominalIdx)}${i < columns.length - 1 ? ',' : ''}`),
  ];
  const ddlCols = [
    '      transaction_id VARCHAR(128) NOT NULL,',
    '      saga VARCHAR(128) NOT NULL,',
    '      participant_role VARCHAR(128) NOT NULL,',
    '      aggregate_id VARCHAR(128) NOT NULL,',
    '      phase VARCHAR(32) NOT NULL,',
    '      event_type VARCHAR(128) NOT NULL,',
    '      direction VARCHAR(8) NOT NULL,',
    '      occurred_at TIMESTAMP NOT NULL,',
    '      status VARCHAR(32) NOT NULL' + (columns.length ? ',' : ''),
    ...columns.map((c, i) => `      ${snake(c.name)} ${sqlType(c.resolvedType)} NOT NULL${i < columns.length - 1 ? ',' : ''}`),
  ];
  const imports = new Set([
    'import java.time.Instant',
    'import scala.concurrent.Future',
    ...(rec.binding === 'explicit' ? [] : [`import ${packageName}.application.projection.TxSession`]),
  ]);
  const aggregates = [...new Map(participants.map(p => [p.aggregate, p])).values()];
  if (rec.binding !== 'explicit') {
    for (const p of aggregates) imports.add(`import ${packageName}.domain.entities.${p.entityType}`);
  }
  const handlers = rec.binding === 'explicit' ? [
    '  /** Explicit binding override declared in the truth',
    `    * (sagas.${saga.name}.reconciliation.binding = explicit). The derived`,
    '    * handler is intentionally not generated; the named handwritten',
    '    * handler owns event binding. This override is explicit, never silent. */',
    '  val Binding: String = "explicit"',
    `  val HandlerClass: String = ${JSON.stringify(rec.handler)}`,
  ] : [
    '  val Binding: String = "derived"',
    '',
    ...aggregates.flatMap(p => {
      const cases = bindings.filter(b => b.p.aggregate === p.aggregate).map(b => [
        `      case e: ${p.entityType}.${b.evName} => Seq(Entry(`,
        '        transactionId = e.transactionId,',
        `        saga = ${JSON.stringify(saga.name)},`,
        `        participantRole = ${JSON.stringify(b.p.name)},`,
        '        aggregateId = aggregateId,',
        `        phase = ${JSON.stringify(b.ph.key)},`,
        `        eventType = ${JSON.stringify(b.evName)},`,
        `        direction = ${JSON.stringify(b.p.direction)},`,
        '        occurredAt = occurredAt,',
        `        status = ${JSON.stringify(b.ph.status)}${columns.length ? ',' : ''}`,
        ...columns.map((c, i) => `        ${c.name} = ${c.from === 'transactionId' ? 'e.transactionId' : `e.reservation.${c.from}`}${i < columns.length - 1 ? ',' : ''}`),
        '      ))',
      ].join('\n'));
      return [
        `  /** Consumes exactly the reconcileOn events declared for ${p.aggregate}`,
        '    * participants; other aggregate events are not subscribed. */',
        `  def onEvent(aggregateId: String, event: ${p.entityType}.Event, occurredAt: Instant): Seq[Entry] =`,
        '    event match {',
        ...cases,
        '      case _ => Nil // not a reconciled event for this saga',
        '    }',
        '',
      ];
    }),
  ];
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.projection`,
    '',
    ...[...imports].sort(),
    '',
    `/** [generated] Reconciliation read model for sagas.${saga.name}.`,
    '  * Fixed columns are framework-owned; business columns are declared',
    '  * mappings from event/context fields in the truth metadata. The',
    '  * composite primary key (transactionId, participantRole, phase)',
    '  * makes handler replay an idempotent upsert. Reconcile against the',
    '  * saga process record by transactionId: this side is what actually',
    '  * happened, the process record is where the flow got to. */',
    `object ${flow}Reconciliation {`,
    '',
    '  final case class Entry(',
    ...entryFields,
    '  )',
    '',
    `  val TableName: String = ${JSON.stringify(`${snake(flow)}_reconciliation`)}`,
    '',
    '  val CreateTableSql: String =',
    `    """CREATE TABLE IF NOT EXISTS ${snake(flow)}_reconciliation (`,
    ...ddlCols.map(l => `    ${l}`),
    '      , PRIMARY KEY (transaction_id, participant_role, phase)',
    '    )""".stripMargin',
    '',
    '  /** Events this reconciliation consumes, derived from participant',
    '    * reconcileOn metadata (never a second hand-written list). */',
    `  val SubscribedEvents: Set[String] = Set(${subscribed.map(e => JSON.stringify(e)).join(', ')})`,
    '',
    ...handlers,
    '}',
    '',
    `/** Read side of the ${flow} reconciliation view. */`,
    `trait ${flow}ReconciliationView {`,
    `  def entries(from: Instant, to: Instant): Future[Seq[${flow}Reconciliation.Entry]]`,
    `  def byTransaction(transactionId: String): Future[Seq[${flow}Reconciliation.Entry]]`,
    '}',
    ...(rec.binding === 'explicit' ? [] : [
      '',
      '/** Write side: only through the projection TxSession, so the',
      '  * reconciliation row and the projection offset commit in one',
      '  * transaction (exactly-once). No self-opened transaction path. */',
      `trait ${flow}ReconciliationRepository extends ${flow}ReconciliationView {`,
      `  def upsertTx(tx: TxSession, entry: ${flow}Reconciliation.Entry): Unit`,
      '  def ensureSchema(): Unit',
      '}',
    ]),
    '',
  ].join('\n');
}


/** Assembly specs for block-d Guice bindings (one per participant saga). */
export function participantSagaSpecs(canonicalV2, packageName, rp) {
  return participantSagas(canonicalV2).map(saga => {
    const ctx = sagaContext(canonicalV2, saga, packageName);
    return {
      flow: ctx.flow,
      sagaName: saga.name,
      argsSimple: ctx.argsSimple,
      argsType: ctx.argsType,
      // binding normalized at compile (default derived, SAGA_DEFAULTS); explicit is the declared override
      derived: saga.reconciliation?.binding !== 'explicit',
      repos: ctx.repos.map(r => ({ aggregate: r.aggregate, repoField: r.repoField, repoType: r.repoType })),
      strictDefinitionType: `${rp.strictSagaPackage}.StrictSagaDefinition[${ctx.argsSimple}]`,
      strictSagaPackage: rp.strictSagaPackage,
    };
  });
}

/**
 * Emit definition + entry face/client + reconciliation for one
 * participant saga. Returns true when handled (caller skips the shadow
 * module emission).
 */
export function emitParticipantSaga({ saga, canonicalV2, packageName, pkgDir, docId, rp, files, handwrittenFiles }) {
  const ctx = sagaContext(canonicalV2, saga, packageName);
  // truth resilience > bindings sagaTimeoutSeconds > generator default
  const timeoutSeconds = resolveSagaTimeoutSeconds(canonicalV2, saga);
  files[`app/${pkgDir}/application/process/${ctx.flow}SagaDefinition.scala`] =
    definitionFile({ saga, ctx, packageName, docId, rp, timeoutSeconds });
  files[`app/${pkgDir}/application/process/${ctx.flow}Receipts.scala`] =
    receiptsFile({ saga, ctx, packageName, docId, rp });
  files[`app/${pkgDir}/application/process/${ctx.flow}InvocationFace.scala`] =
    invocationFaceFile({ saga, ctx, packageName, docId, rp });
  files[`app/${pkgDir}/infrastructure/bootstrap/${ctx.flow}SagaClient.scala`] =
    sagaClientFile({ saga, ctx, packageName, docId, rp, timeoutSeconds });
  if (handwrittenFiles) {
    handwrittenFiles[`handwritten/scala/${pkgDir}/infrastructure/bootstrap/${ctx.flow}ReconcileAuthorizer.scala`] =
      authorizerClozeFile({ saga, ctx, packageName, rp });
  }
  files[`app/${pkgDir}/application/projection/${ctx.flow}Reconciliation.scala`] =
    reconciliationFile({ saga, ctx, packageName, docId });
  if (saga.reconciliation?.binding !== 'explicit') {
    files[`app/${pkgDir}/application/projection/${ctx.flow}ReconciliationProjection.scala`] =
      reconciliationProjectionFile({ saga, ctx, packageName, docId });
    files[`app/${pkgDir}/infrastructure/repositories/projection/${ctx.flow}ReconciliationRepositoryImpl.scala`] =
      reconciliationRepositoryImplFile({ saga, ctx, packageName, docId, dialect: resolveSqlDialect(canonicalV2) });
  }
  files[`app/${pkgDir}/infrastructure/bootstrap/${ctx.flow}SagaBootstrap.scala`] =
    sagaBootstrapFile({ saga, ctx, packageName, docId, rp });
  return true;
}
