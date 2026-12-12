package example.transfer.probe

import akka.actor.typed.ActorSystem
import akka.actor.typed.scaladsl.Behaviors
import akka.actor.typed.scaladsl.adapter._
import akka.cluster.{Cluster, MemberStatus}
import akka.cluster.sharding.typed.scaladsl.ClusterSharding
import akka.util.Timeout
import com.typesafe.config.ConfigFactory
import example.transfer.application.aggregates.AccountProtocol
import example.transfer.application.process.{
  MoneyTransferInvocationFace, MoneyTransferReceipts, MoneyTransferSagaDefinition}
import example.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs
import example.transfer.application.projection.MoneyTransferReconciliation
import example.transfer.domain.entities.AccountEntity
import example.transfer.domain.services.AccountComputations
import example.transfer.domain.values.{Address, GeoPoint, Recipient, TransferOut}
import example.transfer.infrastructure.bootstrap.{
  AccountBootstrap, MoneyTransferReconcileAuthorizer, MoneyTransferSagaBootstrap,
  MoneyTransferSagaClient}
import example.transfer.infrastructure.persistence.converters.DomainConverters
import example.transfer.infrastructure.repositories.aggregate.AccountRepositoryImpl
import example.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl
import java.time.Instant
import net.imadz.infra.saga.strict.StrictStatus
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Runtime probe for nested record args/context (Barry 2026-12-12):
  * the verified saga runs end to end with a recipient record three
  * levels deep; the args codec, the whole-recipient receipt, the
  * leaf-path receipts, the reconciliation row and the proto journal
  * converter all carry the nested value intact. */
