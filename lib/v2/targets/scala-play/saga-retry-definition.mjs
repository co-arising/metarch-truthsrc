// Idempotent-retry recovery mode generation (Barry 2026-12-12, two
// recovery modes step 2): a saga declaring `recovery: retry` generates
// a RetrySagaDefinition assembly instead of the strict DSL declaration.
// The declaration surface is shared with verified mode (participants,
// three phase commands, TxContext construction, preCheck, onResult,
// reconciliation); what retry mode does NOT generate is the verified
// apparatus: no Receipts file/codec, no reservation verification
// command, no ReconcileAuthorizer cloze. The coordinator retries under
// the declared RetryPolicy; the participant AlreadyApplied guard (the
// shared foundation) answers a repeat Confirmed so the effect applies
// at most once. errorRules.nonRetryable classifies Refused replies in
// mapReply: listed codes are terminal Rejected, everything else is
// Unknown and retried; with no errorRules declaration a Refused reply
// is Rejected (legacy ErrorRules default: unmatched = non-retryable).
import { toCamel } from '../../codegen/onion-routes.mjs';
import {
  SAGA_PHASES, commandExpr, commandFnNames, nestedRecordFormats, preCheckLambda, snake,
} from './saga-wiring-shared.mjs';

function backoffExpr(backoff) {
  if (backoff?.exponential) {
    const e = backoff.exponential;
    return `RetryBackoff.Exponential(${e.initialSeconds}.seconds, ${e.factor}, ${e.maxSeconds}.seconds)`;
  }
  return `RetryBackoff.Fixed(${backoff?.fixedSeconds}.seconds)`;
}

function expectedEventsPredicate(p, ph) {
  const checks = (p[ph.key].expects ?? []).map(ev =>
    `events.exists { case _: ${p.entityType}.${ev} => true; case _ => false }`);
  return `events => ${checks.join(' && ')}`;
}

function wiringFunctions({ saga, ctx, timeoutSeconds, cmdNames }) {
  const { argsSimple, participants } = ctx;
  const lines = [
    '  // ---- wiring functions: the declaration above only references',
    '  // these; command construction, reply classification and port',
    '  // assembly live here, named, once each. ----',
    '',
  ];
  for (const p of participants) {
    const role = toCamel(p.name);
    lines.push(
      `  private def ${role}Ref(repository: ${p.aggregate}Repository, args: ${argsSimple}): EntityRef[${p.protocol}.Command] =`,
      `    repository.entityRefFor(args.${p.entity})`,
      '',
    );
    for (const ph of SAGA_PHASES) {
      lines.push(
        `  private def ${cmdNames.get(`${p.name}:${ph.key}`)}(args: ${argsSimple}, txId: String, replyTo: ActorRef[${p.protocol}.Reply]): ${p.protocol}.Command =`,
        `    ${commandExpr(p, ph, 'txId', 'args', 'replyTo')}`,
        '',
      );
    }
  }
  const nonRetryable = saga.errorRules?.nonRetryable ?? [];
  for (const p of ctx.repos) {
    lines.push(
      `  /** Reply classification for ${p.aggregate} participants, shared by`,
      '    * every phase: AlreadyApplied (the idempotency guard saw this',
      '    * transactionId before) confirms — the effect already applied',
      '    * exactly once; an Accepted reply must carry the expected event,',
      '    * else Unknown; Refused is ' + (nonRetryable.length
        ? 'Rejected only for the declared'
        : 'Rejected (no errorRules declared:'),
      ...(nonRetryable.length
        ? ['    * nonRetryable codes, Unknown (retry) for everything else. */']
        : ['    * legacy ErrorRules default, unmatched = non-retryable). */']),
      `  private def map${p.aggregate}Reply(expected: Vector[${p.entityType}.Event] => Boolean)`,
      `      (reply: ${p.protocol}.Reply): RetryOutcome = reply match {`,
      `    case ${p.protocol}.Accepted(_, Disposition.AlreadyApplied) => RetryOutcome.Confirmed`,
      `    case ${p.protocol}.Accepted(events, _) =>`,
      '      if (expected(events)) RetryOutcome.Confirmed',
      '      else RetryOutcome.Unknown("expected event not present in aggregate reply")',
      `    case ${p.protocol}.Refused(error) =>`,
      ...(nonRetryable.length ? [
        `      if (Set(${nonRetryable.map(c => JSON.stringify(c)).join(', ')}).contains(error.code))`,
        '        RetryOutcome.Rejected(s"${error.code}: ${error.message}")',
        '      else RetryOutcome.Unknown(s"${error.code}: ${error.message}")',
      ] : [
        '      RetryOutcome.Rejected(s"${error.code}: ${error.message}")',
      ]),
      '  }',
      '',
    );
  }
  for (const p of participants) {
    const role = toCamel(p.name);
    for (const ph of SAGA_PHASES) {
      const portName = `${role}${ph.strict}Port`;
      lines.push(
        `  private def ${portName}(repository: ${p.aggregate}Repository)`,
        `      (implicit ec: ExecutionContext): RetryPhasePort[${argsSimple}] =`,
        '    RetryPhasePort(request =>',
        `      ${role}Ref(repository, request.args)`,
        `        .ask[${p.protocol}.Reply](replyTo =>`,
        `          ${cmdNames.get(`${p.name}:${ph.key}`)}(request.args, request.identity.transactionId, replyTo))(Timeout(${timeoutSeconds}.seconds))`,
        `        .map(map${p.aggregate}Reply(${expectedEventsPredicate(p, ph)})))`,
        '',
      );
    }
  }
  return lines;
}

