package example.transfer.probe

import akka.actor.typed.ActorSystem
import akka.actor.typed.scaladsl.Behaviors
import akka.actor.typed.scaladsl.adapter._
import akka.cluster.sharding.typed.scaladsl.ClusterSharding
import akka.persistence.query.Sequence
import akka.projection.eventsourced.EventEnvelope
import com.typesafe.config.ConfigFactory
import example.transfer.application.process.{MoneyTransferInvocationFace, MoneyTransferSagaDefinition}
import example.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs
import example.transfer.application.projection.{
  MoneyTransferReconciliation, MoneyTransferReconciliationProjectionHandler, ScalikeJdbcProjectionSession}
import example.transfer.domain.entities.AccountEntity
import example.transfer.domain.services.AccountComputations
import example.transfer.domain.values.TransferOut
import example.transfer.infrastructure.bootstrap.{
  AccountBootstrap, MoneyTransferReconcileAuthorizer, MoneyTransferSagaBootstrap, MoneyTransferSagaClient}
import example.transfer.infrastructure.persistence.DomainEventDecoder
import example.transfer.infrastructure.repositories.aggregate.AccountRepositoryImpl
import example.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl
import io.zonky.test.db.postgres.embedded.EmbeddedPostgres
import net.imadz.infra.saga.strict.StrictStatus
import scalikejdbc.{ConnectionPool, DB, scalikejdbcSQLInterpolationImplicitDef}
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Reconciliation projection daemon, really run: Akka Persistence
  * embedded LevelDB journal + LevelDB read journal (leveldbjni,
  * probe-only dependency) feeding the generated ShardedDaemonProcess
  * exactly-once JdbcProjection, with the generated ScalikeJDBC
  * repository writing to an embedded PostgreSQL (zonky, probe-only
  * dependency). No generated code is changed for this probe: the
  * postgres-dialect upsert SQL and offset-store DDL run as generated.
  * H2 was rejected for this role: it does not support the generated
  * ON CONFLICT upsert, so using it would mean changing the sample's
  * declared SQL dialect away from its production shape. The in-memory
  * journal was likewise not usable here: in Akka 2.6 it has no live
  * eventsByTag read journal (the persistence testkit read journal
  * implements only currentEventsByTag), and the generated daemon
  * subscribes via EventSourcedProvider.eventsByTag. Embedded LevelDB
  * is the self-contained journal that serves that subscription. */