object NestedProbe {
  def main(args: Array[String]): Unit = {
    val recipient = Recipient(
      name = "Lin Wei",
      phone = "+86-138-0000-0000",
      address = Address(
        city = "Beijing",
        postcode = "100000",
        geo = GeoPoint(latitude = BigDecimal("39.90"), longitude = BigDecimal("116.40"))))
    val txArgs = MoneyTransferArgs("acct-a", "acct-b", 100, "CNY", "order-nested-1", recipient)

    // args codec: nested record survives encode/decode whole.
    val encoded = MoneyTransferSagaDefinition.argsCodec.encode(txArgs)
    check("args-codec-nested-json",
      encoded.toStringUtf8.contains("\"recipient\"")
        && encoded.toStringUtf8.contains("Lin Wei")
        && encoded.toStringUtf8.contains("Beijing"))
    check("args-codec-roundtrip",
      MoneyTransferSagaDefinition.argsCodec.decode(encoded).toOption.contains(txArgs))

    // Receipt whole: declared recipient field, events => receipt.
    val reservation = TransferOut("acct-b", 100, "CNY", "order-nested-1", recipient)
    val reserved = AccountEntity.TransferOutReserved("tx-nested-1", reservation)
    val prepareReceipt = MoneyTransferReceipts.TransferOutPrepareReceiptHelper
      .fromEvents("acct-a")(Vector(reserved))
    check("receipt-whole-recipient",
      prepareReceipt.exists(r => r.recipient.contains(recipient) && r.amount.contains(100L)))
    check("receipt-codec-roundtrip", prepareReceipt.exists { r =>
      val helper = MoneyTransferReceipts.TransferOutPrepareReceiptHelper
      helper.codec.decode(helper.codec.encode(r)).toOption.contains(r)
    })
    check("receipt-confirmation-recipient",
      MoneyTransferReceipts.TransferOutPrepareReceiptHelper
        .fromConfirmation("tx-nested-1", "acct-a", Some(reservation))
        .recipient.contains(recipient))

    // Receipt leaf paths by default (mirror reconciliation columns).
    val committed = AccountEntity.TransferOutCommitted("tx-nested-1", reservation)
    val confirmReceipt = MoneyTransferReceipts.TransferOutConfirmReceiptHelper
      .fromEvents("acct-a")(Vector(committed))
    check("receipt-leaf-paths", confirmReceipt.exists(r =>
      r.recipientName.contains("Lin Wei") && r.recipientAddressCity.contains("Beijing")))

    // Reconciliation row: scalar leaves extracted by path.
    val rows = MoneyTransferReconciliation.onEvent("acct-a", reserved, Instant.now())
    check("reconciliation-row-nested-columns", rows match {
      case Seq(row) =>
        row.recipientName == "Lin Wei" && row.recipientCity == "Beijing" &&
          row.amount == 100L && row.participantRole == "transferOut" &&
          row.phase == "prepare" && row.status == "pending"
      case _ => false
    })
    check("reconciliation-ddl-nested-columns",
      MoneyTransferReconciliation.CreateTableSql.contains("recipient_name")
        && MoneyTransferReconciliation.CreateTableSql.contains("recipient_city"))

    // Proto journal: nested PO roundtrip through the converters.
    val po = DomainConverters.encodeAccountTransferOutReservedPO(reserved)
    check("proto-nested-roundtrip",
      DomainConverters.decodeAccountTransferOutReservedPO(po) == reserved
        && po.recipient.exists(_.name == "Lin Wei"))

    val config = ConfigFactory.parseString("""
      akka.actor.provider = cluster
      akka.remote.artery.canonical.hostname = "127.0.0.1"
      akka.remote.artery.canonical.port = 25541
      akka.cluster.seed-nodes = ["akka://probe@127.0.0.1:25541"]
      akka.cluster.downing-provider-class = "akka.cluster.sbr.SplitBrainResolverProvider"
      akka.persistence.journal.plugin = "akka.persistence.journal.inmem"
      akka.persistence.snapshot-store.plugin = "akka.persistence.snapshot-store.local"
      akka.persistence.snapshot-store.local.dir = "target/probe-snapshots"
      akka.persistence.query.journal.id = "disabled"
      akka.loglevel = "WARNING"
    """).withFallback(ConfigFactory.defaultReference())
    implicit val system: ActorSystem[Nothing] =
      ActorSystem[Nothing](Behaviors.empty[Nothing], "probe", config)
    implicit val ec: ExecutionContext = system.executionContext
    implicit val timeout: Timeout = Timeout(10.seconds)
    implicit val scheduler: akka.actor.typed.Scheduler = system.scheduler
    val classic = system.toClassic
    try {
      val deadline = System.currentTimeMillis() + 30000
      while (Cluster(classic).selfMember.status != MemberStatus.Up &&
             System.currentTimeMillis() < deadline) Thread.sleep(200)
      check("cluster-up", Cluster(classic).selfMember.status == MemberStatus.Up)

      val sharding = ClusterSharding(system)
      AccountBootstrap.initAccountAggregate(sharding, AccountComputations.Noop)
      val repo = new AccountRepositoryImpl(sharding)
      val definition = MoneyTransferSagaDefinition.definition(repo)
      new MoneyTransferSagaBootstrap(classic, definition,
        new MoneyTransferReconcileAuthorizer,
        new MoneyTransferReconciliationRepositoryImpl)
      val client = new MoneyTransferSagaClient(classic, definition)

      val start = Await.result(
        client.start(MoneyTransferInvocationFace.StartRequest("tx-nested-1", txArgs)),
        15.seconds)
      println("start=" + start)
      check("start-accepted",
        start.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted])

      def poll(deadline: Long): MoneyTransferInvocationFace.SagaStatus = {
        val st = Await.result(client.status("tx-nested-1"), 15.seconds)
        if (st.status == StrictStatus.Succeeded || System.currentTimeMillis() > deadline) st
        else { Thread.sleep(300); poll(deadline) }
      }
      val status = poll(System.currentTimeMillis() + 30000)
      println("status=" + status)
      check("status-succeeded", status.status == StrictStatus.Succeeded)
      check("onresult-carries-nested-args",
        status.result.contains(MoneyTransferInvocationFace.TransferCompleted(txArgs)))

      val stateA = Await.result(repo.entityRefFor("acct-a")
        .ask[AccountEntity.State](replyTo => AccountProtocol.GetState(replyTo)), 15.seconds)
      val stateB = Await.result(repo.entityRefFor("acct-b")
        .ask[AccountEntity.State](replyTo => AccountProtocol.GetState(replyTo)), 15.seconds)
      println("stateA=" + stateA + " stateB=" + stateB)
      check("balances", stateA.balance == Map("CNY" -> 900L) && stateB.balance == Map("CNY" -> 1100L))
      check("reservations-emptied",
        stateA.transferOut.isEmpty && stateB.transferIn.isEmpty)
      println("NESTED-PROBE-ALL-PASS")
    } finally {
      system.terminate()
      Await.result(system.whenTerminated, 20.seconds)
    }
  }

  private def check(name: String, ok: Boolean): Unit = {
    println((if (ok) "PASS " else "FAIL ") + name)
    if (!ok) throw new AssertionError(name)
  }
}
