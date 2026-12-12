// Wave-2 mutation survivor killers: exact-output / exact-error assertions for
// the diff survivors reported by js-mutation-gate (66.22% baseline). Each case
// pins the distinguishing input for a surviving operator flip (nullish
// defaults, equality/logical flips, boundary relationals), not substring
// presence. Equivalent mutants are noted where they occur and left alone:
// typed-pipeline dot>=0 (slice(0,0)===''), strict dispatch ed?.requiredFields
// ?? [] (materializer always supplies the array), conf build ?? '' (String
// of undefined lacks every dep marker just like ''), causal-order score
// comparisons (symmetric constants / guarded by !==).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { resolveTypedPipeline, sealedEnumEntityField } from '../lib/v2/codegen/typed-pipeline.mjs';
import {
  controllerSuccessLines,
  typedDispatchPayloadExpr,
  typedEffectsDispatchLine,
  typedRequestConstructionLines,
} from '../lib/v2/targets/scala-play/typed-pilot-http.mjs';
import { emitExecutableScalaStrictApplicationSpec } from '../lib/v2/test-emitter/scala-strict-scalatest.mjs';
import { emitExecutableScalaApplicationSpec } from '../lib/v2/test-emitter/scala-scalatest.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { renderDomainEntityFiles } from '../lib/v2/targets/scala-play/families/domain-entity.mjs';
import { renderInvariantRuleFiles } from '../lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs';
import {
  assertConfBuildConsistent,
  renderServiceConfigurationScala,
} from '../lib/v2/targets/scala-play/conf-build-reconcile.mjs';
import { orderStoriesCausally } from '../lib/v2/feature-map/_internal/causal-order.mjs';

const str = { kind: 'string' };
const dec = { kind: 'decimal', scale: 2 };
const int = { kind: 'int' };
const bool = { kind: 'bool' };
const optInt = { kind: 'optional', element: int };
const optStr = { kind: 'optional', element: str };

// ---------- typed-pipeline ----------
function pilotCanon({ story = {}, aggregates, stories } = {}) {
  return {
    structures: {
      aggregates: aggregates ?? [{
        name: 'Order',
        commands: [{ name: 'PlaceOrder', parameters: [{ name: 'customerId', resolvedType: str }] }],
      }],
      stories: stories ?? [{
        name: 'PlaceOrderStory',
        parameters: [{ name: 'customerId', resolvedType: str }],
        dispatches: ['Order.PlaceOrder'],
        typedPipeline: true,
        ...story,
      }],
    },
  };
}

describe('typed-pipeline survivor killers', () => {
  test('scalar param classification: missing type, optional-of-record, record-with-scalar-element all fail', () => {
    for (const rt of [undefined, { kind: 'optional', element: { kind: 'record' } },
      { kind: 'record', element: str }, { kind: 'sequence', element: str }]) {
      const canon = pilotCanon({ story: { parameters: [{ name: 'x', resolvedType: rt }] } });
      assert.throws(() => resolveTypedPipeline(canon, 'PlaceOrderStory'),
        /has non-scalar story parameters/u, `rt=${JSON.stringify(rt)} must be non-scalar`);
    }
    const ok = pilotCanon({ story: { parameters: [{ name: 'x', resolvedType: optInt }] } });
    assert.equal(resolveTypedPipeline(ok, 'PlaceOrderStory').dispatchTarget, 'Order.PlaceOrder');
  });

  test('undefined parameters / dispatches fail with the declared reason, not a TypeError', () => {
    assert.throws(
      () => resolveTypedPipeline(pilotCanon({ story: { parameters: undefined } }), 'PlaceOrderStory'),
      /declares typedPipeline but has no typed story parameters/u);
    assert.throws(
      () => resolveTypedPipeline(pilotCanon({ story: { dispatches: undefined } }), 'PlaceOrderStory'),
      /must dispatch exactly one command, declares 0/u);
  });

  test('undefined pins is pin-free and resolves (no pins declared)', () => {
    const resolved = resolveTypedPipeline(pilotCanon(), 'PlaceOrderStory');
    assert.equal(resolved.aggregate.name, 'Order');
    assert.equal(resolved.command.name, 'PlaceOrder');
    assert.deepEqual(resolved.parameters, [{ name: 'customerId', resolvedType: str }]);
  });

  test('dispatch target with leading dot resolves command after the dot', () => {
    const canon = pilotCanon({
      story: { dispatches: ['.PlaceOrder'] },
      aggregates: [{ name: '', commands: [{ name: 'PlaceOrder', parameters: [] }] }],
    });
    assert.equal(resolveTypedPipeline(canon, 'PlaceOrderStory').command.name, 'PlaceOrder');
  });

  test('missing aggregates / stories collections fail closed or return null', () => {
    const noAggs = pilotCanon({ aggregates: undefined });
    delete noAggs.structures.aggregates;
    assert.throws(() => resolveTypedPipeline(noAggs, 'PlaceOrderStory'),
      /dispatch target "Order\.PlaceOrder" does not resolve/u);
    assert.equal(resolveTypedPipeline({}, 'PlaceOrderStory'), null);
    assert.equal(resolveTypedPipeline({ structures: {} }, 'PlaceOrderStory'), null);
    assert.equal(resolveTypedPipeline(null, 'PlaceOrderStory'), null);
  });

  test('command without parameters array resolves; non-scalar command param fails', () => {
    const noParams = pilotCanon({
      aggregates: [{ name: 'Order', commands: [{ name: 'PlaceOrder' }] }],
    });
    assert.equal(resolveTypedPipeline(noParams, 'PlaceOrderStory').command.name, 'PlaceOrder');
    const badParams = pilotCanon({
      aggregates: [{
        name: 'Order',
        commands: [{ name: 'PlaceOrder', parameters: [{ name: 'x', resolvedType: { kind: 'record' } }] }],
      }],
    });
    assert.throws(() => resolveTypedPipeline(badParams, 'PlaceOrderStory'),
      /dispatch command "Order\.PlaceOrder" has non-scalar parameters/u);
  });

  test('sealedEnumEntityField: missing default falls back to first enum wire exactly', () => {
    const field = sealedEnumEntityField({
      name: 'status',
      resolvedType: { kind: 'string', sealedEnum: true, enumValues: ['unset', 'in-progress'] },
    }, 'Order', 'demo/core');
    assert.deepEqual(field, {
      name: 'status',
      type: {
        form: 'sealed-enum', name: 'Status',
        values: [{ name: 'Unset', wire: 'unset' }, { name: 'InProgress', wire: 'in-progress' }],
      },
      default: { kind: 'sealed-enum', value: 'unset' },
      source: { document: 'demo/core', pointer: '/aggregates/Order/stateFields/status' },
    });
    const withDefault = sealedEnumEntityField({
      name: 'status', defaultValue: 'in-progress',
      resolvedType: { kind: 'string', sealedEnum: true, enumValues: ['unset', 'in-progress'] },
    }, 'Order', 'demo/core');
    assert.equal(withDefault.default.value, 'in-progress');
    assert.equal(sealedEnumEntityField(
      { name: 'note', resolvedType: str }, 'Order', 'demo/core'), null);
  });
});

