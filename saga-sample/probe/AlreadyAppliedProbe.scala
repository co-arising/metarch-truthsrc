package example.transfer.probe

import akka.actor.typed.ActorSystem
import akka.actor.typed.scaladsl.AskPattern._
import akka.actor.typed.scaladsl.Behaviors
import akka.actor.typed.scaladsl.adapter._
import akka.cluster.sharding.typed.scaladsl.ClusterSharding
import akka.util.Timeout
import com.typesafe.config.ConfigFactory
import example.transfer.application.aggregates.AccountProtocol
import example.transfer.domain.entities.AccountStateFunctions
import example.transfer.domain.services.AccountComputations
import example.transfer.domain.values.{RecordIncoming, TransferOut}
import example.transfer.infrastructure.bootstrap.AccountBootstrap
import example.transfer.infrastructure.repositories.aggregate.AccountRepositoryImpl
import net.imadz.common.{Disposition, TxContext}
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Runtime probe (L2 AlreadyApplied, Barry 2026-12-12): idempotency is
  * a generated state guard at every participant phase decide entry.
  * Duplicate commit must not credit twice, duplicate compensate must
  * not release twice, duplicate prepare must not reserve twice; each
  * duplicate answers AlreadyApplied with no events. Every step also
  * checks per-currency conservation: totalEquity(CNY) (available
  * balance plus transfer-out reservations, derived, never stored)
  * equals the stored totalBalance(CNY). Direct aggregate
  * commands (the coordinator only sends commit/compensate after a
  * confirmed prepare, so an absent reservation means already closed).
  */
