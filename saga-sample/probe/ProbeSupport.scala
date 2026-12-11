package example.transfer.probe

import akka.actor.typed.ActorSystem
import akka.actor.typed.scaladsl.AskPattern._
import akka.cluster.{Cluster, MemberStatus}
import akka.util.Timeout
import example.transfer.application.aggregates.AccountProtocol
import example.transfer.application.aggregates.repository.AccountRepository
import example.transfer.application.process.MoneyTransferInvocationFace
import example.transfer.domain.entities.AccountEntity
import net.imadz.infra.saga.strict.StrictStatus
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Shared helpers for the runtime probes in this directory. Probes are
  * compiled in Test scope only (see run-probes.sh); they are evidence
  * harnesses, not shipped code. */
object ProbeSupport {
  def check(name: String, ok: Boolean): Unit = {
    println((if (ok) "PASS " else "FAIL ") + name)
    if (!ok) throw new AssertionError(name)
  }

  def waitClusterUp(classic: akka.actor.ActorSystem): Unit = {
    val deadline = System.currentTimeMillis() + 30000
    while (Cluster(classic).selfMember.status != MemberStatus.Up &&
           System.currentTimeMillis() < deadline) Thread.sleep(200)
    check("cluster-up", Cluster(classic).selfMember.status == MemberStatus.Up)
  }

  def pollStatus(client: MoneyTransferInvocationFace.Client, transactionId: String,
                 wanted: StrictStatus, timeoutMs: Long = 45000)
                (implicit ec: ExecutionContext): MoneyTransferInvocationFace.SagaStatus = {
    val deadline = System.currentTimeMillis() + timeoutMs
    var status = Await.result(client.status(transactionId), 15.seconds)
    while (status.status != wanted && System.currentTimeMillis() < deadline) {
      Thread.sleep(300)
      status = Await.result(client.status(transactionId), 15.seconds)
    }
    println(s"status[$transactionId]=" + status)
    status
  }

  def stateOf(repo: AccountRepository, accountId: String)
             (implicit system: ActorSystem[_], ec: ExecutionContext): AccountEntity.State = {
    implicit val timeout: Timeout = Timeout(10.seconds)
    implicit val scheduler: akka.actor.typed.Scheduler = system.scheduler
    Await.result(
      repo.entityRefFor(accountId).ask[AccountEntity.State](replyTo => AccountProtocol.GetState(replyTo)),
      15.seconds)
  }
}
