// Emits locked ScalaTest Monarch 0.3.0 Persistence & Crash-Resume TCK specs for every pipeline in canonicalV2.
// 100% generic & IR-driven (zero domain hardcoding): exercises the generated <Flow>MonarchBootstrap,
// <Flow>MonarchExecution, and <Flow>MonarchStateCodec against Akka Persistence in-memory journal with
// test-serialization enabled (verifying real MonarchSerializer + play-json PlanVersion codec roundtrip,
// mid-pipeline actor crash & onRecovery(stepIndex = splitIdx) resume without re-executing confirmed prefix,
// and StageFailedException onStageFailed/onFailed short-circuit semantics).
import { resolveRuntimeProfile } from '../../runtime-profile.mjs';
import { derivePipelineSpecs, normalizeStepOutcomes } from '../targets/scala-play/orchestration.mjs';
import { toCamel, toPascal } from '../codegen/onion-routes.mjs';

function scalaIdent(raw, fallback) {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9_]+/gu, '_').replace(/^_+|_+$/gu, '');
  if (!cleaned) return fallback;
  return /^[0-9]/u.test(cleaned) ? `_${cleaned}` : cleaned;
}

function buildStepMeta(step, idx) {
  const stepKey = step.id || step.name || `step_${idx + 1}`;
  const stepPascal = toPascal(scalaIdent(stepKey, `Step${idx + 1}`));
  const stepCamel = toCamel(scalaIdent(stepKey, `step${idx + 1}`));
  const outcomes = normalizeStepOutcomes(step.outcomes);
  const firstContinue = outcomes.find(o => o.action === 'continue') ?? null;
  const firstFailure = outcomes.find(o => o.action !== 'continue') ?? null;
  return {
    idx,
    stepKey,
    stepPascal,
    stepCamel,
    continueCtor: firstContinue
      ? `${stepPascal}_${toPascal(scalaIdent(firstContinue.code, 'Outcome'))}`
      : null,
    failureOutcome: firstFailure
      ? {
          code: firstFailure.code,
          kind: firstFailure.kind,
          action: firstFailure.action,
          ctor: `${stepPascal}_${toPascal(scalaIdent(firstFailure.code, 'Outcome'))}`,
        }
      : null,
  };
}

function renderStagesBody(execName, stepsMeta, {
  hangIdx = -1,
  failIdx = -1,
  countMapExpr = 'counts',
  outputTag = 'ok',
} = {}) {
  return stepsMeta.map(st => {
    const recordLine = `${countMapExpr}.computeIfAbsent(${JSON.stringify(st.stepKey)}, _ => new AtomicInteger(0)).incrementAndGet()`;
    if (st.idx === hangIdx) {
      return [
        `        override def ${st.stepCamel}(request: ${execName}.${st.stepPascal}Request): Future[${execName}.${st.stepPascal}Result] = {`,
        `          ${recordLine}`,
        `          Promise[${execName}.${st.stepPascal}Result]().future`,
        '        }',
      ].join('\n');
    }
    if (st.idx === failIdx) {
      const failExpr = st.failureOutcome
        ? `Future.successful(${execName}.${st.failureOutcome.ctor})`
        : `Future.failed(new RuntimeException(${JSON.stringify(`simulated-tck-failure:${st.stepKey}`)}))`;
      return [
        `        override def ${st.stepCamel}(request: ${execName}.${st.stepPascal}Request): Future[${execName}.${st.stepPascal}Result] = {`,
        `          ${recordLine}`,
        `          ${failExpr}`,
        '        }',
      ].join('\n');
    }
    const okExpr = st.continueCtor
      ? `Future.successful(${execName}.${st.continueCtor}(Map("step" -> ${JSON.stringify(String(st.idx))}, "phase" -> ${JSON.stringify(outputTag)})))`
      : `Future.failed(new IllegalStateException(${JSON.stringify(`No continue outcome configured for step ${st.stepKey}`)}))`;
    return [
      `        override def ${st.stepCamel}(request: ${execName}.${st.stepPascal}Request): Future[${execName}.${st.stepPascal}Result] = {`,
      `          ${recordLine}`,
      `          ${okExpr}`,
      '        }',
    ].join('\n');
  });
}