object AlreadyAppliedProbe {
  def main(args: Array[String]): Unit = {
    val config = ConfigFactory.parseString("""
      akka.actor.provider = cluster
      akka.remote.artery.canonical.hostname = "127.0.0.1"
      akka.remote.artery.canonical.port = 25534
      akka.cluster.seed-nodes = ["akka://probe-already-applied@127.0.0.1:25534"]
      akka.cluster.downing-provider-class = "akka.cluster.sbr.SplitBrainResolverProvider"
      akka.persistence.journal.plugin = "akka.persistence.journal.inmem"
      akka.persistence.snapshot-store.plugin = "akka.persistence.snapshot-store.local"
      akka.persistence.snapshot-store.local.dir = "target/probe-snapshots-already-applied"
      akka.persistence.query.journal.id = "disabled"
      akka.loglevel = "WARNING"
    """).withFallback(ConfigFactory.defaultReference())
    implicit val system: ActorSystem[Nothing] =
      ActorSystem[Nothing](Behaviors.empty[Nothing], "probe-already-applied", config)
    implicit val ec: ExecutionContext = system.executionContext
    implicit val timeout: Timeout = Timeout(10.seconds)
    implicit val scheduler: akka.actor.typed.Scheduler = system.scheduler
    try {
      ProbeSupport.waitClusterUp(system.toClassic)
      val sharding = ClusterSharding(system)
      AccountBootstrap.initAccountAggregate(sharding, AccountComputations.Noop)
      val repo = new AccountRepositoryImpl(sharding)

      def ask(accountId: String, command: akka.actor.typed.ActorRef[AccountProtocol.Reply] => AccountProtocol.Command): AccountProtocol.Reply =
        Await.result(repo.entityRefFor(accountId).ask[AccountProtocol.Reply](command), 15.seconds)

      def isApplied(reply: AccountProtocol.Reply): Boolean = reply match {
        case AccountProtocol.Accepted(events, Disposition.Applied) => events.nonEmpty
        case _ => false
      }
      def isAlreadyApplied(reply: AccountProtocol.Reply): Boolean = reply match {
        case AccountProtocol.Accepted(events, Disposition.AlreadyApplied) => events.isEmpty
        case _ => false
      }
      def conserved(state: example.transfer.domain.entities.AccountEntity.State, expected: Long): Boolean =
        AccountStateFunctions.totalEquity(state, "CNY") == expected &&
          state.totalBalance == Map("CNY" -> expected)

      // Commit: record incoming 100 on acct-b (1000), commit credits
      // once (1100); a duplicate commit answers AlreadyApplied and
      // must not credit again.
      val incoming = TxContext[RecordIncoming]("tx-commit", RecordIncoming("acct-a", 100L, "CNY", "order-commit"))
      val recorded = ask("acct-b", replyTo => AccountProtocol.RecordIncomingTransfer(incoming, replyTo))
      println("recorded=" + recorded)
      ProbeSupport.check("commit-prepare-applied", isApplied(recorded))
      val committed = ask("acct-b", replyTo => AccountProtocol.CommitTransferIn(incoming, replyTo))
      println("committed=" + committed)
      ProbeSupport.check("commit-applied", isApplied(committed))
      val committedAgain = ask("acct-b", replyTo => AccountProtocol.CommitTransferIn(incoming, replyTo))
      println("committedAgain=" + committedAgain)
      val stateB = ProbeSupport.stateOf(repo, "acct-b")
      println("stateB=" + stateB)
      ProbeSupport.check("duplicate-commit-no-double-credit",
        isAlreadyApplied(committedAgain) && stateB.balance == Map("CNY" -> 1100L) && stateB.transferIn.isEmpty && conserved(stateB, 1100L))

      // Prepare: reserve 100 on acct-a (1000 -> 900); a duplicate
      // prepare answers AlreadyApplied and must not reserve again.
      val outgoing = TxContext[TransferOut]("tx-prepare", TransferOut("acct-b", 100L, "CNY", "order-prepare"))
      val reserved = ask("acct-a", replyTo => AccountProtocol.ReserveTransferOut(outgoing, replyTo))
      println("reserved=" + reserved)
      ProbeSupport.check("prepare-applied", isApplied(reserved))
      val reservedAgain = ask("acct-a", replyTo => AccountProtocol.ReserveTransferOut(outgoing, replyTo))
      println("reservedAgain=" + reservedAgain)
      val stateAAfterPrepare = ProbeSupport.stateOf(repo, "acct-a")
      println("stateAAfterPrepare=" + stateAAfterPrepare)
      ProbeSupport.check("duplicate-prepare-no-double-reserve",
        isAlreadyApplied(reservedAgain) && stateAAfterPrepare.balance == Map("CNY" -> 900L) &&
          stateAAfterPrepare.transferOut.keySet == Set("tx-prepare") && conserved(stateAAfterPrepare, 1000L))

      // Compensate: release returns the 100 (900 -> 1000); a duplicate
      // release answers AlreadyApplied and must not release again.
      val released = ask("acct-a", replyTo => AccountProtocol.ReleaseTransferOut(outgoing, replyTo))
      println("released=" + released)
      ProbeSupport.check("compensate-applied", isApplied(released))
      val releasedAgain = ask("acct-a", replyTo => AccountProtocol.ReleaseTransferOut(outgoing, replyTo))
      println("releasedAgain=" + releasedAgain)
      val stateA = ProbeSupport.stateOf(repo, "acct-a")
      println("stateA=" + stateA)
      ProbeSupport.check("duplicate-compensate-no-double-release",
        isAlreadyApplied(releasedAgain) && stateA.balance == Map("CNY" -> 1000L) && stateA.transferOut.isEmpty && conserved(stateA, 1000L))

      // Commit-out: reserve 100 then commit; total equity drops with
      // totalBalance (900 == 900), nothing stays reserved.
      val commitOut = TxContext[TransferOut]("tx-commit-out", TransferOut("acct-b", 100L, "CNY", "order-commit-out"))
      val reserved2 = ask("acct-a", replyTo => AccountProtocol.ReserveTransferOut(commitOut, replyTo))
      println("reserved2=" + reserved2)
      val stateAReserved2 = ProbeSupport.stateOf(repo, "acct-a")
      ProbeSupport.check("reserve-conserved-900-plus-100",
        isApplied(reserved2) && stateAReserved2.balance == Map("CNY" -> 900L) && conserved(stateAReserved2, 1000L))
      val committedOut = ask("acct-a", replyTo => AccountProtocol.CommitTransferOut(commitOut, replyTo))
      println("committedOut=" + committedOut)
      val stateACommittedOut = ProbeSupport.stateOf(repo, "acct-a")
      println("stateACommittedOut=" + stateACommittedOut)
      ProbeSupport.check("commit-out-conserved-900",
        isApplied(committedOut) && stateACommittedOut.balance == Map("CNY" -> 900L) &&
          stateACommittedOut.transferOut.isEmpty && conserved(stateACommittedOut, 900L))

      // Overdraft: reserving beyond the CNY balance is refused and
      // moves nothing.
      val overdraft = TxContext[TransferOut]("tx-overdraft", TransferOut("acct-b", 2000L, "CNY", "order-overdraft"))
      val refused = ask("acct-a", replyTo => AccountProtocol.ReserveTransferOut(overdraft, replyTo))
      println("refused=" + refused)
      val stateAFinal = ProbeSupport.stateOf(repo, "acct-a")
      ProbeSupport.check("overdraft-refused-insufficient-balance",
        (refused match {
          case r: AccountProtocol.Refused => r.code == "INSUFFICIENT_BALANCE"
          case _ => false
        }) && stateAFinal.balance == Map("CNY" -> 900L) && conserved(stateAFinal, 900L))

      println("ALREADY-APPLIED-PROBE-ALL-PASS")
    } finally {
      system.terminate()
      Await.result(system.whenTerminated, 20.seconds)
    }
  }
}
