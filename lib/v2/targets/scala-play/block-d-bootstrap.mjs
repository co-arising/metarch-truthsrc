// Block D (Play Service Runtime, Project Scaffold, ReadSide, Policy, Orchestration, Authz & Guice Bootstrap).
import { resolveRuntimeProfile } from '../../../runtime-profile.mjs';
import { deriveStoryHttpRoutes, hasExternalPdpRoute, toCamel, toPascal } from '../../codegen/onion-routes.mjs';
import { hasHttpApiDeclaration } from '../../codegen/http-api-declaration.mjs';
import { toSnake } from './block-c-persistence.mjs';
import { family as serviceRuntimeFamily } from './families/service-runtime.mjs';
import { family as projectScaffoldFamily } from './families/project-scaffold.mjs';
import { emitV1ReadsideSuite } from './readside.mjs';
import { emitV1PolicySuite } from './policy.mjs';
import { emitV1ApiAuthSuite } from './api-auth.mjs';
import { emitV1OrchestrationSuite } from './orchestration.mjs';
import { emitStrictInterfacesAndAuthz } from './interfaces-authz-play.mjs';
import { buildStaticQualityScaffoldEntries } from './static-quality-suite.mjs';
import { storageBuildDeps, assertConfBuildConsistent, renderServiceConfigurationScala } from './conf-build-reconcile.mjs';
import { resolveSqlDialect } from './sql-dialect.mjs';
import { renderProjectionSessionFiles } from './projection-session.mjs';

function appendReadsideAndPolicyBindings({ gbImports, gbBinds, packageName, postgresWriter, readside, policy }) {
  for (const rpSpec of (postgresWriter ? [] : readside.readsideProjections)) {
    gbImports.push(`import ${packageName}.${rpSpec.subpackage}.${rpSpec.name}ProjectionHandler`);
    gbImports.push(`import ${packageName}.${rpSpec.subpackage}.repository.${rpSpec.name}Repository`);
    gbImports.push(`import ${packageName}.infrastructure.repositories.projection.${rpSpec.name}RepositoryImpl`);
    gbBinds.push(`    bind(classOf[${rpSpec.name}Repository]).to(classOf[${rpSpec.name}RepositoryImpl])`);
    if (rpSpec.hasDerived) {
      gbImports.push(`import ${packageName}.${rpSpec.subpackage}.${rpSpec.name}DerivedSemantics`);
      gbImports.push(`import ${packageName}.infrastructure.projection.${rpSpec.name}DerivedSemanticsImpl`);
      gbBinds.push(`    bind(classOf[${rpSpec.name}DerivedSemantics]).to(classOf[${rpSpec.name}DerivedSemanticsImpl])`);
      gbBinds.push(`    bind(classOf[${rpSpec.name}ProjectionHandler.Bindings]).to(classOf[${rpSpec.name}ProjectionHandler.DerivedBindings])`);
    } else {
      gbBinds.push(`    bind(classOf[${rpSpec.name}ProjectionHandler.Bindings]).toInstance(${rpSpec.name}ProjectionHandler.DefaultBindings)`);
    }
  }
  if (policy.policyProjections.length > 0) {
    gbImports.push(`import ${packageName}.application.projection.policy.{PolicyDlqBury, PolicyDlqSink}`);
    gbBinds.push('    bind(classOf[PolicyDlqSink]).to(classOf[PolicyDlqBury])');
    for (const ppSpec of policy.policyProjections) {
      gbImports.push(`import ${packageName}.application.projection.policy.{${ppSpec.name}, ${ppSpec.name}Semantics}`);
      gbBinds.push(`    bind(classOf[${ppSpec.name}Semantics]).toInstance(${ppSpec.name}.DefaultSemantics)`);
    }
  }
}

