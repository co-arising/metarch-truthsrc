import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emitV1OrchestrationSuite } from '../lib/v2/targets/scala-play/orchestration.mjs';
import { emitV2ExecutableTests } from '../lib/v2/test-emitter/emit.mjs';
import { emitExecutableScalaMonarchPersistenceTckSpecs } from '../lib/v2/test-emitter/monarch-persistence-tck.mjs';

function makeGenericPipelineCanonical() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'acme',
    context: 'fulfillment',
    canonicalSha256: 'b'.repeat(64),
    behaviors: [],
    structures: {
      exactTypes: [],
      valueObjects: [],
      aggregates: [],
      readModels: [],
      pipelines: [
        {
          name: 'shipmentDispatch',
          description: 'Generic 5-step order shipment pipeline',
          steps: [
            { id: 'allocateStock', name: 'allocateStock' },
            { id: 'packParcel', name: 'packParcel' },
            {
              id: 'bookCarrier',
              name: 'bookCarrier',
              outcomes: [
                { code: 'booked', kind: 'success', action: 'continue' },
                { code: 'carrierRejected', kind: 'business', action: 'halt-operator' },
              ],
            },
            { id: 'printLabel', name: 'printLabel' },
            { id: 'notifyCustomer', name: 'notifyCustomer' },
          ],
        },
        {
          name: 'quickAudit',
          description: 'Single-step pipeline',
          steps: [
            { id: 'writeAuditLog', name: 'writeAuditLog' },
          ],
        },
      ],
    },
  };
}

describe('Monarch 0.3.0 Persistence & Crash-Resume TCK Emitter (zero domain hardcoding)', () => {
  it('emits IR-driven persistence TCK specs matching v1-strict-orchestration generated types', () => {
    const cv2 = makeGenericPipelineCanonical();
    const orch = emitV1OrchestrationSuite(cv2, { packageName: 'com.acme.fulfillment' });
    const specs = emitExecutableScalaMonarchPersistenceTckSpecs(cv2, { packageName: 'com.acme.fulfillment' });

    assert.equal(specs.length, 2);

    // 1. Multi-step pipeline: splitIdx = Math.floor(5 / 2) = 2 (bookCarrier)
    const dispatch = specs.find(s => s.flowName === 'ShipmentDispatch');
    assert.ok(dispatch, 'emits ShipmentDispatch TCK');
    assert.equal(
      dispatch.path,
      'scala/com/acme/fulfillment/infrastructure/bootstrap/ShipmentDispatchMonarchPersistenceTckSpec.scala',
    );
    // Verify referenced classes match what emitV1OrchestrationSuite actually generated
    assert.ok(orch.files['app/com/acme/fulfillment/application/process/ShipmentDispatchMonarchExecution.scala']);
    assert.ok(orch.files['app/com/acme/fulfillment/infrastructure/persistence/ShipmentDispatchMonarchStateCodec.scala']);
    assert.ok(orch.files['app/com/acme/fulfillment/infrastructure/bootstrap/ShipmentDispatchMonarchBootstrap.scala']);

    const code = dispatch.content;
    // Plan + persistenceId contract
    assert.ok(code.includes('Vector("allocateStock", "packParcel", "bookCarrier", "printLabel", "notifyCustomer")'));
    // StateCodec PlanVersion guard
    assert.ok(code.includes('ShipmentDispatchMonarchStateCodec.codec.encode(sample)'));
    assert.ok(code.includes('incompatible Monarch plan version'));
    // In-memory Akka Persistence with real serialization enabled + defaultReference() fallback
    assert.ok(code.includes('journal.plugin = "akka.persistence.journal.inmem"'));
    assert.ok(code.includes('journal.inmem.test-serialization = on'));
    assert.ok(code.includes('ConfigFactory.defaultReference()'));
    // Crash-resume at splitIdx=2: waits for packParcel#1, recovers at stepIndex=2, skips prefix [0..1]
    assert.ok(code.includes('skips confirmed prefix [0..1] and resumes at stepIndex=2'));
    assert.ok(code.includes('stage == "packParcel" || stage.startsWith("packParcel#")'));
    assert.ok(code.includes('recoveredIdx.get() == Some(2)'));
    assert.ok(code.includes('Vector("allocateStock", "packParcel")'));
    assert.ok(code.includes('Vector("bookCarrier", "printLabel", "notifyCustomer")'));
    // Custom continue & failure outcome constructors derived strictly from IR
    assert.ok(code.includes('ShipmentDispatchMonarchExecution.BookCarrier_Booked('));
    assert.ok(code.includes('ShipmentDispatchMonarchExecution.BookCarrier_CarrierRejected'));
    // Monarch 0.3.0 live-verified failure contract: stage cursor asserted on onStageFailed, reason on both
    assert.ok(code.includes('onStageFailed(stage: String, reason: String)'));
    assert.ok(code.includes('failedStage == "bookCarrier" || failedStage.startsWith("bookCarrier#")'));
    assert.ok(code.includes('failedReason.contains("halt-operator")'));
    assert.ok(code.includes('Vector("printLabel", "notifyCustomer")'));

    // 2. Single-step pipeline: omits mid-pipeline crash-resume test, still emits plan, codec & failure tests
    const audit = specs.find(s => s.flowName === 'QuickAudit');
    assert.ok(audit, 'emits QuickAudit TCK');
    assert.ok(!audit.content.includes('skips confirmed prefix'), 'single-step pipeline skips mid-pipeline crash-resume');
    assert.ok(audit.content.includes('StateCodec round-trip and PlanVersion guard'));
    assert.ok(audit.content.includes('failure at writeAuditLog#0'));
    assert.ok(audit.content.includes('QuickAuditMonarchExecution.WriteAuditLog_Unknown'));
    assert.ok(audit.content.includes('failedReason.contains("manual-recovery")'));
  });

  it('returns empty list when canonicalV2 declares no pipelines', () => {
    const cv2 = makeGenericPipelineCanonical();
    cv2.structures.pipelines = [];
    const specs = emitExecutableScalaMonarchPersistenceTckSpecs(cv2, { packageName: 'com.acme.empty' });
    assert.deepEqual(specs, []);
  });

  it('integrates into emitV2ExecutableTests for scala-cqrs-play-service-v2 and records locked SHA-256 manifest', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'monarch-tck-emit-'));
    try {
      const res = emitV2ExecutableTests(makeGenericPipelineCanonical(), {
        outDir: tmp,
        targets: ['scala-cqrs-play-service-v2'],
        packageName: 'com.acme.fulfillment',
      });
      const monarchEmitted = res.emitted.filter(e => e.kind === 'scala-monarch-persistence-tck');
      assert.equal(monarchEmitted.length, 2);
      const manifest = JSON.parse(readFileSync(res.manifestFile, 'utf8'));
      const manifestPaths = (manifest.files ?? manifest.entries ?? []).map(e => e.path ?? e.relativePath);
      assert.ok(
        manifestPaths.includes('scala/com/acme/fulfillment/infrastructure/bootstrap/ShipmentDispatchMonarchPersistenceTckSpec.scala'),
      );
      assert.ok(
        manifestPaths.includes('scala/com/acme/fulfillment/infrastructure/bootstrap/QuickAuditMonarchPersistenceTckSpec.scala'),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
