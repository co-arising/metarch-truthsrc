package example.transfer.probe

import akka.actor.typed.ActorSystem
import akka.actor.typed.scaladsl.Behaviors
import akka.actor.typed.scaladsl.adapter._
import akka.cluster.sharding.typed.scaladsl.ClusterSharding
import com.typesafe.config.ConfigFactory
import example.transfer.application.process.{MoneyTransferInvocationFace, MoneyTransferSagaDefinition}
import example.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs
import example.transfer.domain.services.AccountComputations
import example.transfer.infrastructure.bootstrap.{
  AccountBootstrap, MoneyTransferSagaBootstrap, MoneyTransferSagaClient}
import example.transfer.infrastructure.repositories.aggregate.AccountRepositoryImpl
import example.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl
import net.imadz.infra.saga.strict.{ReconcileAuthorizer, StrictStatus, TransactionIdentity}
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Non-terminal stuck transaction + authorized Reconcile, really run.
  *
  * The saga is started while the Account aggregate entity type is not
  * yet registered with ClusterSharding, so the transferOut prepare ask
  * cannot be answered: the coordinator records Uncertain evidence and
  * halts in RecoveryRequired (recovery is inert; nothing re-drives it).
  * The aggregate is then registered, a wrong-token Reconcile is denied
  * by the authorizer, and an authorized Reconcile (approving authorizer
  * injected here in the probe; the handwritten cloze default still
  * denies, see StrictProbe authorizer-default-deny) queries the
  * reservation, finds it safely absent, re-executes prepare and drives
  * the transaction to Succeeded. */
object ReconcileRecoveryProbe {

  /** Probe-only approving authorizer: token-checked, principal journaled. */
  final class ApprovingAuthorizer extends ReconcileAuthorizer {
    override def authorize(identity: TransactionIdentity, token: String): Either[String, String] =
      if (token == "probe-operator-token") Right("probe-operator")
      else Left("probe authorizer: bad token")
  }

  def main(args: Array[String]): Unit = {
    val config = ConfigFactory.parseString("""
      akka.actor.provider = cluster
      akka.remote.artery.canonical.hostname = "127.0.0.1"
      akka.remote.artery.canonical.port = 25533
      akka.cluster.seed-nodes = ["akka://probe-recovery@127.0.0.1:25533"]
      akka.cluster.downing-provider-class = "akka.cluster.sbr.SplitBrainResolverProvider"
      akka.persistence.journal.plugin = "akka.persistence.journal.inmem"
      akka.persistence.snapshot-store.plugin = "akka.persistence.snapshot-store.local"
      akka.persistence.snapshot-store.local.dir = "target/probe-snapshots-recovery"
      akka.persistence.query.journal.id = "disabled"
      akka.loglevel = "WARNING"
    """).withFallback(ConfigFactory.defaultReference())
    implicit val system: ActorSystem[Nothing] =
      ActorSystem[Nothing](Behaviors.empty[Nothing], "probe-recovery", config)
    implicit val ec: ExecutionContext = system.executionContext
    implicit val scheduler: akka.actor.typed.Scheduler = system.scheduler
    val classic = system.toClassic
    try {
      ProbeSupport.waitClusterUp(classic)
      val sharding = ClusterSharding(system)
      // Deliberately no AccountBootstrap.initAccountAggregate yet: the
      // prepare ask has nowhere to go and the coordinator must halt.
      val repo = new AccountRepositoryImpl(sharding)
      val definition = MoneyTransferSagaDefinition.definition(repo)
      new MoneyTransferSagaBootstrap(classic, definition, new ApprovingAuthorizer,
        new MoneyTransferReconciliationRepositoryImpl)
      val client = new MoneyTransferSagaClient(classic, definition)

      val txArgs = MoneyTransferArgs("acct-a", "acct-b", 100, "CNY", "order-stuck")
      val started = Await.result(client.start(
        MoneyTransferInvocationFace.StartRequest("tx-stuck-1", txArgs)), 15.seconds)
      println("start=" + started)
      ProbeSupport.check("start-accepted",
        started.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted])
      val identity = started.asInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted].identity

      val stuck = ProbeSupport.pollStatus(client, "tx-stuck-1", StrictStatus.RecoveryRequired)
      ProbeSupport.check("stuck-recovery-required", stuck.status == StrictStatus.RecoveryRequired)
      ProbeSupport.check("stuck-identity-exposed", stuck.identity.contains(identity))

      // Participant side comes back; nothing moves on its own.
      AccountBootstrap.initAccountAggregate(sharding, AccountComputations.Noop)
      val beforeA = ProbeSupport.stateOf(repo, "acct-a")
      val beforeB = ProbeSupport.stateOf(repo, "acct-b")
      println("beforeA=" + beforeA + " beforeB=" + beforeB)
      ProbeSupport.check("no-effect-before-reconcile",
        beforeA.balance == Map("CNY" -> 1000L) && beforeB.balance == Map("CNY" -> 1000L) &&
          beforeA.transferOut.isEmpty && beforeB.transferIn.isEmpty)
      val stillStuck = Await.result(client.status("tx-stuck-1"), 15.seconds)
      ProbeSupport.check("recovery-inert-until-authorized",
        stillStuck.status == StrictStatus.RecoveryRequired)

      val denied = Await.result(client.reconcile(identity, "wrong-token", 16), 15.seconds)
      println("reconcile-wrong-token=" + denied)
      ProbeSupport.check("reconcile-wrong-token-denied",
        denied.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Denied])

      val authorized = Await.result(
        client.reconcile(identity, "probe-operator-token", 16), 15.seconds)
      println("reconcile-authorized=" + authorized)
      ProbeSupport.check("reconcile-authorized-accepted",
        authorized == MoneyTransferInvocationFace.StartOutcome.Accepted(identity))

      val done = ProbeSupport.pollStatus(client, "tx-stuck-1", StrictStatus.Succeeded)
      ProbeSupport.check("reconcile-drove-to-succeeded", done.status == StrictStatus.Succeeded)
      ProbeSupport.check("onresult-on-completion-surface",
        done.result.contains(MoneyTransferInvocationFace.TransferCompleted(txArgs)))

      val afterA = ProbeSupport.stateOf(repo, "acct-a")
      val afterB = ProbeSupport.stateOf(repo, "acct-b")
      println("afterA=" + afterA + " afterB=" + afterB)
      ProbeSupport.check("balances-after-recovery",
        afterA.balance == Map("CNY" -> 900L) && afterB.balance == Map("CNY" -> 1100L))
      ProbeSupport.check("reservations-emptied-after-recovery",
        afterA.transferOut.isEmpty && afterB.transferIn.isEmpty)

      println("RECONCILE-RECOVERY-PROBE-ALL-PASS")
    } finally {
      system.terminate()
      Await.result(system.whenTerminated, 20.seconds)
    }
  }
}