object ReconciliationProbe {
  def main(args: Array[String]): Unit = {
    val pg = EmbeddedPostgres.builder().start()
    println("embedded-postgres jdbcUrl=" + pg.getJdbcUrl("postgres", "postgres"))
    scalikejdbc.GlobalSettings.loggingSQLAndTime =
      scalikejdbc.LoggingSQLAndTimeSettings(enabled = false)
    // Deterministic journal: start from an empty embedded LevelDB.
    val journalDir = new java.io.File("target/probe-leveldb-recon")
    def deleteRecursively(f: java.io.File): Unit = {
      if (f.isDirectory) Option(f.listFiles()).foreach(_.foreach(deleteRecursively))
      f.delete(); ()
    }
    deleteRecursively(journalDir)
    Class.forName("org.postgresql.Driver")
    ConnectionPool.singleton(pg.getJdbcUrl("postgres", "postgres"), "postgres", "")

    val config = ConfigFactory.parseString("""
      akka.actor.provider = cluster
      akka.remote.artery.canonical.hostname = "127.0.0.1"
      akka.remote.artery.canonical.port = 25532
      akka.cluster.seed-nodes = ["akka://probe-recon@127.0.0.1:25532"]
      akka.cluster.downing-provider-class = "akka.cluster.sbr.SplitBrainResolverProvider"
      akka.persistence.journal.plugin = "akka.persistence.journal.leveldb"
      akka.persistence.journal.leveldb.dir = "target/probe-leveldb-recon"
      akka.persistence.snapshot-store.plugin = "akka.persistence.snapshot-store.local"
      akka.persistence.snapshot-store.local.dir = "target/probe-snapshots-recon"
      akka.persistence.query.journal.id = "akka.persistence.query.journal.leveldb"
      akka.persistence.query.journal.leveldb.refresh-interval = 500ms
      akka.projection.jdbc.dialect = "postgres-dialect"
      akka.projection.jdbc.blocking-jdbc-dispatcher.thread-pool-executor.fixed-pool-size = 8
      akka.loglevel = "WARNING"
    """).withFallback(ConfigFactory.defaultReference())
    implicit val system: ActorSystem[Nothing] =
      ActorSystem[Nothing](Behaviors.empty[Nothing], "probe-recon", config)
    implicit val ec: ExecutionContext = system.executionContext
    implicit val scheduler: akka.actor.typed.Scheduler = system.scheduler
    val classic = system.toClassic
    try {
      ProbeSupport.waitClusterUp(classic)
      val sharding = ClusterSharding(system)
      AccountBootstrap.initAccountAggregate(sharding, AccountComputations.Noop)
      val repo = new AccountRepositoryImpl(sharding)
      val definition = MoneyTransferSagaDefinition.definition(repo)
      val reconciliation = new MoneyTransferReconciliationRepositoryImpl
      // Generated bootstrap: query journal id != disabled, so this also
      // ensureSchema()s and starts the projection daemon.
      new MoneyTransferSagaBootstrap(classic, definition,
        new MoneyTransferReconcileAuthorizer, reconciliation)
      val client = new MoneyTransferSagaClient(classic, definition)

      def runTransfer(txId: String, amount: Int, orderRef: String): Unit = {
        val started = Await.result(client.start(MoneyTransferInvocationFace.StartRequest(
          txId, MoneyTransferArgs("acct-a", "acct-b", amount, "CNY", orderRef))), 15.seconds)
        println(s"start[$txId]=" + started)
        ProbeSupport.check(s"start-accepted-$txId",
          started.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted])
        val status = ProbeSupport.pollStatus(client, txId, StrictStatus.Succeeded)
        ProbeSupport.check(s"status-succeeded-$txId", status.status == StrictStatus.Succeeded)
      }

      def awaitEntries(txId: String, count: Int): Seq[MoneyTransferReconciliation.Entry] = {
        val deadline = System.currentTimeMillis() + 45000
        var entries = Await.result(reconciliation.byTransaction(txId), 15.seconds)
        while (entries.size < count && System.currentTimeMillis() < deadline) {
          Thread.sleep(300)
          entries = Await.result(reconciliation.byTransaction(txId), 15.seconds)
        }
        println(s"byTransaction[$txId]=" + entries.mkString("[", ", ", "]"))
        entries
      }

      runTransfer("tx-recon-1", 100, "order-1")
      val entries1 = awaitEntries("tx-recon-1", 4)
      ProbeSupport.check("reconciliation-rows-landed", entries1.size == 4)
      val shape = entries1.map(e => (e.participantRole, e.phase, e.status, e.direction, e.aggregateId)).toSet
      ProbeSupport.check("reconciliation-row-shape", shape == Set(
        ("transferOut", "prepare", "pending", "out", "acct-a"),
        ("transferOut", "confirm", "confirmed", "out", "acct-a"),
        ("transferIn", "prepare", "pending", "in", "acct-b"),
        ("transferIn", "confirm", "confirmed", "in", "acct-b")))
      ProbeSupport.check("reconciliation-business-columns",
        entries1.forall(e => e.saga == "moneyTransfer" && e.amount == 100L &&
          e.orderRef == "order-1" && e.currency == "CNY" &&
          ((e.participantRole == "transferOut" && e.counterparty == "acct-b") ||
           (e.participantRole == "transferIn" && e.counterparty == "acct-a"))))

      val window = Await.result(reconciliation.entries(
        java.time.Instant.now().minusSeconds(3600), java.time.Instant.now().plusSeconds(3600)), 15.seconds)
      ProbeSupport.check("entries-window-query",
        window.count(_.transactionId == "tx-recon-1") == 4)

      val offsetRows = DB.readOnly { implicit session =>
        sql"SELECT projection_name, projection_key, current_offset FROM akka_projection_offset_store"
          .map(rs => (rs.string(1), rs.string(2), rs.string(3))).list().apply()
      }
      println("offset-store=" + offsetRows)
      ProbeSupport.check("projection-offset-committed",
        offsetRows.exists(_._1 == "money_transfer-reconciliation"))

      // Replay idempotency: feed the same reconcileOn envelope through
      // the generated handler twice more (same occurredAt); the
      // composite-PK upsert must keep exactly one row, unchanged.
      val original = entries1.find(e =>
        e.participantRole == "transferOut" && e.phase == "prepare").get
      val handler = new MoneyTransferReconciliationProjectionHandler(reconciliation, DomainEventDecoder.decode)
      val replayEnvelope = EventEnvelope[Any](
        Sequence(9999L), "Account|acct-a", 9999L,
        AccountEntity.TransferOutReserved("tx-recon-1", TransferOut("acct-b", 100L, "CNY", "order-1")),
        original.occurredAt.toEpochMilli)
      (1 to 2).foreach { _ =>
        val session = new ScalikeJdbcProjectionSession()
        try { handler.process(session, replayEnvelope); session.commit() }
        finally session.close()
      }
      val afterReplay = Await.result(reconciliation.byTransaction("tx-recon-1"), 15.seconds)
      ProbeSupport.check("replay-idempotent-upsert",
        afterReplay.size == 4 && afterReplay.toSet == entries1.toSet)

      // Daemon keeps consuming: a second transfer lands its own 4 rows.
      runTransfer("tx-recon-2", 50, "order-2")
      val entries2 = awaitEntries("tx-recon-2", 4)
      ProbeSupport.check("second-transfer-rows-landed",
        entries2.size == 4 && entries2.forall(e => e.amount == 50L && e.currency == "CNY" && e.orderRef == "order-2"))
      val total = Await.result(reconciliation.entries(
        java.time.Instant.now().minusSeconds(3600), java.time.Instant.now().plusSeconds(3600)), 15.seconds)
      ProbeSupport.check("no-duplicate-rows", total.size == 8)

      println("RECONCILIATION-PROBE-ALL-PASS")
    } finally {
      system.terminate()
      Await.result(system.whenTerminated, 20.seconds)
      ConnectionPool.closeAll()
      pg.close()
    }
  }
}
