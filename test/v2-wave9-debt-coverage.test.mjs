import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { typescriptCodegenPlugin } from '../lib/v2/codegen/typescript.mjs';
import { scalaCodegenPlugin } from '../lib/v2/codegen/scala.mjs';
import { emitExecutableScalaReadsideProjectionTckSpecs, literalScalaExpr } from '../lib/v2/test-emitter/readside-projection-tck.mjs';
import { emitExecutableScalaApplicationSpec, emitExecutableScalaDomainSpec } from '../lib/v2/test-emitter/scala-scalatest.mjs';
import {
  coerceTypedValue,
  evaluateDomainPostAssertions,
  materializeApplicationWitness,
  materializeDomainWitness,
} from '../lib/v2/test-emitter/witness-materialize.mjs';

test('ReadSide projection TCK covers sampleScalaRecordExpr and literalScalaExpr across exact, VO, and unknown records', () => {
  const canonicalV2 = {
    system: 'wave9',
    context: 'billing',
    canonicalSha256: 'sha-wave9-readside',
    structures: {
      exactTypes: [
        { name: 'Money', form: 'unit-decimal', scale: 2, units: ['USD', 'CNY'], amountField: 'amount', unitField: 'currency' },
        { name: 'Ratio', form: 'decimal', scale: 4, amountField: 'value' },
      ],
      valueObjects: [
        {
          name: 'TagInfo',
          fields: [
            { name: 'code', resolvedType: { kind: 'string', enumValues: ['ALPHA', 'BETA'] } },
            { name: 'weight', resolvedType: { kind: 'int' } },
          ],
        },
        { name: 'EmptyMarker', fields: [] },
      ],
      aggregates: [
        {
          name: 'Invoice',
          idField: 'invoiceId',
          stateFields: [
            { name: 'invoiceId', resolvedType: { kind: 'string' } },
            { name: 'status', resolvedType: { kind: 'string' } },
            { name: 'active', resolvedType: { kind: 'bool' } },
            { name: 'seqNum', resolvedType: { kind: 'int' } },
            { name: 'totalDec', resolvedType: { kind: 'decimal', scale: 2 } },
          ],
          events: [
            {
              name: 'InvoicePosted',
              fields: [
                { name: 'invoiceId', resolvedType: { kind: 'string' } },
                { name: 'money', resolvedType: { kind: 'record', typeName: 'Money' } },
                { name: 'ratio', resolvedType: { kind: 'record', typeName: 'Ratio' } },
                { name: 'tag', resolvedType: { kind: 'record', typeName: 'TagInfo' } },
                { name: 'emptyMarker', resolvedType: { kind: 'record', typeName: 'EmptyMarker' } },
                { name: 'opaque', resolvedType: { kind: 'record', typeName: 'OpaqueRec' } },
                { name: 'optFlag', resolvedType: { kind: 'optional', element: { kind: 'bool' } } },
                { name: 'labels', resolvedType: { kind: 'sequence', element: { kind: 'string', enumValues: ['PRIMARY'] } } },
                { name: 'meta', resolvedType: { kind: 'map', value: { kind: 'decimal', scale: 2 } } },
                { name: 'unknownKind', resolvedType: { kind: 'custom-unknown' } },
              ],
            },
          ],
        },
      ],
      readModels: [
        {
          name: 'InvoiceSummaryView',
          sourceAggregate: 'Invoice',
          sourceEvents: ['InvoicePosted'],
          fields: [
            { name: 'invoiceId', source: 'aggregateIdentity', resolvedType: { kind: 'string' } },
            { name: 'status', source: 'stateField:status', resolvedType: { kind: 'string' } },
            { name: 'active', source: 'stateField:active', resolvedType: { kind: 'bool' } },
            { name: 'seqNum', source: 'stateField:seqNum', resolvedType: { kind: 'int' } },
            { name: 'totalDec', source: 'stateField:totalDec', resolvedType: { kind: 'decimal', scale: 2 } },
            { name: 'money', source: 'eventField:InvoicePosted.money', resolvedType: { kind: 'record', typeName: 'Money' } },
            {
              name: 'computedBadge',
              source: 'derived:badge',
              resolvedType: { kind: 'string' },
              examples: [
                {
                  name: 'explicit-badge',
                  event: 'Invoice.InvoicePosted',
                  given: { status: 'OPEN', active: true, seqNum: 2 },
                  eventFields: { money: '99.50|USD', ratio: '0.2500', optFlag: 'true', labels: ['A', 'B'] },
                  expect: 'VIP',
                },
                {
                  event: 'InvoicePosted',
                  given: {},
                  eventFields: { optFlag: 'None', labels: 'not-array', opaque: 'raw' },
                  expect: 'STD',
                },
              ],
            },
          ],
        },
      ],
    },
    eventFolds: [
      {
        aggregate: 'Invoice',
        event: 'InvoicePosted',
        assignments: [
          { target: { segments: ['state', 'status'] }, value: { kind: 'string', value: 'POSTED' } },
          { target: { segments: ['state', 'active'] }, value: { kind: 'boolean', value: true } },
          {
            target: { segments: ['state', 'seqNum'] },
            value: { kind: 'arith', op: '+', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'seqNum' }, right: { kind: 'number', value: '1', scale: 0 } },
          },
          {
            target: { segments: ['state', 'totalDec'] },
            value: { kind: 'arith', op: '+', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'totalDec' }, right: { kind: 'number', value: '1.00', scale: 2 } },
          },
        ],
      },
    ],
  };

  const specs = emitExecutableScalaReadsideProjectionTckSpecs(canonicalV2, { packageName: 'demo.billing' });
  assert.equal(specs.length, 1);
  const code = specs[0].content;
  assert.match(code, /Money\.create\(BigDecimal\("100\.00"\), "USD"\)/u);
  assert.match(code, /Ratio\.create\(BigDecimal\("100\.00"\)\)/u);
  assert.match(code, /TagInfo\("ALPHA", 42L\)/u);
  assert.match(code, /EmptyMarker\("sample_value"\)/u);
  assert.match(code, /opaque = "sample_opaque"/u);
  assert.match(code, /Money\.create\(BigDecimal\("99\.50"\), "USD"\)/u);
  assert.match(code, /Ratio\.create\(BigDecimal\("0\.2500"\)\)/u);

  const nominalIdx = {
    exactByName: new Map(canonicalV2.structures.exactTypes.map(e => [e.name, e])),
    voByName: new Map(canonicalV2.structures.valueObjects.map(v => [v.name, v])),
  };
  assert.equal(literalScalaExpr(null, { kind: 'optional', element: { kind: 'string' } }, nominalIdx), 'None');
  assert.equal(literalScalaExpr(null, { kind: 'int' }, nominalIdx), '42L');
  assert.equal(literalScalaExpr('hello', null, nominalIdx), '"hello"');
  assert.equal(literalScalaExpr('12.50', { kind: 'decimal', scale: 2 }, nominalIdx), 'BigDecimal("12.50")');
  assert.equal(literalScalaExpr('v', { kind: 'unknown' }, nominalIdx), '"v"');
});

