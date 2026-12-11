// H-09: readside repository Tx write port (trait decls + impl) rendering.
// Writes only through the projection TxSession: offset + row commit in one
// transaction under JdbcProjection.exactlyOnce. No async/self-tx write port.

export function repositoryTxDecls(viewName, keyField) {
  return [
    '  // H-09: writes only through the projection TxSession (exactly-once:',
    '  // offset + row commit in one transaction). No async/self-tx write port.',
    `  def findByIdTx(tx: TxSession, ${keyField}: String): Option[${viewName}] =`,
    '    throw new UnsupportedOperationException("findByIdTx must be implemented through the projection TxSession")',
    `  def upsertTx(tx: TxSession, row: ${viewName}): Unit =`,
    '    throw new UnsupportedOperationException("upsertTx must be implemented through the projection TxSession")',
    `  def deleteByIdTx(tx: TxSession, ${keyField}: String): Unit =`,
    '    throw new UnsupportedOperationException("deleteByIdTx must be implemented through the projection TxSession")',
    '  /** Default incremental-fold idempotency: record (projection,',
    '    * persistenceId, sequenceNr) in projection_applied in the same tx;',
    '    * false means this event was already applied (replay is a no-op). */',
    '  def markAppliedTx(tx: TxSession, projectionName: String, persistenceId: String, sequenceNr: Long): Boolean =',
    '    throw new UnsupportedOperationException("markAppliedTx must be implemented through the projection TxSession")',
  ];
}

export function repositoryTxImpl({ viewName, keyField, tableName, colNames, colPlaceholders, quotedKeyCol, updateCols, dialect }) {
  return [
    `  override def findByIdTx(tx: TxSession, ${keyField}: String): Option[${viewName}] =`,
    '    tx.withTxConnection { conn =>',
    '      implicit val session: DBSession = ScalikeJdbcProjectionSession.dbSession(conn)',
    `      sql"SELECT ${colNames.join(', ')} FROM ${tableName} WHERE ${quotedKeyCol} = $${keyField}"`,
    '        .map(fromResultSet)',
    '        .single()',
    '        .apply()',
    '    }',
    '',
    `  override def upsertTx(tx: TxSession, row: ${viewName}): Unit =`,
    '    tx.withTxConnection { conn =>',
    '      implicit val session: DBSession = ScalikeJdbcProjectionSession.dbSession(conn)',
    updateCols.length > 0
      ? `      sql"""|INSERT INTO ${tableName} (${colNames.join(', ')})
            |VALUES (${colPlaceholders.join(', ')})
            |${dialect.upsertUpdateClause([quotedKeyCol], updateCols)}""".stripMargin.update().apply()`
      : `      sql"""|INSERT INTO ${tableName} (${colNames.join(', ')})
            |VALUES (${colPlaceholders.join(', ')})
            |${dialect.upsertIgnoreClause([quotedKeyCol])}""".stripMargin.update().apply()`,
    '      ()',
    '    }',
    '',
    `  override def deleteByIdTx(tx: TxSession, ${keyField}: String): Unit =`,
    '    tx.withTxConnection { conn =>',
    '      implicit val session: DBSession = ScalikeJdbcProjectionSession.dbSession(conn)',
    `      sql"DELETE FROM ${tableName} WHERE ${quotedKeyCol} = $${keyField}".update().apply()`,
    '      ()',
    '    }',
    '',
    '  override def markAppliedTx(tx: TxSession, projectionName: String, persistenceId: String, sequenceNr: Long): Boolean =',
    '    tx.withTxConnection { conn =>',
    '      implicit val session: DBSession = ScalikeJdbcProjectionSession.dbSession(conn)',
    '      sql"""|INSERT INTO projection_applied (projection_name, persistence_id, sequence_nr)',
    '            |VALUES (${projectionName}, ${persistenceId}, ${sequenceNr})',
    `            |${dialect.insertIgnoreClause('projection_name')}""".stripMargin.update().apply() > 0`,
    '    }',
  ];
}
