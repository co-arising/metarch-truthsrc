package example.transfer.probe

import akka.actor.typed.ActorSystem
import akka.actor.typed.scaladsl.Behaviors
import akka.actor.typed.scaladsl.adapter._
import akka.cluster.{Cluster, MemberStatus}
import akka.cluster.sharding.typed.scaladsl.ClusterSharding
import akka.util.Timeout
import com.typesafe.config.ConfigFactory
import example.transfer.application.aggregates.AccountProtocol
import example.transfer.application.process.{MoneyTransferInvocationFace, MoneyTransferSagaDefinition}
import example.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs
import example.transfer.domain.services.AccountComputations
import example.transfer.domain.values.TransferOut
import example.transfer.infrastructure.bootstrap.{AccountBootstrap, MoneyTransferSagaBootstrap, MoneyTransferSagaClient}
import example.transfer.infrastructure.repositories.aggregate.AccountRepositoryImpl
import example.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl
import net.imadz.common.{Disposition, TxContext}
import net.imadz.infra.saga.retry.RetryStatus
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Runtime probe for the idempotent-retry recovery mode, run against a
  * generated retry fixture project (see run-retry-fixture.sh; the
  * fixture truth is the sample truth with recovery: retry, generated
  * into a temp dir — not part of the sample mainline).
  *
  * unknown-retry: reserve is refused INSUFFICIENT_BALANCE, which the
  * fixture errorRules does not list as nonRetryable, so mapReply
  * answers Unknown and the coordinator retries under the policy; a
  * funding transfer lands during the backoff window and the next
  * attempt succeeds. The effect must apply exactly once (exact
  * balances), a duplicate Start is idempotent, and a duplicate phase
  * command answers AlreadyApplied without moving money again.
  *
  * terminal-compensate: participants are reordered (transferIn first)
  * and INSUFFICIENT_BALANCE is declared nonRetryable, so transferOut
  * prepare is Rejected terminally and the confirmed transferIn
  * prepare is compensated; balances and reservations end untouched. */
object RetryProbe {
  private def check(name: String, ok: Boolean): Unit = {
    println((if (ok) "PASS " else "FAIL ") + name)
    if (!ok) throw new AssertionError(name)
      }
  private def stateOf(repo: example.transfer.application.aggregates.repository.AccountRepository,
          accountId: String) =
    Await.result(repo.entityRefFor(accountId).ask[example.transfer.domain.entities.AccountEntity.State](
      replyTo => AccountProtocol.GetState(replyTo))(Timeout(10.seconds)), 15.seconds)


  def main(args: Array[String]): Unit = {
    val scenario = args.headOption.getOrElse("unknown-retry")
    val port = if (scenario == "terminal-compensate") 25542 else 25541
    val config = ConfigFactory.parseString(s"""
      akka.actor.provider = cluster
      akka.remote.artery.canonical.hostname = "127.0.0.1"
      akka.remote.artery.canonical.port = $port
      akka.cluster.seed-nodes = ["akka://probe@127.0.0.1:$port"]
      akka.cluster.downing-provider-class = "akka.cluster.sbr.SplitBrainResolverProvider"
      akka.persistence.journal.plugin = "akka.persistence.journal.inmem"
      akka.persistence.snapshot-store.plugin = "akka.persistence.snapshot-store.local"
      akka.persistence.snapshot-store.local.dir = "target/retry-probe-snapshots"
      akka.persistence.query.journal.id = "disabled"
      akka.loglevel = "WARNING"
    """).withFallback(ConfigFactory.defaultReference())
    implicit val system: ActorSystem[Nothing] =
      ActorSystem[Nothing](Behaviors.empty[Nothing], "probe", config)
    implicit val ec: ExecutionContext = system.executionContext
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
        new MoneyTransferReconciliationRepositoryImpl)
      val client = new MoneyTransferSagaClient(classic, definition)