function appendOrchestrationAndStoryBindings({ gbImports, gbBinds, gbProviders, packageName, appBehaviors, orch, postgresWriter }) {
  for (const portName of orch.connectorPorts ?? []) {
    gbImports.push(`import ${packageName}.application.toolgates.${portName}ConnectorPort`);
    gbImports.push(`import ${packageName}.infrastructure.connectors.${portName}ConnectorImpl`);
    gbBinds.push(`    bind(classOf[${portName}ConnectorPort]).to(classOf[${portName}ConnectorImpl])`);
  }
  for (const effName of orch.effectPorts ?? []) {
    gbImports.push(`import ${packageName}.application.process.${effName}EffectFace`);
    gbImports.push(`import ${packageName}.infrastructure.effects.${effName}EffectPortImpl`);
    gbBinds.push(`    bind(classOf[${effName}EffectFace.Port]).to(classOf[${effName}EffectPortImpl])`);
  }
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    const camel = toCamel(pascal);
    gbImports.push(`import ${packageName}.application.services.{${pascal}EffectsPort, ${pascal}ExternPorts, ${pascal}Handler, ${pascal}Impl}`);
    gbBinds.push(`    bind(classOf[${pascal}Handler]).toInstance(${pascal}Impl)`);
    gbProviders.push(
      '',
      '  @Provides @Singleton',
      // N-12: consume the OutboundConnectorsPort INTERFACE (not DefaultOutboundConnectors) so a
      // Modules.override of the interface binding (HandwrittenBindingsModule -> ConnectorBacked
      // OutboundConnectors) actually flows to every *ExternPorts / *EffectsPort consumer.
      `  def provide${pascal}ExternPorts(connectors: OutboundConnectorsPort): ${pascal}ExternPorts = connectors.${camel}Externs`,
      '',
      '  @Provides @Singleton',
      `  def provide${pascal}EffectsPort(connectors: OutboundConnectorsPort): ${pascal}EffectsPort = connectors.${camel}Effects`,
    );
  }
  for (const spec of orch.participantSagaSpecs ?? []) {
    gbImports.push(`import ${packageName}.infrastructure.bootstrap.${spec.flow}SagaBootstrap`);
    gbBinds.push(`    bind(classOf[${spec.flow}SagaBootstrap]).asEagerSingleton()`);
    if (spec.derived) {
      gbImports.push(`import ${packageName}.application.projection.{${spec.flow}ReconciliationRepository, ${spec.flow}ReconciliationView}`);
      gbImports.push(`import ${packageName}.infrastructure.repositories.projection.${spec.flow}ReconciliationRepositoryImpl`);
      gbBinds.push(`    bind(classOf[${spec.flow}ReconciliationRepository]).to(classOf[${spec.flow}ReconciliationRepositoryImpl])`);
      gbBinds.push(`    bind(classOf[${spec.flow}ReconciliationView]).to(classOf[${spec.flow}ReconciliationRepositoryImpl])`);
    }
    gbImports.push(`import ${packageName}.application.process.${spec.flow}SagaDefinition`);
    gbImports.push(`import ${spec.argsType}`);
    for (const r of spec.repos) gbImports.push(`import ${r.repoType}`);
    gbProviders.push('', '  @Provides @Singleton',
      `  def provide${spec.flow}StrictSagaDefinition(${spec.repos.map(r => `${r.repoField}: ${r.aggregate}Repository`).join(', ')})(implicit ec: scala.concurrent.ExecutionContext): ${spec.strictDefinitionType} =`,
      `    ${spec.flow}SagaDefinition.strictDefinition(${spec.repos.map(r => r.repoField).join(', ')})`);
  }
  if (orch.hasSagaCoordinator) {
    gbImports.push(`import ${packageName}.infrastructure.bootstrap.SagaCoordinatorBootstrap`);
    if (!postgresWriter) {
      gbBinds.push('    bind(classOf[SagaCoordinatorBootstrap]).asEagerSingleton()');
    }
  }
  for (const mb of orch.monarchBootstraps ?? []) {
    gbImports.push(`import ${packageName}.infrastructure.bootstrap.${mb.className}`);
    gbBinds.push(`    bind(classOf[${mb.className}]).asEagerSingleton()`);
  }
  for (const ds of orch.deadlineSchedulers ?? []) {
    gbImports.push(`import ${packageName}.infrastructure.bootstrap.${ds.className}`);
    gbBinds.push(`    bind(classOf[${ds.className}]).asEagerSingleton()`);
  }
}


function snapshotImports(packageName, hasPdp, hasApi) {
  if (hasPdp) return [`import ${packageName}.infrastructure.api.{AuthorizationPortImpl, ServerSnapshotProvider, ServerSnapshotProviderImpl}`];
  return hasApi ? [`import ${packageName}.infrastructure.api.{ServerSnapshotProvider, ServerSnapshotProviderImpl}`] : [];
}

