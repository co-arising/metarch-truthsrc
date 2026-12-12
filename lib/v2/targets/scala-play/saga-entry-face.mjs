// Strict saga entry face generation (scheme C, Barry 2026-12-11):
// InvocationFace (start/status/reconcile, identity exposed), the
// SagaClient that asks the coordinator entity, the fail-closed
// ReconcileAuthorizer handwritten cloze, and the Guice binding lines
// that wire them. onResult lives on the completion surface.

export function invocationFaceFile({ saga, ctx, packageName, docId, rp }) {
  const { flow, argsSimple } = ctx;
  const imports = new Set([
    'import scala.concurrent.Future',
    `import ${rp.strictSagaPackage}.{StrictStatus, TransactionIdentity}`,
    `import ${ctx.argsType}`,
  ]);
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    ...[...imports].sort(),
    '',
    `/** Entry face for the ${flow} saga: start by typed args, never a`,
    '  * stringly payload map. start only confirms the transaction is',
    '  * durably started; completion is observed by polling status',
    '  * (strict has no terminal Future). The identity is exposed so ops',
    '  * can authorize Reconcile recovery. */',
    `object ${flow}InvocationFace {`,
    `  final case class StartRequest(transactionId: String, args: ${argsSimple})`,
    '',
    '  sealed trait StartOutcome',
    '  object StartOutcome {',
    '    final case class Accepted(identity: TransactionIdentity) extends StartOutcome',
    '    final case class Denied(reason: String) extends StartOutcome',
    '    case object Conflicting extends StartOutcome',
    '  }',
    ...(saga.onResult ? [
      '',
      `  /** Completion business event (truth onResult), carried on the`,
      '    * status surface once the saga has Succeeded. */',
      `  final case class ${saga.onResult}(args: ${argsSimple})`,
    ] : []),
    '',
    '  final case class SagaStatus(',
    '    status: StrictStatus,',
    '    identity: Option[TransactionIdentity]' + (saga.onResult ? ',' : ')'),
    ...(saga.onResult ? [`    result: Option[${saga.onResult}])`] : []),
    '',
    '  trait Client {',
    '    def start(req: StartRequest): Future[StartOutcome]',
    '    def status(transactionId: String): Future[SagaStatus]',
    '    def reconcile(identity: TransactionIdentity, authorization: String,',
    '                  maxInteractions: Int): Future[StartOutcome]',
    '  }',
    '}',
    '',
  ].join('\n');
}

export function sagaClientFile({ saga, ctx, packageName, docId, rp, timeoutSeconds }) {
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
    `import ${rp.strictSagaPackage}.{StrictSagaCoordinator, StrictSagaDefinition, StrictStatus, TransactionIdentity}`,
    '',
    `/** [generated] ${flow} entry client: asks the strict coordinator`,
    '  * entity. start encodes args with the definition argsCodec and',
    '  * returns the durable-start outcome; status polls GetStatus and',
    ...(saga.onResult
      ? ['  * carries the onResult business event once Succeeded. */']
      : ['  * reports the coordinator status. */']),
    '@Singleton',
    `final class ${flow}SagaClient @Inject()(`,
    '  classicSystem: akka.actor.ActorSystem,',
    `  definition: StrictSagaDefinition[${argsSimple}]`,
    `) extends ${flow}InvocationFace.Client {`,
    '  private implicit val ec: ExecutionContext = classicSystem.dispatcher',
    `  private implicit val timeout: Timeout = Timeout(${timeoutSeconds}.seconds)`,
    '  private val sharding = ClusterSharding(classicSystem.toTyped)',
    '',
    '  private def entityRef(transactionId: String) =',
    `    sharding.entityRefFor(${flow}SagaDefinition.CoordinatorEntityKey, transactionId)`,
    '',
    '  private def outcome(reply: StrictSagaCoordinator.Reply): StartOutcome = reply match {',
    '    case StrictSagaCoordinator.Status(state) =>',
    '      state.identity match {',
    '        case Some(identity) => StartOutcome.Accepted(identity)',
    '        case None => StartOutcome.Denied("coordinator has no started transaction")',
    '      }',
    '    case StrictSagaCoordinator.Denied(reason) => StartOutcome.Denied(reason)',
    '    case StrictSagaCoordinator.ConflictingIdentity => StartOutcome.Conflicting',
    '  }',
    '',
    '  override def start(req: StartRequest): Future[StartOutcome] =',
    '    entityRef(req.transactionId)',
    '      .ask[StrictSagaCoordinator.Reply](replyTo =>',
    '        StrictSagaCoordinator.Start(req.transactionId, definition.argsCodec.encode(req.args), replyTo))',
    '      .map(outcome)',
    '',
    '  override def status(transactionId: String): Future[SagaStatus] =',
    '    entityRef(transactionId)',
    '      .ask[StrictSagaCoordinator.Reply](replyTo => StrictSagaCoordinator.GetStatus(replyTo))',
    '      .flatMap {',
    '        case StrictSagaCoordinator.Status(state) =>',
    ...(saga.onResult ? [
      '          val result =',
      '            if (state.status == StrictStatus.Succeeded)',
      `              definition.argsCodec.decode(state.argsBytes).toOption.map(${flow}InvocationFace.${saga.onResult})`,
      '            else None',
      '          Future.successful(SagaStatus(state.status, state.identity, result))',
    ] : [
      '          Future.successful(SagaStatus(state.status, state.identity))',
    ]),
    '        case StrictSagaCoordinator.Denied(reason) =>',
    '          Future.failed(new IllegalStateException(s"status denied: $reason"))',
    '        case StrictSagaCoordinator.ConflictingIdentity =>',
    '          Future.failed(new IllegalStateException("status identity conflict"))',
    '      }',
    '',
    '  override def reconcile(identity: TransactionIdentity, authorization: String,',
    '                         maxInteractions: Int): Future[StartOutcome] =',
    '    entityRef(identity.transactionId)',
    '      .ask[StrictSagaCoordinator.Reply](replyTo =>',
    '        StrictSagaCoordinator.Reconcile(identity, authorization, maxInteractions, replyTo))',
    '      .map(outcome)',
    '}',
    '',
  ].join('\n');
}