      def poll(txId: String, wanted: RetryStatus): MoneyTransferInvocationFace.SagaStatus = {
        val limit = System.currentTimeMillis() + 60000
        var status = Await.result(client.status(txId), 15.seconds)
        while (status.status != wanted && System.currentTimeMillis() < limit) {
          Thread.sleep(300)
          status = Await.result(client.status(txId), 15.seconds)
        }
        println(s"status[$txId]=" + status)
        status
      }
      def start(txId: String, txArgs: MoneyTransferArgs) =
        Await.result(client.start(MoneyTransferInvocationFace.StartRequest(txId, txArgs)), 15.seconds)

      if (scenario == "terminal-compensate") {
        val txArgs = MoneyTransferArgs("acct-a", "acct-b", 1500, "order-term")
        val started = start("tx-term", txArgs)
        println("started=" + started)
        check("terminal-start-accepted",
          started.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted])
        val status = poll("tx-term", RetryStatus.Failed)
        check("terminal-failed", status.status == RetryStatus.Failed)
        check("terminal-no-result", status.result.isEmpty)
        val stateA = stateOf(repo, "acct-a")
        val stateB = stateOf(repo, "acct-b")
        println("stateA=" + stateA + " stateB=" + stateB)
        check("terminal-balances-untouched",
          stateA.balance == 1000 && stateB.balance == 1000)
        check("terminal-compensated-reservations-empty",
          stateA.transferOut.isEmpty && stateB.transferIn.isEmpty)
      } else {
        val txArgs = MoneyTransferArgs("acct-a", "acct-b", 1500, "order-retry")
        val started = start("tx-retry", txArgs)
        println("started=" + started)
        check("retry-start-accepted",
          started.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted])
        val identity = started.asInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted].identity
        // First reserve attempt is refused (balance 1000 < 1500) and
        // classified Unknown; fund acct-a during the backoff window.
        Thread.sleep(1000)
        val fund = start("tx-fund", MoneyTransferArgs("acct-b", "acct-a", 600, "order-fund"))
        println("fund=" + fund)
        val fundStatus = poll("tx-fund", RetryStatus.Succeeded)
        check("fund-succeeded", fundStatus.status == RetryStatus.Succeeded)
        val status = poll("tx-retry", RetryStatus.Succeeded)
        check("unknown-retry-succeeded", status.status == RetryStatus.Succeeded)
        check("onresult-on-completion-surface",
          status.result.contains(MoneyTransferInvocationFace.TransferCompleted(txArgs)))
        val stateA = stateOf(repo, "acct-a")
        val stateB = stateOf(repo, "acct-b")
        println("stateA=" + stateA + " stateB=" + stateB)
        check("effect-applied-exactly-once",
          stateA.balance == 100 && stateB.balance == 1900)
        check("reservations-emptied-after-commit",
          stateA.transferOut.isEmpty && stateB.transferIn.isEmpty)
        // Duplicate delivery of the same Start: idempotent, same identity.
        val again = start("tx-retry", txArgs)
        println("again=" + again)
        check("repeat-start-idempotent",
          again == MoneyTransferInvocationFace.StartOutcome.Accepted(identity))
        // Duplicate phase command under the same transactionId (the
        // coordinator re-delivering commit after a lost reply): the
        // guard answers AlreadyApplied and moves no money.
        val duplicate = Await.result(
          repo.entityRefFor("acct-a").ask[AccountProtocol.Reply](replyTo =>
            AccountProtocol.CommitTransferOut(
              context = TxContext[TransferOut]("tx-retry", TransferOut("acct-b", 1500, "order-retry")),
              replyTo = replyTo))(Timeout(10.seconds)), 15.seconds)
        println("duplicate=" + duplicate)
        check("duplicate-phase-already-applied", duplicate match {
          case AccountProtocol.Accepted(events, Disposition.AlreadyApplied) => events.isEmpty
          case _ => false
        })
        val after = stateOf(repo, "acct-a")
        check("duplicate-moved-no-money", after.balance == 100)
      }
      println("RETRY-PROBE-ALL-PASS " + scenario)
    } finally {
      system.terminate()
      Await.result(system.whenTerminated, 20.seconds)
    }
  }
}