function renderGeneratedBindingsModule({
  canonicalV2,
  packageName,
  docId,
  nonEmptyComputationsAggs,
  readside,
  policy,
  orch,
  installProjectionInGeneratedBindings,
}) {
  const aggregates = canonicalV2.structures?.aggregates ?? [];
  const aggsWithCmds = aggregates.filter(a => (a.commands ?? []).length > 0);
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  const postgresWriter = canonicalV2.structures?.writeAuthority === 'postgres-outbox';
  // Bind real production dispatch/connectors (ConnectorBackedOutboundConnectors) by default whenever the service has
  // aggregate commands or extern contracts; fall back to DefaultOutboundConnectors only for degenerate contexts that
  // emit neither.
  const hasConnectorBacked = (canonicalV2.structures?.externContracts ?? []).length > 0 || aggsWithCmds.length > 0;
  // H-04 residual: bind AuthorizationPort only when truth declares an
  // external-pdp route (same predicate as the stub emission).
  const hasPdp = hasExternalPdpRoute(canonicalV2);
  const hasApi = hasHttpApiDeclaration(canonicalV2);
  const gbImports = [
    'import com.google.inject.{AbstractModule, Provides}',
    'import javax.inject.Singleton',
    `import ${packageName}.application.connectors.OutboundConnectorsPort`,
    ...snapshotImports(packageName, hasPdp, hasApi),
    hasConnectorBacked
      ? `import ${packageName}.infrastructure.connectors.ConnectorBackedOutboundConnectors`
      : `import ${packageName}.infrastructure.connectors.DefaultOutboundConnectors`,
    `import ${packageName}.infrastructure.persistence.InMemoryStore`,
    ...(hasPdp ? [`import ${packageName}.interfaces.api.AuthorizationPort`] : []),
  ];
  const gbBinds = [
    `    bind(classOf[OutboundConnectorsPort]).to(classOf[${hasConnectorBacked ? 'ConnectorBackedOutboundConnectors' : 'DefaultOutboundConnectors'}])`,
    ...(hasApi ? ['    bind(classOf[ServerSnapshotProvider]).to(classOf[ServerSnapshotProviderImpl])'] : []),
    ...(hasPdp ? ['    bind(classOf[AuthorizationPort]).to(classOf[AuthorizationPortImpl])'] : []),
  ];
  const gbProviders = [
    '',
    '  @Provides @Singleton',
    '  def provideInMemoryStore(): InMemoryStore = new InMemoryStore()',
    ...(!hasConnectorBacked
      ? [
          '',
          '  @Provides @Singleton',
          '  def provideOutboundConnectors(store: InMemoryStore): DefaultOutboundConnectors =',
          '    new DefaultOutboundConnectors(store)',
        ]
      : []),
  ];

  for (const agg of aggregates) {
    gbImports.push(`import ${packageName}.domain.services.${agg.name}Computations`);
    if (nonEmptyComputationsAggs.has(agg.name)) {
      gbImports.push(`import ${packageName}.domain.services.impl.${agg.name}ComputationsImpl`);
      gbBinds.push(`    bind(classOf[${agg.name}Computations]).to(classOf[${agg.name}ComputationsImpl])`);
    } else {
      gbBinds.push(`    bind(classOf[${agg.name}Computations]).toInstance(${agg.name}Computations.Noop) // L1-only: 0 abstract methods`);
    }
  }
  appendReadsideAndPolicyBindings({ gbImports, gbBinds, packageName, postgresWriter, readside, policy });
  appendOrchestrationAndStoryBindings({ gbImports, gbBinds, gbProviders, packageName, appBehaviors, orch, postgresWriter });
  if (installProjectionInGeneratedBindings && !postgresWriter && readside.projectionModuleClass) {
    const projModSimple = readside.projectionModuleClass.split('.').pop();
    gbImports.push(`import ${readside.projectionModuleClass}`);
    gbBinds.push(`    install(new ${projModSimple}())`);
  }

  return [
    `// @knowledge source:${docId}#/service/bindings`,
    `package ${packageName}.modules`,
    '',
    ...gbImports,
    '',
    '/** Generated default Guice bindings for domain Computations, ReadSide projections, ToolGates, Story *Impl handlers, and SagaCoordinatorBootstrap.',
    '  * Installed by handwritten/scala/<pkg>/modules/HandwrittenBindingsModule.scala (which BootstrapModule loads automatically). */',
    'final class GeneratedBindingsModule extends AbstractModule {',
    '  override def configure(): Unit = {',
    ...gbBinds,
    '  }',
    ...gbProviders,
    '}',
    '',
  ].join('\n');
}

