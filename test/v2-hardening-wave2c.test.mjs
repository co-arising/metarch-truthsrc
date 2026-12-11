// Hardening Wave 2 group C probes (H-10 typed pilot + value oracle, H-12 domain shapes).
// Pilot story choice: a single-dispatch, pin-free application story whose story
// parameters are exactly the dispatched command parameters (scalar fields only).
// That is the smallest chain that still exercises HTTP boundary -> typed request
// -> typed handler -> typed dispatch command -> boundary adapter, without
// snapshot/extern/pin surfaces that belong to H-14/H-18. Stories outside these
// criteria keep the legacy Map pipeline until H-14 lands (ratchet gate, not
// a big-bang rewrite).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { emitExecutableScalaApplicationSpec } from '../lib/v2/test-emitter/scala-scalatest.mjs';
import { emitExecutableScalaStrictApplicationSpec } from '../lib/v2/test-emitter/scala-strict-scalatest.mjs';
import { scalaStrictCodegenPlugin } from '../lib/v2/targets/scala-play/scala-domain.mjs';
import { emitStrictInterfacesAndAuthz } from '../lib/v2/targets/scala-play/interfaces-authz-play.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const str = { kind: 'string' };
const dec = { kind: 'decimal', scale: 2 };
const int = { kind: 'int' };
const cmdParams = [
  { name: 'customerId', type: 'String', resolvedType: str },
  { name: 'amount', type: 'Decimal', resolvedType: dec },
  { name: 'quantity', type: 'Int', resolvedType: int },
];

function pilotCanonical() {
  return {
    system: 'demo', context: 'core', canonicalSha256: 'sha-wave2c',
    structures: {
      aggregates: [{
        name: 'Order', aliases: ['state', 'order'], idField: 'id',
        stateFields: [
          { name: 'id', type: 'String', defaultValue: '', resolvedType: str },
          { name: 'customerId', type: 'String', defaultValue: '', resolvedType: str },
          { name: 'amount', type: 'Decimal', defaultValue: '0.00', resolvedType: dec },
        ],
        commands: [{ name: 'PlaceOrder', parameters: cmdParams, produces: ['OrderPlaced'] }],
        events: [{ name: 'OrderPlaced', fields: cmdParams }],
      }],
      stories: [{
        name: 'PlaceOrderStory', parameters: cmdParams,
        dispatches: ['Order.PlaceOrder'], pins: [], typedPipeline: true,
      }],
      ports: [{ name: 'OrderApi', operations: [{ name: 'place', parameters: cmdParams }] }],
      valueObjects: [], exactTypes: [], readModels: [],
    },
    behaviors: [{
      target: 'PlaceOrderStory', layer: 'application',
      sourceFile: 'truth/place-order.ears',
      theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
      verification: { canonicalSha256: 'sha-wave2c' },
      externs: [], axioms: [],
      testIr: {
        sha256: 'testir-wave2c',
        scenarios: [{
          kind: 'rule', command: 'OrderApi.place',
          examples: [
            {
              ruleId: 'P1', outcome: 'accept',
              actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' }],
              witness: { scalars: { customerId: 'cust-1', amount: '10.00', quantity: 2 }, externs: {} },
            },
            {
              ruleId: 'P2', outcome: 'reject',
              actions: [{ kind: 'reject', modality: 'SHALL', code: 'ORDER_DENIED' }],
              witness: { scalars: { customerId: 'cust-1', amount: '10.00', quantity: 2 }, externs: {} },
            },
          ],
        }],
      },
    }],
    eventFolds: [],
  };
}