export function emitExecutableScalaMonarchPersistenceTckSpecs(canonicalV2, {
  packageName = 'example.v2',
  runtimeProfile = null,
} = {}) {
  const pipelines = derivePipelineSpecs(canonicalV2);
  if (pipelines.length === 0) return [];

  const rp = resolveRuntimeProfile(runtimeProfile);
  const pkgDir = packageName.split('.').join('/');
  const seenFlows = new Set();
  const specs = [];

  for (const pl of pipelines) {
    const flowStem = pl.name.replace(/Saga$/u, '');
    const flow = flowStem || pl.name;
    if (seenFlows.has(flow)) continue;
    seenFlows.add(flow);

    const stepsMeta = (pl.steps ?? []).map((st, idx) => buildStepMeta(st, idx));
    if (stepsMeta.length === 0) continue;

    // All steps must have a continue outcome for full crash-resume completion; otherwise still emit plan/codec/failure checks.
    const allHaveContinue = stepsMeta.every(st => st.continueCtor !== null);
    const canCrashResume = stepsMeta.length >= 2 && allHaveContinue;
    const splitIdx = Math.floor(stepsMeta.length / 2);
    const prevStep = canCrashResume ? stepsMeta[splitIdx - 1] : null;

    // Pick failure step: prefer splitIdx if it has a typed failure outcome, else first step with one, else splitIdx (or 0).
    let failStep = stepsMeta[splitIdx]?.failureOutcome ? stepsMeta[splitIdx] : null;
    if (!failStep) failStep = stepsMeta.find(st => st.failureOutcome) ?? stepsMeta[Math.min(splitIdx, stepsMeta.length - 1)];
    const canReachFailStep = stepsMeta.slice(0, failStep.idx).every(st => st.continueCtor !== null);

    const execName = `${flow}MonarchExecution`;
    const codecName = `${flow}MonarchStateCodec`;
    const bootName = `${flow}MonarchBootstrap`;
    const specClass = `${flow}MonarchPersistenceTckSpec`;

    const expectedPlanExpr = `Vector(${stepsMeta.map(st => JSON.stringify(st.stepKey)).join(', ')})`;

    const lines = [
      `// LOCKED Monarch 0.3.0 Persistence & Crash-Resume TCK for ${pl.rawName} — auto-generated from canonical-v2.json.`,
      `package ${packageName}.infrastructure.bootstrap`,
      '',
      'import akka.Done',
      'import akka.actor.typed.{ActorRef, ActorSystem, Behavior}',
      'import akka.actor.typed.scaladsl.AskPattern._',
      'import akka.actor.typed.scaladsl.Behaviors',
      'import akka.util.Timeout',
      'import com.typesafe.config.ConfigFactory',
      'import java.nio.charset.StandardCharsets',
      'import java.nio.file.{Files, Path}',
      'import java.util.concurrent.ConcurrentHashMap',
      'import java.util.concurrent.atomic.{AtomicInteger, AtomicReference}',
      `import ${rp.monarchPersistencePackage}.{PersistentMonarch, RunObserver}`,
      `import ${packageName}.application.process.${execName}`,
      `import ${packageName}.infrastructure.persistence.${codecName}`,
      'import org.scalatest.funsuite.AnyFunSuite',
      'import scala.concurrent.{Await, ExecutionContext, Future, Promise}',
      'import scala.concurrent.duration._',
      '',
      `private object ${specClass} {`,
      '  sealed trait GuardianCmd',
      '  final case class SpawnRun(',
      '    name: String,',
      `    behavior: Behavior[PersistentMonarch.Command[${execName}.State]],`,
      `    replyTo: ActorRef[ActorRef[PersistentMonarch.Command[${execName}.State]]]`,
      '  ) extends GuardianCmd',
      '  final case class StopRun(',
      `    target: ActorRef[PersistentMonarch.Command[${execName}.State]],`,
      '    replyTo: ActorRef[Done]',
      '  ) extends GuardianCmd',
      '  final case class RunTerminated(replyTo: ActorRef[Done]) extends GuardianCmd',
      '',
      '  def guardianBehavior: Behavior[GuardianCmd] =',
      '    Behaviors.receive { (ctx, msg) =>',
      '      msg match {',
      '        case SpawnRun(name, behavior, replyTo) =>',
      '          val child = ctx.spawn(behavior, name)',
      '          replyTo ! child',
      '          Behaviors.same',
      '        case StopRun(target, replyTo) =>',
      '          ctx.watchWith(target, RunTerminated(replyTo))',
      '          ctx.stop(target)',
      '          Behaviors.same',
      '        case RunTerminated(replyTo) =>',
      '          replyTo ! Done',
      '          Behaviors.same',
      '      }',
      '    }',
      '}',
      '',
      `final class ${specClass} extends AnyFunSuite {`,
      `  import ${specClass}._`,
      '',
      '  private def withInMemPersistenceSystem[A](name: String)(body: (ActorSystem[GuardianCmd], ExecutionContext) => A): A = {',
      '    val snapDir: Path = Files.createTempDirectory(s"monarch-tck-$name-")',
      '    val escapedDir = snapDir.toAbsolutePath.toString.replace("\\\\", "\\\\\\\\")',
      '    val cfg = ConfigFactory.parseString(',
      '      s"""',
      '         |akka {',
      '         |  loglevel = "WARNING"',
      '         |  actor.provider = "local"',
      '         |  persistence {',
      '         |    journal.plugin = "akka.persistence.journal.inmem"',
      '         |    journal.inmem.test-serialization = on',
      '         |    snapshot-store.plugin = "akka.persistence.snapshot-store.local"',
      '         |    snapshot-store.local.dir = "$escapedDir"',
      '         |  }',
      '         |}""".stripMargin',
      '    ).withFallback(ConfigFactory.defaultReference())',
      '    val system: ActorSystem[GuardianCmd] = ActorSystem(guardianBehavior, name, cfg)',
      '    try body(system, system.executionContext)',
      '    finally {',
      '      system.terminate()',
      '      Await.ready(system.whenTerminated, 15.seconds)',
      '      try {',
      '        val stream = Files.walk(snapDir)',
      '        try stream.sorted(java.util.Comparator.reverseOrder()).forEach(p => Files.deleteIfExists(p))',
      '        finally stream.close()',
      '      } catch { case _: Throwable => () }',
      '    }',
      '  }',
      '',
      `  test("Monarch ${pl.rawName}: planSteps and persistenceId contract") {`,
      '    implicit val ec: ExecutionContext = ExecutionContext.global',
      `    val boot = new ${bootName}()`,
      `    assert(boot.planSteps == ${expectedPlanExpr})`,
      `    assert(boot.planSteps == ${execName}.Plan)`,
      '    val pid = boot.persistenceId("tck-corr-1")',
      '    assert(pid.nonEmpty && pid.contains("tck-corr-1"))',
      '    assertThrows[IllegalArgumentException] {',
      '      boot.behaviorFor("")',
      '    }',
      '  }',
      '',
      `  test("Monarch ${pl.rawName}: StateCodec round-trip and PlanVersion guard") {`,
      `    val sample = ${execName}.State(`,
      `      inputs = ${execName}.Inputs("tck-codec-1", Map("k" -> "v")),`,
      `      confirmedSteps = Vector(${JSON.stringify(stepsMeta[0].stepKey)}),`,
      `      stepOutputs = Map(${JSON.stringify(stepsMeta[0].stepKey)} -> Map("step" -> "0"))`,
      '    )',
      `    val encoded = ${codecName}.codec.encode(sample)`,
      `    val decoded = ${codecName}.codec.decode(encoded)`,
      '    assert(decoded == sample)',
      '',
      '    val tampered = new String(encoded, StandardCharsets.UTF_8)',
      `      .replace(${execName}.PlanVersion, "v0.0-incompatible")`,
      '      .getBytes(StandardCharsets.UTF_8)',
      '    val err = intercept[IllegalArgumentException] {',
      `      ${codecName}.codec.decode(tampered)`,
      '    }',
      '    assert(err.getMessage.contains("incompatible Monarch plan version"))',
      '  }',
      '',
    ];

    if (canCrashResume) {
      const phase1StagesLines = renderStagesBody(execName, stepsMeta, {
        hangIdx: splitIdx,
        countMapExpr: 'phase1Counts',
        outputTag: 'phase1',
      });
      const phase2StagesLines = renderStagesBody(execName, stepsMeta, {
        countMapExpr: 'phase2Counts',
        outputTag: 'phase2',
      });
      const prefixStepsExpr = stepsMeta.slice(0, splitIdx).map(st => JSON.stringify(st.stepKey)).join(', ');
      const suffixStepsExpr = stepsMeta.slice(splitIdx).map(st => JSON.stringify(st.stepKey)).join(', ');

      lines.push(
        `  test("Monarch ${pl.rawName}: PersistentMonarch crash-resume skips confirmed prefix [0..${splitIdx - 1}] and resumes at stepIndex=${splitIdx}") {`,
        `    withInMemPersistenceSystem("${flow.toLowerCase()}CrashResumeTck") { (system, ec) =>`,
        '      implicit val sys: ActorSystem[GuardianCmd] = system',
        '      implicit val executionContext: ExecutionContext = ec',
        '      implicit val timeout: Timeout = Timeout(10.seconds)',
        `      val boot = new ${bootName}()`,
        '      val correlationId = s"tck-resume-${System.currentTimeMillis()}"',
        '      val runId = s"run-$correlationId"',
        `      val initState = ${execName}.State(${execName}.Inputs(correlationId, Map("tck" -> "resume")))`,
        '',
        '      val phase1Counts = new ConcurrentHashMap[String, AtomicInteger]()',
        '      val phase2Counts = new ConcurrentHashMap[String, AtomicInteger]()',
        '      val checkpointReached = Promise[Unit]()',
        '      val recoveredIdx = new AtomicReference[Option[Int]](None)',
        '      val finalStateRef = new AtomicReference[Option[' + execName + '.State]](None)',
        '      val completedPromise = Promise[String]()',
        '',
        `      val phase1Stages: ${execName}.Stages = new ${execName}.Stages {`,
        ...phase1StagesLines,
        '      }',
        '',
        `      val phase1Observer: RunObserver[${execName}.State] = new RunObserver[${execName}.State] {`,
        '        override def onStart(rId: String): Unit = ()',
        `        override def onStageComplete(stage: String, metadata: Map[String, String], state: ${execName}.State): Unit = {`,
        `          if (stage == ${JSON.stringify(prevStep.stepKey)} || stage.startsWith(${JSON.stringify(`${prevStep.stepKey}#`)})) {`,
        '            checkpointReached.trySuccess(())',
        '          }',
        '        }',
        '        override def onRecovery(rId: String, stepIndex: Int): Unit = ()',
        '        override def onStageFailed(stage: String, reason: String): Unit = ()',
        '        override def onCompleted(rId: String): Unit = ()',
        '        override def onFailed(rId: String, cursor: String, reason: String): Unit = ()',
        '      }',
        '',
        '      val actor1 = Await.result(',
        '        system.ask(replyTo => SpawnRun("phase1", boot.behaviorFor(correlationId, phase1Stages, phase1Observer), replyTo)),',
        '        10.seconds',
        '      )',
        '      val reply = Await.result(',
        '        actor1.ask[PersistentMonarch.RunReply](replyTo => PersistentMonarch.StartRun(runId, initState, replyTo)),',
        '        10.seconds',
        '      )',
        '      assert(reply == PersistentMonarch.Accepted(runId), s"Expected Accepted($runId), got $reply")',
        '      Await.result(checkpointReached.future, 15.seconds)',
        '',
        '      // Simulate crash after durable checkpoint of prefix steps [0..' + (splitIdx - 1) + ']',
        '      Await.result(system.ask(replyTo => StopRun(actor1, replyTo)), 10.seconds)',
        '',
        `      val phase2Stages: ${execName}.Stages = new ${execName}.Stages {`,
        ...phase2StagesLines,
        '      }',
        '',
        `      val phase2Observer: RunObserver[${execName}.State] = new RunObserver[${execName}.State] {`,
        '        override def onStart(rId: String): Unit = ()',
        `        override def onStageComplete(stage: String, metadata: Map[String, String], state: ${execName}.State): Unit = {`,
        '          finalStateRef.set(Some(state))',
        '        }',
        '        override def onRecovery(rId: String, stepIndex: Int): Unit = {',
        '          recoveredIdx.set(Some(stepIndex))',
        '        }',
        '        override def onStageFailed(stage: String, reason: String): Unit = ()',
        '        override def onCompleted(rId: String): Unit = {',
        '          completedPromise.trySuccess(rId)',
        '        }',
        '        override def onFailed(rId: String, cursor: String, reason: String): Unit = {',
        '          completedPromise.tryFailure(new AssertionError(s"Unexpected failure on recovery: cursor=$cursor reason=$reason"))',
        '        }',
        '      }',
        '',
        '      Await.result(',
        '        system.ask(replyTo => SpawnRun("phase2", boot.behaviorFor(correlationId, phase2Stages, phase2Observer), replyTo)),',
        '        10.seconds',
        '      )',
        '      val completedRunId = Await.result(completedPromise.future, 15.seconds)',
        '      assert(completedRunId == runId)',
        `      assert(recoveredIdx.get() == Some(${splitIdx}), s"Expected onRecovery(stepIndex=${splitIdx}), got " + recoveredIdx.get())`,
        '',
        `      for (step <- Vector(${prefixStepsExpr})) {`,
        '        val c1 = Option(phase1Counts.get(step)).map(_.get()).getOrElse(0)',
        '        val c2 = Option(phase2Counts.get(step)).map(_.get()).getOrElse(0)',
        '        assert(c1 == 1, s"Confirmed prefix step $step must execute once in phase 1, got $c1")',
        '        assert(c2 == 0, s"Confirmed prefix step $step must NOT re-execute on recovery, got $c2")',
        '      }',
        `      for (step <- Vector(${suffixStepsExpr})) {`,
        '        val c2 = Option(phase2Counts.get(step)).map(_.get()).getOrElse(0)',
        '        assert(c2 == 1, s"Remaining step $step must execute once after recovery, got $c2")',
        '      }',
        `      assert(finalStateRef.get().map(_.confirmedSteps).contains(${execName}.Plan))`,
        '    }',
        '  }',
        '',
      );
    }

    if (canReachFailStep) {
      const failStagesLines = renderStagesBody(execName, stepsMeta, {
        failIdx: failStep.idx,
        countMapExpr: 'counts',
        outputTag: 'fail-run',
      });
      const expectedReasonToken = failStep.failureOutcome
        ? failStep.failureOutcome.action
        : `simulated-tck-failure:${failStep.stepKey}`;
      const downstreamSteps = stepsMeta.slice(failStep.idx + 1).map(st => JSON.stringify(st.stepKey));

      lines.push(
        `  test("Monarch ${pl.rawName}: failure at ${failStep.stepKey}#${failStep.idx} triggers onStageFailed/onFailed and short-circuits downstream steps") {`,
        `    withInMemPersistenceSystem("${flow.toLowerCase()}FailureTck") { (system, ec) =>`,
        '      implicit val sys: ActorSystem[GuardianCmd] = system',
        '      implicit val executionContext: ExecutionContext = ec',
        '      implicit val timeout: Timeout = Timeout(10.seconds)',
        `      val boot = new ${bootName}()`,
        '      val correlationId = s"tck-fail-${System.currentTimeMillis()}"',
        '      val runId = s"run-$correlationId"',
        `      val initState = ${execName}.State(${execName}.Inputs(correlationId, Map("tck" -> "fail")))`,
        '',
        '      val counts = new ConcurrentHashMap[String, AtomicInteger]()',
        '      val stageFailedRef = new AtomicReference[Option[(String, String)]](None)',
        '      val runFailedPromise = Promise[(String, String)]()',
        '',
        `      val failingStages: ${execName}.Stages = new ${execName}.Stages {`,
        ...failStagesLines,
        '      }',
        '',
        `      val observer: RunObserver[${execName}.State] = new RunObserver[${execName}.State] {`,
        '        override def onStart(rId: String): Unit = ()',
        `        override def onStageComplete(stage: String, metadata: Map[String, String], state: ${execName}.State): Unit = ()`,
        '        override def onRecovery(rId: String, stepIndex: Int): Unit = ()',
        '        override def onStageFailed(stage: String, reason: String): Unit = {',
        '          stageFailedRef.set(Some((stage, reason)))',
        '        }',
        '        override def onCompleted(rId: String): Unit = {',
        '          runFailedPromise.tryFailure(new AssertionError(s"Expected failure, but run $rId completed"))',
        '        }',
        '        override def onFailed(rId: String, cursor: String, reason: String): Unit = {',
        '          runFailedPromise.trySuccess((cursor, reason))',
        '        }',
        '      }',
        '',
        '      val actor = Await.result(',
        '        system.ask(replyTo => SpawnRun("fail-run", boot.behaviorFor(correlationId, failingStages, observer), replyTo)),',
        '        10.seconds',
        '      )',
        '      val reply = Await.result(',
        '        actor.ask[PersistentMonarch.RunReply](replyTo => PersistentMonarch.StartRun(runId, initState, replyTo)),',
        '        10.seconds',
        '      )',
        '      assert(reply == PersistentMonarch.Accepted(runId))',
        '',
        '      val (_, failedReason) = Await.result(runFailedPromise.future, 15.seconds)',
        `      assert(failedReason.contains(${JSON.stringify(expectedReasonToken)}), s"Expected failedReason to contain ${expectedReasonToken}, got: $failedReason")`,
        '      val stageFailed = stageFailedRef.get()',
        '      assert(stageFailed.isDefined, "Expected RunObserver.onStageFailed to fire with failing stage cursor")',
        '      val (failedStage, stageReason) = stageFailed.get',
        `      assert(failedStage == ${JSON.stringify(failStep.stepKey)} || failedStage.startsWith(${JSON.stringify(`${failStep.stepKey}#`)}), s"Expected failedStage=${failStep.stepKey}(#${failStep.idx}), got: $failedStage")`,
        `      assert(stageReason.contains(${JSON.stringify(expectedReasonToken)}), s"Expected stageReason to contain ${expectedReasonToken}, got: $stageReason")`,
      );

      if (downstreamSteps.length > 0) {
        lines.push(
          `      for (step <- Vector(${downstreamSteps.join(', ')})) {`,
          '        val c = Option(counts.get(step)).map(_.get()).getOrElse(0)',
          '        assert(c == 0, s"Downstream step $step must not execute after failure, got $c")',
          '      }',
        );
      }

      lines.push(
        '    }',
        '  }',
      );
    }

    lines.push('}', '');

    specs.push({
      flowName: flow,
      rawName: pl.rawName,
      path: `scala/${pkgDir}/infrastructure/bootstrap/${specClass}.scala`,
      content: lines.join('\n'),
    });
  }

  return specs;
}
