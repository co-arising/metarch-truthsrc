// SQL dialect descriptor (H-08, Barry 2026-12-11 21:39): the dialect is
// declared in bindings (`bindings/*runtime*.yaml`, canonical
// `runtime.sqlDialect`); absent declaration defaults to postgresql.
// Every dialect-shaped emission (upsert SQL, JDBC driver, Akka Projection
// dialect, env names, build dependency) derives from this one table.
// An unknown value fails generation closed instead of silently emitting
// SQL for the wrong database.
import { DEFAULT_SQL_DIALECT, SQL_DIALECTS } from '../../runtime-binding.mjs';

const DESCRIPTORS = {
  postgresql: {
    name: 'postgresql',
    jdbcDriver: 'org.postgresql.Driver',
    akkaProjectionDialect: 'postgres-dialect',
    envPrefix: 'POSTGRES',
    buildDep: '"org.postgresql" % "postgresql" % "42.7.4",',
    buildDepMarker: 'postgresql',
    // ON CONFLICT (keys) DO UPDATE SET col = EXCLUDED.col
    upsertUpdateClause: (keyCols, updateCols) =>
      `ON CONFLICT (${keyCols.join(', ')}) DO UPDATE SET ${updateCols.map(c => `${c} = EXCLUDED.${c}`).join(', ')}`,
    upsertIgnoreClause: keyCols => `ON CONFLICT (${keyCols.join(', ')}) DO NOTHING`,
    // Ignore on ANY unique conflict (composite PK ledger): PG needs no
    // conflict target; MySQL self-assigns one column as a no-op.
    insertIgnoreClause: _firstCol => 'ON CONFLICT DO NOTHING',
    autoIncrementPk: 'BIGSERIAL PRIMARY KEY',
  },
  mysql: {
    name: 'mysql',
    jdbcDriver: 'com.mysql.cj.jdbc.Driver',
    akkaProjectionDialect: 'mysql-dialect',
    envPrefix: 'MYSQL',
    buildDep: '"mysql" % "mysql-connector-java" % "8.0.33",',
    buildDepMarker: 'mysql-connector-java',
    // ON DUPLICATE KEY UPDATE col = VALUES(col)
    upsertUpdateClause: (_keyCols, updateCols) =>
      `ON DUPLICATE KEY UPDATE ${updateCols.map(c => `${c} = VALUES(${c})`).join(', ')}`,
    // No-op self-assignment on the first key column: insert-or-ignore
    // without INSERT IGNORE's warning-swallowing side effects.
        upsertIgnoreClause: keyCols => `ON DUPLICATE KEY UPDATE ${keyCols[0]} = ${keyCols[0]}`,
    insertIgnoreClause: firstCol => `ON DUPLICATE KEY UPDATE ${firstCol} = ${firstCol}`,
    autoIncrementPk: 'BIGINT AUTO_INCREMENT PRIMARY KEY',
  },
};

/** Resolve the dialect descriptor for a canonical model (default postgresql). */
export function resolveSqlDialect(canonicalV2) {
  const declared = canonicalV2?.runtime?.sqlDialect ?? DEFAULT_SQL_DIALECT;
  const descriptor = DESCRIPTORS[declared];
  if (!descriptor) {
    throw new Error(
      `INVALID_SQL_DIALECT: runtime.sqlDialect must be one of ${SQL_DIALECTS.join(' | ')}, got "${declared}" `
      + '(declare it in bindings/*runtime*.yaml; absent declaration defaults to postgresql)');
  }
  return descriptor;
}

/** Descriptor by name, for emitters that receive the name via input. */
export function sqlDialectByName(name) {
  const descriptor = DESCRIPTORS[name ?? DEFAULT_SQL_DIALECT];
  if (!descriptor) {
    throw new Error(`INVALID_SQL_DIALECT: sqlDialect must be one of ${SQL_DIALECTS.join(' | ')}, got "${name}"`);
  }
  return descriptor;
}
