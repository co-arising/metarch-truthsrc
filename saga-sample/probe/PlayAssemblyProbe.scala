package example.transfer.probe

import akka.actor.typed.scaladsl.adapter._
import akka.cluster.{Cluster, MemberStatus}
import com.typesafe.config.ConfigFactory
import example.transfer.application.aggregates.repository.AccountRepository
import example.transfer.application.process.MoneyTransferInvocationFace
import example.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs
import example.transfer.application.projection.MoneyTransferReconciliationView
import example.transfer.infrastructure.bootstrap.{ApplicationBootstrap, MoneyTransferSagaBootstrap}
import net.imadz.infra.saga.strict.StrictStatus
import play.api.inject.guice.GuiceApplicationBuilder
import play.api.{Configuration, Environment, Mode, Play}
import java.io.File
import scala.concurrent.{Await, ExecutionContext}
import scala.concurrent.duration.DurationInt

/** Play/Guice full assembly, really started: the generated
  * BootstrapModule -> handwritten HandwrittenBindingsModule ->
  * GeneratedBindingsModule chain is loaded by Play itself from
  * handwritten/local/dev.conf (in-memory journal, single-node cluster,
  * projection daemon disabled, no HTTP surface declared in truth so
  * no server is bound). Eager singletons (ApplicationBootstrap,
  * MoneyTransferSagaBootstrap) must construct with no missing binding,
  * and the saga client obtained from the injector must run a transfer
  * to Succeeded. Run from generated-scaffold/ (run-probes.sh does). */
object PlayAssemblyProbe {
  def main(args: Array[String]): Unit = {
    val scaffold = new File(".").getCanonicalFile
    val devConf = new File(scaffold, "../handwritten/local/dev.conf").getCanonicalFile
    ProbeSupport.check("dev-conf-found", devConf.isFile)
    val config = ConfigFactory.parseFile(devConf)
      .withFallback(ConfigFactory.defaultReference()).resolve()
    val app = new GuiceApplicationBuilder()
      .in(Environment(scaffold, getClass.getClassLoader, Mode.Test))
      .loadConfig(Configuration(config))
      .build()
    try {
      Play.start(app)
      println("play-started mode=" + app.mode)
      ProbeSupport.check("play-started", true)

      val classic = app.injector.instanceOf[akka.actor.ActorSystem]
      val deadline = System.currentTimeMillis() + 30000
      while (Cluster(classic).selfMember.status != MemberStatus.Up &&
             System.currentTimeMillis() < deadline) Thread.sleep(200)
      ProbeSupport.check("cluster-up", Cluster(classic).selfMember.status == MemberStatus.Up)

      // Eager singletons already constructed during Play.start; asking
      // the injector proves the bindings resolve to the same assembly.
      val applicationBootstrap = app.injector.instanceOf[ApplicationBootstrap]
      val sagaBootstrap = app.injector.instanceOf[MoneyTransferSagaBootstrap]
      val client = app.injector.instanceOf[MoneyTransferInvocationFace.Client]
      val repo = app.injector.instanceOf[AccountRepository]
      val reconciliationView = app.injector.instanceOf[MoneyTransferReconciliationView]
      println("bindings: applicationBootstrap=" + applicationBootstrap.getClass.getSimpleName +
        " sagaBootstrap=" + sagaBootstrap.getClass.getSimpleName +
        " client=" + client.getClass.getSimpleName +
        " repo=" + repo.getClass.getSimpleName +
        " reconciliationView=" + reconciliationView.getClass.getSimpleName)
      ProbeSupport.check("no-missing-bindings",
        applicationBootstrap != null && sagaBootstrap != null && client != null &&
          repo != null && reconciliationView != null)

      implicit val system: akka.actor.typed.ActorSystem[Nothing] = classic.toTyped
      implicit val ec: ExecutionContext = classic.dispatcher
      val txArgs = MoneyTransferArgs("acct-a", "acct-b", 100, "CNY", "order-play")
      val started = Await.result(client.start(
        MoneyTransferInvocationFace.StartRequest("tx-play-1", txArgs)), 15.seconds)
      println("start=" + started)
      ProbeSupport.check("start-accepted-via-injector-client",
        started.isInstanceOf[MoneyTransferInvocationFace.StartOutcome.Accepted])
      val done = ProbeSupport.pollStatus(client, "tx-play-1", StrictStatus.Succeeded)
      ProbeSupport.check("status-succeeded", done.status == StrictStatus.Succeeded)
      ProbeSupport.check("onresult-on-completion-surface",
        done.result.contains(MoneyTransferInvocationFace.TransferCompleted(txArgs)))
      val stateA = ProbeSupport.stateOf(repo, "acct-a")
      val stateB = ProbeSupport.stateOf(repo, "acct-b")
      println("stateA=" + stateA + " stateB=" + stateB)
      ProbeSupport.check("balances", stateA.balance == Map("CNY" -> 900L) && stateB.balance == Map("CNY" -> 1100L))
      ProbeSupport.check("reservations-emptied",
        stateA.transferOut.isEmpty && stateB.transferIn.isEmpty)

      println("PLAY-ASSEMBLY-PROBE-ALL-PASS")
    } finally {
      Play.stop(app)
    }
  }
}
