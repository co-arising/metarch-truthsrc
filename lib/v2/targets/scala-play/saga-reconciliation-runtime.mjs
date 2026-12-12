// Participant saga runtime assembly (Barry 2026-12-11 21:00): exactly-once
// reconciliation projection runtime + bootstrap mounting for participant
// sagas declared in saga-definition.mjs. Split out to keep each generator
// module under the arch shape ratchet.
function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();
}

const FIXED_COLUMNS = [
  { name: 'transactionId', col: 'transaction_id', kind: 'string' },
  { name: 'saga', col: 'saga', kind: 'string' },
  { name: 'participantRole', col: 'participant_role', kind: 'string' },
  { name: 'aggregateId', col: 'aggregate_id', kind: 'string' },
  { name: 'phase', col: 'phase', kind: 'string' },
  { name: 'eventType', col: 'event_type', kind: 'string' },
  { name: 'direction', col: 'direction', kind: 'string' },
  { name: 'occurredAt', col: 'occurred_at', kind: 'instant' },
  { name: 'status', col: 'status', kind: 'string' },
];
const PK_COLUMNS = new Set(['transaction_id', 'participant_role', 'phase']);

function reconciliationColumns(saga) {
  return [...FIXED_COLUMNS, ...(saga.reconciliation?.columns ?? []).map(c => {
    // No silent downgrade to string: a business column without a
    // resolved type means canonical was not produced by the compiler
    // gate that validates columns against reconciled events.
    if (!c.resolvedType?.kind) {
      throw new Error(`reconciliation column "${c.name}" of saga "${saga.name}" has no resolvedType; refusing to default its kind to string`);
    }
    return { name: c.name, col: snake(c.name), kind: c.resolvedType.kind };
  })];
}

function bindExpr(c) {
  return c.kind === 'instant' ? `Timestamp.from(entry.${c.name})` : `entry.${c.name}`;
}

function rsExpr(c) {
  switch (c.kind) {
    case 'int': return `rs.long("${c.col}")`;
    case 'decimal': return `rs.bigDecimal("${c.col}")`;
    case 'bool': return `rs.boolean("${c.col}")`;
    case 'instant': return `rs.timestamp("${c.col}").toInstant`;
    default: return `rs.string("${c.col}")`;
  }
}

/** Exactly-once runtime for a derived reconciliation: JdbcHandler over
  * the metadata-derived subscription set + JdbcProjection.exactlyOnce
  * factory (same runtime shape as readside/policy projections, H-09).
  * Offset and reconciliation row commit in one transaction through the
  * projection session; replay is an idempotent upsert on the composite
  * primary key. Explicit binding emits none of this: the named
  * handwritten handler owns event binding. */