test('ScalaTest domain and application spec emitters cover whole-command value assertions and all Scala literal/type branches', () => {
  const canonicalV2 = {
    system: 'wave9',
    context: 'orders',
    canonicalSha256: 'sha-wave9-scala',
    structures: {
      aggregates: [
        {
          name: 'Order',
          aliases: ['state', 'order'],
          stateFields: [
            { name: 'id', resolvedType: { kind: 'string' } },
            { name: 'count', resolvedType: { kind: 'int' } },
            { name: 'flag', resolvedType: { kind: 'bool' } },
            { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
            { name: 'note', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
            { name: 'tags', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
            { name: 'scores', resolvedType: { kind: 'map', value: { kind: 'int' } } },
            {
              name: 'meta',
              resolvedType: {
                kind: 'record',
                typeName: 'OrderMeta',
                fields: { label: { kind: 'string' }, rank: { kind: 'int' } },
              },
            },
            { name: 'opaque', resolvedType: { kind: 'custom-other' } },
          ],
          commands: [
            {
              name: 'PlaceOrder',
              parameters: [
                { name: 'actorId', resolvedType: { kind: 'string' } },
                { name: 'items', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
                { name: 'snapStr', resolvedType: { kind: 'string' } },
                { name: 'snapInt', resolvedType: { kind: 'int' } },
                { name: 'snapDec', resolvedType: { kind: 'decimal', scale: 2 } },
                { name: 'snapBool', resolvedType: { kind: 'bool' } },
                { name: 'optMemo', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
                { name: 'emptySeq', resolvedType: { kind: 'sequence', element: { kind: 'int' } } },
                { name: 'emptyMap', resolvedType: { kind: 'map', value: { kind: 'decimal', scale: 2 } } },
                { name: 'weird', resolvedType: { kind: 'other' } },
              ],
            },
          ],
          events: [{ name: 'OrderPlaced', fields: [{ name: 'id', resolvedType: { kind: 'string' } }] }],
        },
      ],
      ports: [
        {
          name: 'OrderApi',
          operations: [
            {
              name: 'submit',
              parameters: [
                { name: 'items', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
              ],
              authz: {
                mode: 'auth-core',
                allowedRoles: ['buyer'],
                bindPrincipal: [{ param: 'actorId', from: 'principal.id' }],
              },
            },
          ],
        },
      ],
      stories: [{ name: 'submit_order', callerContract: { forbiddenUntrustedFields: ['internalFlag'] } }],
    },
  };

  const domainBehavior = {
    target: 'Order.PlaceOrder',
    sourceFile: 'truth/order.ears',
    layer: 'domain',
    theory: { tier: 'L1', logic: 'QF_LIA', codegenChannel: 'direct-l1' },
    verification: { canonicalSha256: 'sha-wave9-scala' },
    testIr: {
      sha256: 'testir-domain',
      scenarios: [
        {
          kind: 'rule',
          command: 'PlaceOrder',
          examples: [
            {
              ruleId: 'R1',
              outcome: 'accept',
              actions: [{ kind: 'emit', modality: 'SHALL', event: 'OrderPlaced' }],
              post: [
                { target: { segments: ['state', 'count'] }, value: { kind: 'number', value: '5', scale: 0 } },
                { target: { segments: ['state', 'scores'], index: { kind: 'string', value: 'k1' } }, value: { kind: 'number', value: '7', scale: 0 } },
              ],
              witness: {
                scalars: {
                  'state.id': 'ord-1',
                  'state.count': 1,
                  'state.flag': true,
                  'state.amount': '12.34',
                  'state.note.__present': true,
                  'state.note': 'hi',
                  'state.tags': ['t1'],
                  'state.meta.label': 'lbl',
                  'state.meta.rank': 3,
                  actorId: 'u-1',
                  items: ['sku-1'],
                  snapStr: 's',
                  snapInt: 10,
                  snapDec: '5.50',
                  snapBool: true,
                },
                mapEntries: { 'state.scores': { k1: 7 } },
              },
            },
            {
              ruleId: 'R2',
              outcome: 'reject',
              actions: [{ kind: 'reject', modality: 'SHALL', code: 'BAD_ORDER' }],
              witness: { scalars: { 'state.note.__present': false } },
            },
          ],
        },
      ],
    },
  };

  const domSpec = emitExecutableScalaDomainSpec(canonicalV2, domainBehavior, { packageName: 'demo.orders' });
  assert.match(domSpec.content, /Seq\.empty\[Long\]/u);
  assert.match(domSpec.content, /Map\.empty\[String, BigDecimal\]/u);
  assert.match(domSpec.content, /OrderMeta\("lbl", 3L\)/u);
  assert.match(domSpec.content, /assert\(nextState\.scores\.get\("k1"\)\.contains\(7L\)\)/u);

  const appBehavior = {
    target: 'submit_order',
    sourceFile: 'truth/submit_order.ears',
    layer: 'application',
    theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
    verification: { canonicalSha256: 'sha-wave9-scala' },
    externs: [{ name: 'checkRisk', params: ['actorId'] }],
    axioms: [
      { id: 'AX1', kind: 'action', actions: [{ kind: 'supply', modality: 'SHALL_NOT', fields: ['internalFlag'] }] },
    ],
    testIr: {
      sha256: 'testir-app',
      scenarios: [
        {
          kind: 'rule',
          command: 'OrderApi.submit',
          examples: [
            {
              ruleId: 'A1',
              outcome: 'accept',
              actions: [
                { kind: 'pin', modality: 'SHALL', artifact: 'receipt' },
                { kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' },
                { kind: 'dispatch', modality: 'SHALL_NOT', target: 'Order.CancelOrder' },
                {
                  kind: 'respond',
                  modality: 'SHALL',
                  response: 'SubmitAck',
                  constraint: {
                    kind: 'binary',
                    op: 'and',
                    left: { kind: 'compare', op: '==', left: { kind: 'member', object: { kind: 'var', name: 'resp' }, field: 'ok' }, right: { kind: 'boolean', value: true } },
                    right: { kind: 'compare', op: '!=', left: { kind: 'var', name: 'status' }, right: { kind: 'string', value: 'FAILED' } },
                  },
                },
                {
                  kind: 'expose',
                  modality: 'SHALL',
                  view: 'OrderView',
                  constraint: { kind: 'compare', op: '==', left: { kind: 'var', name: 'ver' }, right: { kind: 'number', value: '2', scale: 0 } },
                },
              ],
              witness: { scalars: { items: ['sku-1'] }, externs: { checkRisk: true } },
            },
            {
              ruleId: 'A2',
              outcome: 'reject',
              actions: [{ kind: 'reject', modality: 'SHALL', code: 'RISK_DENIED' }],
              witness: { scalars: {}, externs: { checkRisk: false } },
            },
          ],
        },
      ],
    },
  };

  const appSpec = emitExecutableScalaApplicationSpec(canonicalV2, appBehavior, { packageName: 'demo.orders' });
  // H-10: whole dispatch command asserted by value (snapshot/principal/
  // payload fields all pinned), replacing non-null/type-only assertions.
  assert.match(appSpec.content, /assert\(dispatched_0 == \("Order\.PlaceOrder", Map\[String, Any\]\(/u);
  assert.match(appSpec.content, /"snapStr" ->/u);
  assert.match(appSpec.content, /"snapInt" ->/u);
  assert.match(appSpec.content, /"snapDec" ->/u);
  assert.match(appSpec.content, /"snapBool" ->/u);
  assert.match(appSpec.content, /"actorId" ->/u);
  assert.match(appSpec.content, /"items" ->/u);
  assert.ok(!appSpec.content.includes('expected non-null dispatched field'));
  assert.match(appSpec.content, /res\.responseType\.contains\("SubmitAck"\)/u);
  assert.match(appSpec.content, /res\.viewName\.contains\("OrderView"\)/u);
});

test('TypeScript & Scala codegen cover compileValTs/compileBoolTs/compileValScala across all expression kinds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-wave9-codegen-'));
  try {
    const canonicalV2 = {
      system: 'wave9',
      context: 'exprs',
      canonicalSha256: 'sha-wave9-exprs',
      structures: {
        exactTypes: [{ name: 'Amt', form: 'unit-decimal', scale: 2, units: ['CNY'], amountField: 'amount', unitField: 'currency' }],
        valueObjects: [{ name: 'Pair', fields: [{ name: 'k', resolvedType: { kind: 'string' } }, { name: 'v', resolvedType: { kind: 'int' } }] }],
        readModels: [],
        aggregates: [
          {
            name: 'Calc',
            aliases: ['state', 'calc'],
            stateFields: [
              { name: 'flag', resolvedType: { kind: 'bool' }, defaultValue: false },
              { name: 'cnt', resolvedType: { kind: 'int' }, defaultValue: 0 },
              { name: 'bal', resolvedType: { kind: 'decimal', scale: 2 }, defaultValue: '0.00' },
              { name: 'label', resolvedType: { kind: 'string' }, defaultValue: '' },
              { name: 'optNote', resolvedType: { kind: 'optional', element: { kind: 'string' } }, defaultValue: null },
              { name: 'items', resolvedType: { kind: 'sequence', element: { kind: 'decimal', scale: 2 } } },
              { name: 'buckets', resolvedType: { kind: 'map', value: { kind: 'decimal', scale: 2 } } },
              { name: 'pair', resolvedType: { kind: 'record', typeName: 'Pair', fields: { k: { kind: 'string' }, v: { kind: 'int' } } } },
            ],
            commands: [
              {
                name: 'Compute',
                parameters: [
                  { name: 'delta', resolvedType: { kind: 'decimal', scale: 2 } },
                  { name: 'step', resolvedType: { kind: 'int' } },
                  { name: 'key', resolvedType: { kind: 'string' } },
                ],
              },
            ],
            events: [
              {
                name: 'Computed',
                fields: [
                  { name: 'delta', resolvedType: { kind: 'decimal', scale: 2 } },
                  { name: 'step', resolvedType: { kind: 'int' } },
                  { name: 'key', resolvedType: { kind: 'string' } },
                ],
              },
            ],
          },
        ],
        ports: [],
        stories: [],
      },
      behaviors: [
        {
          kind: 'slice',
          layer: 'domain',
          target: 'Calc.Compute',
          theory: { tier: 'L1', logic: 'QF_LRA', codegenChannel: 'direct-l1' },
          axioms: [
            {
              id: 'AX_BAL',
              kind: 'invariant',
              expr: {
                kind: 'compare',
                op: '>=',
                left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'bal' },
                right: { kind: 'number', value: '0.00', scale: 2 },
              },
            },
          ],
          eventPropagations: [],
          rules: [
            {
              id: 'R_ALL_EXPRS',
              command: 'Compute',
              guard: {
                kind: 'binary',
                op: 'and',
                left: {
                  kind: 'binary',
                  op: 'and',
                  left: {
                    kind: 'compare',
                    op: '==',
                    left: { kind: 'call', name: 'len', args: [{ kind: 'member', object: { kind: 'var', name: 'state' }, field: 'items' }] },
                    right: { kind: 'arith', op: '+', left: { kind: 'var', name: 'step' }, right: { kind: 'number', value: '1', scale: 0 } },
                  },
                  right: {
                    kind: 'compare',
                    op: '>',
                    left: { kind: 'call', name: 'sum', args: [{ kind: 'member', object: { kind: 'var', name: 'state' }, field: 'items' }] },
                    right: { kind: 'neg', argument: { kind: 'arith', op: '-', left: { kind: 'var', name: 'delta' }, right: { kind: 'number', value: '1.50', scale: 2 } } },
                  },
                },
                right: {
                  kind: 'binary',
                  op: 'or',
                  left: {
                    kind: 'compare',
                    op: '!=',
                    left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optNote' },
                    right: { kind: 'none' },
                  },
                  right: {
                    kind: 'binary',
                    op: 'and',
                    left: {
                      kind: 'in',
                      element: { kind: 'var', name: 'delta' },
                      target: { kind: 'interval', min: { kind: 'number', value: '0.00', scale: 2 }, max: { kind: 'number', value: '100.00', scale: 2 }, leftInclusive: true, rightInclusive: false },
                    },
                    right: {
                      kind: 'in',
                      element: { kind: 'var', name: 'key' },
                      target: { kind: 'set', elements: [{ kind: 'string', value: 'A' }, { kind: 'string', value: 'B' }] },
                    },
                  },
                },
              },
              actions: [{ kind: 'emit', modality: 'SHALL', event: 'Computed' }],
            },
            {
              id: 'R_MISC',
              command: 'Compute',
              guard: {
                kind: 'binary',
                op: 'and',
                left: { kind: 'emptiness', check: 'non-empty', target: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'label' } },
                right: {
                  kind: 'quantifier',
                  quantifier: 'forall',
                  variable: 'x',
                  collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'items' },
                  body: {
                    kind: 'compare',
                    op: '>=',
                    left: { kind: 'var', name: 'x' },
                    right: { kind: 'call', name: 'customScale', args: [{ kind: 'boolean', value: true }] },
                  },
                },
              },
              actions: [{ kind: 'succeed-empty', modality: 'SHALL' }],
            },
          ],
        },
      ],
      eventFolds: [
        {
          aggregate: 'Calc',
          event: 'Computed',
          assignments: [
            { target: { segments: ['state', 'flag'] }, value: { kind: 'boolean', value: true } },
            { target: { segments: ['state', 'optNote'] }, value: { kind: 'none' } },
            { target: { segments: ['state', 'label'] }, value: { kind: 'string', value: 'done' } },
            { target: { segments: ['state', 'cnt'] }, value: { kind: 'arith', op: '+', left: { kind: 'var', name: 'step' }, right: { kind: 'number', value: '2', scale: 0 } } },
            {
              target: { segments: ['state', 'bal'] },
              value: { kind: 'arith', op: '+', left: { kind: 'index', collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'buckets' }, index: { kind: 'var', name: 'key' } }, right: { kind: 'var', name: 'delta' } },
            },
            { target: { segments: ['state', 'buckets'], index: { kind: 'var', name: 'key' } }, value: { kind: 'arith', op: '*', left: { kind: 'var', name: 'delta' }, right: { kind: 'number', value: '2.00', scale: 2 } } },
            { target: { segments: ['state', 'pair', 'v'] }, value: { kind: 'neg', argument: { kind: 'var', name: 'step' } } },
            { target: { segments: ['state', 'flag'] }, value: { kind: 'not', argument: { kind: 'boolean', value: false } } },
          ],
        },
      ],
    };

    typescriptCodegenPlugin.generate(canonicalV2, { outDir: dir });
    scalaCodegenPlugin.generate(canonicalV2, { outDir: dir, packageName: 'demo.exprs' });
    const tsCode = readFileSync(join(dir, 'generated-scaffold/ts/calc.behavior.ts'), 'utf8');
    const scCode = readFileSync(join(dir, 'generated-scaffold/scala/demo/exprs/CalcBehavior.scala'), 'utf8');
    assert.match(tsCode, /decInInterval/u);
    assert.match(tsCode, /customScale\(true\)/u);
    assert.match(tsCode, /Array\.isArray\(state\.items\)/u);
    assert.match(scCode, /Set\("A", "B"\)\.contains/u);
    assert.match(scCode, /customScale\(true\)/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('witness-materialize covers coerceTypedValue, matchesTypeKind, and post-assertion edge cases', () => {
  assert.equal(coerceTypedValue(null, { kind: 'int' }), 0);
  assert.equal(coerceTypedValue('NaN', { kind: 'int' }), 0);
  assert.equal(coerceTypedValue('12.9', { kind: 'int' }), 12);
  assert.equal(coerceTypedValue('false', { kind: 'bool' }), false);
  assert.equal(coerceTypedValue('1', { kind: 'bool' }), true);
  assert.equal(coerceTypedValue(null, { kind: 'bool' }), false);
  assert.equal(coerceTypedValue(undefined, { kind: 'string', units: ['USD'] }), 'USD');
  assert.equal(coerceTypedValue(null, { kind: 'optional', element: { kind: 'int' } }), null);
  assert.deepEqual(coerceTypedValue('not-array', { kind: 'sequence', element: { kind: 'int' } }), []);
  assert.deepEqual(coerceTypedValue(['3'], { kind: 'sequence', element: { kind: 'int' } }), [3]);
  assert.deepEqual(coerceTypedValue([], { kind: 'map', value: { kind: 'int' } }), {});
  assert.deepEqual(coerceTypedValue({ a: '4' }, { kind: 'map', value: { kind: 'int' } }), { a: 4 });
  assert.deepEqual(coerceTypedValue({ x: '1' }, { kind: 'record', fields: { x: { kind: 'int' } } }), { x: 1 });
  assert.equal(coerceTypedValue('raw', { kind: 'unknown' }), 'raw');

  const agg = {
    name: 'Box',
    aliases: ['state'],
    stateFields: [
      { name: 'n', resolvedType: { kind: 'int' } },
      { name: 'd', resolvedType: { kind: 'decimal', scale: 2 } },
      { name: 'opt', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
      { name: 'm', resolvedType: { kind: 'map', value: { kind: 'decimal', scale: 2 } } },
    ],
    commands: [{ name: 'Set', parameters: [{ name: 'v', resolvedType: { kind: 'decimal', scale: 2 } }] }],
  };
  const mat = materializeDomainWitness(agg, agg.commands[0], {
    scalars: { 'state.n': 2, 'state.d': '3.50', 'state.opt.__present': false, v: '1.50' },
    mapEntries: { 'state.m': { a: '2.00' } },
  });
  const asserts = evaluateDomainPostAssertions(agg, agg.commands[0], [
    { target: { segments: ['state', 'n'] }, value: { kind: 'arith', op: '+', left: { kind: 'number', value: '2', scale: 0 }, right: { kind: 'number', value: '3', scale: 0 } } },
    { target: { segments: ['state', 'd'] }, value: { kind: 'arith', op: '+', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'd' }, right: { kind: 'var', name: 'v' } } },
    { target: { segments: ['state', 'opt'] }, value: { kind: 'none' } },
    { target: { segments: ['state', 'm'], index: { kind: 'string', value: 'a' } }, value: { kind: 'var', name: 'v' } },
  ], mat);
  assert.equal(asserts.length, 4);
  assert.equal(asserts[0].expectedValue, 5);
  assert.equal(asserts[1].expectedValue, '5.00');
  assert.equal(asserts[2].expectedValue, null);
  assert.equal(asserts[3].expectedValue, '1.50');

  const appMat = materializeApplicationWitness(
    { scalars: { items: ['bad', 1], flag: 'not-bool', count: 'not-int', price: 'not-dec', nested: 'not-obj', opt: null } },
    {
      canonicalV2: {
        structures: {
          ports: [
            {
              name: 'P',
              operations: [
                {
                  name: 'op',
                  parameters: [
                    { name: 'items', resolvedType: { kind: 'sequence', element: { kind: 'int' } } },
                    { name: 'flag', resolvedType: { kind: 'bool' } },
                    { name: 'count', resolvedType: { kind: 'int' } },
                    { name: 'price', resolvedType: { kind: 'decimal', scale: 2 } },
                    { name: 'nested', resolvedType: { kind: 'record', fields: { a: { kind: 'string' }, b: { kind: 'optional', element: { kind: 'int' } } } } },
                    { name: 'opt', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
                  ],
                },
              ],
            },
          ],
          aggregates: [],
          stories: [],
        },
      },
      command: 'P.op',
    },
  );
  assert.equal(typeof appMat.payload.flag, 'boolean');
  assert.equal(typeof appMat.payload.count, 'number');
  assert.equal(typeof appMat.payload.nested, 'object');
});
