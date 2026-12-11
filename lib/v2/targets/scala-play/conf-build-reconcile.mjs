// H-08: conf/build single-source reconciliation.
//
// The generated Play conf selects a storage stack (journal plugin, JDBC
// driver, Play module). Those selections are the existing declaration in
// service-runtime/block-d conf templates; journal selection itself is still
// pending Barry's decision (hardening plan H-08/H-21), so this module does
// NOT choose a new journal. SQL dialect is decided (H-08, Barry 2026-12-11
// 21:39): declared in bindings runtime.sqlDialect, default postgresql.
// Conf and build derive from one table: renderBuildSbt emits
// storageBuildDeps(dialect), and assertConfBuildConsistent
// fails generation (instead of silently emitting a service that cannot
// boot) whenever a conf reference has no matching build dependency.

export function storageBuildDeps(dialect) {
  return [
    // conf/persistence.conf: akka-contrib-mongodb-persistence-{journal,snapshot,readjournal}
    '"com.github.scullxbones" %% "akka-persistence-mongo-scala" % "3.0.8",',
    // conf/application.conf: scalikejdbc.PlayModule (+ scalikejdbc.global in projection.conf)
    '"org.scalikejdbc" %% "scalikejdbc-config" % "3.5.0",',
    '"org.scalikejdbc" %% "scalikejdbc-play-initializer" % "2.8.0-scalikejdbc-3.5",',
    // conf/service.conf db.default.driver + projection.conf dialect, from
    // bindings runtime.sqlDialect (default postgresql, H-08)
    dialect.buildDep,
  ];
}

const CONF_MARKERS = [
  {
    marker: /akka-contrib-mongodb-persistence-(?:journal|snapshot|readjournal)/u,
    confRef: 'akka-contrib-mongodb-persistence journal/snapshot/readjournal plugin',
    dep: 'akka-persistence-mongo-scala',
  },
  {
    marker: /scalikejdbc\.PlayModule/u,
    confRef: 'scalikejdbc.PlayModule',
    dep: 'scalikejdbc-play-initializer',
  },
  {
    marker: /scalikejdbc\.PlayModule|scalikejdbc\.global/u,
    confRef: 'scalikejdbc PlayModule/global config',
    dep: 'scalikejdbc-config',
  },
  {
    marker: /com\.mysql\.cj\.jdbc\.Driver|mysql-dialect/u,
    confRef: 'com.mysql.cj.jdbc.Driver / mysql-dialect',
    dep: 'mysql-connector-java',
  },
  {
    marker: /org\.postgresql\.Driver|postgres-dialect/u,
    confRef: 'org.postgresql.Driver / postgres-dialect',
    dep: 'postgresql',
  },
];

/**
 * Generation-time gate: every storage reference in generated conf must be
 * backed by a build.sbt dependency, dev.conf must not ship in the
 * production conf path, and no hardcoded dev secret may leak into prod conf.
 * Throws CONF_BUILD_MISMATCH listing every problem found.
 */
