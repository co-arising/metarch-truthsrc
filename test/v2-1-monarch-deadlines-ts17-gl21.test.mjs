import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { checkOnionDipBoundaries, detectScalaToolchain, readExpectedScalaVersion, runScalaOracleSuite } from '../lib/v2/verify-gate.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('TS-17: zero-axioms sibling slice inherits aggregate invariant axioms and probes unreferenced fields', () => {
  const dir = makeTempDir('coarising-ts17-');
  try {
    const structDir = join(dir, 'structures');
    const specsDir = join(dir, 'specs', 'domain');
    mkdirSync(structDir, { recursive: true });
    mkdirSync(specsDir, { recursive: true });

    writeFileSync(join(structDir, 'model.json'), JSON.stringify({
      system: 'probe',
      subdomain: 'fulfillment',
      context: 'fulfillment',
      aggregates: [{
        name: 'OrderBatch',
        idField: 'batchId',
        aliases: ['batch'],
        stateFields: [
          { name: 'status', type: 'String' },
          { name: 'itemCount', type: 'Int' },
          { name: 'pendingCount', type: 'Int' },
        ],
        commands: [
          { name: 'AddItem', parameters: [{ name: 'delta', type: 'Int' }] },
          { name: 'TriggerAudit', parameters: [] },
        ],
        events: [
          { name: 'ItemAdded', fields: [{ name: 'delta', type: 'Int' }] },
          { name: 'AuditTriggered', fields: [] },
        ],
      }],
    }, null, 2));

    // Slice A declares the aggregate-level invariant linking pendingCount <= itemCount
    writeFileSync(join(specsDir, 'add-item.ears'), [
      'slice OrderBatch.AddItem',
      '',
      'axioms:',
      '  [INV-1] ALWAYS batch.itemCount >= 0 and batch.pendingCount >= 0 and batch.pendingCount <= batch.itemCount',
      '',
      'rules:',
      '  [R-ADD-1] WHILE delta > 0',
      '            WHEN AddItem',
      '            SHALL emit ItemAdded',
      '            post:',
      '              batch.itemCount\' = batch.itemCount + delta',
      '  [R-ADD-2] IF delta <= 0',
      '            THEN SHALL reject request with INVALID_DELTA',
      '',
    ].join('\n'));

    // Slice B has ZERO axioms block and never mentions itemCount
    writeFileSync(join(specsDir, 'trigger-audit.ears'), [
      'slice OrderBatch.TriggerAudit',
      '',
      'rules:',
      '  [R-AUD-1] WHILE batch.pendingCount >= 1',
      '            WHEN TriggerAudit',
      '            SHALL emit AuditTriggered',
      '            post:',
      '              batch.pendingCount\' = batch.pendingCount - 1',
      '  [R-AUD-2] IF batch.pendingCount < 1',
      '            THEN SHALL reject request with NO_PENDING',
      '',
    ].join('\n'));

    const res = compileCanonicalV2({
      structuresDir: structDir,
      specsPath: join(dir, 'specs'),
      outFile: join(dir, 'canonical-v2.json'),
    });
    assert.equal(res.passed, true, `compileCanonicalV2 failed: ${JSON.stringify(res.diagnostics)}`);

    const auditBehavior = res.canonical.behaviors.find(b => b.target === 'OrderBatch.TriggerAudit');
    assert.ok(auditBehavior, 'TriggerAudit behavior should exist');
    const examples = (auditBehavior.testIr.scenarios ?? []).flatMap(sc => sc.examples ?? []);
    const ruleCase = examples.find(c => c.ruleId === 'R-AUD-1');
    assert.ok(ruleCase && ruleCase.witness, 'R-AUD-1 primary witness should be synthesized');
    for (const [label, w] of [['primary', ruleCase.witness], ['secondary', ruleCase.secondaryWitness]]) {
      assert.ok(w, `R-AUD-1 ${label} witness should be synthesized`);
      const scalars = w.scalars ?? {};
      const pending = Number(scalars['batch.pendingCount'] ?? scalars.pendingCount ?? 0);
      const items = Number(scalars['batch.itemCount'] ?? scalars.itemCount ?? 0);
      assert.ok(pending >= 1, `expected ${label} pendingCount >= 1, got ${pending}`);
      assert.ok(items >= pending, `TS-17 regression (${label}): itemCount (${items}) must be >= pendingCount (${pending})`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GL-21: verify-gate fails fast with V2_SCALA_VERSION_MISMATCH when scalac major.minor mismatches build.sbt', () => {
  const dir = mkdtempSync(join(process.cwd(), '.tmp-gl21-'));
  try {
    mkdirSync(join(dir, 'generated-scaffold'), { recursive: true });
    mkdirSync(join(dir, 'generated-tests', 'scala'), { recursive: true });
    writeFileSync(join(dir, 'generated-scaffold', 'build.sbt'), 'scalaVersion := "2.13.14"\n');
    writeFileSync(join(dir, 'generated-tests', 'scala', 'DummySpec.scala'), 'class DummySpec\n');

    const expected = readExpectedScalaVersion(dir);
    assert.deepEqual(expected, {
      fullVersion: '2.13.14',
      binaryVersion: '2.13',
      sourceFile: 'generated-scaffold/build.sbt',
    });

    // Create fake 2.12.20 scalac & scala shims under exec-enabled workspace dir
    const binDir = join(dir, 'fake-bin');
    mkdirSync(binDir, { recursive: true });
    const fakeScalac = join(binDir, 'scalac');
    const fakeScala = join(binDir, 'scala');
    writeFileSync(fakeScalac, '#!/bin/sh\necho "Scala compiler version 2.12.20 -- Copyright 2002-2024" >&2\nexit 0\n');
    writeFileSync(fakeScala, '#!/bin/sh\necho "Scala code runner version 2.12.20" >&2\nexit 0\n');
    chmodSync(fakeScalac, 0o755);
    chmodSync(fakeScala, 0o755);

    const prevScalac = process.env.COARISING_SCALAC_BIN;
    const prevScala = process.env.COARISING_SCALA_BIN;
    try {
      process.env.COARISING_SCALAC_BIN = fakeScalac;
      process.env.COARISING_SCALA_BIN = fakeScala;
      const tc = detectScalaToolchain();
      assert.equal(tc.available, true, `detectScalaToolchain failed: ${JSON.stringify(tc)}`);
      assert.equal(tc.binaryVersion, '2.12');
      assert.equal(tc.fullVersion, '2.12.20');

      const vres = runScalaOracleSuite(dir, { strict: false });
      assert.equal(vres.passed, false);
      assert.equal(vres.code, 'V2_SCALA_VERSION_MISMATCH');
      assert.equal(vres.skipped, false);
      assert.equal(vres.stage, 'preflight');
      assert.match(vres.reason, /2\.13\.14.*2\.12\.20/);
    } finally {
      if (prevScalac === undefined) delete process.env.COARISING_SCALAC_BIN;
      else process.env.COARISING_SCALAC_BIN = prevScalac;
      if (prevScala === undefined) delete process.env.COARISING_SCALA_BIN;
      else process.env.COARISING_SCALA_BIN = prevScala;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GL-15 + GL-16 + GL-17: pipelines[].steps[].outcomes -> Monarch 0.3.0, deadlines -> Akka Timer, conditional build.sbt', () => {
  const dir = makeTempDir('coarising-gl151617-');
  try {
    const structDir = join(dir, 'structures');
    const specsDir = join(dir, 'specs', 'domain');
    const outWith = join(dir, 'out-with-pipelines');
    const outWithout = join(dir, 'out-without-pipelines');
    mkdirSync(structDir, { recursive: true });
    mkdirSync(specsDir, { recursive: true });

    const baseModel = {
      system: 'demo',
      subdomain: 'ops',
      context: 'ops',
      aggregates: [{
        name: 'JobOrder',
        idField: 'orderId',
        aliases: ['job'],
        stateFields: [
          { name: 'status', type: 'String' },
          { name: 'expiresAt', type: 'Int' },
        ],
        commands: [
          { name: 'StartJob', parameters: [{ name: 'orderId', type: 'String' }] },
          { name: 'ExpireJob', parameters: [{ name: 'orderId', type: 'String' }, { name: 'reason', type: 'String' }] },
        ],
        events: [
          { name: 'JobStarted', fields: [{ name: 'orderId', type: 'String' }] },
          { name: 'JobExpired', fields: [{ name: 'orderId', type: 'String' }, { name: 'reason', type: 'String' }] },
        ],
        deadlines: [{
          name: 'SettlementWindow',
          stateField: 'expiresAt',
          triggerCommand: 'ExpireJob',
          graceWindow: '30m',
        }],
      }],
      pipelines: [{
        id: 'fulfillment-flow',
        name: 'FulfillmentFlow',
        steps: [
          {
            id: 'reserve-slot',
            command: 'JobOrder.StartJob',
            outcomes: [
              { code: 'ok', kind: 'success', action: 'continue' },
              { code: 'unknown', kind: 'unknown', action: 'manual-recovery' },
            ],
          },
          {
            id: 'settle-slot',
            command: 'JobOrder.ExpireJob',
            outcomes: ['ok -> continue', 'unknown -> manual-recovery'],
          },
        ],
      }],
    };

    writeFileSync(join(structDir, 'model.json'), JSON.stringify(baseModel, null, 2));
    writeFileSync(join(specsDir, 'start-job.ears'), [
      'slice JobOrder.StartJob',
      '',
      'rules:',
      '  [R-START-1] WHILE job.status == "NEW"',
      '              WHEN StartJob',
      '              SHALL transition job.status -> "RUNNING"',
      '                AND emit JobStarted',
      '  [R-START-2] IF job.status != "NEW"',
      '              THEN SHALL reject request with ALREADY_STARTED',
      '',
    ].join('\n'));
    writeFileSync(join(specsDir, 'expire-job.ears'), [
      'slice JobOrder.ExpireJob',
      '',
      'rules:',
      '  [R-EXP-1] WHILE job.status == "RUNNING"',
      '            WHEN ExpireJob',
      '            SHALL transition job.status -> "EXPIRED"',
      '              AND emit JobExpired',
      '  [R-EXP-2] IF job.status != "RUNNING"',
      '            THEN SHALL reject request with NOT_RUNNING',
      '',
    ].join('\n'));

    const compiled = compileCanonicalV2({
      structuresDir: structDir,
      specsPath: join(dir, 'specs'),
      outFile: join(dir, 'canonical-v2.json'),
    });
    assert.equal(compiled.passed, true, `compileCanonicalV2 failed: ${JSON.stringify(compiled.diagnostics)}`);
    assert.equal(compiled.canonical.structures.aggregates[0].deadlines.length, 1);
    assert.equal(compiled.canonical.structures.pipelines[0].steps[0].outcomes.length, 2);

    const genRes = generateScalaCqrsPlayServiceV2(compiled.canonical, {
      outDir: outWith,
      packageName: 'com.example.ops',
    });

    const monarchExecRel = 'generated-scaffold/scala/com/example/ops/application/process/FulfillmentFlowMonarchExecution.scala';
    const monarchCodecRel = 'generated-scaffold/scala/com/example/ops/infrastructure/persistence/FulfillmentFlowMonarchStateCodec.scala';
    const monarchBootRel = 'generated-scaffold/scala/com/example/ops/infrastructure/bootstrap/FulfillmentFlowMonarchBootstrap.scala';
    const deadlineRel = 'generated-scaffold/scala/com/example/ops/infrastructure/bootstrap/JobOrderDeadlineScheduler.scala';
    const gbRel = 'generated-scaffold/scala/com/example/ops/modules/GeneratedBindingsModule.scala';
    const sbtRel = 'generated-scaffold/build.sbt';

    for (const rel of [monarchExecRel, monarchCodecRel, monarchBootRel, deadlineRel, gbRel, sbtRel]) {
      assert.equal(existsSync(join(outWith, rel)), true, `missing emitted file: ${rel}`);
    }

    const monarchExecSrc = readFileSync(join(outWith, monarchExecRel), 'utf8');
    // GL-26: application/process stays a pure plan — no play-json, no persistence host integration
    assert.doesNotMatch(monarchExecSrc, /play\.api|StateCodec|PersistentMonarch|PersistenceId|monarch\.persistence/);
    assert.match(monarchExecSrc, /def stepInterpreter\(/);
    assert.match(monarchExecSrc, /case object ReserveSlot_Unknown extends ReserveSlotResult/);
    assert.match(monarchExecSrc, /StageFailedException\(StageError\("reserve-slot", Some\("unknown"\), "unknown", "unknown:unknown:manual-recovery"\)\)/);
    assert.match(monarchExecSrc, /case object SettleSlot_Unknown extends SettleSlotResult/);

    // GL-26: persisted-state encoding lives in infrastructure/persistence and is injected by the bootstrap
    const monarchCodecSrc = readFileSync(join(outWith, monarchCodecRel), 'utf8');
    assert.match(monarchCodecSrc, /val codec: StateCodec\[FulfillmentFlowMonarchExecution\.State\] = StateCodec\[FulfillmentFlowMonarchExecution\.State\]/);
    assert.match(monarchCodecSrc, /require\(env\.planVersion == FulfillmentFlowMonarchExecution\.PlanVersion, s"incompatible Monarch plan version: \$\{env\.planVersion\}"\)/);

    const monarchBootSrc = readFileSync(join(outWith, monarchBootRel), 'utf8');
    assert.match(monarchBootSrc, /PersistentMonarch\.behavior\[String, FulfillmentFlowMonarchExecution\.State\]/);
    assert.match(monarchBootSrc, /FulfillmentFlowMonarchExecution\.stepInterpreter\(stages\),/);
    assert.match(monarchBootSrc, /FulfillmentFlowMonarchStateCodec\.codec,/);
    // Monarch 0.3.0 API: the no-op observer factory is `RunObserver.nop`, not `noop` (GL-26, found by first real sbt compile)
    assert.match(monarchBootSrc, /RunObserver\.nop\[FulfillmentFlowMonarchExecution\.State\]/);
    assert.doesNotMatch(monarchBootSrc, /RunObserver\.noop/);

    // GL-26 regression: the emitted tree must satisfy the same Onion DIP gate that verify-v2 runs
    const onion = checkOnionDipBoundaries(outWith);
    assert.deepEqual(onion.violations, [], 'onion violations: ' + JSON.stringify(onion.violations));
    assert.ok(onion.checkedCount > 0, 'onion gate must have checked generated files');

    const deadlineSrc = readFileSync(join(outWith, deadlineRel), 'utf8');
    assert.match(deadlineSrc, /Behaviors\.withTimers/);
    assert.match(deadlineSrc, /delay: FiniteDuration = 30\.minutes/);
    assert.match(deadlineSrc, /sharding\.entityRefFor\(JobOrderAggregate\.EntityKey, entityId\) ! JobOrderProtocol\.ExpireJob\(entityId, "", replyAdapter\)/);

    const gbSrc = readFileSync(join(outWith, gbRel), 'utf8');
    assert.match(gbSrc, /bind\(classOf\[FulfillmentFlowMonarchBootstrap\]\)\.asEagerSingleton\(\)/);
    assert.match(gbSrc, /bind\(classOf\[JobOrderDeadlineScheduler\]\)\.asEagerSingleton\(\)/);

    const sbtWith = readFileSync(join(outWith, sbtRel), 'utf8');
    assert.match(sbtWith, /"monarch-core" % "0\.3\.0"/);
    assert.match(sbtWith, /"monarch-persistence" % "0\.3\.0"/);

    // Verify projects WITHOUT pipelines[] keep zero extra Monarch dependencies
    const noPipeCanonical = structuredClone(compiled.canonical);
    delete noPipeCanonical.structures.pipelines;
    generateScalaCqrsPlayServiceV2(noPipeCanonical, {
      outDir: outWithout,
      packageName: 'com.example.ops',
    });
    const sbtWithout = readFileSync(join(outWithout, sbtRel), 'utf8');
    assert.doesNotMatch(sbtWithout, /monarch-core/);
    assert.doesNotMatch(sbtWithout, /monarch-persistence/);
    assert.ok(genRes.files.some(f => f.path === monarchExecRel), 'manifest must include MonarchExecution');
    assert.ok(genRes.files.some(f => f.path === monarchCodecRel), 'manifest must include MonarchStateCodec');
    assert.ok(genRes.files.some(f => f.path === monarchBootRel), 'manifest must include MonarchBootstrap');
    assert.ok(genRes.files.some(f => f.path === deadlineRel), 'manifest must include DeadlineScheduler');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GL-25: witness synthesis enforces aggregate invariants on post: folded state (not only pre-state)', () => {
  const dir = makeTempDir('coarising-gl25-');
  try {
    const structDir = join(dir, 'structures');
    const specsDir = join(dir, 'specs', 'domain');
    mkdirSync(structDir, { recursive: true });
    mkdirSync(specsDir, { recursive: true });

    writeFileSync(join(structDir, 'model.json'), JSON.stringify({
      system: 'probe',
      subdomain: 'batch',
      context: 'batch',
      aggregates: [{
        name: 'PayBatch',
        idField: 'batchId',
        aliases: ['batch', 'state'],
        stateFields: [
          { name: 'itemCount', type: 'Int', default: 0 },
          { name: 'successCount', type: 'Int', default: 0 },
        ],
        commands: [
          { name: 'RecordSuccess', parameters: [] },
          { name: 'ResetBaseline', parameters: [{ name: 'verifiedCount', type: 'Int' }] },
        ],
        events: [
          { name: 'ItemSucceeded', fields: [] },
          { name: 'BaselineReset', fields: [{ name: 'verifiedCount', type: 'Int' }] },
        ],
      }],
    }, null, 2));

    // Slice A defines aggregate invariant successCount <= itemCount
    writeFileSync(join(specsDir, 'record-success.ears'), [
      'slice PayBatch.RecordSuccess',
      '',
      'axioms:',
      '  [AX-PB-1] ALWAYS batch.itemCount >= 0 and batch.successCount >= 0 and batch.successCount <= batch.itemCount',
      '',
      'rules:',
      '  [R-SUC-1] WHILE batch.successCount < batch.itemCount',
      '            WHEN RecordSuccess',
      '            SHALL emit ItemSucceeded',
      '            post:',
      '              batch.successCount\' = batch.successCount + 1',
      '  [R-SUC-2] IF batch.successCount >= batch.itemCount',
      '            WHEN RecordSuccess',
      '            THEN SHALL succeed-empty',
      '',
    ].join('\n'));

    // Slice B resets itemCount' = verifiedCount without local axioms or phase-zero guard.
    // GL-25 ensures synthesized witnesses satisfy successCount <= verifiedCount (post-state invariant!).
    writeFileSync(join(specsDir, 'reset-baseline.ears'), [
      'slice PayBatch.ResetBaseline',
      '',
      'rules:',
      '  [R-RST-1] WHILE verifiedCount > 0',
      '            WHEN ResetBaseline',
      '            SHALL emit BaselineReset',
      '            post:',
      '              batch.itemCount\' = verifiedCount',
      '  [R-RST-2] IF verifiedCount <= 0',
      '            WHEN ResetBaseline',
      '            THEN SHALL succeed-empty',
      '',
    ].join('\n'));

    const res = compileCanonicalV2({
      structuresDir: structDir,
      specsPath: join(dir, 'specs'),
      outFile: join(dir, 'canonical-v2.json'),
    });
    assert.equal(res.passed, true, `compileCanonicalV2 failed: ${JSON.stringify(res.diagnostics)}`);

    const resetBeh = res.canonical.behaviors.find(b => b.target === 'PayBatch.ResetBaseline');
    const examples = (resetBeh.testIr.scenarios ?? []).flatMap(sc => sc.examples ?? []);
    const ruleCase = examples.find(c => c.ruleId === 'R-RST-1');
    assert.ok(ruleCase && ruleCase.witness, 'R-RST-1 primary witness should be synthesized');
    for (const [label, w] of [['primary', ruleCase.witness], ['secondary', ruleCase.secondaryWitness]]) {
      if (!w) continue;
      const sc = w.scalars ?? {};
      const success = Number(sc['batch.successCount'] ?? sc.successCount ?? 0);
      const verified = Number(sc.verifiedCount ?? 0);
      assert.ok(verified > 0, `${label}: expected verifiedCount > 0, got ${verified}`);
      assert.ok(success <= verified, `GL-25 regression (${label}): post-state successCount (${success}) > itemCount'=${verified}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deadlines[].commandArgs binds typed literal arguments and rejects unknown parameters', () => {
  const dir = makeTempDir('coarising-dlargs-');
  try {
    const structDir = join(dir, 'structures');
    const specsDir = join(dir, 'specs', 'domain');
    const outDir = join(dir, 'out');
    mkdirSync(structDir, { recursive: true });
    mkdirSync(specsDir, { recursive: true });

    writeFileSync(join(structDir, 'model.json'), JSON.stringify({
      system: 'demo',
      subdomain: 'ops',
      context: 'ops',
      aggregates: [{
        name: 'JobOrder',
        idField: 'orderId',
        aliases: ['job', 'state'],
        stateFields: [
          { name: 'status', type: 'String' },
          { name: 'expiresAt', type: 'Int' },
        ],
        commands: [
          { name: 'ExpireJob', parameters: [{ name: 'orderId', type: 'String' }, { name: 'reason', type: 'String' }] },
        ],
        events: [
          { name: 'JobExpired', fields: [{ name: 'orderId', type: 'String' }, { name: 'reason', type: 'String' }] },
        ],
        deadlines: [{
          name: 'SettlementWindow',
          stateField: 'expiresAt',
          triggerCommand: 'ExpireJob',
          graceWindow: '15m',
          commandArgs: { reason: 'settlement-window-expired' },
        }],
      }],
    }, null, 2));

    writeFileSync(join(specsDir, 'expire-job.ears'), [
      'slice JobOrder.ExpireJob',
      'rules:',
      '  [R-EXP-1] WHILE job.status == "RUNNING"',
      '            WHEN ExpireJob',
      '            SHALL transition job.status -> "EXPIRED"',
      '              AND emit JobExpired',
      '  [R-EXP-2] IF job.status != "RUNNING"',
      '            THEN SHALL reject request with NOT_RUNNING',
    ].join('\n'));

    const compiled = compileCanonicalV2({
      structuresDir: structDir,
      specsPath: join(dir, 'specs'),
      outFile: join(dir, 'canonical-v2.json'),
    });
    assert.equal(compiled.passed, true, `compile failed: ${JSON.stringify(compiled.diagnostics)}`);
    generateScalaCqrsPlayServiceV2(compiled.canonical, { outDir, packageName: 'com.example.ops' });
    const deadlineSrc = readFileSync(join(outDir, 'generated-scaffold/scala/com/example/ops/infrastructure/bootstrap/JobOrderDeadlineScheduler.scala'), 'utf8');
    assert.match(deadlineSrc, /JobOrderProtocol\.ExpireJob\(entityId, "settlement-window-expired", replyAdapter\)/);

    // Negative check: unknown commandArgs parameter -> V2_DEADLINE_UNKNOWN_ARG
    const badModel = JSON.parse(readFileSync(join(structDir, 'model.json'), 'utf8'));
    badModel.aggregates[0].deadlines[0].commandArgs = { bogusParam: 'x' };
    writeFileSync(join(structDir, 'model.json'), JSON.stringify(badModel, null, 2));
    const badRes = compileCanonicalV2({
      structuresDir: structDir,
      specsPath: join(dir, 'specs'),
      outFile: join(dir, 'canonical-bad.json'),
    });
    assert.equal(badRes.passed, false);
    assert.ok(badRes.diagnostics.some(d => d.code === 'V2_DEADLINE_UNKNOWN_ARG'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