export function retryDefinitionFile({ saga, ctx, packageName, docId, rp, timeoutSeconds }) {
  const { flow, argsSimple, participants, repos } = ctx;
  const cmdNames = commandFnNames(participants);
  const imports = new Set([
    'import akka.actor.typed.ActorRef',
    'import akka.cluster.sharding.typed.scaladsl.{EntityRef, EntityTypeKey}',
    'import akka.persistence.typed.PersistenceId',
    'import akka.util.Timeout',
    'import com.google.protobuf.ByteString',
    'import play.api.libs.json.{Format, Json}',
    'import scala.concurrent.ExecutionContext',
    'import scala.concurrent.duration._',
    'import scala.util.Try',
    `import ${rp.commonPackage}.{Disposition, TxContext}`,
    `import ${rp.strictSagaPackage}.{CodecPin, PayloadCodec}`,
    `import ${rp.retrySagaPackage}.{RetryBackoff, RetryOutcome, RetryParticipant, RetryPhasePort, RetryPolicy, RetrySagaCoordinator, RetrySagaDefinition}`,
    `import ${ctx.argsType}`,
  ]);
  for (const p of participants) {
    imports.add(`import ${packageName}.application.aggregates.${p.protocol}`);
    imports.add(`import ${packageName}.domain.entities.${p.entityType}`);
    imports.add(`import ${p.contextType}`);
  }
  for (const r of repos) imports.add(`import ${r.repoType}`);
  const argsFormats = nestedRecordFormats({
    rootTypes: (ctx.valueObjects.get(saga.args)?.fields ?? []).map(f => f.resolvedType),
    valueObjects: ctx.valueObjects, packageName,
  });
  for (const line of argsFormats.imports) imports.add(line);

  const participantDecls = participants.map(p => {
    const role = toCamel(p.name);
    return [
      `        RetryParticipant(stepId = ${JSON.stringify(p.name)}, participantId = ${JSON.stringify(p.name)}, resource = _.${p.entity},`,
      `          prepare = ${role}PreparePort(${p.repoField}),`,
      `          commit = ${role}CommitPort(${p.repoField}),`,
      `          compensate = ${role}CompensatePort(${p.repoField}))`,
    ].join('\n');
  }).join(',\n');
  const preCheck = preCheckLambda(saga);
  const resilience = saga.resilience ?? {};

  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    ...[...imports].sort(),
    '',
    `/** [generated] Retry saga declaration for sagas.${saga.name}`,
    '  * (recovery: retry): the coordinator never verifies — on an',
    '  * unknown outcome it retries under the declared policy and the',
    '  * participant AlreadyApplied guard, keyed by the stable operation',
    '  * identity, applies the effect at most once. No receipt codec, no',
    '  * reservation query, no authorizer in this mode. Terminal prepare',
    '  * failure compensates in reverse order; commit/compensate retry',
    '  * under the same maxRetries budget and suspend for an operator',
    '  * (Suspended + fixStep/retryPhase) when it is exhausted —',
    '  * must-succeed is conditional on the machine being able to.',
    '  * singleStep start pauses before every step; proceed advances',
    '  * one step. preCheck is',
    '  * enforced before Started is persisted. The declaration is wiring',
    '  * only; command construction, reply classification and port',
    '  * assembly are the named functions below it.',
    '  * Do not hand-edit; change the truth. */',
    `object ${flow}SagaDefinition {`,
    '',
    '  /** Coordinator entity type: one entity per transactionId. */',
    '  val CoordinatorEntityKey: EntityTypeKey[RetrySagaCoordinator.Command] =',
    `    EntityTypeKey[RetrySagaCoordinator.Command](${JSON.stringify(`retry-saga-${saga.name}`)})`,
    '',
    '  /** Retry persistence namespace — never a strict or legacy journal. */',
    '  def persistenceId(transactionId: String): PersistenceId =',
    `    PersistenceId.ofUniqueId(s"retry-saga|${saga.name}|$transactionId")`,
    '',
    ...(argsFormats.lines.length ? [
      '  // Nested record formats for the args codec, innermost first:',
      '  // Json.format[Args] resolves each nested record through these.',
      ...argsFormats.lines,
      '',
    ] : []),
    `  private implicit val argsFormat: Format[${argsSimple}] = Json.format[${argsSimple}]`,
    '',
    `  val argsCodec: PayloadCodec[${argsSimple}] = new PayloadCodec[${argsSimple}] {`,
    `    def pin: CodecPin = CodecPin(${JSON.stringify(`${snake(flow)}-args`)}, ${saga.version})`,
    `    def encode(value: ${argsSimple}): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))`,
    `    def decode(bytes: ByteString): Try[${argsSimple}] = Try(Json.parse(bytes.toStringUtf8).as[${argsSimple}])`,
    '  }',
    '',
    `  /** Declared in truth sagas.${saga.name}: version ${saga.version}, recovery: retry.`,
    '    * Policy numbers are the truth resilience declaration (canonical',
    '    * SAGA_DEFAULTS when undeclared: maxRetries 3, backoff fixed 1s);',
    '    * attemptTimeout follows the shared timeout chain (truth',
    '    * resilience.timeoutPerAttemptSeconds > bindings',
    '    * sagaTimeoutSeconds > generator default). */',
    `  def definition(${repos.map(r => `${r.repoField}: ${r.aggregate}Repository`).join(', ')})`,
    `      (implicit ec: ExecutionContext): RetrySagaDefinition[${argsSimple}] =`,
    '    RetrySagaDefinition(',
    `      name = ${JSON.stringify(saga.name)},`,
    `      version = ${saga.version},`,
    '      argsCodec = argsCodec,',
    '      participants = _ => Vector(',
    participantDecls + '),',
    `      policy = RetryPolicy(maxRetries = ${resilience.maxRetries}, backoff = ${backoffExpr(resilience.backoff)}, attemptTimeout = ${timeoutSeconds}.seconds)` +
      (preCheck ? ',' : ')'),
    ...(preCheck ? [`      preCheck = ${preCheck})`] : []),
    '',
    ...wiringFunctions({ saga, ctx, timeoutSeconds, cmdNames }),
    '}',
    '',
  ].join('\n');
}