export function assertConfBuildConsistent(files) {
  const problems = [];
  const confEntries = Object.entries(files ?? {}).filter(([p]) => p.startsWith('conf/'));
  const confText = confEntries.map(([, v]) => String(v)).join('\n');
  const build = String(files?.['build.sbt'] ?? '');

  if (Object.hasOwn(files ?? {}, 'conf/dev.conf')) {
    problems.push('conf/dev.conf ships in the production conf path (move to handwritten/local/dev.conf)');
  }
  if (/dev-local[^\s"]*secret/u.test(confText)) {
    problems.push('hardcoded dev secret present in production conf');
  }
  for (const { marker, confRef, dep } of CONF_MARKERS) {
    if (marker.test(confText) && !build.includes(dep)) {
      problems.push(`conf references ${confRef} but build.sbt has no ${dep} dependency`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`CONF_BUILD_MISMATCH: ${problems.join('; ')}`);
  }
}

/** Render <Service>Configuration.scala with the H-08 fail-fast validate(). */
export function renderServiceConfigurationScala({ packageName, serviceName, system, context, dialect }) {
  return [
    `package ${packageName}.infrastructure.bootstrap`,
    '',
    'import play.api.Configuration',
    'import scala.jdk.CollectionConverters._',
    'import scala.util.control.NonFatal',
    '',
    `object ${serviceName}Configuration {`,
    `  val serviceName: String = ${JSON.stringify(serviceName)}`,
    `  val system: String = ${JSON.stringify(system || 'app')}`,
    `  val context: String = ${JSON.stringify(context)}`,
    '',
    '  /** H-08 fail-fast startup validation: required secret/connections,',
    '    * conf-referenced classes on the classpath (conf/build mismatch),',
    '    * and cluster sanity. All problems are reported at once; the',
    '    * service must not boot half-configured. Infrastructure layer:',
    '    * throwing here is the fail-fast signal, by design. */',
    '  @SuppressWarnings(Array("org.wartremover.warts.Throw"))',
    '  def validate(config: Configuration): Unit = {',
    '    val underlying = config.underlying',
    '    val errors = List.newBuilder[String]',
    '    def stringAt(path: String): Option[String] =',
    '      if (underlying.hasPath(path)) Option(underlying.getString(path)).map(_.trim).filter(_.nonEmpty) else None',
    '    val secret = stringAt("play.http.secret.key")',
    '    if (secret.isEmpty) errors += "missing required config: play.http.secret.key (PLAY_SECRET)"',
    '    else if (secret.exists(_.length < 16)) errors += "play.http.secret.key is too short (< 16 chars)"',
    '    val journalPlugin = stringAt("akka.persistence.journal.plugin").getOrElse("")',
    '    val isLocalDev = journalPlugin.contains("inmem")',
    '    if (!isLocalDev && secret.exists(_.contains("dev-local")))',
    '      errors += "play.http.secret.key is the hardcoded dev secret but journal is not inmem (dev.conf leaked into production?)"',
    '    if (journalPlugin.contains("mongodb")) {',
    `      if (stringAt("service.connections.\\"${context}-journal\\"").isEmpty)`,
    '        errors += "missing required config: service.connections journal URI (MONGO_URI)"',
    '      try Class.forName("akka.contrib.persistence.mongodb.MongoJournal")',
    '      catch { case NonFatal(_) => errors += "configured class not on classpath: akka.contrib.persistence.mongodb.MongoJournal (conf/build mismatch: akka-persistence-mongo-scala)" }',
    '    }',
    '    stringAt("db.default.driver").foreach { driver =>',
    '      try Class.forName(driver)',
    '      catch { case NonFatal(_) => errors += s"configured class not on classpath: $driver (conf/build mismatch: JDBC driver dependency)" }',
    `      if (stringAt("db.default.url").isEmpty) errors += "missing required config: db.default.url (${dialect.envPrefix}_JDBC_URL)"`,
    `      if (stringAt("db.default.username").isEmpty) errors += "missing required config: db.default.username (${dialect.envPrefix}_USER)"`,
    `      if (stringAt("db.default.password").isEmpty) errors += "missing required config: db.default.password (${dialect.envPrefix}_PASSWORD)"`,
    '    }',
    '    val modules =',
    '      if (underlying.hasPath("play.modules.enabled")) underlying.getStringList("play.modules.enabled").asScala.toList',
    '      else Nil',
    '    modules.foreach { moduleClass =>',
    '      try Class.forName(moduleClass)',
    '      catch { case NonFatal(_) => errors += s"configured Play module not on classpath: $moduleClass (conf/build mismatch)" }',
    '    }',
    '    if (underlying.hasPath("akka.min-nr-of-member") && underlying.getInt("akka.min-nr-of-member") < 1)',
    '      errors += "akka.min-nr-of-member must be >= 1"',
    '    val problems = errors.result()',
    '    if (problems.nonEmpty)',
    '      throw new IllegalStateException(',
    '        s"invalid service configuration (${problems.size.toString} problem(s)):\\n - " + problems.mkString("\\n - "))',
    '  }',
    '}',
    '',
  ].join('\n');
}