// ---------- typed-pilot-http ----------
describe('typed-pilot-http survivor killers', () => {
  const pilot = {
    parameters: [
      { name: 'quantity', resolvedType: int },
      { name: 'note', resolvedType: optStr },
      { name: 'flag', resolvedType: bool },
      { name: 'amount', resolvedType: dec },
      { name: 'mystery', resolvedType: { kind: 'record' } },
      { name: 'bare' },
    ],
    command: { name: 'PlaceOrder', parameters: [{ name: 'quantity' }, { name: 'note' }] },
    dispatchTarget: 'Order.PlaceOrder',
  };

  test('request construction lines are exact per kind, commas only between fields', () => {
    assert.deepEqual(typedRequestConstructionLines(pilot, 'PlaceOrderStory'), [
      '    // H-10 typedPipeline pilot: Map -> typed request conversion happens only',
      '    // at this HTTP boundary and fails closed (400) on missing/wrong-typed fields.',
      '    val appReqOrError: Either[HttpResponse, PlaceOrderStoryRequest] = try {',
      '      Right(PlaceOrderStoryRequest(',
      '        quantity = typedLong("quantity"),',
      '        note = typedOptional("note", v => typedStringValue("note", v)),',
      '        flag = typedBool("flag"),',
      '        amount = typedDecimal("amount"),',
      '        mystery = typedString("mystery"),',
      '        bare = typedString("bare")',
      '      ))',
      '    } catch {',
      '      case ex: IllegalArgumentException => Left(HttpResponse.error(400, "INVALID_TYPED_REQUEST", ex.getMessage))',
      '    }',
      '    val appReq = appReqOrError match { case Right(req) => req; case Left(resp) => return resp }',
    ]);
  });

  test('dispatch payload expr: undefined command parameters render empty Map', () => {
    assert.equal(typedDispatchPayloadExpr(pilot),
      'Map[String, Any]("quantity" -> command.quantity, "note" -> command.note)');
    assert.equal(typedDispatchPayloadExpr({ command: { name: 'PlaceOrder' } }),
      'Map[String, Any]()');
  });

  test('effects dispatch line differs exactly by sink', () => {
    const payload = 'Map[String, Any]("quantity" -> command.quantity, "note" -> command.note)';
    assert.equal(typedEffectsDispatchLine(pilot, 'demo.core', 'dispatcher'),
      `    override def dispatch(command: demo.core.application.services.PlaceOrderCommand): Unit = { val payload = ${payload}; store.recordDispatch("Order.PlaceOrder", payload); recorded += OutboundEffectRecord("dispatch", "Order.PlaceOrder", payload); dispatcher.dispatch("Order.PlaceOrder", payload) }`);
    assert.equal(typedEffectsDispatchLine(pilot, 'demo.core', 'record-only'),
      `    override def dispatch(command: demo.core.application.services.PlaceOrderCommand): Unit = { val payload = ${payload}; store.recordDispatch("Order.PlaceOrder", payload); recorded += OutboundEffectRecord("dispatch", "Order.PlaceOrder", payload) }`);
    assert.equal(typedEffectsDispatchLine(pilot, 'demo.core', 'pg-outbox'),
      `    override def dispatch(command: demo.core.application.services.PlaceOrderCommand): Unit = demo.core.infrastructure.persistence.PgSession.current.dispatch("Order.PlaceOrder", ${payload})`);
  });

  test('controller success lines: pilot receipt shape vs legacy row-scope shape', () => {
    assert.deepEqual(controllerSuccessLines(pilot), [
      '        HttpResponse(200, scala.collection.immutable.ListMap("ok" -> true, "receipt" -> OkReceipt(id = res.ruleId, ruleId = res.ruleId), "responseType" -> res.responseType, "viewName" -> res.viewName))',
    ]);
    const legacy = controllerSuccessLines(null);
    assert.equal(legacy[0], '        val rowScopeDenied = rowScope.exists { case (matchField, principalKey) =>');
    assert.equal(legacy.at(-1),
      '        else HttpResponse(200, scala.collection.immutable.ListMap("ok" -> true, "receipt" -> OkReceipt(id = res.ruleId, ruleId = res.ruleId), "response" -> res.response, "view" -> res.view))');
    assert.ok(!legacy.join('\n').includes('"responseType"'));
  });
});

