package example.transfer.probe

import akka.actor.typed.ActorSystem
import akka.actor.typed.scaladsl.Behaviors
import akka.actor.typed.scaladsl.adapter._
import akka.cluster.Cluster
import akka.cluster.MemberStatus
import akka.cluster.sharding.typed.scaladsl.ClusterSharding
import akka.util.Timeout
import com.typesafe.config.ConfigFactory
import example.transfer.application.aggregates.AccountProtocol
import example.transfer.application.process.{MoneyTransferInvocationFace, MoneyTransferSagaDefinition}
import example.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs
import example.transfer.domain.services.AccountComputations
import example.transfer.infrastructure.bootstrap.{AccountBootstrap, MoneyTransferReconcileAuthorizer, MoneyTransferSagaBootstrap, MoneyTransferSagaClient}
import example.transfer.infrastructure.repositories.aggregate.AccountRepositoryImpl
import example.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl
import net.imadz.infra.saga.strict.StrictStatus
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Runtime probe (scheme C): strict coordinator end-to-end on in-memory
  * journal, single-node cluster. Projection daemon disabled via
  * query.journal.id=disabled (no Mongo in probe). */
object StrictProbe {
  def main(args: Array[String]): Unit = {
    val config = ConfigFactory.parseString("""
      akka.actor.provider = cluster
      akka.remote.artery.canonical.hostname = "127.0.0.1"
      akka.remote.artery.canonical.port = 25531
      akka.cluster.seed-nodes = ["akka://probe@127.0.0.1:25531"]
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
      val authorizer = new MoneyTransferReconcileAuthorizer
      new MoneyTransferSagaBootstrap(classic, definition, authorizer,
        new MoneyTransferReconciliationRepositoryImpl)
      val client = new MoneyTransferSagaClient(classic, definition)

      val txArgs = MoneyTransferArgs("acct-a", "acct-b", 100, "CNY", "order-1")
      val start1 = Await.result(
        client.start(MoneyTransferInvocationFace.StartRequest("tx-1", txArgs)), 15.seconds)
      println("start1=" + start1)
      check("start-accepted", start1.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted])
      val identity = start1.asInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted].identity

      def poll(deadline: Long): MoneyTransferInvocationFace.SagaStatus = {
        val st = Await.result(client.status("tx-1"), 15.seconds)
        if (st.status == StrictStatus.Succeeded || System.currentTimeMillis() > deadline) st
        else { Thread.sleep(300); poll(deadline) }
      }
      val status = poll(System.currentTimeMillis() + 30000)
      println("status=" + status)
      check("status-succeeded", status.status == StrictStatus.Succeeded)
      check("onresult-on-completion-surface",
        status.result.contains(MoneyTransferInvocationFace.TransferCompleted(txArgs)))

      val startAgain = Await.result(
        client.start(MoneyTransferInvocationFace.StartRequest("tx-1", txArgs)), 15.seconds)
      println("startAgain=" + startAgain)
      check("repeat-start-idempotent",
        startAgain == MoneyTransferInvocationFace.StartOutcome.Accepted(identity))

      val conflict = Await.result(client.start(MoneyTransferInvocationFace.StartRequest(
        "tx-1", txArgs.copy(amount = 200))), 15.seconds)
      println("conflict=" + conflict)
      check("conflicting-start", conflict == MoneyTransferInvocationFace.StartOutcome.Conflicting)

      val denied = Await.result(client.start(MoneyTransferInvocationFace.StartRequest(
        "tx-2", txArgs.copy(amount = 0))), 15.seconds)
      println("denied=" + denied)
      check("precheck-denied", denied.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Denied])

      // Terminal reconcile is a coordinator no-op (Accepted); the
      // authorizer gate applies to unresolved transactions. Default
      // cloze must deny (fail-closed) until project implements it.
      val reconcile = Await.result(client.reconcile(identity, "probe", 4), 15.seconds)
      println("reconcile-terminal=" + reconcile)
      check("reconcile-terminal-noop",
        reconcile == MoneyTransferInvocationFace.StartOutcome.Accepted(identity))
      val authz = authorizer.authorize(identity, "probe")
      println("authorizer=" + authz)
      check("authorizer-default-deny", authz.isLeft)

      import akka.actor.typed.scaladsl.AskPattern._
      val reservationsOut = Await.result(repo.entityRefFor("acct-a").ask[Option[example.transfer.domain.values.TransferOut]](
        replyTo => AccountProtocol.QueryTransferOutReservation("tx-1", replyTo)), 15.seconds)
      val reservationsIn = Await.result(repo.entityRefFor("acct-b").ask[Option[example.transfer.domain.values.RecordIncoming]](
        replyTo => AccountProtocol.QueryTransferInReservation("tx-1", replyTo)), 15.seconds)
      println("reservationsOut=" + reservationsOut + " reservationsIn=" + reservationsIn)
      check("reservations-emptied-after-commit", reservationsOut.isEmpty && reservationsIn.isEmpty)

      val stateA = Await.result(repo.entityRefFor("acct-a").ask[example.transfer.domain.entities.AccountEntity.State](
        replyTo => AccountProtocol.GetState(replyTo)), 15.seconds)
      val stateB = Await.result(repo.entityRefFor("acct-b").ask[example.transfer.domain.entities.AccountEntity.State](
        replyTo => AccountProtocol.GetState(replyTo)), 15.seconds)
      println("stateA=" + stateA + " stateB=" + stateB)
      println("PROBE-ALL-PASS")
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