export function reconciliationProjectionFile({ saga, ctx, packageName, docId }) {
  const { flow, participants } = ctx;
  const aggregates = [...new Map(participants.map(p => [p.aggregate, p])).values()];
  const imports = new Set([
    'import akka.actor.typed.ActorSystem',
    'import akka.persistence.query.Offset',
    'import akka.projection.ProjectionId',
    'import akka.projection.eventsourced.EventEnvelope',
    'import akka.projection.eventsourced.scaladsl.EventSourcedProvider',
    'import akka.projection.jdbc.scaladsl.{JdbcHandler, JdbcProjection}',
    'import akka.projection.scaladsl.{ExactlyOnceProjection, SourceProvider}',
    `import ${packageName}.application.projection.ScalikeJdbcProjectionSession`,
    'import java.time.Instant',
  ]);
  for (const p of aggregates) imports.add(`import ${packageName}.domain.entities.${p.entityType}`);
  const cases = aggregates.map(p => [
    `      case e: ${p.entityType}.Event =>`,
    `        ${flow}Reconciliation.onEvent(aggregateId, e, occurredAt)`,
  ].join('\n'));
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.projection`,
    '',
    ...[...imports].sort(),
    '',
    `/** [generated] Exactly-once handler for the ${flow} reconciliation`,
    '  * projection. Consumes exactly the reconcileOn events declared in',
    '  * the truth metadata (see SubscribedEvents); writes go through the',
    '  * projection session so offset + row commit atomically. */',
    `final class ${flow}ReconciliationProjectionHandler(`,
    `  repository: ${flow}ReconciliationRepository,`,
    '  eventDecoder: Any => Any = identity',
    `) extends JdbcHandler[EventEnvelope[Any], ScalikeJdbcProjectionSession] {`,
    '  override def process(session: ScalikeJdbcProjectionSession, envelope: EventEnvelope[Any]): Unit = {',
    '    val aggregateId = envelope.persistenceId.split("\\\\|", 2).lastOption.getOrElse(envelope.persistenceId)',
    '    val occurredAt = Instant.ofEpochMilli(envelope.timestamp)',
    '    val entries = eventDecoder(envelope.event) match {',
    ...cases,
    '      case _ => Seq.empty // outside the reconcileOn subscription set',
    '    }',
    '    entries.foreach(entry => repository.upsertTx(session, entry))',
    '  }',
    '}',
    '',
    `object ${flow}ReconciliationProjection {`,
    `  val ProjectionName: String = ${JSON.stringify(`${snake(flow)}-reconciliation`)}`,
    '',
    '  def sourceProvider(',
    '    system: ActorSystem[Nothing],',
    '    readJournalPluginId: String,',
    '    tag: String',
    '  ): SourceProvider[Offset, EventEnvelope[Any]] =',
    '    EventSourcedProvider.eventsByTag[Any](system, readJournalPluginId, tag)',
    '',
    '  def projectionId(tag: String): ProjectionId =',
    '    ProjectionId(ProjectionName, tag)',
    '',
    '  def createProjection(',
    '    system: ActorSystem[Nothing],',
    '    readJournalPluginId: String,',
    '    tag: String,',
    `    repository: ${flow}ReconciliationRepository,`,
    '    sessionFactory: () => ScalikeJdbcProjectionSession,',
    '    eventDecoder: Any => Any = identity',
    '  ): ExactlyOnceProjection[Offset, EventEnvelope[Any]] =',
    '    JdbcProjection.exactlyOnce(',
    '      projectionId = projectionId(tag),',
    '      sourceProvider = sourceProvider(system, readJournalPluginId, tag),',
    '      sessionFactory = sessionFactory,',
    `      handler = () => new ${flow}ReconciliationProjectionHandler(repository, eventDecoder)`,
    '    )(system)',
    '}',
    '',
  ].join('\n');
}