// ---------- scala-strict-scalatest (typed application case) ----------
const typedParams = [
  { name: 'customerId', type: 'String', resolvedType: str },
  { name: 'quantity', type: 'Int', resolvedType: int },
  { name: 'amount', type: 'Decimal', resolvedType: dec },
  { name: 'flag', type: 'Bool', resolvedType: bool },
  { name: 'note', type: 'Option[String]', resolvedType: optStr },
  { name: 'limit', type: 'Option[Int]', resolvedType: optInt },
  { name: 'principalId', type: 'String', resolvedType: str },
  { name: 'actorId', type: 'String', resolvedType: str },
];

function typedCanon({
  scalars = {}, actions = [], externs, witnessExterns = {},
  cmdParams = typedParams, aggregates, authz, outcome = 'accept',
} = {}) {
  return {
    system: 'demo', context: 'core', canonicalSha256: 'sha',
    structures: {
      aggregates: aggregates ?? [{
        name: 'Order', aliases: ['state', 'order'], idField: 'id',
        stateFields: [{ name: 'id', type: 'String', defaultValue: '', resolvedType: str }],
        commands: [{ name: 'PlaceOrder', parameters: cmdParams === null ? undefined : cmdParams, produces: ['OrderPlaced'] }],
        events: [{ name: 'OrderPlaced', fields: cmdParams ?? [] }],
      }],
      stories: [{
        name: 'PlaceOrderStory', parameters: typedParams,
        dispatches: ['Order.PlaceOrder'], pins: [], typedPipeline: true,
      }],
      ports: [{
        name: 'OrderApi',
        operations: [{ name: 'place', parameters: [], ...(authz ? { authz } : {}) }],
      }],
      valueObjects: [], exactTypes: [], readModels: [],
    },
    behaviors: [{
      target: 'PlaceOrderStory', layer: 'application', sourceFile: 'truth/x.ears',
      theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
      verification: { canonicalSha256: 'sha' }, externs, axioms: [],
      testIr: {
        sha256: 'tir',
        scenarios: [{
          kind: 'rule', command: 'OrderApi.place',
          examples: [{ ruleId: 'P1', outcome, actions, witness: { scalars, externs: witnessExterns } }],
        }],
      },
    }],
    eventFolds: [],
  };
}
const typedSpec = opts => {
  const canon = typedCanon(opts);
  return emitExecutableScalaStrictApplicationSpec(canon, canon.behaviors[0], { packageName: 'demo.core' }).content;
};
const reqLine = spec => spec.split('\n').find(l => l.includes('val req ='));
const cmdAssertLine = spec => spec.split('\n').find(l => l.includes('dispatches.toSeq'));