function buildServiceRuntimeEndpoints(canonicalV2, context) {
  const routes = deriveStoryHttpRoutes(canonicalV2);
  if (routes.length === 0) {
    return [{
      id: 'health',
      name: `${toPascal(context)}HealthEndpoint`,
      method: 'GET',
      path: `/api/v1/${toSnake(context).replaceAll('_', '-')}/health`,
      audience: 'public',
      csrf: false,
      inputType: 'JsValue',
      outputType: 'JsValue',
      implId: 'controllers.HealthController',
      implVersion: 'v2-service-1',
    }];
  }
  const seenEndpointIds = new Set();
  return routes.map((r, idx) => {
    const baseId = `${toSnake(r.portName)}-${toSnake(r.opName)}`.replaceAll('_', '-') || `op-${idx}`;
    const id = seenEndpointIds.has(baseId) ? `${baseId}-${idx}` : baseId;
    seenEndpointIds.add(id);
    return {
      id,
      name: `${r.portName}${toPascal(r.opName)}${seenEndpointIds.size > 1 && id !== baseId ? idx : ''}`,
      method: r.method,
      path: r.path,
      audience: r.callerKind || 'human',
      csrf: r.method === 'POST',
      inputType: 'JsValue',
      outputType: 'JsValue',
      implId: `controllers.${r.storyPascal}PlayController`,
      implVersion: 'v2-service-1',
    };
  });
}

