// Participant saga generation (H-22, Barry model 2026-12-11).
//
// A saga that declares `args` + complete participant wiring metadata
// (context/zone/entity/direction/expects/reconcileOn, validated in
// lib/v2/saga-participant.mjs) generates real code instead of the
// string-fold shadow module:
// - <Flow>SagaDefinition.scala: typed SagaDefinition derived from the
//   declaration (errorRules/timeout/resilience/preCheck/onResult
//   semantics retained; steps bind aggregate commands through
//   TxContext[Payload]) plus the strict StrictSagaDefinition view.
// - <Flow>ParticipantPorts.scala: strict PhasePort adapter (execute +
//   phase-aware query). Participant is the aggregate itself; the
//   adapter only wires the entity into the saga framework. No
//   terminal zone: prepare in-zone = confirmed, absent = not executed
//   (fenced by the aggregate AlreadyApplied guard); confirm/cancel
//   in-zone = still pending, absent = already closed (the coordinator
//   only sends confirm/cancel after a confirmed prepare in its own
//   process record, so absence has no ambiguity).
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
import { receiptEventName, receiptHelperName, receiptTypeName, receiptsFile } from './saga-receipts.mjs';

const PHASES = [
  { key: 'prepare', strict: 'Prepare', builder: 'prepare', status: 'pending' },
  { key: 'confirm', strict: 'Commit', builder: 'commit', status: 'confirmed' },
  { key: 'cancel', strict: 'Compensate', builder: 'compensate', status: 'cancelled' },
];

function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();
}

function sqlType(rt) {
  switch (rt?.kind) {
    case 'int': return 'BIGINT';
    case 'decimal': return `DECIMAL(38, ${rt.scale ?? 2})`;
    case 'bool': return 'BOOLEAN';
    default: return 'VARCHAR(512)';
  }
}