export function authorizerClozeFile({ ctx, packageName, rp }) {
  const { flow } = ctx;
  return [
    `package ${packageName}.infrastructure.bootstrap`,
    '',
    `import ${rp.strictSagaPackage}.{ReconcileAuthorizer, TransactionIdentity}`,
    '',
    `/** Handwritten slot: who may authorize Reconcile recovery for the`,
    `  * ${flow} saga. Generated once, never overwritten. The default`,
    '  * denies every reconciliation (fail-closed): strict recovery is an',
    '  * ops action, not an automatic behavior. Implement token checking',
    '  * here (synchronous, no I/O) and return Right(principal) to allow',
    '  * bounded recovery; the principal is journaled. */',
    `final class ${flow}ReconcileAuthorizer extends ReconcileAuthorizer {`,
    '  // @cloze:start(reconcile-authorizer)',
    '  override def authorize(identity: TransactionIdentity,',
    '                         token: String): Either[String, String] =',
    `    Left("reconcile not authorized: implement ${flow}ReconcileAuthorizer")`,
    '  // @cloze:end(reconcile-authorizer)',
    '}',
    '',
  ].join('\n');
}


export function sagaBindingLines(specs, packageName) {
  const imports = [], binds = [], providers = [];
  for (const spec of specs ?? []) {
    // Retry mode has no authorizer cloze or binding (recovery resumes
    // automatically); verified keeps the fail-closed authorizer slot.
    const retry = spec.recovery === 'retry';
    imports.push(retry
      ? `import ${packageName}.infrastructure.bootstrap.${spec.flow}SagaBootstrap`
      : `import ${packageName}.infrastructure.bootstrap.{${spec.flow}ReconcileAuthorizer, ${spec.flow}SagaBootstrap}`);
    if (!retry) {
      imports.push(`import ${spec.strictSagaPackage}.ReconcileAuthorizer`);
      imports.push('import com.google.inject.name.Names');
    }
    binds.push(`    bind(classOf[${spec.flow}SagaBootstrap]).asEagerSingleton()`);
    if (!retry) {
      binds.push(`    bind(classOf[ReconcileAuthorizer]).annotatedWith(Names.named("${spec.flow}")).to(classOf[${spec.flow}ReconcileAuthorizer])`);
    }
    if (spec.derived) {
      imports.push(`import ${packageName}.application.projection.{${spec.flow}ReconciliationRepository, ${spec.flow}ReconciliationView}`);
      imports.push(`import ${packageName}.infrastructure.repositories.projection.${spec.flow}ReconciliationRepositoryImpl`);
      binds.push(`    bind(classOf[${spec.flow}ReconciliationRepository]).to(classOf[${spec.flow}ReconciliationRepositoryImpl])`);
      binds.push(`    bind(classOf[${spec.flow}ReconciliationView]).to(classOf[${spec.flow}ReconciliationRepositoryImpl])`);
    }
    imports.push(`import ${packageName}.application.process.${spec.flow}SagaDefinition`);
    imports.push(`import ${packageName}.application.process.${spec.flow}InvocationFace`);
    imports.push(`import ${packageName}.infrastructure.bootstrap.${spec.flow}SagaClient`);
    imports.push(`import ${spec.argsType}`);
    for (const r of spec.repos) imports.push(`import ${r.repoType}`);
    binds.push(`    bind(classOf[${spec.flow}InvocationFace.Client]).to(classOf[${spec.flow}SagaClient])`);
    if (retry) {
      providers.push('', '  @Provides @Singleton',
        `  def provide${spec.flow}RetrySagaDefinition(classicSystem: akka.actor.ActorSystem, ${spec.repos.map(r => `${r.repoField}: ${r.aggregate}Repository`).join(', ')}): ${spec.retryDefinitionType} = {`,
        '    implicit val ec: scala.concurrent.ExecutionContext = classicSystem.dispatcher',
        `    ${spec.flow}SagaDefinition.definition(${spec.repos.map(r => r.repoField).join(', ')})`,
        '  }');
    } else {
      providers.push('', '  @Provides @Singleton',
        `  def provide${spec.flow}StrictSagaDefinition(classicSystem: akka.actor.ActorSystem, ${spec.repos.map(r => `${r.repoField}: ${r.aggregate}Repository`).join(', ')}): ${spec.strictDefinitionType} = {`,
        '    implicit val ec: scala.concurrent.ExecutionContext = classicSystem.dispatcher',
        '    implicit val scheduler: akka.actor.typed.Scheduler =',
        '      akka.actor.typed.scaladsl.adapter.ClassicActorSystemOps(classicSystem).toTyped.scheduler',
        `    ${spec.flow}SagaDefinition.definition(${spec.repos.map(r => r.repoField).join(', ')})`,
        '  }');
    }
  }
  return { imports, binds, providers };
}