export function retryInvocationFaceFile({ saga, ctx, packageName, docId, rp }) {
  const { flow, argsSimple } = ctx;
  const imports = new Set([
    'import scala.concurrent.Future',
    `import ${rp.retrySagaPackage}.{RetryStatus, RetryTransactionIdentity}`,
    `import ${rp.strictSagaPackage}.Phase`,
    `import ${ctx.argsType}`,
  ]);
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    ...[...imports].sort(),
    '',
    `/** Entry face for the ${flow} saga (recovery: retry): start by typed`,
    '  * args, never a stringly payload map. start only confirms the',
    '  * transaction is durably started; completion is observed by',
    '  * polling status. No reconcile entry: recovery resumes driving',
    '  * automatically under the idempotency guard. Operator surface',
    '  * (legacy manual-fix/single-step alignment): a commit/compensate',
    '  * that exhausts its retry budget suspends — fixStep marks the',
    '  * stuck step logically succeeded after an offline fix,',
    '  * retryPhase/resolveSuspended re-drive it after the external',
    '  * condition is repaired; singleStep start pauses before every',
    '  * step and proceed advances exactly one. */',
    `object ${flow}InvocationFace {`,
    `  final case class StartRequest(transactionId: String, args: ${argsSimple}, singleStep: Boolean = false)`,
    '',
    '  sealed trait StartOutcome',
    '  object StartOutcome {',
    '    final case class Accepted(identity: RetryTransactionIdentity) extends StartOutcome',
    '    final case class Denied(reason: String) extends StartOutcome',
    '    case object Conflicting extends StartOutcome',
    '  }',
    ...(saga.onResult ? [
      '',
      '  /** Completion business event (truth onResult), carried on the',
      '    * status surface once the saga has Succeeded. */',
      `  final case class ${saga.onResult}(args: ${argsSimple})`,
    ] : []),
    '',
    '  final case class SagaStatus(',
    '    status: RetryStatus,',
    '    identity: Option[RetryTransactionIdentity],',
    '    paused: Boolean,',
    '    suspendedStep: Option[String],',
    '    suspendedPhase: Option[Phase],',
    '    reason: String' + (saga.onResult ? ',' : ')'),
    ...(saga.onResult ? [`    result: Option[${saga.onResult}])`] : []),
    '',
    '  trait Client {',
    '    def start(req: StartRequest): Future[StartOutcome]',
    '    def status(transactionId: String): Future[SagaStatus]',
    '    def fixStep(transactionId: String, stepId: String, phase: Phase): Future[StartOutcome]',
    '    def retryPhase(transactionId: String): Future[StartOutcome]',
    '    def resolveSuspended(transactionId: String): Future[StartOutcome]',
    '    def proceed(transactionId: String): Future[StartOutcome]',
    '  }',
    '}',
    '',
  ].join('\n');
}

