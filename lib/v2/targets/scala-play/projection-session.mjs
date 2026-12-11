// H-09: exactly-once projection session + TxSession write token.
// Gold placement: session lives in application.projection (cf. gold
// net.imadz.common.application.projection.ScalikeJdbcSession), so handlers
// and write ports depend on it without an application->infrastructure edge.

export function renderProjectionSessionFiles(packageName, pkgDir, docId) {
  return {
    [`app/${pkgDir}/application/projection/TxSession.scala`]: [
      `// @knowledge source:${docId}#/service/projection-tx-session`,
      `package ${packageName}.application.projection`,
      '',
      'import java.sql.Connection',
      '',
      '/** H-09 write token for exactly-once projections: the only way to write',
      '  * projection state is through the session Akka Projection hands the',
      '  * JdbcHandler, so offset and business writes commit in one transaction.',
      '  * Write ports require a TxSession; there is no self-opened transaction',
      '  * path (Ring1 lint forbids DB.localTx in projection templates). */',
      'trait TxSession {',
      '  def withTxConnection[A](f: Connection => A): A',
      '}',
      '',
    ].join('\n'),
    [`app/${pkgDir}/application/projection/ScalikeJdbcProjectionSession.scala`]: [
      `// @knowledge source:${docId}#/service/projection-jdbc-session`,
      `package ${packageName}.application.projection`,
      '',
      'import akka.japi.function.{Function => JFunction}',
      'import akka.projection.jdbc.JdbcSession',
      'import java.sql.Connection',
      'import scalikejdbc.ConnectionPool',
      '',
      '/** Thin Akka Projection JdbcSession backed by ScalikeJDBC ConnectionPool.',
      '  * Also the TxSession write token handed to projection handlers. */',
      'final class ScalikeJdbcProjectionSession(poolName: Any = ConnectionPool.DEFAULT_NAME) extends JdbcSession with TxSession {',
      '  private lazy val conn: Connection = {',
      '    val c = ConnectionPool.borrow(poolName)',
      '    c.setReadOnly(false)',
      '    c.setAutoCommit(false)',
      '    c',
      '  }',
      '  override def withConnection[Result](func: JFunction[Connection, Result]): Result = func.apply(conn)',
      '  override def withTxConnection[A](f: Connection => A): A = f(conn)',
      '  override def commit(): Unit = conn.commit()',
      '  override def rollback(): Unit = conn.rollback()',
      '  override def close(): Unit = conn.close()',
      '}',
      '',
    ].join('\n'),
  };
}