/** Participant sagas with complete wiring metadata (args declared). */
export function participantSagas(canonicalV2) {
  const explicit = canonicalV2.structures?.sagas ?? canonicalV2.sagas ?? [];
  return explicit.filter(s => s.args && (s.participants ?? []).length > 0
    && s.participants.every(p => p.context && p.zone && p.entity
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

function definitionFile({ saga, ctx, packageName, docId, rp }) {
  const { flow, argsSimple, participants, repos } = ctx;
  const resilience = saga.resilience ?? { maxRetries: 3, timeoutPerAttemptSeconds: 5, recovery: 'failIfOngoing' };
  const recovery = resilience.recovery === 'retryIfOngoing' ? 'RetryIfOngoing' : 'FailIfOngoing';
  const digest = 'sha256:' + crypto.createHash('sha256')
    .update(JSON.stringify({ name: saga.name, version: saga.version ?? 1, args: saga.args, participants: saga.participants }))
    .digest('hex');
  const imports = new Set([
    'import akka.actor.typed.Scheduler',
    'import scala.concurrent.ExecutionContext',
    'import scala.concurrent.duration._',
    'import scala.util.Try',
    'import com.google.protobuf.ByteString',
    'import play.api.libs.json.{Format, Json}',
    `import ${rp.commonPackage}.TxContext`,
    `import ${rp.commonPackage}.CommonTypes.iMadzError`,
    `import ${rp.legacySagaPackage}.dsl.{ArgsCodec, RecoveryBehavior, ResiliencePolicy, SagaBusinessEvent, SagaDefinition, SagaRegistry, SagaStep}`,
    `import ${rp.strictSagaPackage}.{CodecPin, PayloadCodec, StrictParticipant, StrictSagaDefinition}`,
    `import ${ctx.argsType}`,
  ]);
  for (const p of participants) {
    imports.add(`import ${packageName}.application.aggregates.${p.protocol}`);
    imports.add(`import ${p.contextType}`);
  }
  for (const r of repos) imports.add(`import ${r.repoType}`);
  const steps = participants.map(p => [
    `        SagaStep.builder[iMadzError, ${flow}SagaContext](${JSON.stringify(p.name)})`,
    '          .inGroup(1)',
    `          .withErrorRules(${flow}ParticipantPorts.errorRules)`,
    `          .withTimeout(${resilience.timeoutPerAttemptSeconds}.seconds)`,
    `          .withResilience(ResiliencePolicy(maxRetries = ${resilience.maxRetries}, timeoutPerAttempt = ${resilience.timeoutPerAttemptSeconds}.seconds, recovery = RecoveryBehavior.${recovery}))`,
    ...PHASES.flatMap(ph => [
      `          .${ph.builder}`,
      `            .ref(ctx => ctx.${p.repoField}.entityRefFor(args.${p.entity}))`,
      `            .command[${p.protocol}.Reply]((txId, replyTo) => ${commandExpr(p, ph, 'txId', 'args', 'replyTo')})`,
      `            .mapReply(reply => ${flow}ParticipantPorts.mapReply(reply, ${JSON.stringify(receiptEventName(p, ph))}, events => ${flow}Receipts.${receiptHelperName(p, ph)}.fromEvents(args.${p.entity})(events).isDefined))`,
    ]),
    '          .build()',
  ].join('\n')).join(',\n');
  const preCheckLines = (saga.preCheck ?? []).map(check => check.positive
    ? `        .flatMap(a => Either.cond(a.${check.positive} > 0, a, iMadzError("PRECHECK_FAILED", "${check.positive} must be positive")))`
    : `        .flatMap(a => Either.cond(a.${check.distinct[0]} != a.${check.distinct[1]}, a, iMadzError("PRECHECK_FAILED", "${check.distinct[0]} and ${check.distinct[1]} must differ")))`);
  const preChecks = preCheckLines.map((l, i) => i === preCheckLines.length - 1 ? l + ',' : l);
  const strictParticipants = participants.map(p => [
    `        StrictParticipant[${argsSimple}](`,
    `          stepId = ${JSON.stringify(p.name)},`,
    `          participantId = ${JSON.stringify(p.name)},`,
    `          resource = args.${p.entity},`,
    `          phases = ${flow}ParticipantPorts.${toCamel(p.name)}(${p.repoField}))`,
  ].join('\n')).join(',\n');
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    ...[...imports].sort(),
    '',
    `/** Wiring context for the ${flow} saga: aggregate repositories only.`,
    '  * The participant is the aggregate entity itself; this context just',
    '  * resolves entity refs, it holds no saga state. */',
    `final case class ${flow}SagaContext(`,
    repos.map(r => `    ${r.repoField}: ${r.aggregate}Repository`).join(',\n') + ')',
    '',
    `/** [generated] Saga definition derived from the truth declaration`,
    `  * sagas.${saga.name} (participants, context, expects, resilience,`,
    '  * errorRules, preCheck, onResult). Do not hand-edit; change the truth. */',
    `object ${flow}SagaDefinition {`,
    '',
    ...(saga.onResult ? [
      `  final case class ${saga.onResult}(args: ${argsSimple}) extends SagaBusinessEvent`,
      '',
    ] : []),
    `  private implicit val argsFormat: Format[${argsSimple}] = Json.format[${argsSimple}]`,
    '',
    `  def definition(implicit ec: ExecutionContext, scheduler: Scheduler): SagaDefinition[iMadzError, ${flow}SagaContext, ${argsSimple}] =`,
    '    SagaDefinition(',
    `      name = ${JSON.stringify(saga.name)},`,
    `      version = ${saga.version ?? 1},`,
    `      argsCodec = ArgsCodec.playJson[${argsSimple}],`,
    '      steps = args => Seq(',
    steps + '),',
    preChecks.length > 0 ? '      preCheck = args => Right(args)' : '      preCheck = args => Right(args),',
    ...preChecks,
    `      errorText = e => (e.code, e.message),`,
    saga.onResult
      ? `      onResult = (args, _) => Seq(${saga.onResult}(args)),`
      : '      onResult = (_, _) => Nil,',
    `      defaultResilience = ResiliencePolicy(maxRetries = ${resilience.maxRetries}, timeoutPerAttempt = ${resilience.timeoutPerAttemptSeconds}.seconds, recovery = RecoveryBehavior.${recovery}))`,
    '',
    '  /** Register before cluster sharding recovers any coordinator entity. */',
    '  def register(implicit ec: ExecutionContext, scheduler: Scheduler): Unit =',
    '    SagaRegistry.register(definition)',
    '',
    '  /** Strict view of the same declaration: PhasePort execute + query,',
    '    * coordinator-owned recovery. Definition digest pins the declared',
    '    * wiring metadata; drift suspends instead of guessing. */',
    `  def strictDefinition(${repos.map(r => `${r.repoField}: ${r.aggregate}Repository`).join(', ')})`,
    `      (implicit ec: ExecutionContext): StrictSagaDefinition[${argsSimple}] =`,
    `    StrictSagaDefinition[${argsSimple}](`,
    `      name = ${JSON.stringify(saga.name)},`,
    `      version = ${saga.version ?? 1},`,
    `      definitionDigest = ${JSON.stringify(digest)},`,
    `      argsCodec = new PayloadCodec[${argsSimple}] {`,
    `        def pin: CodecPin = CodecPin(${JSON.stringify(`${snake(flow)}-args`)}, ${saga.version ?? 1})`,
    `        def encode(value: ${argsSimple}): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))`,
    `        def decode(bytes: ByteString): Try[${argsSimple}] = Try(Json.parse(bytes.toStringUtf8).as[${argsSimple}])`,
    '      },',
    '      participants = args => Vector(',
    strictParticipants + '))',
    '}',
    '',
  ].join('\n');
}

function portsFile({ saga, ctx, packageName, docId, rp }) {
  const { flow, argsSimple, participants, repos } = ctx;
  const resilience = saga.resilience ?? { timeoutPerAttemptSeconds: 5 };
  const nonRetryable = [...new Set([...(saga.errorRules?.nonRetryable ?? []), 'EXPECTED_EVENT_MISSING'])];
  const imports = new Set([
    'import akka.util.Timeout',
    'import scala.concurrent.{ExecutionContext, Future}',
    'import scala.concurrent.duration._',
    `import ${rp.commonPackage}.{Disposition, TxContext}`,
    `import ${rp.commonPackage}.CommonTypes.iMadzError`,
    `import ${rp.legacySagaPackage}.SagaParticipant.SagaResult`,
    `import ${rp.legacySagaPackage}.dsl.{ErrorAction, ErrorRules}`,
    `import ${rp.strictSagaPackage}.{ConfirmedReceipt, NotExecuted, OperationRequest, PayloadCodec, Phase, PhaseBinding, PhaseOutcome, PhasePort, QuerySafety, Rejected, Unknown}`,
    `import ${ctx.argsType}`,
  ]);
  for (const p of participants) {
    imports.add(`import ${packageName}.application.aggregates.${p.protocol}`);
    imports.add(`import ${packageName}.domain.entities.${p.entityType}`);
    imports.add(`import ${p.contextType}`);
  }
  for (const r of repos) imports.add(`import ${r.repoType}`);

  // Legacy DSL reply mapping shares the same typed event-presence
  // check (receipt helper fromEvents), never class-name strings.
  const mapReplyOverloads = repos.map(r => [
    `  def mapReply(reply: ${r.protocol}.Reply, expectedEvent: String,`,
    `      present: Vector[${r.entityType}.Event] => Boolean): Either[iMadzError, SagaResult[String]] =`,
    '    reply match {',
    `      case ${r.protocol}.Accepted(_, Disposition.AlreadyApplied) => Right(SagaResult(expectedEvent))`,
    `      case ${r.protocol}.Accepted(events, _) =>`,
    '        if (present(events)) Right(SagaResult(expectedEvent))',
    '        else Left(iMadzError("EXPECTED_EVENT_MISSING",',
    '          s"expected event $expectedEvent not present in aggregate reply"))',
    `      case ${r.protocol}.Refused(error) => Left(error)`,
    '    }',
  ].join('\n')).join('\n\n');

  const rolePorts = participants.map(p => {
    const queryFn = `query${toPascal(p.name)}Tx`;
    const queryCmd = `Query${toPascal(p.zone)}Tx`;
    // One shared verification function per participant (Barry
    // 2026-12-11 late): the three phase ports delegate to it instead
    // of carrying six copies of the same body. Verification asks the
    // aggregate's dedicated tx-zone command — never GetState, so the
    // whole domain state is not pulled into the coordinator layer.
    // The reply is the zone reservation (Option[Payload]): prepare
    // confirmation can build its receipt from it; confirm/cancel
    // absence is the confirmation and honestly carries less.
    // Polarity: prepare in-zone = confirmed, absent = not executed
    // (safe to (re-)prepare, fenced by the AlreadyApplied guard);
    // confirm/cancel in-zone = still pending, absent = already
    // closed. No terminal zone: the coordinator only sends
    // confirm/cancel after a confirmed prepare in its own process
    // record, so absence has no ambiguity.
    const sharedQuery = [
      '  /** Shared verification for all three phases. Prepare: in-zone =',
      '    * confirmed (receipt built from the zone reservation), absent',
      '    * = not executed (safe to (re-)prepare, fenced by the',
      '    * AlreadyApplied guard). Confirm/cancel: in-zone = still',
      '    * pending, absent = already closed (receipt from confirmation,',
      '    * business fields honestly absent). No terminal zone: the',
      '    * coordinator only sends confirm/cancel after a confirmed',
      '    * prepare in its own process record, so absence has no',
      '    * ambiguity. */',
      `  private def ${queryFn}[R](repository: ${p.aggregate}Repository, phase: Phase,`,
      `      request: OperationRequest[${argsSimple}], confirm: Option[${p.context}] => R)`,
      '      (implicit ec: ExecutionContext): Future[PhaseOutcome[R]] = {',
      '    val args = request.args',
      '    val transactionId = request.identity.transaction.transactionId',
      `    implicit val timeout: Timeout = Timeout(${resilience.timeoutPerAttemptSeconds}.seconds)`,
      `    repository.entityRefFor(args.${p.entity})`,
      `      .ask[Option[${p.context}]](replyTo => ${p.protocol}.${queryCmd}(transactionId, replyTo))`,
      '      .map { reservation =>',
      '        phase match {',
      '          case Phase.Prepare =>',
      '            if (reservation.isDefined) ConfirmedReceipt(request.identity, confirm(reservation))',
      `            else NotExecuted(request.identity, "tx zone ${p.zone} holds no entry for this transaction", safeToRetry = true)`,
      '          case _ =>',
      `            if (reservation.isDefined) NotExecuted(request.identity, "tx zone ${p.zone} still holds this transaction", safeToRetry = true)`,
      '            else ConfirmedReceipt(request.identity, confirm(None))',
      '        }',
      '      }',
      '  }',
    ].join('\n');
    const phasePorts = PHASES.map(ph => {
      const receipt = `${flow}Receipts.${receiptTypeName(p, ph)}`;
      const helper = `${flow}Receipts.${receiptHelperName(p, ph)}`;
      return [
        `      Phase.${ph.strict} -> PhaseBinding(new PhasePort[${argsSimple}, ${receipt}] {`,
        `        def receiptCodec: PayloadCodec[${receipt}] = ${helper}.codec`,
        '        def querySafety: QuerySafety = QuerySafety.DeclaredReadOnly',
        '',
        `        def execute(request: OperationRequest[${argsSimple}]): Future[PhaseOutcome[${receipt}]] = {`,
        '          val args = request.args',
        '          val transactionId = request.identity.transaction.transactionId',
        `          implicit val timeout: Timeout = Timeout(${resilience.timeoutPerAttemptSeconds}.seconds)`,
        `          repository.entityRefFor(args.${p.entity})`,
        `            .ask[${p.protocol}.Reply](replyTo => ${commandExpr(p, ph, 'transactionId', 'args', 'replyTo')})`,
        '            .map {',
        `              case ${p.protocol}.Accepted(_, Disposition.AlreadyApplied) =>`,
        '                // Already persisted earlier; the event-building scene',
        '                // is gone. Receipt from confirmation, honestly poorer',
        '                // than the execute path — never a bare transactionId.',
        `                ConfirmedReceipt(request.identity, ${helper}.fromConfirmation(transactionId, args.${p.entity}, None))`,
        `              case ${p.protocol}.Accepted(events, _) =>`,
        `                ${helper}.fromEvents(args.${p.entity})(events) match {`,
        '                  case Some(receipt) => ConfirmedReceipt(request.identity, receipt)',
        '                  case None => Unknown(request.identity,',
        `                    "expected event ${receiptEventName(p, ph)} not present in aggregate reply")`,
        '                }',
        `              case ${p.protocol}.Refused(error) =>`,
        '                Rejected(request.identity, s"${error.code}: ${error.message}")',
        '            }',
        '        }',
        '',
        `        def query(request: OperationRequest[${argsSimple}]): Future[PhaseOutcome[${receipt}]] = {`,
        '          val args = request.args',
        '          val transactionId = request.identity.transaction.transactionId',
        `          ${queryFn}(repository, Phase.${ph.strict}, request,`,
        `            reservation => ${helper}.fromConfirmation(transactionId, args.${p.entity}, reservation))`,
        '        }',
        '      })',
      ].join('\n');
    }).join(',\n');
    return [
      `  /** ${p.name} role on ${p.aggregate} (zone ${p.zone}, direction ${p.direction}). */`,
      sharedQuery,
      '',
      `  def ${toCamel(p.name)}(repository: ${p.aggregate}Repository)`,
      `      (implicit ec: ExecutionContext): Map[Phase, PhaseBinding[${argsSimple}]] =`,
      '    Map(',
      phasePorts + ')',
    ].join('\n');
  }).join('\n\n');

  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    ...[...imports].sort(),
    '',
    `/** [generated] Strict PhasePort adapter for sagas.${saga.name}.`,
    '  * The participant is the aggregate entity itself; this adapter only',
    '  * wires entity asks into the saga framework and answers query via',
    '  * the aggregate dedicated tx-zone verification command. Receipts',
    `  * are built by ${flow}Receipts helpers (fromEvents on execute,`,
    '  * fromConfirmation on AlreadyApplied/query). It holds no state',
    '  * and never coordinates recovery. */',
    `object ${flow}ParticipantPorts {`,
    '',
    '  val errorRules: ErrorRules[iMadzError] = ErrorRules[iMadzError](',
    `    { case e if Set(${nonRetryable.map(c => JSON.stringify(c)).join(', ')}).contains(e.code) => ErrorAction.NonRetryable },`,
    '    (e: iMadzError) => s"${e.code}: ${e.message}")',
    '',
    mapReplyOverloads,
    '',
    rolePorts,
    '}',
    '',
  ].join('\n');
}

function reconciliationFile({ saga, ctx, packageName, docId }) {
  const { flow, participants, nominalIdx } = ctx;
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
      derived: (saga.reconciliation?.binding ?? 'derived') !== 'explicit',
      repos: ctx.repos.map(r => ({ aggregate: r.aggregate, repoField: r.repoField, repoType: r.repoType })),
      strictDefinitionType: `${rp.strictSagaPackage}.StrictSagaDefinition[${ctx.argsSimple}]`,
    };
  });
}