export function reconciliationRepositoryImplFile({ saga, ctx, packageName, docId, dialect }) {
  const { flow } = ctx;
  const cols = reconciliationColumns(saga);
  const colNames = cols.map(c => c.col).join(', ');
  const placeholders = cols.map(c => '${' + bindExpr(c) + '}').join(', ');
  const updateCols = cols.filter(c => !PK_COLUMNS.has(c.col)).map(c => c.col);
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.infrastructure.repositories.projection`,
    '',
    'import java.sql.Timestamp',
    'import java.time.Instant',
    'import javax.inject.{Inject, Singleton}',
    `import ${packageName}.application.projection.{${flow}Reconciliation, ${flow}ReconciliationRepository, ScalikeJdbcProjectionSession, TxSession}`,
    `import ${packageName}.infrastructure.persistence.ProjectionOffsetStoreSchema`,
    'import scalikejdbc._',
    'import scala.concurrent.{ExecutionContext, Future}',
    '',
    `/** [generated] JDBC reconciliation store for sagas.${saga.name}.`,
    `  * Upsert SQL dialect: ${dialect.name} (bindings runtime.sqlDialect,`,
    '  * default postgresql; H-08). */',
    '@Singleton',
    `final class ${flow}ReconciliationRepositoryImpl @Inject()(implicit ec: ExecutionContext)`,
    `    extends ${flow}ReconciliationRepository {`,
    '',
    `  private def fromResultSet(rs: WrappedResultSet): ${flow}Reconciliation.Entry =`,
    `    ${flow}Reconciliation.Entry(`,
    cols.map(c => `      ${c.name} = ${rsExpr(c)}`).join(',\n'),
    '    )',
    '',
    '  /** Creates the reconciliation table and the Akka Projection',
    '    * offset-store tables the exactlyOnce runtime commits through;',
    '    * both DDL sets are idempotent (IF NOT EXISTS). */',
    '  override def ensureSchema(): Unit =',
    '    DB.autoCommit { implicit session =>',
    '      ProjectionOffsetStoreSchema.AllDdl.foreach(ddl => SQL(ddl).execute().apply())',
    `      SQL(${flow}Reconciliation.CreateTableSql).execute().apply()`,
    '      ()',
    '    }',
    '',
    `  override def upsertTx(tx: TxSession, entry: ${flow}Reconciliation.Entry): Unit =`,
    '    tx.withTxConnection { conn =>',
    '      implicit val session: DBSession = ScalikeJdbcProjectionSession.dbSession(conn)',
    `      sql"""|INSERT INTO ${snake(flow)}_reconciliation (${colNames})`,
    `            |VALUES (${placeholders})`,
    `            |${dialect.upsertUpdateClause(['transaction_id', 'participant_role', 'phase'], updateCols)}""".stripMargin.update().apply()`,
    '      ()',
    '    }',
    '',
    `  override def entries(from: Instant, to: Instant): Future[Seq[${flow}Reconciliation.Entry]] = Future {`,
    '    DB.autoCommit { implicit session =>',
    `      sql"SELECT ${colNames} FROM ${snake(flow)}_reconciliation WHERE occurred_at >= \${Timestamp.from(from)} AND occurred_at < \${Timestamp.from(to)} ORDER BY occurred_at"`,
    '        .map(fromResultSet)',
    '        .list()',
    '        .apply()',
    '    }',
    '  }',
    '',
    `  override def byTransaction(transactionId: String): Future[Seq[${flow}Reconciliation.Entry]] = Future {`,
    '    DB.autoCommit { implicit session =>',
    `      sql"SELECT ${colNames} FROM ${snake(flow)}_reconciliation WHERE transaction_id = $transactionId ORDER BY occurred_at"`,
    '        .map(fromResultSet)',
    '        .list()',
    '        .apply()',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

/** Coordinator entity sharding init, per recovery mode: verified
 * recovery is inert (authorized Reconcile only); retry recovery
 * resumes driving under the participant idempotency guard. */
function coordinatorInitLines(flow, retry) {
  if (retry) {
    return [
      '  // One coordinator entity per transactionId, retry persistence',
      '  // namespace. Recovery resumes driving the pending phase: the',
      '  // participant idempotency guard makes re-execution safe.',
      `  sharding.init(Entity(${flow}SagaDefinition.CoordinatorEntityKey) { entityContext =>`,
      `    RetrySagaCoordinator(${flow}SagaDefinition.persistenceId(entityContext.entityId), definition)`,
      '  })',
    ];
  }
  return [
    '  // One coordinator entity per transactionId, strict persistence',
    '  // namespace. Recovery is inert: unresolved transactions resume',
    '  // only via authorized Reconcile.',
    `  sharding.init(Entity(${flow}SagaDefinition.CoordinatorEntityKey) { entityContext =>`,
    `    StrictSagaCoordinator(${flow}SagaDefinition.persistenceId(entityContext.entityId), definition, authorizer)`,
    '  })',
  ];
}

/** Bootstrap assembly for one participant saga (eager Guice singleton):
  * sharding-inits the strict coordinator entity (one per transactionId,
  * strict persistence namespace, definition + handwritten authorizer
  * injected) and, for derived reconciliation, starts the exactly-once
  * projection daemon over the participant aggregate tags. Explicit
  * binding leaves projection ownership to the named handwritten handler.
  * Strict recovery is inert on restart: unresolved transactions resume
  * only via authorized Reconcile (authorizer slot, default deny). */
export function sagaBootstrapFile({ saga, ctx, packageName, docId, rp }) {
  const { flow, repos, argsSimple } = ctx;
  const derived = saga.reconciliation?.binding !== 'explicit'; // normalized at compile, default derived
  // Two recovery modes: verified injects the ReconcileAuthorizer trait;
  // retry has no authorizer — recovery resumes driving automatically.
  const retry = saga.recovery === 'retry';
  const imports = new Set([
    'import akka.actor.typed.ActorSystem',
    'import akka.actor.typed.scaladsl.adapter._',
    'import akka.cluster.sharding.typed.scaladsl.{ClusterSharding, Entity}',
    retry ? 'import javax.inject.{Inject, Singleton}' : 'import javax.inject.{Inject, Named, Singleton}',
    `import ${packageName}.application.process.${flow}SagaDefinition`,
    `import ${ctx.argsType}`,
    retry
      ? `import ${rp.retrySagaPackage}.{RetrySagaCoordinator, RetrySagaDefinition}`
      : `import ${rp.strictSagaPackage}.{ReconcileAuthorizer, StrictSagaCoordinator, StrictSagaDefinition}`,
  ]);
  if (derived) {
    for (const r of repos) {
      imports.add(`import ${packageName}.application.aggregates.${r.aggregate}Aggregate`);
    }
    imports.add('import akka.cluster.sharding.typed.scaladsl.ShardedDaemonProcess');
    imports.add('import akka.projection.ProjectionBehavior');
    imports.add(`import ${packageName}.application.projection.{${flow}ReconciliationProjection, ${flow}ReconciliationRepository, ScalikeJdbcProjectionSession}`);
    imports.add(`import ${packageName}.infrastructure.persistence.DomainEventDecoder`);
  }
  const params = [
    '  classicSystem: akka.actor.ActorSystem,',
    retry
      ? `  definition: RetrySagaDefinition[${argsSimple}]` + (derived ? ',' : '')
      : `  definition: StrictSagaDefinition[${argsSimple}],`,
    // Depend on the trait, qualified per saga, not the final handwritten
    // cloze class: an approving implementation must be injectable
    // (probes, ops wiring) without editing handwritten code.
    ...(retry ? [] : [`  @Named("${flow}") authorizer: ReconcileAuthorizer` + (derived ? ',' : '')]),
    ...(derived ? [`  reconciliationRepository: ${flow}ReconciliationRepository`] : []),
  ];
  const tagsExpr = repos.map(r => `${r.aggregate}Aggregate.tags`).join(' ++ ');
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.infrastructure.bootstrap`,
    '',
    ...[...imports].sort(),
    '',
    `/** [generated] Assembly for sagas.${saga.name}: ${retry ? 'retry' : 'strict'} coordinator`,
    retry
      ? '  * entity sharding init (definition injected)' + (derived ? ' plus the' : ';')
      : '  * entity sharding init (definition + authorizer injected)' + (derived ? ' plus the' : ';'),
    ...(derived
      ? ['  * exactly-once reconciliation projection.']
      : ['  * reconciliation binding is explicit, so the named',
         '  * handwritten handler owns the projection runtime.']),
    '  * Mounted as a Guice eager singleton by GeneratedBindingsModule. */',
    '@Singleton',
    `final class ${flow}SagaBootstrap @Inject()(`,
    ...params,
    ') {',
    '  private implicit val system: ActorSystem[Nothing] = classicSystem.toTyped',
    '  private val sharding = ClusterSharding(system)',
    '',
    ...coordinatorInitLines(flow, retry),
    ...(derived ? [
      '',
      '  private val readJournalPluginId =',
      '    classicSystem.settings.config.getString("akka.persistence.query.journal.id")',
      `  private val tags: Vector[String] = ${tagsExpr}`,
      '  if (tags.nonEmpty && readJournalPluginId.nonEmpty && readJournalPluginId != "disabled") {',
      '    reconciliationRepository.ensureSchema()',
      '    ShardedDaemonProcess(system).init[ProjectionBehavior.Command](',
      `      name = ${flow}ReconciliationProjection.ProjectionName,`,
      '      numberOfInstances = tags.size,',
      '      behaviorFactory = idx =>',
      '        ProjectionBehavior(',
      `          ${flow}ReconciliationProjection.createProjection(system, readJournalPluginId, tags(idx), reconciliationRepository, () => new ScalikeJdbcProjectionSession(), DomainEventDecoder.decode)`,
      '        ),',
      '      stopMessage = ProjectionBehavior.Stop',
      '    )',
      '  }',
    ] : []),
    '}',
    '',
  ].join('\n');
}