describe('scala-strict typed oracle survivor killers', () => {
  test('witness values render exact typed literals for every scalar kind', () => {
    const spec = typedSpec({
      scalars: { customerId: 'cust-1', quantity: 2, amount: '10.00', flag: true, note: 'hi', limit: 5 },
      actions: [
        { kind: 'respond', modality: 'SHALL_NOT', response: 'WrongResp' },
        { kind: 'expose', modality: 'SHALL_NOT', view: 'WrongView' },
        { kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' },
        { kind: 'respond', modality: 'SHALL', response: 'PlacedResp' },
        { kind: 'expose', modality: 'SHALL', view: 'OrderView' },
      ],
      externs: [{ name: 'checkRisk' }, { name: 'otherCheck' }],
      witnessExterns: { checkRisk: false },
    });
    assert.equal(reqLine(spec),
      '    val req = PlaceOrderStoryRequest(customerId = "cust-1", quantity = 2L, amount = BigDecimal("10.00"), flag = true, note = Some("hi"), limit = Some(5L), principalId = "sample_principalId", actorId = "sample_actorId")');
    // required-field values (not payload) for declared command fields;
    // optional fields fall back to the payload value.
    assert.equal(cmdAssertLine(spec),
      '        assert(dispatches.toSeq == Seq(PlaceOrderCommand(customerId = "sample_customerId", quantity = 1L, amount = BigDecimal("10.00"), flag = true, note = Some("hi"), limit = Some(5L), principalId = "sample_principalId", actorId = "sample_actorId")), "expected whole dispatch command Order.PlaceOrder by value")');
    assert.ok(spec.includes('        assert(res.responseType.contains("PlacedResp"))'));
    assert.ok(spec.includes('        assert(res.viewName.contains("OrderView"))'));
    assert.ok(!spec.includes('WrongResp') && !spec.includes('WrongView'));
    // extern stubs: witnessed false stays false, unwitnessed defaults true.
    assert.ok(spec.includes('      override def checkRisk(): Boolean = false'));
    assert.ok(spec.includes('      override def otherCheck(): Boolean = true'));
  });

  test('missing witness values render exact zero/None literals; externs undefined renders no stubs', () => {
    const spec = typedSpec({ scalars: {}, actions: [], externs: undefined });
    assert.equal(reqLine(spec),
      '    val req = PlaceOrderStoryRequest(customerId = "", quantity = 0L, amount = BigDecimal("0.00"), flag = false, note = None, limit = None, principalId = "", actorId = "")');
    assert.equal(cmdAssertLine(spec),
      '        assert(dispatches.toSeq == Seq(PlaceOrderCommand(customerId = "", quantity = 0L, amount = BigDecimal("0.00"), flag = false, note = None, limit = None, principalId = "", actorId = "")), "expected whole dispatch command Order.PlaceOrder by value")');
    assert.ok(spec.includes('    val externs = new PlaceOrderStoryExternPorts {\n    }'));
  });

  test('explicit null witness values render None/zero literals in the command assertion', () => {
    const spec = typedSpec({
      scalars: {
        customerId: null, quantity: null, amount: null, flag: null,
        note: null, limit: null, principalId: null, actorId: null,
      },
      actions: [],
    });
    assert.ok(cmdAssertLine(spec).includes('note = None, limit = None'),
      cmdAssertLine(spec));
    assert.ok(!cmdAssertLine(spec).includes('Some('), cmdAssertLine(spec));
  });

  test('principalId/actorId fall back to principal id; other params do not', () => {
    const spec = typedSpec({
      scalars: {}, actions: [], authz: { allowedRoles: ['member'] },
    });
    assert.equal(reqLine(spec),
      '    val req = PlaceOrderStoryRequest(customerId = "", quantity = 0L, amount = BigDecimal("0.00"), flag = false, note = None, limit = None, principalId = "principal-1", actorId = "principal-1")');
  });

  test('stateSnapshot value is used when payload lacks the param; payload wins when present', () => {
    const authz = { allowedRoles: ['member'], resource: { ownerField: 'customerId' } };
    const fromState = typedSpec({ scalars: {}, actions: [], authz });
    assert.ok(reqLine(fromState).startsWith(
      '    val req = PlaceOrderStoryRequest(customerId = "principal-1",'), reqLine(fromState));
    const fromPayload = typedSpec({ scalars: { customerId: 'cust-9' }, actions: [], authz });
    assert.ok(reqLine(fromPayload).startsWith(
      '    val req = PlaceOrderStoryRequest(customerId = "cust-9",'), reqLine(fromPayload));
  });

  test('reject action selection: SHALL reject wins over SHALL_NOT and dispatch actions', () => {
    const spec = typedSpec({
      scalars: { customerId: 'cust-1' },
      outcome: 'reject',
      actions: [
        { kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' },
        { kind: 'reject', modality: 'SHALL_NOT', code: 'WRONG_CODE' },
        { kind: 'reject', modality: 'SHALL', code: 'ORDER_DENIED' },
      ],
    });
    assert.ok(spec.includes('      case Left(err) => assert(err.code == "ORDER_DENIED")'));
    assert.ok(spec.includes('    assert(dispatches.isEmpty, "rejected request must not dispatch commands")'));
    assert.ok(!spec.includes('WRONG_CODE'));
  });

  test('SHALL_NOT reject alone is not a rejection case', () => {
    const spec = typedSpec({
      scalars: {}, actions: [{ kind: 'reject', modality: 'SHALL_NOT', code: 'WRONG_CODE' }],
    });
    assert.ok(!spec.includes('expected application rejection'), spec);
    assert.ok(cmdAssertLine(spec), spec);
  });

  test('command without parameters asserts empty typed command', () => {
    const spec = typedSpec({ scalars: {}, actions: [], cmdParams: null });
    assert.equal(cmdAssertLine(spec),
      '        assert(dispatches.toSeq == Seq(PlaceOrderCommand()), "expected whole dispatch command Order.PlaceOrder by value")');
  });

  test('expected-dispatch lookup matches the pilot target, not an earlier other dispatch', () => {
    const aggregates = [
      {
        name: 'Other', aliases: ['state'], idField: 'id',
        stateFields: [{ name: 'id', type: 'String', defaultValue: '', resolvedType: str }],
        commands: [{ name: 'Thing', parameters: [{ name: 'quantity', resolvedType: int }], produces: [] }],
        events: [],
      },
      {
        name: 'Order', aliases: ['state', 'order'], idField: 'id',
        stateFields: [{ name: 'id', type: 'String', defaultValue: '', resolvedType: str }],
        commands: [{ name: 'PlaceOrder', parameters: typedParams, produces: ['OrderPlaced'] }],
        events: [{ name: 'OrderPlaced', fields: typedParams }],
      },
    ];
    const spec = typedSpec({
      scalars: { customerId: 'cust-1', quantity: 2 },
      aggregates,
      actions: [
        { kind: 'dispatch', modality: 'SHALL', target: 'Other.Thing' },
        { kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' },
      ],
    });
    assert.ok(cmdAssertLine(spec).includes('customerId = "sample_customerId"'), cmdAssertLine(spec));
  });
});

// ---------- scala-strict / scala-scalatest legacy application case ----------
function legacyCanon(actions) {
  return {
    system: 'demo', context: 'core', canonicalSha256: 'sha',
    structures: {
      aggregates: [{
        name: 'Order', aliases: ['state'], idField: 'id',
        stateFields: [{ name: 'id', type: 'String', defaultValue: '', resolvedType: str }],
        commands: [{
          name: 'PlaceOrder',
          parameters: [{ name: 'customerId', type: 'String', resolvedType: str }],
          produces: [],
        }],
        events: [],
      }],
      stories: [{ name: 'LegacyStory', parameters: [], dispatches: [], pins: [] }],
      ports: [{ name: 'OrderApi', operations: [{ name: 'place', parameters: [] }] }],
      valueObjects: [], exactTypes: [], readModels: [],
    },
    behaviors: [{
      target: 'LegacyStory', layer: 'application', sourceFile: 'truth/x.ears',
      theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
      verification: { canonicalSha256: 'sha' }, externs: [], axioms: [],
      testIr: {
        sha256: 'tir',
        scenarios: [{
          kind: 'rule', command: 'OrderApi.place',
          examples: [{
            ruleId: 'L1', outcome: 'accept', actions,
            witness: { scalars: { customerId: 'cust-1' }, externs: {} },
          }],
        }],
      },
    }],
    eventFolds: [],
  };
}
const legacySpec = actions => {
  const canon = legacyCanon(actions);
  return emitExecutableScalaStrictApplicationSpec(canon, canon.behaviors[0], { packageName: 'demo.core' }).content;
};
const NOOP = 'assert(dispatches.isEmpty, "succeed-empty / keep no-op must not dispatch commands")';

describe('scala-strict legacy outcome survivor killers', () => {
  test('succeed-empty and keep-noop assert no dispatch/pin; keep with dispatch or pin does not', () => {
    assert.ok(legacySpec([{ kind: 'succeed-empty', modality: 'SHALL' }]).includes(NOOP));
    assert.ok(legacySpec([{ kind: 'keep', modality: 'SHALL' }]).includes(NOOP));
    const keepDispatch = legacySpec([
      { kind: 'keep', modality: 'SHALL' },
      { kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' },
    ]);
    assert.ok(!keepDispatch.includes(NOOP), keepDispatch);
    assert.ok(keepDispatch.includes(
      'assert(dispatched_0 == ("Order.PlaceOrder", Map[String, Any]("customerId" -> "sample_customerId"))'));
    const keepPin = legacySpec([
      { kind: 'keep', modality: 'SHALL' },
      { kind: 'pin', modality: 'SHALL', artifact: 'receipt' },
    ]);
    assert.ok(!keepPin.includes(NOOP), keepPin);
    assert.ok(keepPin.includes('assert(pins.exists(_._1 == "receipt")'));
    assert.ok(!legacySpec([{ kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' }]).includes(NOOP));
    assert.ok(!legacySpec([{ kind: 'succeed-empty', modality: 'SHALL_NOT' }]).includes(NOOP));
  });

  test('dispatch with no required fields asserts existence only, no whole-map equality', () => {
    for (const emit of [emitExecutableScalaStrictApplicationSpec, emitExecutableScalaApplicationSpec]) {
      const canon = legacyCanon([{ kind: 'dispatch', modality: 'SHALL', target: 'Ghost.Boo' }]);
      const spec = emit(canon, canon.behaviors[0], { packageName: 'demo.core' }).content;
      assert.ok(spec.includes(
        'val dispatched_0 = dispatches.find(_._1 == "Ghost.Boo").getOrElse(fail("expected dispatch Ghost.Boo"))'), spec);
      assert.ok(!spec.includes('assert(dispatched_0 =='), spec);
    }
  });
});

// ---------- structure-loader ----------
function loadDoc(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-killers-'));
  try {
    fs.writeFileSync(path.join(dir, 'structures.json'), JSON.stringify(doc));
    return loadV2Structures(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const baseDoc = extra => ({
  system: 'demo', context: 'core',
  aggregates: [{
    name: 'Order', idField: 'id',
    stateFields: [
      { name: 'id', type: 'String', default: '' },
      { name: 'status', type: 'String', default: 'unset', enum: ['unset', 'set'], sealedEnum: true },
    ],
    commands: [], events: [],
  }],
  stories: [{ name: 'PlaceOrderStory', parameters: [], dispatches: [], pins: [] }],
  valueObjects: [
    { name: 'AmountLimits', invariant: 'min <= max', fields: [{ name: 'min', type: 'Decimal' }] },
    { name: 'BareRecord', fields: [{ name: 'note', type: 'String' }] },
  ],
  ...extra,
});

describe('structure-loader survivor killers', () => {
  test('sealedEnum field carries sealedEnum + enumValues on resolvedType exactly', () => {
    const loaded = loadDoc(baseDoc());
    const status = loaded.structures.aggregates[0].stateFields.find(f => f.name === 'status');
    assert.equal(status.resolvedType.sealedEnum, true);
    assert.deepEqual(status.resolvedType.enumValues, ['unset', 'set']);
    assert.deepEqual(loaded.diagnostics, []);
  });

  test('sealedEnum without enum values is a diagnostic, not silently sealed', () => {
    const doc = baseDoc();
    delete doc.aggregates[0].stateFields[1].enum;
    const loaded = loadDoc(doc);
    assert.deepEqual(loaded.diagnostics.map(d => d.code), ['V2_SEALED_ENUM_WITHOUT_VALUES']);
    const status = loaded.structures.aggregates[0].stateFields.find(f => f.name === 'status');
    assert.notEqual(status.resolvedType.sealedEnum, true);
  });

  test('value-object invariant is preserved only when declared', () => {
    const loaded = loadDoc(baseDoc());
    const byName = Object.fromEntries(loaded.structures.valueObjects.map(v => [v.name, v]));
    assert.equal(byName.AmountLimits.invariant, 'min <= max');
    assert.ok(!Object.hasOwn(byName.BareRecord, 'invariant'));
  });

  test('tagCount must be a positive integer; valid tagCount is preserved, absent stays absent', () => {
    for (const bad of [0, -1, 2.5, '3']) {
      const doc = baseDoc();
      doc.aggregates[0].tagCount = bad;
      const loaded = loadDoc(doc);
      assert.deepEqual(loaded.diagnostics.map(d => d.code), ['V2_INVALID_TAG_COUNT'],
        `tagCount=${JSON.stringify(bad)}`);
    }
    const good = baseDoc();
    good.aggregates[0].tagCount = 3;
    const loadedGood = loadDoc(good);
    assert.deepEqual(loadedGood.diagnostics, []);
    assert.equal(loadedGood.structures.aggregates[0].tagCount, 3);
    assert.ok(!Object.hasOwn(loadDoc(baseDoc()).structures.aggregates[0], 'tagCount'));
  });

  test('typedId / typedPipeline opt-ins preserved only when exactly true', () => {
    const on = baseDoc();
    on.aggregates[0].typedId = true;
    on.stories[0].typedPipeline = true;
    const loadedOn = loadDoc(on);
    assert.equal(loadedOn.structures.aggregates[0].typedId, true);
    assert.equal(loadedOn.structures.stories[0].typedPipeline, true);

    const off = baseDoc();
    off.aggregates[0].typedId = false;
    off.stories[0].typedPipeline = false;
    const loadedOff = loadDoc(off);
    assert.ok(!Object.hasOwn(loadedOff.structures.aggregates[0], 'typedId'));
    assert.ok(!Object.hasOwn(loadedOff.structures.stories[0], 'typedPipeline'));

    const absent = loadDoc(baseDoc());
    assert.ok(!Object.hasOwn(absent.structures.aggregates[0], 'typedId'));
    assert.ok(!Object.hasOwn(absent.structures.stories[0], 'typedPipeline'));
  });
});

// ---------- domain-entity family ----------
function entityInput(aggExtra = {}, fields) {
  return {
    schemaVersion: 'truthsrc.domain-entity-input/v1',
    packages: [{ context: 'core', package: 'demo.core' }],
    aggregates: [{
      context: 'core', name: 'Order',
      source: { document: 'demo/core', pointer: '/aggregates/Order' },
      fields: fields ?? [
        {
          name: 'id', type: { form: 'primitive', name: 'string' },
          default: { kind: 'string', value: '' },
          source: { document: 'demo/core', pointer: '/aggregates/Order/stateFields/id' },
        },
        {
          name: 'status',
          type: {
            form: 'sealed-enum', name: 'Status',
            values: [{ name: 'Unset', wire: 'unset' }, { name: 'Set', wire: 'set' }],
          },
          default: { kind: 'sealed-enum', value: 'set' },
          source: { document: 'demo/core', pointer: '/aggregates/Order/stateFields/status' },
        },
        {
          name: 'quantity', type: { form: 'primitive', name: 'integer' },
          default: { kind: 'integer', value: '5' },
          source: { document: 'demo/core', pointer: '/aggregates/Order/stateFields/quantity' },
        },
      ],
      events: [],
      ...aggExtra,
    }],
  };
}
const entityContent = input => renderDomainEntityFiles(input)[0].content;

describe('domain-entity survivor killers', () => {
  test('sealed-enum default resolves to the matching case; integer default renders Long literal', () => {
    const content = entityContent(entityInput());
    assert.ok(content.includes('status = Status.Set'), content);
    assert.ok(content.includes('quantity = 5L'), content);
    assert.ok(!content.includes('quantity = "5"'), content);
  });

  test('sealed-enum values must be a nonempty array (empty and non-array both rejected)', () => {
    for (const values of [[], 'unset', undefined]) {
      const input = entityInput();
      input.aggregates[0].fields[1].type.values = values;
      assert.throws(() => renderDomainEntityFiles(input),
        /sealed-enum values must be a nonempty array/u, `values=${JSON.stringify(values)}`);
    }
  });

  test('sealed-enum literal must carry a nonempty wire string', () => {
    for (const value of ['', 7, null]) {
      const input = entityInput();
      input.aggregates[0].fields[1].default = { kind: 'sealed-enum', value };
      assert.throws(() => renderDomainEntityFiles(input),
        /sealed-enum literal must carry a wire string value/u, `value=${JSON.stringify(value)}`);
    }
  });

  test('entityIdFields must declare at least two fields (single and non-array rejected)', () => {
    for (const entityIdFields of [['id'], 'tenantId', []]) {
      assert.throws(() => renderDomainEntityFiles(entityInput({ entityIdFields })),
        /entityIdFields must declare at least two fields/u,
        `entityIdFields=${JSON.stringify(entityIdFields)}`);
    }
    assert.ok(entityContent(entityInput({ entityIdFields: ['tenantId', 'id'] }))
      .includes('final case class OrderEntityId(tenantId: String, id: String)'));
  });

  test('typed empty(id) overload only when typedId and String id field', () => {
    assert.ok(entityContent(entityInput({ typedId: true }))
      .includes('def empty(id: OrderId): State = empty.copy(id = id.value)'));
    assert.ok(!entityContent(entityInput({ typedId: false })).includes('def empty(id: OrderId)'));
    const longId = entityInput({ typedId: true }, [
      {
        name: 'id', type: { form: 'primitive', name: 'integer' },
        default: { kind: 'integer', value: '0' },
        source: { document: 'demo/core', pointer: '/aggregates/Order/stateFields/id' },
      },
    ]);
    assert.ok(!entityContent(longId).includes('def empty(id: OrderId)'));
  });
});

// ---------- aggregate-invariant-rules family ----------
function rulesInput(commandExtra = {}) {
  return {
    schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
    packages: [{ context: 'core', package: 'example.core' }],
    aggregates: [{
      context: 'core', aggregate: 'SalaryPlan', package: 'example.core', name: 'SalaryPlan',
      source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan' },
      commands: [{
        command: 'DeletePlan',
        source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan/commands/DeletePlan' },
        parameters: [{ name: 'today', valueType: { form: 'primitive', name: 'integer' } }],
        guards: [
          {
            source: { document: 'demo/core', pointer: '/behaviors/DeletePlan/REJECT' },
            text: '!(state.status == "unset")',
            outcome: { kind: 'reject', code: 'DELETE_NO_PLAN', message: 'no salary plan to delete' },
          },
          {
            source: { document: 'demo/core', pointer: '/behaviors/DeletePlan/ALREADY' },
            text: '!(state.deleted)',
            outcome: { kind: 'succeed-empty' },
          },
        ],
        events: [{
          name: 'PlanDeleted',
          slots: [{ producer: { op: 'ref', scope: 'parameter', name: 'today' } }],
        }],
        ...commandExtra,
      }],
    }],
  };
}
const rulesContent = input => renderInvariantRuleFiles(input)
  .find(f => f.path.endsWith('SalaryPlanRules.scala')).content;

describe('aggregate-invariant-rules survivor killers', () => {
  test('reject guard renders Left with code/message; succeed-empty renders AlreadyApplied default code', () => {
    const content = rulesContent(rulesInput());
    assert.ok(content.includes(
      'if ((state.status == "unset")) Left(iMadzError("DELETE_NO_PLAN", "no salary plan to delete"))'), content);
    assert.ok(content.includes('// succeed-empty: Decision.AlreadyApplied (idempotent)'), content);
    assert.ok(content.includes(
      'else if ((state.deleted)) Right(Decision.AlreadyApplied("already-applied"))'), content);
    // exactly one succeed-empty comment, attached to the succeed-empty guard
    assert.equal(content.split('succeed-empty: Decision.AlreadyApplied').length - 1, 1);
    assert.ok(content.includes(
      '// succeed-empty: Decision.AlreadyApplied (idempotent), not an uncovered default\n'
      + '      else if ((state.deleted)) Right(Decision.AlreadyApplied("already-applied"))'), content);
  });

  test('succeed-empty code falls back to message when code is absent', () => {
    const input = rulesInput();
    input.aggregates[0].commands[0].guards[1].outcome = { kind: 'succeed-empty', message: 'already gone' };
    assert.ok(rulesContent(input).includes('Right(Decision.AlreadyApplied("already gone"))'));
  });

  test('emitGuard must be an object (string and null rejected with that reason)', () => {
    for (const emitGuard of ['state.deleted', null, 7]) {
      assert.throws(() => renderInvariantRuleFiles(rulesInput({ emitGuard })),
        /emitGuard must be an object/u, `emitGuard=${JSON.stringify(emitGuard)}`);
    }
  });

  test('emit branch is if with no guards, else-if with guards; uncovered else fails closed', () => {
    const emitGuard = {
      source: { document: 'demo/core', pointer: '/behaviors/DeletePlan/OK' },
      text: 'state.status == "set"',
    };
    const noGuards = rulesContent(rulesInput({ guards: [], emitGuard }));
    assert.ok(noGuards.includes('      if (state.status == "set") ('), noGuards);
    assert.ok(!noGuards.includes('else if (state.status == "set")'), noGuards);
    const withGuards = rulesContent(rulesInput({ emitGuard }));
    assert.ok(withGuards.includes('      else if (state.status == "set") ('), withGuards);
    assert.ok(withGuards.includes('else Left(iMadzError("UNCOVERED_STATE"'), withGuards);
  });

  test('without emitGuard, emit expression is else-prefixed only when guards exist', () => {
    const noGuards = rulesContent(rulesInput({ guards: [] }));
    assert.ok(noGuards.includes('      (SalaryPlanAxioms.checkAfter('), noGuards);
    assert.ok(!noGuards.includes('else (SalaryPlanAxioms.checkAfter('), noGuards);
    const withGuards = rulesContent(rulesInput());
    assert.ok(withGuards.includes('      else (SalaryPlanAxioms.checkAfter('), withGuards);
  });
});

// ---------- conf-build-reconcile + causal-order ----------
describe('conf-build-reconcile / causal-order survivor killers', () => {
  test('null/undefined files map is consistent (no conf, no dev.conf)', () => {
    assert.doesNotThrow(() => assertConfBuildConsistent(null));
    assert.doesNotThrow(() => assertConfBuildConsistent(undefined));
    assert.doesNotThrow(() => assertConfBuildConsistent({}));
    assert.throws(() => assertConfBuildConsistent({ 'conf/dev.conf': 'x' }),
      /conf\/dev\.conf ships in the production conf path/u);
    assert.throws(() => assertConfBuildConsistent({
      'conf/application.conf': 'play.modules.enabled += "scalikejdbc.PlayModule"',
      'build.sbt': '',
    }), /scalikejdbc\.PlayModule but build\.sbt has no scalikejdbc-play-initializer/u);
  });

  test('service configuration system name defaults to app only when empty', () => {
    const empty = renderServiceConfigurationScala({
      packageName: 'demo.core', serviceName: 'Demo', system: '', context: 'core', dialect: { envPrefix: 'POSTGRES' },
    });
    assert.ok(empty.includes('  val system: String = "app"'), empty);
    const named = renderServiceConfigurationScala({
      packageName: 'demo.core', serviceName: 'Demo', system: 'demo-system', context: 'core', dialect: { envPrefix: 'POSTGRES' },
    });
    assert.ok(named.includes('  val system: String = "demo-system"'), named);
  });

  test('single slice returns a copy without consulting stage names', () => {
    const only = { name: 'Only' };
    const ordered = orderStoriesCausally([only], undefined, []);
    assert.deepEqual(ordered, [only]);
    assert.notEqual(ordered, undefined);
    assert.deepEqual(orderStoriesCausally([], undefined, []), []);
  });
});