/**
 * Emit definition + adapter + reconciliation for one participant saga.
 * Returns true when handled (caller skips the shadow module emission).
 */
export function emitParticipantSaga({ saga, canonicalV2, packageName, pkgDir, docId, rp, files }) {
  const ctx = sagaContext(canonicalV2, saga, packageName);
  files[`app/${pkgDir}/application/process/${ctx.flow}SagaDefinition.scala`] =
    definitionFile({ saga, ctx, packageName, docId, rp });
  files[`app/${pkgDir}/application/process/${ctx.flow}Receipts.scala`] =
    receiptsFile({ saga, ctx, packageName, docId, rp });
  files[`app/${pkgDir}/application/process/${ctx.flow}ParticipantPorts.scala`] =
    portsFile({ saga, ctx, packageName, docId, rp });
  files[`app/${pkgDir}/application/process/${ctx.flow}InvocationFace.scala`] = [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    `import ${ctx.argsType}`,
    'import scala.concurrent.Future',
    '',
    `/** Entry face for the ${ctx.flow} saga: start by typed args, never a`,
    '  * stringly payload map. Completion/recovery belong to the saga',
    '  * coordinator; this face only names the request. */',
    `object ${ctx.flow}InvocationFace {`,
    `  final case class StartRequest(transactionId: String, args: ${ctx.argsSimple})`,
    '  trait Client {',
    '    def start(req: StartRequest): Future[String]',
    '  }',
    '}',
    '',
  ].join('\n');
  files[`app/${pkgDir}/application/projection/${ctx.flow}Reconciliation.scala`] =
    reconciliationFile({ saga, ctx, packageName, docId });
  if ((saga.reconciliation?.binding ?? 'derived') !== 'explicit') {
    files[`app/${pkgDir}/application/projection/${ctx.flow}ReconciliationProjection.scala`] =
      reconciliationProjectionFile({ saga, ctx, packageName, docId });
    files[`app/${pkgDir}/infrastructure/repositories/projection/${ctx.flow}ReconciliationRepositoryImpl.scala`] =
      reconciliationRepositoryImplFile({ saga, ctx, packageName, docId, dialect: resolveSqlDialect(canonicalV2) });
  }
  files[`app/${pkgDir}/infrastructure/bootstrap/${ctx.flow}SagaBootstrap.scala`] =
    sagaBootstrapFile({ saga, ctx, packageName, docId });
  return true;
}