describe('H-10 application oracle asserts whole dispatch command value', () => {
  test('legacy + strict oracles: whole-payload equality, no non-null weak assertion', () => {
    const canon = pilotCanonical();
    const beh = canon.behaviors[0];
    const legacyCanon = pilotCanonical();
    delete legacyCanon.structures.stories[0].typedPipeline;
    for (const spec of [
      emitExecutableScalaApplicationSpec(canon, beh, { packageName: 'demo.core' }),
      emitExecutableScalaStrictApplicationSpec(legacyCanon, legacyCanon.behaviors[0], { packageName: 'demo.core' }),
    ]) {
      assert.ok(!spec.content.includes('expected non-null dispatched field'),
        `weak non-null assertion remains:\n${spec.content}`);
      assert.match(spec.content, /dispatched_0 == \("Order\.PlaceOrder", Map\[String, Any\]\(/u);
      assert.match(spec.content, /"customerId" -> "cust-1"/u);
      assert.match(spec.content, /"quantity" -> 2L/u);
    }
  });

  test('field-carry mutation is killed: swapped amount/quantity values fail equality shape', () => {
    // The generated assertion pins each field to its witness value; a handler
    // that swaps amount and quantity produces a payload != expected map.
    const canon = pilotCanonical();
    const spec = emitExecutableScalaApplicationSpec(canon, canon.behaviors[0], { packageName: 'demo.core' });
    const expected = spec.content.match(/Map\[String, Any\]\(([^)]*)\)/u)?.[1] ?? '';
    assert.match(expected, /"amount" -> "10\.00"/u);
    assert.ok(!expected.includes('"amount" -> 2L'), 'amount must not carry quantity value');
  });
});

describe('H-10 typed pilot chain (HTTP boundary below: no Map[String, Any])', () => {
  test('strict port: typed request + typed dispatch command, zero Map in pilot port', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2c-h10-'));
    try {
      scalaStrictCodegenPlugin.generate(pilotCanonical(), { outDir: dir, packageName: 'demo.core' });
      const port = fs.readFileSync(path.join(dir,
        'generated-scaffold/scala/demo/core/application/services/PlaceOrderStoryPort.scala'), 'utf8');
      assert.ok(!port.includes('Map[String, Any]'), `pilot port still Map-typed:\n${port}`);
      assert.match(port, /final case class PlaceOrderStoryRequest\(\s*customerId: String,\s*amount: BigDecimal,\s*quantity: Long\s*\)/u);
      assert.match(port, /final case class PlaceOrderCommand\(\s*customerId: String,\s*amount: BigDecimal,\s*quantity: Long\s*\)/u);
      assert.match(port, /def dispatch\(command: PlaceOrderCommand\): Unit/u);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('strict oracle drives typed handler and asserts whole typed command equality', () => {
    const canon = pilotCanonical();
    const spec = emitExecutableScalaStrictApplicationSpec(canon, canon.behaviors[0], { packageName: 'demo.core' });
    assert.match(spec.content, /PlaceOrderStoryRequest\(customerId = "cust-1"/u);
    assert.match(spec.content, /dispatches shouldBe|assert\(dispatches\.toSeq == Seq\(PlaceOrderCommand\(/u);
    assert.ok(!spec.content.includes('ListBuffer.empty[(String, Map[String, Any])]'),
      `pilot oracle still records Map dispatches:\n${spec.content}`);
  });

  test('HTTP core converts at boundary fail-closed; outbound adapter converts typed command', () => {
    const { files } = emitStrictInterfacesAndAuthz(pilotCanonical(), 'demo.core', 'net.imadz.common');
    const controller = Object.entries(files).find(([k]) => k.endsWith('PlaceOrderStoryController.scala'))?.[1] ?? '';
    assert.match(controller, /PlaceOrderStoryRequest\(/u);
    assert.match(controller, /INVALID_TYPED_REQUEST|typed request field/u);
    const outbound = Object.values(files).join('\n');
    assert.match(outbound, /override def dispatch\(command: .*PlaceOrderCommand\)/u);
    assert.match(outbound, /dispatcher\.dispatch\("Order\.PlaceOrder", payload\)/u);
    assert.match(outbound, /val payload = Map\[String, Any\]\("customerId" -> command\.customerId/u);
  });

  test('typedPipeline declared but criteria unmet fails closed at generation', () => {
    const canon = pilotCanonical();
    canon.structures.stories[0].pins = ['receipt'];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2c-h10-bad-'));
    try {
      assert.throws(
        () => scalaStrictCodegenPlugin.generate(canon, { outDir: dir, packageName: 'demo.core' }),
        /typedPipeline/u);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('H-10 Ring1 ratchet gate is wired into lint (must-run path)', () => {
  test('lint imports wave2c audit; audit reports Map/weak counts within baseline', async () => {
    assert.match(read('tools/lint.mjs'), /check-hardening-wave2c/u);
    const gate = await import('../tools/check-hardening-wave2c.mjs');
    const audit = gate.auditHardeningWave2c(ROOT);
    assert.deepEqual(audit.violations, []);
    assert.ok(audit.counts.mapAnyApplication > 0, 'baseline count must be measured, not zero-claimed');
    assert.equal(audit.counts.weakAssertions, 0);
  });
});

// ---- H-12 domain core shapes (sealed phase/status, typed id, tag count) ----
// Opt-in per aggregate/field (candidate slot names, pending Barry decision):
// flipping every enum status field at once would break wire formats owned by
// H-03 (envelope) / H-16 (proto line format); those parts stay blocked and
// the Ring1 gate ratchets the remaining bare-string state literals.
import { renderDomainEntityFiles } from '../lib/v2/targets/scala-play/families/domain-entity.mjs';
import { family as aggregateLayerFamily } from '../lib/v2/targets/scala-play/families/aggregate-layer.mjs';
import { renderCleanBoolScala } from '../lib/v2/targets/scala-play/ears-simplify.mjs';

function h12Canonical() {
  const canon = pilotCanonical();
  const agg = canon.structures.aggregates[0];
  agg.tagCount = 3;
  agg.typedId = true;
  agg.entityIdFields = ['tenantId', 'id'];
  agg.stateFields = [
    { name: 'tenantId', type: 'String', defaultValue: '', resolvedType: str },
    { name: 'id', type: 'String', defaultValue: '', resolvedType: str },
    {
      name: 'status', type: 'String', defaultValue: 'unset',
      resolvedType: { kind: 'string', enumValues: ['unset', 'set'], sealedEnum: true },
    },
    { name: 'customerId', type: 'String', defaultValue: '', resolvedType: str },
  ];
  canon.eventFolds = [{
    aggregate: 'Order', event: 'OrderPlaced',
    assignments: [{
      target: { segments: ['state', 'status'] },
      value: { kind: 'string', value: 'set' },
    }],
  }];
  canon.structures.valueObjects = [
    { name: 'BareRecord', fields: [{ name: 'note', resolvedType: str }] },
    { name: 'AmountLimits', invariant: 'min <= max', fields: [{ name: 'min', resolvedType: dec }] },
  ];
  return canon;
}

describe('H-12 sealed phase/status + typed id + composite entityId', () => {
  test('entity emits sealed Status trait, typed OrderId, composite OrderEntityId', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2c-h12-'));
    try {
      scalaStrictCodegenPlugin.generate(h12Canonical(), { outDir: dir, packageName: 'demo.core' });
      const entity = fs.readFileSync(path.join(dir,
        'generated-scaffold/scala/demo/core/domain/entities/OrderEntity.scala'), 'utf8');
      assert.match(entity, /sealed trait Status/u);
      assert.match(entity, /case object Unset extends Status/u);
      assert.match(entity, /case object Set extends Status/u);
      assert.match(entity, /def fromWire\(wire: String\): Option\[Status\]/u);
      assert.match(entity, /status: Status/u);
      assert.ok(!entity.includes('status: String'), `bare String status remains:\n${entity}`);
      assert.match(entity, /final case class OrderId\(value: String\)/u);
      assert.match(entity, /def empty\(id: OrderId\): State = empty\.copy\(id = id\.value\)/u);
      assert.match(entity, /final case class OrderEntityId\(tenantId: String, id: String\)/u);
      assert.match(entity, /def fromWire\(wire: String\): Either\[String, OrderEntityId\]/u);
      const handler = fs.readFileSync(path.join(dir,
        'generated-scaffold/scala/demo/core/domain/entities/behaviors/OrderEventHandler.scala'), 'utf8');
      assert.match(handler, /Status\.fromWire\("set"\)/u);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('guard comparison renders through .wire, not bare string equality on sealed type', () => {
    const expr = {
      kind: 'compare', op: '==',
      left: { kind: 'member', object: { kind: 'var', name: 'order' }, field: 'status' },
      right: { kind: 'string', value: 'unset' },
    };
    const env = {
      aliases: new Set(['order', 'state']),
      stateTypes: new Map([['status', { kind: 'string', enumValues: ['unset', 'set'], sealedEnum: true }]]),
      paramTypes: new Map(), paramPrefix: 'p',
    };
    assert.equal(renderCleanBoolScala(expr, env), 'state.status.wire == "unset"');
  });

  test('domain-entity family rejects sealed-enum default outside declared values', () => {
    const input = {
      schemaVersion: 'truthsrc.domain-entity-input/v1',
      packages: [{ context: 'core', package: 'demo.core' }],
      aggregates: [{
        context: 'core', name: 'Order',
        source: { document: 'demo/core', pointer: '/aggregates/Order' },
        fields: [{
          name: 'status',
          type: { form: 'sealed-enum', name: 'Status', values: [{ name: 'Unset', wire: 'unset' }] },
          default: { kind: 'sealed-enum', value: 'bogus' },
          source: { document: 'demo/core', pointer: '/aggregates/Order/stateFields/status' },
        }],
        events: [],
      }],
    };
    assert.throws(() => renderDomainEntityFiles(input), /sealed-enum/u);
  });
});

describe('H-12 tag count declaration + value-object invariant scan', () => {
  test('aggregate-layer renders declared tagCount instead of hard-coded tabulate(1)', () => {
    const input = {
      schemaVersion: 'truthsrc.aggregate-layer-input/v1',
      packages: [{ context: 'core', package: 'demo.core' }],
      aggregates: [{
        context: 'core', name: 'Order', tagCount: 3,
        source: { document: 'demo/core', pointer: '/aggregates/Order' },
        commands: [{ name: 'PlaceOrder', source: { document: 'demo/core', pointer: '/aggregates/Order/commands/PlaceOrder' } }],
        externalProducers: [],
      }],
    };
    const files = aggregateLayerFamily.renderAll(input);
    const agg = Object.values(files).find(c => c.includes('object OrderAggregate')) ?? '';
    assert.match(agg, /val tagCount: Int = 3/u);
    assert.match(agg, /Vector\.tabulate\(tagCount\)/u);
    assert.throws(() => aggregateLayerFamily.renderAll({
      ...input,
      aggregates: [{ ...input.aggregates[0], tagCount: 0 }],
    }), /tagCount/u);
  });

  test('gate counts bare status literals (ratchet) and warns on invariant-less value objects', async () => {
    const gate = await import('../tools/check-hardening-wave2c.mjs');
    const audit = gate.auditHardeningWave2c(ROOT);
    assert.deepEqual(audit.violations, []);
    assert.ok(Number.isInteger(audit.counts.bareStatusLiterals));
    const warnings = gate.auditValueObjectInvariants(h12Canonical());
    assert.deepEqual(warnings.map(w => w.name), ['BareRecord']);
  });
});

describe('H-10 merge integration: starter cloze dispatches command fields only', () => {
  // Whole-payload oracle equality (H-10) vs starter forwarding req.payload
  // whole (actor/reqId/qty) made starter check-v2 QI-02 red after the merge.
  test('init-v2 starter templates do not dispatch the whole request payload', () => {
    const src = read('lib/v2/init-v2.mjs');
    assert.ok(!src.includes('effects.dispatch("QuotaBucket.Reserve", req.payload)'),
      'starter must dispatch only the Reserve command fields (qty), not req.payload whole');
    assert.match(src, /QuotaBucket\.Reserve.*qty/u);
  });
});