function renderServiceConf(canonicalV2, packageName, context) { const dialect = resolveSqlDialect(canonicalV2);
  const keys = [...new Set(
    (canonicalV2.structures?.externContracts ?? [])
      .map(ec => ec?.protocol?.endpoint?.urlKey)
      .filter(Boolean)
  )].sort();
  const extKeyLines = keys.length === 0
    ? []
    : [
        '',
        '# GL-27 external connector endpoints (config keys only; values injected by deployment environment)',
        ...keys.map(k => {
          const envVar = k.replace(/[^A-Za-z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').toUpperCase();
          return `${k} = \${${envVar}}`;
        }),
      ];
  return [
    'include "persistence.conf"',
    `play.modules.enabled += ${JSON.stringify(`${packageName}.modules.BootstrapModule`)}`,
    'play.filters.enabled += "play.filters.csrf.CSRFFilter"',
    'play.http.secret.key = ${PLAY_SECRET}',
    `service.connections.${JSON.stringify(`${context}-journal`)} = \${MONGO_URI}`,
`service.connections.${JSON.stringify(`${context}-readside`)} = \${${dialect.envPrefix}_JDBC_URL}`,
    `db.default.driver = ${JSON.stringify(dialect.jdbcDriver)}`,
    `db.default.url = \${service.connections.${JSON.stringify(`${context}-readside`)}}`,
    `db.default.username = \${${dialect.envPrefix}_USER}`,
    `db.default.password = \${${dialect.envPrefix}_PASSWORD}`,
    ...extKeyLines,
    '',
  ].join('\n');
}

function renderProjectionJdbcHelperFiles(packageName, pkgDir, docId, dialect) {
  return {
    ...renderProjectionSessionFiles(packageName, pkgDir, docId),
    [`app/${pkgDir}/infrastructure/persistence/ProjectionOffsetStoreSchema.scala`]: [
      `// @knowledge source:${docId}#/service/projection-offset-store-schema`,
      `package ${packageName}.infrastructure.persistence`,
      '',
      '/** Canonical Akka Projection JDBC offset store, management & DLQ DDL.',
      '  * Uses VARCHAR(255) for `manifest` so custom Akka serializers (e.g., MongoDB ObjectIdOffset via jackson-cbor) never truncate. */',
      'object ProjectionOffsetStoreSchema {',
      '  val OffsetStoreDdl: String =',
      '    """CREATE TABLE IF NOT EXISTS akka_projection_offset_store (',
      '      |  projection_name VARCHAR(255) NOT NULL,',
      '      |  projection_key VARCHAR(255) NOT NULL,',
      '      |  current_offset VARCHAR(255) NOT NULL,',
      '      |  manifest VARCHAR(255) NOT NULL,',
      '      |  mergeable BOOLEAN NOT NULL,',
      '      |  last_updated BIGINT NOT NULL,',
      '      |  PRIMARY KEY (projection_name, projection_key)',
      '      |)""".stripMargin',
      '',
      '  val ManagementDdl: String =',
      '    """CREATE TABLE IF NOT EXISTS akka_projection_management (',
      '      |  projection_name VARCHAR(255) NOT NULL,',
      '      |  projection_key VARCHAR(255) NOT NULL,',
      '      |  paused BOOLEAN NOT NULL,',
      '      |  last_updated BIGINT NOT NULL,',
      '      |  PRIMARY KEY (projection_name, projection_key)',
      '      |)""".stripMargin',
      '',
      '  val DlqDdl: String =',
      '    """CREATE TABLE IF NOT EXISTS kn_projection_dlq (',
      `      |  id ${dialect.autoIncrementPk},`,
      '      |  projection_name VARCHAR(255) NOT NULL,',
      '      |  persistence_id VARCHAR(255) NOT NULL,',
      '      |  sequence_nr BIGINT NOT NULL,',
      '      |  reason TEXT NOT NULL,',
      '      |  buried_at BIGINT NOT NULL',
      '      |)""".stripMargin',
      '',
      '  val AllDdl: Seq[String] = Seq(OffsetStoreDdl, ManagementDdl, DlqDdl)',
      '}',
      '',
    ].join('\n'),
  };
}

function renderBuildSbt(canonicalV2, context, rp, orch) {
  const hasSftp = (canonicalV2.structures?.externContracts ?? []).some(ec => ec?.protocol?.transport === 'sftp');
  return [
    `name := ${JSON.stringify(`${canonicalV2.system || 'app'}-${context}`)}`,
    'version := "0.1.0-SNAPSHOT"',
    'scalaVersion := "2.13.14"',
    'ThisBuild / libraryDependencySchemes += "org.scala-lang.modules" %% "scala-xml" % VersionScheme.Always',
    ...(orch.hasMonarchPipelines ? [
      'ThisBuild / resolvers ++= sys.props.get("truthsrc.repositories").toSeq.flatMap(_.split(",").toSeq).map(_.trim).filter(_.nonEmpty).zipWithIndex.map { case (u, i) => s"truthsrc-repo-$i" at u }',
    ] : []),
    '',
    'lazy val root = (project in file("."))',
    '  .enablePlugins(PlayScala)',
    '  .settings(',
    '    Compile / unmanagedSourceDirectories ++= Seq(',
    '      baseDirectory.value / "scala",',
    '      baseDirectory.value.getParentFile / "handwritten" / "scala"',
    '    ),',
    ...(canonicalV2.structures?.writeAuthority === 'postgres-outbox'
      ? ['    Compile / unmanagedResourceDirectories += baseDirectory.value.getParentFile / "runtime",']
      : []),
    '    Compile / PB.protoSources := Seq(baseDirectory.value / "protobuf"),',
    '    Compile / PB.targets := Seq(scalapb.gen() -> (Compile / sourceManaged).value),',
    '    Test / unmanagedSourceDirectories ++= Seq(',
    '      baseDirectory.value.getParentFile / "generated-tests" / "scala",',
    '      baseDirectory.value.getParentFile / "handwritten" / "test"',
    '    ),',
    '    coverageExcludedPackages := ".*\\\\.infrastructure\\\\.proto\\\\..*;router\\\\..*;controllers\\\\.Reverse.*",',
    '    libraryDependencies ++= Seq(',
    '      guice,',
    '      jdbc,',
    ...(canonicalV2.structures?.outboxTopic ? ['      "org.apache.rocketmq" % "rocketmq-client-java" % "5.2.2",'] : []),
    ...(canonicalV2.structures?.writeAuthority === 'postgres-outbox' ? ['      "org.postgresql" % "postgresql" % "42.7.7",'] : []),
    `      ${JSON.stringify(rp.organization)} %% ${JSON.stringify(rp.commonCoreArtifact)} % ${JSON.stringify(rp.commonCoreVersion)},`,
    `      ${JSON.stringify(rp.organization)} %% ${JSON.stringify(rp.sagaArtifact)} % ${JSON.stringify(rp.sagaVersion)},`,
    ...(orch.hasMonarchPipelines
      ? (rp.monarchArtifacts ?? []).map(a => `      ${JSON.stringify(rp.organization)} %% ${JSON.stringify(a.name)} % ${JSON.stringify(a.version)},`)
      : []),
    '      "com.typesafe.akka" %% "akka-persistence-typed" % "2.6.20",',
    '      "com.typesafe.akka" %% "akka-cluster-sharding-typed" % "2.6.20",',
    '      "com.typesafe.akka" %% "akka-serialization-jackson" % "2.6.20",',
    '      "com.lightbend.akka" %% "akka-projection-eventsourced" % "1.2.5",',
    '      "com.lightbend.akka" %% "akka-projection-jdbc" % "1.2.5",',
    '      "com.lightbend.akka" %% "akka-projection-slick" % "1.2.5",',
    '      "org.scalikejdbc" %% "scalikejdbc" % "3.5.0",',
    // H-08: storage deps derived from the same table the conf/build
    // reconciliation gate checks (mongo journal, JDBC driver, PlayModule).
    ...storageBuildDeps(resolveSqlDialect(canonicalV2)).map(dep => `      ${dep}`),
    '      "com.thesamet.scalapb" %% "scalapb-runtime" % "0.11.14" % "protobuf",',
    ...(hasSftp
      ? [
          '      "org.apache.sshd" % "sshd-sftp" % "2.12.1",',
          '      "org.scalatest" %% "scalatest" % "3.2.19" % Test',
        ]
      : ['      "org.scalatest" %% "scalatest" % "3.2.19" % Test']),
    '    )',
    '  )',
    '',
  ].join('\n');
}

function renderDevConf(packageName) {
  return [
    '# Local self-contained roadshow configuration (inmem persistence + single-node Akka cluster; zero external Mongo/SQL database required)',
    '# Local-only file (handwritten/local/dev.conf, never overwritten, never shipped in prod conf).',
    '# Boot with: sbt -Dconfig.file=../handwritten/local/dev.conf "run 9000"',
    'include "serialization.conf"',
    '',
    'play.http.secret.key = "dev-local-roadshow-secret-change-in-prod-0123456789abcdef"',
    'play.filters.hosts.allowed = ["localhost", "127.0.0.1", "."]',
    '# CSRF enforcement must be identical to service.conf: the e2e roadshow boots via -Dconfig.file=handwritten/local/dev.conf',
    'play.filters.enabled += "play.filters.csrf.CSRFFilter"',
    `play.modules.enabled += "${packageName}.modules.BootstrapModule"`,
    'play.modules.disabled += "play.api.db.DBModule"',
    '',
    'akka {',
    '  actor.provider = "cluster"',
    '  remote.artery {',
    '    canonical.hostname = "127.0.0.1"',
    '    canonical.port = 25551',
    '    bind.hostname = "127.0.0.1"',
    '    bind.port = 25551',
    '  }',
    '  cluster {',
    '    seed-nodes = ["akka://application@127.0.0.1:25551"]',
    '    downing-provider-class = "akka.cluster.sbr.SplitBrainResolverProvider"',
    '    sharding.remember-entities = off',
    '  }',
    '  persistence {',
    '    journal.plugin = "akka.persistence.journal.inmem"',
    '    snapshot-store.plugin = "akka.persistence.snapshot-store.local"',
    '    query.journal.id = "disabled"',
    '  }',
    '}',
    '',
  ].join('\n');
}

function applyPostgresOutboxOverrides(files, handwrittenFiles, packageName, pkgDir) {
  files[`app/${pkgDir}/modules/BootstrapModule.scala`] = [
    `package ${packageName}.modules`,
    '',
    'import com.google.inject.AbstractModule',
    '',
    'final class BootstrapModule extends AbstractModule {',
    '  override def configure(): Unit = install(new HandwrittenBindingsModule())',
    '}',
    '',
  ].join('\n');
  files['conf/application.conf'] = [
    `play.modules.enabled += "${packageName}.modules.BootstrapModule"`,
    'play.modules.disabled += "play.api.db.DBModule"',
    'play.filters.enabled += "play.filters.csrf.CSRFFilter"',
    'play.http.secret.key = ${PLAY_SECRET}',
    '',
  ].join('\n');
  handwrittenFiles['handwritten/local/dev.conf'] = [
    'include "application.conf"',
    'play.http.secret.key = "dev-local-secret-change-in-prod-0123456789abcdef"',
    'play.filters.hosts.allowed = ["localhost", "127.0.0.1"]',
    '',
  ].join('\n');
}

function emitServiceRuntimeAndScaffold({ canonicalV2, context, docId, serviceName, packageName, pkgDir, readside, policy, orch, files, familiesUsed }) {
  const configScala = renderServiceConfigurationScala({
    packageName, serviceName, system: canonicalV2.system, context, dialect: resolveSqlDialect(canonicalV2),
  });

  const srInput = {
    schemaVersion: 'truthsrc.service-runtime-input/v1',
    package: packageName,
    serviceName,
    bootstrap: { id: `${packageName}.modules.BootstrapModule`, version: 'v2-service-1' },
    journalConnection: `${context}-journal`,
    readSideConnection: `${context}-readside`,
    endpoints: buildServiceRuntimeEndpoints(canonicalV2, context),
    pages: null,
    artifactSource: { document: docId, pointer: '/service' },
    configurationScala: configScala,
    aggregates: (canonicalV2.structures?.aggregates ?? []).map(a => ({ name: a.name, authority: orch.authorityAggs.has(a.name) })),
    readsideProjections: readside.readsideProjections.map(({ name, subpackage, sourceAggregates }) => ({ name, subpackage, ...(sourceAggregates?.length ? { sourceAggregates } : {}) })),
    ...(policy.policyProjections.length > 0 ? { policyProjections: policy.policyProjections } : {}),
    readsideFiles: [],
    sqlDialect: resolveSqlDialect(canonicalV2).name,
  };
  Object.assign(files, serviceRuntimeFamily.renderAll(srInput));
  if (typeof files['conf/persistence.conf'] === 'string' && files['conf/persistence.conf'].includes('akka-contrib-mongodb-persistence-readjournal') && !files['conf/persistence.conf'].includes('ObjectIdOffset')) {
    files['conf/persistence.conf'] = [
      files['conf/persistence.conf'].trimEnd(),
      '',
      'akka.actor.serialization-bindings {',
      '  "akka.contrib.persistence.mongodb.ObjectIdOffset" = jackson-cbor',
      '}',
      '',
    ].join('\n');
  }
  files['conf/service.conf'] = renderServiceConf(canonicalV2, packageName, context);
  if (readside.readsideProjections.length > 0 || policy.policyProjections.length > 0
    || (orch.participantSagaSpecs ?? []).some(spec => spec.derived)) {
    Object.assign(files, renderProjectionJdbcHelperFiles(packageName, pkgDir, docId, resolveSqlDialect(canonicalV2)));
  }
  familiesUsed.push('service-runtime');
}

function emitProjectScaffoldLayer({ canonicalV2, context, docId, packageName, runtimeProfile, rp, orch, files, handwrittenFiles, familiesUsed }) {
  const aggs = canonicalV2.structures?.aggregates ?? [];
  const scaffoldSources = aggs.length > 0
    ? aggs.map(a => ({ document: docId, pointer: `/aggregates/${a.name}` }))
    : [{ document: docId, pointer: '/structures' }];
  // H-08: dev.conf (hardcoded secret, wildcard hosts) is a local-only file:
  // handwritten/local/, written once and never overwritten, never in prod conf.
  handwrittenFiles['handwritten/local/dev.conf'] = renderDevConf(packageName);

  const pscInput = {
    schemaVersion: 'truthsrc.project-scaffold-input/v1',
    ...(runtimeProfile ? { runtimeProfile } : {}),
    serialization: {
      domainSerializers: [{ key: 'domainProto0', className: `${packageName}.infrastructure.persistence.DomainProtoSerializer` }],
      hosts: orch.hostSerializers,
      effects: orch.effectSerializers,
      sources: scaffoldSources,
    },
    files: [
      { path: 'build.sbt', kind: 'build', content: renderBuildSbt(canonicalV2, context, rp, orch), deps: [], sources: scaffoldSources },
      { path: 'project/build.properties', kind: 'build', content: 'sbt.version=1.9.9\n', deps: [], sources: scaffoldSources },
      ...buildStaticQualityScaffoldEntries(scaffoldSources),
    ],
  };
  Object.assign(files, projectScaffoldFamily.renderAll(pscInput));
  familiesUsed.push('project-scaffold');
}

function mergeSuiteOutput(suite, files, handwrittenFiles, familiesUsed, handwrittenMethodSpecs = null) {
  Object.assign(files, suite.files);
  Object.assign(handwrittenFiles, suite.handwrittenFiles ?? {});
  if (handwrittenMethodSpecs) Object.assign(handwrittenMethodSpecs, suite.handwrittenMethodSpecs ?? {});
  familiesUsed.push(...suite.familiesUsed);
}

/**
 * Block D: Full ReadSide/Projection Suite (#15,#23,#24,#26,#27,#28,#38b),
 * auth-core Play Controllers + CommandDsl + conf/routes (#35,#36,#37) — the generator's single HTTP adapter,
 * Orchestration/Saga/Effect/ToolGate/ExternalEventBridge (#13,#25,#40-#44,#46,#38c,#38d),
 * Play service-runtime (#38), project-scaffold (#39), and the shared Authz PEP/PDP contract.
 */
export function emitV1BlockD(canonicalV2, {
  packageName = 'example.v2',
  runtimeProfile = null,
  protoPaths = [],
  orchestration = null,
  externalIntegrations = [],
  nonEmptyComputationsAggs = new Set(),
  installProjectionInGeneratedBindings = true,
} = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const rp = resolveRuntimeProfile({ runtimeProfile });
  const pkgDir = packageName.split('.').join('/');
  const serviceName = `${toPascal(context)}Service`;
  const files = {};
  const handwrittenFiles = {};
  const handwrittenMethodSpecs = {};
  const familiesUsed = [];

  const httpContract = emitStrictInterfacesAndAuthz(canonicalV2, packageName, rp.commonPackage);
  Object.assign(files, httpContract.files);
  familiesUsed.push('authz-pep-dsl');

  const readside = emitV1ReadsideSuite(canonicalV2, { packageName, runtimeProfile });
  mergeSuiteOutput(readside, files, handwrittenFiles, familiesUsed);

  const policy = emitV1PolicySuite(canonicalV2, { packageName, runtimeProfile });
  mergeSuiteOutput(policy, files, handwrittenFiles, familiesUsed);

  const orch = orchestration ?? emitV1OrchestrationSuite(canonicalV2, { packageName, runtimeProfile, externalIntegrations });
  mergeSuiteOutput(orch, files, handwrittenFiles, familiesUsed, handwrittenMethodSpecs);

  if (orch.hasSagaCoordinator) {
    files[`app/${pkgDir}/modules/OrchestrationModule.scala`] = [
      `// @knowledge source:${docId}#/service/orchestration`,
      `package ${packageName}.modules`,
      '',
      'import com.google.inject.AbstractModule',
      `import ${packageName}.infrastructure.bootstrap.SagaCoordinatorBootstrap`,
      '',
      '/** Guice module mounting SagaCoordinatorBootstrap alongside ApplicationBootstrap. */',
      'final class OrchestrationModule extends AbstractModule {',
      '  override def configure(): Unit = {',
      '    bind(classOf[SagaCoordinatorBootstrap]).asEagerSingleton()',
      '  }',
      '}',
      '',
    ].join('\n');
  }

  files[`app/${pkgDir}/modules/GeneratedBindingsModule.scala`] = renderGeneratedBindingsModule({
    canonicalV2, packageName, docId, nonEmptyComputationsAggs, readside, policy, orch, installProjectionInGeneratedBindings,
  });

  emitServiceRuntimeAndScaffold({ canonicalV2, context, docId, serviceName, packageName, pkgDir, readside, policy, orch, files, familiesUsed });

  const apiAuth = emitV1ApiAuthSuite(canonicalV2, { packageName, runtimeProfile });
  mergeSuiteOutput(apiAuth, files, handwrittenFiles, familiesUsed);

  emitProjectScaffoldLayer({ canonicalV2, context, docId, packageName, runtimeProfile, rp, orch, files, handwrittenFiles, familiesUsed });

  if (canonicalV2.structures?.writeAuthority === 'postgres-outbox') {
    applyPostgresOutboxOverrides(files, handwrittenFiles, packageName, pkgDir);
  }

  // H-08 Ring1 gate in the generation path: conf references must be
  // backed by build deps or generation fails instead of emitting a
  // service that cannot boot.
  assertConfBuildConsistent(files);

  return {
    files,
    handwrittenFiles,
    handwrittenMethodSpecs,
    projectionModuleClass: readside.projectionModuleClass ?? null,
    familiesUsed,
    protoPaths,
    diagnostics: [...(readside.diagnostics ?? []), ...(httpContract.diagnostics ?? [])],
  };
}