export function retrySagaClientFile({ saga, ctx, packageName, docId, rp, timeoutSeconds }) {
  const { flow, argsSimple } = ctx;
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.infrastructure.bootstrap`,
    '',
    'import akka.actor.typed.scaladsl.adapter._',
    'import akka.cluster.sharding.typed.scaladsl.ClusterSharding',
    'import akka.util.Timeout',
    'import javax.inject.{Inject, Singleton}',
    'import scala.concurrent.{ExecutionContext, Future}',
    'import scala.concurrent.duration._',
    `import ${packageName}.application.process.${flow}InvocationFace`,
    `import ${packageName}.application.process.${flow}InvocationFace.{SagaStatus, StartOutcome, StartRequest}`,
    `import ${packageName}.application.process.${flow}SagaDefinition`,
    `import ${ctx.argsType}`,
    `import ${rp.retrySagaPackage}.{RetrySagaCoordinator, RetrySagaDefinition, RetryStatus}`,
    `import ${rp.strictSagaPackage}.Phase`,
    '',
    `/** [generated] ${flow} entry client (recovery: retry): asks the retry`,
    '  * coordinator entity. start encodes args with the definition',
    '  * argsCodec and returns the durable-start outcome; status polls',
    ...(saga.onResult
      ? ['  * GetStatus and carries the onResult business event once Succeeded. */']
      : ['  * GetStatus and reports the coordinator status. */']),
    '@Singleton',
    `final class ${flow}SagaClient @Inject()(`,
    '  classicSystem: akka.actor.ActorSystem,',
    `  definition: RetrySagaDefinition[${argsSimple}]`,
    `) extends ${flow}InvocationFace.Client {`,
    '  private implicit val ec: ExecutionContext = classicSystem.dispatcher',
    `  private implicit val timeout: Timeout = Timeout(${timeoutSeconds}.seconds)`,
    '  private val sharding = ClusterSharding(classicSystem.toTyped)',
    '',
    '  private def entityRef(transactionId: String) =',
    `    sharding.entityRefFor(${flow}SagaDefinition.CoordinatorEntityKey, transactionId)`,
    '',
    '  private def outcome(reply: RetrySagaCoordinator.Reply): StartOutcome = reply match {',
    '    case RetrySagaCoordinator.Status(state) =>',
    '      state.identity match {',
    '        case Some(identity) => StartOutcome.Accepted(identity)',
    '        case None => StartOutcome.Denied("coordinator has no started transaction")',
    '      }',
    '    case RetrySagaCoordinator.Denied(reason) => StartOutcome.Denied(reason)',
    '    case RetrySagaCoordinator.ConflictingIdentity => StartOutcome.Conflicting',
    '  }',
    '',
    '  override def start(req: StartRequest): Future[StartOutcome] =',
    '    entityRef(req.transactionId)',
    '      .ask[RetrySagaCoordinator.Reply](replyTo =>',
    '        RetrySagaCoordinator.Start(req.transactionId, definition.argsCodec.encode(req.args), req.singleStep, replyTo))',
    '      .map(outcome)',
    '',
    '  override def status(transactionId: String): Future[SagaStatus] =',
    '    entityRef(transactionId)',
    '      .ask[RetrySagaCoordinator.Reply](replyTo => RetrySagaCoordinator.GetStatus(replyTo))',
    '      .flatMap {',
    '        case RetrySagaCoordinator.Status(state) =>',
    ...(saga.onResult ? [
      '          val result =',
      '            if (state.status == RetryStatus.Succeeded)',
      `              definition.argsCodec.decode(state.argsBytes).toOption.map(${flow}InvocationFace.${saga.onResult})`,
      '            else None',
      '          Future.successful(SagaStatus(state.status, state.identity, state.paused,',
    '            state.suspendedStep, state.suspendedPhase,',
    '            if (state.status == RetryStatus.Suspended) state.suspendedReason else state.reason,',
    '            result))',
    ] : [
      '          Future.successful(SagaStatus(state.status, state.identity, state.paused,',
      '            state.suspendedStep, state.suspendedPhase,',
      '            if (state.status == RetryStatus.Suspended) state.suspendedReason else state.reason))',
    ]),
    '        case RetrySagaCoordinator.Denied(reason) =>',
    '          Future.failed(new IllegalStateException(s"status denied: $reason"))',
    '        case RetrySagaCoordinator.ConflictingIdentity =>',
    '          Future.failed(new IllegalStateException("status identity conflict"))',
    '      }',
    '',
    '  override def fixStep(transactionId: String, stepId: String, phase: Phase): Future[StartOutcome] =',
    '    entityRef(transactionId)',
    '      .ask[RetrySagaCoordinator.Reply](replyTo =>',
    '        RetrySagaCoordinator.FixStep(stepId, phase, replyTo))',
    '      .map(outcome)',
    '',
    '  override def retryPhase(transactionId: String): Future[StartOutcome] =',
    '    entityRef(transactionId)',
    '      .ask[RetrySagaCoordinator.Reply](replyTo => RetrySagaCoordinator.RetryPhase(replyTo))',
    '      .map(outcome)',
    '',
    '  override def resolveSuspended(transactionId: String): Future[StartOutcome] =',
    '    retryPhase(transactionId)',
    '',
    '  override def proceed(transactionId: String): Future[StartOutcome] =',
    '    entityRef(transactionId)',
    '      .ask[RetrySagaCoordinator.Reply](replyTo => RetrySagaCoordinator.Proceed(replyTo))',
    '      .map(outcome)',
    '}',
    '',
  ].join('\n');
}
