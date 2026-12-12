// Saga mutation batch D (2/2): scala-play families + canonical emitters.
// Exact-output (digest of complete generated files) / validation matrices.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as protoSchema from '../lib/v2/targets/scala-play/families/proto-schema.mjs';
import * as serAdapter from '../lib/v2/targets/scala-play/families/serialization-adapter.mjs';
import * as protoConv from '../lib/v2/targets/scala-play/families/proto-converter.mjs';
import * as aggLayer from '../lib/v2/targets/scala-play/families/aggregate-layer.mjs';
import * as protoLayer from '../lib/v2/targets/scala-play/families/protocol-layer.mjs';
import * as domainEntity from '../lib/v2/targets/scala-play/families/domain-entity.mjs';
import * as invRules from '../lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs';
import {
  normalizeStepOutcomes, defaultScalaLiteralForType, parseGraceWindowToScalaDuration,
  derivePipelineSpecs, deriveEffectSpecs, emitV1OrchestrationSuite,
} from '../lib/v2/targets/scala-play/orchestration.mjs';
import { derivePolicySpecs, emitV1PolicySuite } from '../lib/v2/targets/scala-play/policy.mjs';
import { emitV1ReadsideSuite, compileReadsideFoldExpr, resolveReadsideEventMappings } from '../lib/v2/targets/scala-play/readside.mjs';
import { emitV1BlockC, toSnake } from '../lib/v2/targets/scala-play/block-c-persistence.mjs';
import { emitV1BlockD } from '../lib/v2/targets/scala-play/block-d-bootstrap.mjs';
import { emitV1ApiAuthSuite } from '../lib/v2/targets/scala-play/api-auth.mjs';
import {
  dispVoFieldExpr, renderBridgeExternCallArg, emitStrictInterfacesAndAuthz,
} from '../lib/v2/targets/scala-play/interfaces-authz-play.mjs';
import { scalaStrictCodegenPlugin, collectAggregateHostFnDecls } from '../lib/v2/targets/scala-play/scala-domain.mjs';

const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const src = { document: 'demo/core', pointer: '/aggregates/Order' };
function exactError(fn, message) {
  assert.throws(fn, e => e instanceof Error && e.message === message);
}
function matrix(check, base, cases) {
  check(structuredClone(base));
  for (const [mutate, message] of cases) {
    const x = structuredClone(base); mutate(x);
    exactError(() => check(x), message);
  }
}

// ---------- proto-schema ----------
function psInput() {
  return {
    schemaVersion: 'truthsrc.proto-schema-input/v1',
    files: [
      { path: 'app/protobuf/order.proto', kind: 'proto', packageName: 'example.shop.proto',
        imports: ['scalapb/scalapb.proto', 'shared.proto'], deps: ['app/protobuf/shared.proto'],
        sources: [src],
        messages: [
          { name: 'OrderStatePO', reserved: [9, 2, 5], fields: [
            { modifier: '', type: 'string', name: 'order_id', number: 1 },
            { modifier: 'optional', type: 'int64', name: 'quantity', number: 3 },
            { modifier: 'repeated', type: 'string', name: 'tags', number: 4 },
            { modifier: '', type: 'map<string, int64>', name: 'counts', number: 6 },
            { modifier: '', type: '.example.MoneyPO', name: 'total', number: 7 },
          ] },
          { name: 'OrderEventPO', fields: [], oneofs: [
            { name: 'event', fields: [
              { modifier: '', type: 'OrderPlacedPO', name: 'placed', number: 1 },
              { modifier: '', type: 'OrderCancelledPO', name: 'cancelled', number: 2 },
            ] },
          ] },
        ] },
      { path: 'app/protobuf/host.proto', kind: 'host-proto', packageName: 'example.shop.proto',
        imports: ['scalapb/scalapb.proto'], deps: [], sources: [src],
        messages: [{ name: 'FeePO', fields: [{ modifier: '', type: 'string', name: 'amount', number: 1 }] }] },
      { path: 'app/protobuf/effect.proto', kind: 'effect-proto', packageName: 'example.shop.proto',
        imports: ['scalapb/scalapb.proto'], deps: [], sources: [src],
        messages: [{ name: 'PinPO', fields: [] }] },
    ],
  };
}

test('proto-schema: rich render exact + negatives', () => {
  const files = protoSchema.renderProtoSchemaFiles(psInput());
  assert.deepEqual(files.map(f => [f.path, f.kind, f.deps]), [
    ['app/protobuf/order.proto', 'proto', ['app/protobuf/shared.proto']],
    ['app/protobuf/host.proto', 'host-proto', []],
    ['app/protobuf/effect.proto', 'effect-proto', []],
  ]);
  assert.equal(files[0].content, [
    'syntax = "proto3";', '',
    'import "scalapb/scalapb.proto";', 'import "shared.proto";', '',
    'package example.shop.proto;', '',
    'option (scalapb.options) = { flat_package: true };', '',
    'message OrderStatePO {',
    '  reserved 2, 5, 9;',
    '  string order_id = 1;',
    '  optional int64 quantity = 3;',
    '  repeated string tags = 4;',
    '  map<string, int64> counts = 6;',
    '  .example.MoneyPO total = 7;',
    '}', '',
    'message OrderEventPO {',
    '  oneof event {',
    '    OrderPlacedPO placed = 1;',
    '    OrderCancelledPO cancelled = 2;',
    '  }',
    '}', '',
  ].join('\n'));
  assert.deepEqual(Object.keys(protoSchema.renderAll(psInput())), files.map(f => f.path));
  assert.deepEqual(protoSchema.runNegatives(psInput()), { expected: 16, rejected: 16, failures: [] });
  assert.deepEqual([protoSchema.family.id, protoSchema.family.familyNumber],
    ['proto-schema', 29]);
});

test('proto-schema: validation matrix', () => {
  const F = x => x.files[0]; const M0 = x => x.files[0].messages[0];
  matrix(protoSchema.checkInput, psInput(), [
    [x => { x.extra = 1; }, 'PS_INPUT: input has unexpected key: extra'],
    [x => { x.schemaVersion = 'v2'; }, 'PS_INPUT: schemaVersion must be truthsrc.proto-schema-input/v1'],
    [x => { x.files = []; }, 'PS_INPUT: files must be a non-empty array'],
    [x => { x.files = null; }, 'PS_INPUT: files must be a non-empty array'],
    [x => { F(x).extra = 1; }, 'PS_INPUT: files[0] has unexpected key: extra'],
    [x => { F(x).path = 'order.proto'; }, 'PS_INPUT: files[0].path must be under app/protobuf/*.proto'],
    [x => { F(x).path = 'app/protobuf/order.txt'; }, 'PS_INPUT: files[0].path must be under app/protobuf/*.proto'],
    [x => { F(x).path = 7; }, 'PS_INPUT: files[0].path must be under app/protobuf/*.proto'],
    [x => { x.files[1].path = x.files[0].path; }, 'PS_INPUT: duplicate proto file path: app/protobuf/order.proto'],
    [x => { F(x).kind = 'wat'; }, 'PS_INPUT: files[0].kind unsupported: "wat"'],
    [x => { F(x).kind = 7; }, 'PS_INPUT: files[0].kind unsupported: 7'],
    [x => { F(x).packageName = 'Bad.Pkg'; }, 'PS_INPUT: files[0].packageName must match /^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$/u'],
    [x => { F(x).imports = []; }, 'PS_INPUT: files[0].imports must be a non-empty array of .proto paths'],
    [x => { F(x).imports = ['x.txt']; }, 'PS_INPUT: files[0].imports must be a non-empty array of .proto paths'],
    [x => { F(x).imports = [7]; }, 'PS_INPUT: files[0].imports must be a non-empty array of .proto paths'],
    [x => { F(x).deps = ['']; }, 'PS_INPUT: files[0].deps must be an array of non-empty strings'],
    [x => { F(x).deps = null; }, 'PS_INPUT: files[0].deps must be an array of non-empty strings'],
    [x => { F(x).sources = []; }, 'PS_INPUT: files[0].sources must be a non-empty array'],
    [x => { F(x).sources = [{ document: '', pointer: '/x' }]; }, 'PS_INPUT: files[0].sources[0].document must be a non-empty string'],
    [x => { F(x).sources = [{ document: 'd', pointer: 'x' }]; }, 'PS_INPUT: files[0].sources[0].pointer must be a JSON pointer starting with /'],
    [x => { F(x).sources = [{ document: 'd', pointer: '/x', extra: 1 }]; }, 'PS_INPUT: files[0].sources[0] has unexpected key: extra'],
    [x => { F(x).messages = []; }, 'PS_INPUT: files[0].messages must be a non-empty array'],
    [x => { M0(x).extra = 1; }, 'PS_INPUT: files[0].messages[0] has unexpected key: extra'],
    [x => { M0(x).name = '1Bad'; }, 'PS_INPUT: files[0].messages[0].name must match /^[A-Za-z_][A-Za-z0-9_]*$/u'],
    [x => { F(x).messages[1].name = 'OrderStatePO'; }, 'PS_INPUT: duplicate message name in app/protobuf/order.proto: OrderStatePO'],
    [x => { M0(x).fields = null; }, 'PS_INPUT: files[0].messages[0].fields must be an array'],
    [x => { M0(x).reserved = [0]; }, 'PS_INPUT: files[0].messages[0].reserved must be an array of positive integers'],
    [x => { M0(x).reserved = [1.5]; }, 'PS_INPUT: files[0].messages[0].reserved must be an array of positive integers'],
    [x => { M0(x).reserved = 'x'; }, 'PS_INPUT: files[0].messages[0].reserved must be an array of positive integers'],
    [x => { M0(x).reserved = [2, 2]; }, 'PS_INPUT: duplicate reserved field number 2 in OrderStatePO'],
    [x => { M0(x).reserved = [1]; }, 'PS_INPUT: field number 1 in OrderStatePO reuses a reserved number'],
    [x => { M0(x).fields[0].extra = 1; }, 'PS_INPUT: OrderStatePO field has unexpected key: extra'],
    [x => { M0(x).fields[0].modifier = 'required'; }, 'PS_INPUT: unsupported field modifier: "required"'],
    [x => { M0(x).fields[0].type = '123bad'; }, 'PS_INPUT: invalid proto field type: "123bad"'],
    [x => { M0(x).fields[0].name = 'bad-name'; }, 'PS_INPUT: invalid proto field name: "bad-name"'],
    [x => { M0(x).fields[0].number = 0; }, 'PS_INPUT: proto field number must be a positive integer'],
    [x => { M0(x).fields[0].number = 1.5; }, 'PS_INPUT: proto field number must be a positive integer'],
    [x => { M0(x).fields[1].number = 1; }, 'PS_INPUT: duplicate field number 1 in OrderStatePO'],
    [x => { M0(x).fields[1].name = 'order_id'; }, 'PS_INPUT: duplicate field name order_id in OrderStatePO'],
    [x => { F(x).messages[1].oneofs = null; }, 'PS_INPUT: oneofs must be an array'],
    [x => { F(x).messages[1].oneofs[0].extra = 1; }, 'PS_INPUT: OrderEventPO oneof has unexpected key: extra'],
    [x => { F(x).messages[1].oneofs[0].name = 'bad-name'; }, 'PS_INPUT: invalid oneof name'],
    [x => { F(x).messages[1].oneofs.push(structuredClone(F(x).messages[1].oneofs[0])); },
      'PS_INPUT: duplicate oneof name: event'],
    [x => { F(x).messages[1].oneofs[0].fields = []; }, 'PS_INPUT: oneof fields must be non-empty'],
    [x => { F(x).messages[1].oneofs[0].fields[0].number = 2; },
      'PS_INPUT: duplicate field number 2 in OrderEventPO.event'],
  ]);
  exactError(() => protoSchema.checkInput(null), 'PS_INPUT: input must be an object');
  exactError(() => protoSchema.checkInput([]), 'PS_INPUT: input must be an object');
});

// ---------- serialization-adapter ----------
function saInput() {
  return {
    schemaVersion: 'truthsrc.serialization-adapter-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }, { context: 'billing', package: 'example.billing' }],
    serializers: [
      { context: 'shop', identifier: 741001, protoPaths: ['app/protobuf/order.proto'],
        entries: [{ poName: 'OrderStatePO', sources: [src] }, { poName: 'OrderEventPO', sources: [src] }] },
      { context: 'billing', identifier: 1, protoPaths: ['app/protobuf/invoice.proto'],
        entries: [{ poName: 'InvoiceStatePO', sources: [src] }] },
    ],
    adapters: [
      { context: 'shop', aggregate: 'Order', eventUnionPoName: 'OrderEventPO', statePoName: 'OrderStatePO',
        aggregateSource: src,
        events: [{ eventName: 'OrderPlaced', poName: 'OrderPlacedPO', source: src },
                 { eventName: 'OrderCancelled', poName: 'OrderCancelledPO', source: src }] },
      { context: 'billing', aggregate: 'Invoice', eventUnionPoName: 'InvoiceEventPO', statePoName: 'InvoiceStatePO',
        aggregateSource: src,
        events: [{ eventName: 'InvoiceIssued', poName: 'InvoiceIssuedPO', source: src }] },
    ],
  };
}

test('serialization-adapter: rich render exact + negatives', () => {
  const files = serAdapter.renderSerializationAdapterFiles(saInput());
  assert.deepEqual(files.map(f => f.path), [
    'app/example/shop/infrastructure/persistence/DomainProtoSerializer.scala',
    'app/example/billing/infrastructure/persistence/DomainProtoSerializer.scala',
    'app/example/shop/infrastructure/persistence/OrderEventAdapter.scala',
    'app/example/shop/infrastructure/persistence/OrderSnapshotAdapter.scala',
    'app/example/billing/infrastructure/persistence/InvoiceEventAdapter.scala',
    'app/example/billing/infrastructure/persistence/InvoiceSnapshotAdapter.scala',
  ]);
  assert.equal(digest(files), '6fcfcd1d027426005013d6531f932a9d9e1bdd870ac19fac2f9b246276959dce');
  assert.deepEqual(serAdapter.runNegatives(saInput()), { expected: 16, rejected: 16, failures: [] });
});

test('serialization-adapter: validation matrix', () => {
  matrix(serAdapter.checkInput, saInput(), [
    [x => { x.extra = 1; }, 'SA_INPUT: input has unexpected key: extra'],
    [x => { x.schemaVersion = 'v2'; }, 'SA_INPUT: schemaVersion must be truthsrc.serialization-adapter-input/v1'],
    [x => { x.packages = []; }, 'SA_INPUT: packages must be non-empty'],
    [x => { x.packages[0].extra = 1; }, 'SA_INPUT: packages[0] has unexpected key: extra'],
    [x => { x.packages[0].context = 'Shop'; }, 'SA_INPUT: packages[0].context invalid'],
    [x => { x.packages[0].package = 'Bad'; }, 'SA_INPUT: packages[0].package invalid'],
    [x => { x.packages[1].context = 'shop'; }, 'SA_INPUT: duplicate package context'],
    [x => { x.serializers = []; }, 'SA_INPUT: serializers must be non-empty'],
    [x => { x.serializers[0].extra = 1; }, 'SA_INPUT: serializers[0] has unexpected key: extra'],
    [x => { x.serializers[0].context = 'nope'; }, 'SA_INPUT: serializers[0].context unbound'],
    [x => { x.serializers[1].context = 'shop'; }, 'SA_INPUT: duplicate serializer context'],
    [x => { x.serializers[0].identifier = 0; }, 'SA_INPUT: identifier must be positive integer'],
    [x => { x.serializers[0].identifier = 1.5; }, 'SA_INPUT: identifier must be positive integer'],
    [x => { x.serializers[0].protoPaths = []; }, 'SA_INPUT: protoPaths must be non-empty .proto paths'],
    [x => { x.serializers[0].protoPaths = ['x.txt']; }, 'SA_INPUT: protoPaths must be non-empty .proto paths'],
    [x => { x.serializers[0].entries = []; }, 'SA_INPUT: entries must be non-empty'],
    [x => { x.serializers[0].entries[0].extra = 1; }, 'SA_INPUT: entries[0] has unexpected key: extra'],
    [x => { x.serializers[0].entries[0].poName = 'lower'; }, 'SA_INPUT: invalid poName'],
    [x => { x.serializers[0].entries[1].poName = 'OrderStatePO'; }, 'SA_INPUT: duplicate poName: OrderStatePO'],
    [x => { x.serializers[0].entries[0].sources = []; }, 'SA_INPUT: entry sources must be non-empty'],
    [x => { x.serializers[0].entries[0].sources = [{ document: '', pointer: '/x' }]; }, 'SA_INPUT: entry.source.document invalid'],
    [x => { x.adapters = []; }, 'SA_INPUT: adapters must be non-empty'],
    [x => { x.adapters[0].extra = 1; }, 'SA_INPUT: adapters[0] has unexpected key: extra'],
    [x => { x.adapters[0].context = 'nope'; }, 'SA_INPUT: adapter context unbound'],
    [x => { x.adapters[0].aggregate = 'order'; }, 'SA_INPUT: invalid aggregate'],
    [x => { x.adapters[0].eventUnionPoName = 'lower'; }, 'SA_INPUT: invalid eventUnionPoName'],
    [x => { x.adapters[0].statePoName = 'lower'; }, 'SA_INPUT: invalid statePoName'],
    [x => { x.adapters[1].context = 'shop'; x.adapters[1].aggregate = 'Order'; }, 'SA_INPUT: duplicate adapter'],
    [x => { x.adapters[0].aggregateSource = { document: 'd', pointer: 'x' }; }, 'SA_INPUT: adapter.aggregateSource.pointer invalid'],
    [x => { x.adapters[0].events = []; }, 'SA_INPUT: adapter events must be non-empty'],
    [x => { x.adapters[0].events[0].extra = 1; }, 'SA_INPUT: adapter.event has unexpected key: extra'],
    [x => { x.adapters[0].events[0].eventName = 'lower'; }, 'SA_INPUT: invalid eventName'],
    [x => { x.adapters[0].events[0].poName = 'lower'; }, 'SA_INPUT: invalid poName'],
    [x => { x.adapters[0].events[1].eventName = 'OrderPlaced'; }, 'SA_INPUT: duplicate adapter event'],
    [x => { x.adapters[0].events[0].source = null; }, 'SA_INPUT: adapter.event.source must be an object'],
  ]);
});

// ---------- proto-converter ----------
const fld = (name, typeInfo, scalaName) => ({ name, typeInfo, ...(scalaName ? { scalaName } : {}) });
function pcInput() {
  return {
    schemaVersion: 'truthsrc.proto-converter-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }],
    contexts: [{
      context: 'shop', deps: ['app/protobuf/order.proto'],
      valueObjects: [
        { poName: 'AddressPO', typeId: 'Address', kind: 'record', sources: [src], fields: [
          fld('city', { kind: 'primitive', primitive: 'string' }),
          fld('zip', { kind: 'optional-primitive', primitive: 'string' }),
          fld('score', { kind: 'optional-primitive', primitive: 'decimal' }),
          fld('total', { kind: 'primitive', primitive: 'decimal' }),
          fld('money', { kind: 'nominal', poName: 'MoneyPO' }),
          fld('maybeMoney', { kind: 'optional-nominal', poName: 'MoneyPO' }),
          fld('amounts', { kind: 'repeated-primitive', primitive: 'decimal' }),
          fld('tags', { kind: 'repeated-primitive', primitive: 'string' }),
          fld('items', { kind: 'repeated-nominal', poName: 'ItemPO' }),
          fld('counts', { kind: 'map', keyInfo: { kind: 'primitive' }, valueInfo: { kind: 'primitive', primitive: 'string' } }),
          fld('prices', { kind: 'map', keyInfo: { kind: 'nominal-string', typeId: 'Sku' }, valueInfo: { kind: 'nominal', poName: 'MoneyPO' } }),
          fld('rates', { kind: 'map', keyInfo: { kind: 'primitive' }, valueInfo: { kind: 'primitive', primitive: 'decimal' } }),
          fld('renamed', { kind: 'primitive', primitive: 'string' }, 'renamed_field'),
        ] },
        { poName: 'MoneyPO', typeId: 'Money', kind: 'exact', sources: [src],
          exact: { domainName: 'money', amountField: 'amount', unitField: 'currency', scale: 2, minor: false,
            representations: [
              { capital: 'PO' },
              { capital: 'Record', typeName: 'MoneyRecord', amountField: 'amt', unitField: 'ccy' },
              { capital: 'Flat', typeName: 'MoneyFlat' },
            ] } },
        { poName: 'PricePO', typeId: 'Price', kind: 'exact', sources: [src],
          exact: { domainName: 'price', amountField: 'value', scale: 0, minor: true,
            representations: [{ capital: 'PO' }] } },
      ],
      aggregates: [{
        aggId: 'Order', statePoName: 'OrderStatePO', eventUnionPoName: 'OrderEventPO',
        stateSources: [src],
        stateFields: [fld('orderId', { kind: 'primitive', primitive: 'string' }),
                      fld('total', { kind: 'nominal', poName: 'MoneyPO' })],
        events: [
          { eventId: 'OrderPlaced', poName: 'OrderPlacedPO', oneofMember: 'placed', source: src,
            fields: [fld('orderId', { kind: 'primitive', primitive: 'string' })] },
          { eventId: 'OrderReserved', poName: 'OrderReservedPO', reservationVo: 'OrderReservation', source: src,
            fields: [fld('transactionId', { kind: 'primitive', primitive: 'string' }),
                     fld('amount', { kind: 'primitive', primitive: 'decimal' }, 'amount_field'),
                     fld('note', { kind: 'optional-primitive', primitive: 'string' })] },
        ],
      }],
    }],
  };
}

test('proto-converter: rich render exact', () => {
  const files = protoConv.renderProtoConverterFiles(pcInput());
  assert.deepEqual(files.map(f => f.path), [
    'app/example/shop/infrastructure/persistence/converters/SharedValueProtoConverters.scala',
    'app/example/shop/infrastructure/persistence/converters/OrderProtoConverters.scala',
    'app/example/shop/infrastructure/persistence/converters/DomainConverters.scala',
  ]);
  assert.equal(digest(files), '54205ce0db6ae81d489cec21b4db37bd9b46a08fe22c3fcc1413236b754d6ed4');
  const empty = pcInput(); empty.contexts[0].valueObjects = [];
  assert.equal(digest(protoConv.renderProtoConverterFiles(empty)), '33b3438a14743912520144741aed93f4ca3622b84c4b5c4d239add44d301e15d');
  const badKind = pcInput();
  badKind.contexts[0].valueObjects[0].fields[0].typeInfo = { kind: 'wat' };
  exactError(() => protoConv.renderProtoConverterFiles(badKind), 'PC_INPUT: unsupported field kind: wat');
  assert.deepEqual([protoConv.family.id, protoConv.family.familyNumber], ['proto-converter', 30]);
});

test('proto-converter: validation matrix', () => {
  matrix(protoConv.checkInput, pcInput(), [
    [x => { x.extra = 1; }, 'PC_INPUT: input has unexpected key: extra'],
    [x => { x.schemaVersion = 'v2'; }, 'PC_INPUT: schemaVersion must be truthsrc.proto-converter-input/v1'],
    [x => { x.packages = []; }, 'PC_INPUT: packages must be non-empty'],
    [x => { x.packages[0].extra = 1; }, 'PC_INPUT: packages[0] has unexpected key: extra'],
    [x => { x.packages[0].context = 'Shop'; }, 'PC_INPUT: invalid package context'],
    [x => { x.packages[0].package = 'Bad'; }, 'PC_INPUT: invalid package'],
    [x => { x.packages.push({ context: 'shop', package: 'example.other' }); }, 'PC_INPUT: duplicate package context'],
    [x => { x.contexts = []; }, 'PC_INPUT: contexts must be non-empty'],
    [x => { x.contexts[0].extra = 1; }, 'PC_INPUT: contexts[0] has unexpected key: extra'],
    [x => { x.contexts[0].context = 'nope'; }, 'PC_INPUT: unbound context'],
    [x => { x.contexts.push(structuredClone(x.contexts[0])); }, 'PC_INPUT: duplicate context'],
    [x => { x.contexts[0].deps = null; }, 'PC_INPUT: deps must be array'],
    [x => { x.contexts[0].valueObjects = null; }, 'PC_INPUT: valueObjects must be array'],
    [x => { x.contexts[0].aggregates = []; }, 'PC_INPUT: aggregates must be non-empty'],
    [x => { x.contexts[0].valueObjects[0].poName = 'lower'; }, 'PC_INPUT: invalid vo poName'],
    [x => { x.contexts[0].valueObjects[1].poName = 'AddressPO'; }, 'PC_INPUT: duplicate poName: AddressPO'],
    [x => { x.contexts[0].valueObjects[0].sources = []; }, 'PC_INPUT: vo sources must be non-empty'],
    [x => { x.contexts[0].valueObjects[0].sources = [{ document: 'd', pointer: 'x' }]; }, 'PC_INPUT: vo.source.pointer invalid'],
    [x => { x.contexts[0].aggregates[0].aggId = 'order'; }, 'PC_INPUT: invalid aggId'],
    [x => { x.contexts[0].aggregates[0].events = []; }, 'PC_INPUT: aggregate events must be non-empty'],
    [x => { x.contexts[0].aggregates[0].stateSources = []; }, 'PC_INPUT: aggregate stateSources must be non-empty'],
    [x => { x.contexts[0].aggregates[0].stateSources = [{ document: '', pointer: '/x' }]; },
      'PC_INPUT: agg.stateSource.document invalid'],
  ]);
});

// ---------- aggregate-layer ----------
function alInput() {
  return {
    schemaVersion: 'truthsrc.aggregate-layer-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }, { context: 'billing', package: 'example.billing' }],
    aggregates: [
      { context: 'shop', name: 'Order', source: src, tagCount: 4,
        commands: [{ name: 'PlaceOrder', source: src }, { name: 'CancelOrder', source: src }],
        reservations: ['orderStock', { reservations: 'orderPayment', payload: 'PaymentPayload' }],
        externalProducers: [
          { id: 'ext-paid', outputType: { form: 'nominal', context: 'billing', name: 'PaidPayload' }, source: src },
          { id: 'ext_shipped', outputType: { form: 'primitive', name: 'string' }, source: src },
        ] },
      { context: 'billing', name: 'Invoice', source: src,
        commands: [{ name: 'IssueInvoice', source: src }],
        externalProducers: [] },
    ],
  };
}

test('aggregate-layer: rich render exact + negatives', () => {
  const files = aggLayer.renderAggregateLayerFiles(alInput());
  assert.equal(digest(files), '6ce31709ee42d47f88821bb5098ec7186191c017d2916f2866985d70d920c357');
  assert.deepEqual(Object.keys(aggLayer.renderAll(alInput())), files.map(f => f.path));
  const neg = aggLayer.runNegatives(alInput());
  assert.deepEqual(neg.failures, []);
  assert.equal(neg.rejected, neg.expected);
  assert.deepEqual([aggLayer.family.id, aggLayer.family.familyNumber], ['aggregate-layer', 6]);
});

test('aggregate-layer: validation matrix', () => {
  const A = x => x.aggregates[0];
  matrix(aggLayer.checkInput, alInput(), [
    [x => { x.schemaVersion = 'v2'; }, 'AL_INPUT: unsupported schemaVersion: "v2"'],
    [x => { x.packages = []; }, 'AL_INPUT: packages must be a nonempty array'],
    [x => { x.packages[0] = null; }, 'AL_INPUT: packages[0] must be an object'],
    [x => { x.packages[0].context = ''; }, 'AL_INPUT: packages[0] context must be nonempty text'],
    [x => { x.packages[1].context = 'shop'; }, 'AL_INPUT: packages[1] context shop is bound twice'],
    [x => { x.packages[0].package = 'example.Shop'; }, 'AL_INPUT: packages[0] package must be a dotted lowercase-root Scala package'],
    [x => { x.packages[0].package = 'example.type'; }, 'AL_INPUT: packages[0] package must be a dotted lowercase-root Scala package'],
    [x => { x.aggregates = []; }, 'AL_INPUT: aggregates must be a nonempty array'],
    [x => { x.aggregates[0] = null; }, 'AL_INPUT: aggregates[0] must be an object'],
    [x => { A(x).context = 'nope'; }, 'AL_INPUT: aggregates[0] context nope has no package binding'],
    [x => { A(x).name = 'Bad-Name'; }, 'AL_INPUT: aggregates[0] name must be a safe Scala identifier'],
    [x => { x.aggregates[1].context = 'shop'; x.aggregates[1].name = 'Order'; },
      'AL_INPUT: aggregates[1] aggregate Order is declared twice in context shop'],
    [x => { A(x).source = { document: 'd', pointer: 'x' }; },
      'AL_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source'],
    [x => { A(x).tagCount = 0; }, 'AL_INPUT: aggregates[0] tagCount must be a positive integer'],
    [x => { A(x).tagCount = 1.5; }, 'AL_INPUT: aggregates[0] tagCount must be a positive integer'],
    [x => { A(x).commands = []; }, 'AL_INPUT: aggregates[0] commands must be a nonempty array'],
    [x => { A(x).commands[0] = null; }, 'AL_INPUT: aggregates[0] commands[0] must be an object'],
    [x => { A(x).commands[0].name = 'bad-name'; }, 'AL_INPUT: aggregates[0] commands[0] name must be a safe Scala identifier'],
    [x => { A(x).commands[1].name = 'PlaceOrder'; }, 'AL_INPUT: aggregates[0] commands[1] command PlaceOrder is declared twice'],
    [x => { A(x).commands[0].source = null; },
      'AL_INPUT: aggregates[0] commands[0] source must carry a {document, pointer} knowledge source'],
    [x => { A(x).reservations = 'x'; }, 'AL_INPUT: aggregates[0] reservations must be an array'],
    [x => { A(x).reservations = ['bad-name']; }, 'AL_INPUT: aggregates[0] reservations[0].reservations must be a safe Scala identifier'],
    [x => { A(x).reservations = [{ reservations: 'okName', payload: 'bad-name' }]; },
      'AL_INPUT: aggregates[0] reservations[0].payload must be a safe Scala identifier'],
    [x => { A(x).reservations = ['dup', { reservations: 'dup' }]; },
      'AL_INPUT: aggregates[0] reservations dup is declared twice'],
    [x => { A(x).externalProducers = null; }, 'AL_INPUT: aggregates[0] externalProducers must be an array'],
    [x => { A(x).externalProducers[0] = null; }, 'AL_INPUT: aggregates[0] externalProducers[0] must be an object'],
    [x => { A(x).externalProducers[0].id = 'Bad_Id'; },
      'AL_INPUT: aggregates[0] externalProducers[0] id must be a lowercase kebab/snake producer id'],
    [x => { A(x).externalProducers[1].id = 'ext-paid'; },
      'AL_INPUT: aggregates[0] externalProducers[1] producer ext-paid is declared twice'],
    [x => { A(x).externalProducers[0].outputType = { form: 'primitive', name: 'float' }; },
      'AL_INPUT: aggregates[0] externalProducers[0] outputType has unsupported primitive name: "float"'],
    [x => { A(x).externalProducers[0].outputType = { form: 'nominal', context: 'nope', name: 'Foo' }; },
      'AL_INPUT: aggregates[0] externalProducers[0] outputType nominal context nope has no package binding'],
    [x => { A(x).externalProducers[0].outputType = { form: 'tuple' }; },
      'AL_INPUT: aggregates[0] externalProducers[0] outputType has unsupported form: "tuple"'],
    [x => { A(x).externalProducers[0].outputType = null; },
      'AL_INPUT: aggregates[0] externalProducers[0] outputType must be a type tree'],
    [x => { A(x).externalProducers[0].source = { pointer: '/x' }; },
      'AL_INPUT: aggregates[0] externalProducers[0] source must carry a {document, pointer} knowledge source'],
  ]);
  exactError(() => aggLayer.checkInput(null), 'AL_INPUT: input must be an object');
});

// ---------- protocol-layer ----------
const prim = name => ({ form: 'primitive', name });
const nom = (context, name) => ({ form: 'nominal', context, name });
function plInput() {
  return {
    schemaVersion: 'truthsrc.protocol-layer-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }, { context: 'billing', package: 'example.billing' }],
    aggregates: [
      { context: 'shop', name: 'Order', source: src,
        commands: [
          { name: 'PlaceOrder', source: src, parameters: [
            { name: 'orderId', valueType: prim('string') },
            { name: 'amount', valueType: prim('decimal') },
            { name: 'quantity', valueType: prim('integer') },
            { name: 'rush', valueType: prim('boolean') },
            { name: 'money', valueType: nom('shop', 'Money') },
            { name: 'invoice', valueType: nom('billing', 'InvoiceRef') },
            { name: 'note', valueType: { form: 'optional', element: prim('string') } },
            { name: 'tags', valueType: { form: 'sequence', element: prim('string') } },
            { name: 'counts', valueType: { form: 'map', key: prim('string'), value: prim('integer') } },
            { name: 'type', valueType: prim('string') },
          ] },
          { name: 'ReserveStock', source: src, parameters: [
            { name: 'ctx', valueType: { form: 'tx-context', context: 'shop', payload: 'StockReservation' } },
            { name: 'otherCtx', valueType: { form: 'tx-context', context: 'billing', payload: 'PayReservation' } },
          ] },
          { name: 'Ping', source: src, parameters: [] },
        ],
        hosts: [
          { name: 'computeFee', command: 'PlaceOrder', outputType: prim('decimal'), source: src },
          { name: 'lookupMoney', command: 'PlaceOrder', outputType: nom('shop', 'Money'), source: src },
        ],
        reservations: ['orderStock', { reservations: 'orderPayment', payload: 'PaymentPayload' }],
        externalProducers: [
          { id: 'ext-paid', outputType: nom('billing', 'PaidPayload') },
        ] },
      { context: 'billing', name: 'Invoice', source: src,
        commands: [{ name: 'IssueInvoice', source: src, parameters: [
          { name: 'invoiceId', valueType: prim('string') }] }],
        hosts: [], externalProducers: [] },
    ],
  };
}

test('protocol-layer: rich render exact + negatives', () => {
  const files = protoLayer.renderProtocolLayerFiles(plInput());
  assert.equal(digest(files), 'aee914505de110120fa6eddb31a74e326feaf2b0d8ba3bc21cf74f23fcc61be9');
  assert.deepEqual(Object.keys(protoLayer.renderAll(plInput())), files.map(f => f.path));
  const neg = protoLayer.runNegatives(plInput());
  assert.deepEqual(neg.failures, []);
  assert.equal(neg.rejected, neg.expected);
  assert.deepEqual([protoLayer.family.id, protoLayer.family.familyNumber], ['protocol-layer', 7]);
});

test('protocol-layer: validation matrix', () => {
  const A = x => x.aggregates[0];
  matrix(protoLayer.checkInput, plInput(), [
    [x => { x.schemaVersion = 'v2'; }, 'PL_INPUT: unsupported schemaVersion: "v2"'],
    [x => { x.packages = []; }, 'PL_INPUT: packages must be a nonempty array'],
    [x => { x.packages[0] = []; }, 'PL_INPUT: packages[0] must be an object'],
    [x => { x.packages[1].context = 'shop'; }, 'PL_INPUT: packages[1] context shop is bound twice'],
    [x => { x.packages[0].package = 'example.type'; }, 'PL_INPUT: packages[0] package must be a dotted lowercase-root Scala package'],
    [x => { x.aggregates = []; }, 'PL_INPUT: aggregates must be a nonempty array'],
    [x => { A(x).context = 'nope'; }, 'PL_INPUT: aggregates[0] context nope has no package binding'],
    [x => { A(x).name = 'Bad-Name'; }, 'PL_INPUT: aggregates[0] name must be a safe Scala identifier'],
    [x => { x.aggregates[1].context = 'shop'; x.aggregates[1].name = 'Order'; },
      'PL_INPUT: aggregates[1] aggregate Order is declared twice in context shop'],
    [x => { A(x).source = { document: '', pointer: '/x' }; },
      'PL_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source'],
    [x => { A(x).commands = []; }, 'PL_INPUT: aggregates[0] commands must be a nonempty array'],
    [x => { A(x).commands[0] = null; }, 'PL_INPUT: aggregates[0] commands[0] must be an object'],
    [x => { A(x).commands[1].name = 'PlaceOrder'; }, 'PL_INPUT: aggregates[0] commands[1] command PlaceOrder is declared twice'],
    [x => { A(x).commands[0].parameters = null; }, 'PL_INPUT: aggregates[0] commands[0] parameters must be an array'],
    [x => { A(x).commands[0].parameters[0] = null; }, 'PL_INPUT: aggregates[0] commands[0] parameters[0] must be an object'],
    [x => { A(x).commands[0].parameters[1].name = 'orderId'; },
      'PL_INPUT: aggregates[0] commands[0] parameters[1] parameter orderId is declared twice'],
    [x => { A(x).commands[0].parameters[0].valueType = prim('float'); },
      'PL_INPUT: aggregates[0] commands[0] parameters[0] valueType has unsupported primitive name: "float"'],
    [x => { A(x).commands[0].parameters[0].valueType = nom('nope', 'Foo'); },
      'PL_INPUT: aggregates[0] commands[0] parameters[0] valueType nominal context nope has no package binding'],
    [x => { A(x).commands[0].parameters[0].valueType = { form: 'optional', element: prim('float') }; },
      'PL_INPUT: aggregates[0] commands[0] parameters[0] valueType element has unsupported primitive name: "float"'],
    [x => { A(x).commands[0].parameters[0].valueType = { form: 'map', key: prim('string'), value: { form: 'tuple' } }; },
      'PL_INPUT: aggregates[0] commands[0] parameters[0] valueType map value has unsupported form: "tuple"'],
    [x => { A(x).commands[1].parameters[0].valueType = { form: 'tx-context', context: 'nope', payload: 'P' }; },
      'PL_INPUT: aggregates[0] commands[1] parameters[0] valueType tx-context context nope has no package binding'],
    [x => { A(x).hosts = null; }, 'PL_INPUT: aggregates[0] hosts must be an array'],
    [x => { A(x).hosts[0] = null; }, 'PL_INPUT: aggregates[0] hosts[0] must be an object'],
    [x => { A(x).hosts[1].name = 'computeFee'; }, 'PL_INPUT: aggregates[0] hosts[1] host computeFee is declared twice'],
    [x => { A(x).hosts[0].command = 'Nope'; }, 'PL_INPUT: aggregates[0] hosts[0] command Nope is not declared on aggregate Order'],
    [x => { A(x).hosts[0].outputType = { form: 'tuple' }; },
      'PL_INPUT: aggregates[0] hosts[0] outputType has unsupported form: "tuple"'],
    [x => { A(x).reservations = 'x'; }, 'PL_INPUT: aggregates[0] reservations must be an array'],
    [x => { A(x).reservations = ['dup', 'dup']; }, 'PL_INPUT: aggregates[0] reservations dup is declared twice'],
    [x => { A(x).reservations = [{ reservations: 'okName', payload: 'bad-name' }]; },
      'PL_INPUT: aggregates[0] reservations[0].payload must be a safe Scala identifier'],
    [x => { A(x).commands.push({ name: 'QueryOrderStockReservation', source: src, parameters: [] }); },
      'PL_INPUT: aggregates[0] reservations query command QueryOrderStockReservation collides with a declared command'],
    [x => { A(x).externalProducers = null; }, 'PL_INPUT: aggregates[0] externalProducers must be an array'],
    [x => { A(x).externalProducers[0].id = 'Bad'; },
      'PL_INPUT: aggregates[0] externalProducers[0] id must be a lowercase kebab/snake producer id'],
    [x => { A(x).externalProducers.push({ id: 'ext-paid', outputType: prim('string') }); },
      'PL_INPUT: aggregates[0] externalProducers[1] producer ext-paid is declared twice'],
  ]);
  exactError(() => protoLayer.checkInput(null), 'PL_INPUT: input must be an object');
});

// ---------- domain-entity ----------
function deInput() {
  const f = (name, type, def) => ({ name, type, default: def, source: src });
  return {
    schemaVersion: 'truthsrc.domain-entity-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }, { context: 'billing', package: 'example.billing' }],
    aggregates: [
      { context: 'shop', name: 'Order', source: src, idField: 'orderId', typedId: true,
        entityIdFields: ['tenantId', 'orderId'],
        fields: [
          f('orderId', prim('string'), { kind: 'string', value: '' }),
          f('tenantId', prim('string'), { kind: 'string', value: 't-1' }),
          f('quantity', prim('integer'), { kind: 'integer', value: '0' }),
          f('amount', prim('decimal'), { kind: 'decimal', value: '0.00' }),
          f('rush', prim('boolean'), { kind: 'boolean', value: false }),
          f('status', { form: 'sealed-enum', name: 'Status', values: [
            { name: 'Open', wire: 'open' }, { name: 'Closed', wire: 'closed' }] },
            { kind: 'sealed-enum', value: 'open' }),
          f('money', nom('shop', 'Money'), { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: '0.00', unit: 'CNY' }),
          f('price', nom('billing', 'Price'), { kind: 'nominal-exact-decimal', context: 'billing', name: 'Price', amount: '1.5' }),
          f('sku', nom('shop', 'Sku'), { kind: 'nominal-wrapper', context: 'shop', name: 'Sku', inner: { kind: 'string', value: 's-1' } }),
          f('address', nom('shop', 'Address'), { kind: 'nominal-record', context: 'shop', name: 'Address',
            args: [{ kind: 'string', value: 'Beijing' }, { kind: 'integer', value: '100000' }] }),
          f('note', { form: 'optional', element: prim('string') }, { kind: 'optional', present: false }),
          f('coupon', { form: 'optional', element: prim('string') }, { kind: 'optional', present: true, value: { kind: 'string', value: 'C1' } }),
          f('tags', { form: 'sequence', element: prim('string') },
            { kind: 'sequence', elements: [{ kind: 'string', value: 'a' }] }),
          f('counts', { form: 'map', key: prim('string'), value: prim('integer') },
            { kind: 'map', entries: [{ key: { kind: 'string', value: 'k' }, value: { kind: 'integer', value: '2' } }] }),
          f('type', prim('string'), { kind: 'string', value: 'standard' }),
        ],
        events: [
          { name: 'OrderPlaced', source: src, slots: [
            { name: 'orderId', valueType: prim('string') },
            { name: 'amount', valueType: prim('decimal') },
            { name: 'money', valueType: nom('shop', 'Money') },
            { name: 'invoice', valueType: nom('billing', 'InvoiceRef') },
            { name: 'note', valueType: { form: 'optional', element: prim('string') } },
          ] },
          { name: 'OrderPinged', source: src, slots: [] },
        ] },
      { context: 'billing', name: 'Invoice', source: src,
        fields: [f('invoiceId', prim('string'), { kind: 'string', value: '' })],
        events: [] },
    ],
  };
}

test('domain-entity: rich render exact', () => {
  const files = domainEntity.renderDomainEntityFiles(deInput());
  assert.equal(digest(files), '4b1ea45284a19476f54aa7a0e5baf309d7cad6eae8e1e2d717acafd95ef1f45e');
  assert.deepEqual(Object.keys(domainEntity.family.renderAll(deInput())), files.map(f => f.path));
  assert.deepEqual([domainEntity.family.id, domainEntity.family.familyNumber], ['domain-entity', 2]);
  const untyped = deInput(); delete untyped.aggregates[0].typedId; delete untyped.aggregates[0].entityIdFields;
  assert.equal(digest(domainEntity.renderDomainEntityFiles(untyped)), 'bbe434bfe55d2e55a0e592c72d689fdbe2de40cbff50469ff3d40fed558a3b12');
});

test('domain-entity: validation matrix', () => {
  const A = x => x.aggregates[0]; const F0 = x => x.aggregates[0].fields[0];
  matrix(domainEntity.family.checkInput, deInput(), [
    [x => { x.schemaVersion = 'v2'; }, 'DE_INPUT: unsupported schemaVersion: "v2"'],
    [x => { x.packages = []; }, 'DE_INPUT: packages must be a nonempty array'],
    [x => { x.packages[1].context = 'shop'; }, 'DE_INPUT: packages[1] context shop is bound twice'],
    [x => { x.packages[0].package = 'example.type'; }, 'DE_INPUT: packages[0] package must be a dotted lowercase-root Scala package'],
    [x => { x.aggregates = []; }, 'DE_INPUT: aggregates must be a nonempty array'],
    [x => { A(x).context = 'nope'; }, 'DE_INPUT: aggregates[0] context nope has no package binding'],
    [x => { x.aggregates[1].context = 'shop'; x.aggregates[1].name = 'Order'; },
      'DE_INPUT: aggregates[1] aggregate Order is declared twice in context shop'],
    [x => { A(x).typedId = 'yes'; }, 'DE_INPUT: aggregates[0] typedId must be a boolean'],
    [x => { A(x).entityIdFields = ['only']; },
      'DE_INPUT: aggregates[0] entityIdFields must declare at least two fields (composite entityId)'],
    [x => { A(x).entityIdFields = ['ok', 'bad-name']; },
      'DE_INPUT: aggregates[0] entityIdFields[1] must be a safe Scala identifier'],
    [x => { A(x).fields = []; }, 'DE_INPUT: aggregates[0] fields must be a nonempty array'],
    [x => { A(x).fields[1].name = 'orderId'; }, 'DE_INPUT: aggregates[0] fields[1] field orderId is declared twice'],
    [x => { F0(x).type = prim('float'); }, 'DE_INPUT: aggregates[0] fields[0] type has unsupported primitive name: "float"'],
    [x => { F0(x).type = nom('nope', 'Foo'); }, 'DE_INPUT: aggregates[0] fields[0] type nominal context nope has no package binding'],
    [x => { F0(x).type = { form: 'sealed-enum', name: 'Status', values: [] }; },
      'DE_INPUT: aggregates[0] fields[0] type sealed-enum values must be a nonempty array'],
    [x => { A(x).fields[5].type.values[1].wire = 'open'; },
      'DE_INPUT: aggregates[0] fields[5] type sealed-enum wire "open" is declared twice'],
    [x => { A(x).fields[5].default = { kind: 'sealed-enum', value: 'nope' }; },
      'DE_INPUT: aggregates[0] fields[5] sealed-enum default "nope" is outside declared values'],
    [x => { A(x).fields[5].default = { kind: 'string', value: 'open' }; },
      'DE_INPUT: aggregates[0] fields[5] sealed-enum default "open" is outside declared values'],
    [x => { F0(x).default = { kind: 'string', value: 7 }; },
      'DE_INPUT: aggregates[0] fields[0] default string literal must carry a string value'],
    [x => { F0(x).default = { kind: 'sealed-enum', value: '' }; },
      'DE_INPUT: aggregates[0] fields[0] default sealed-enum literal must carry a wire string value'],
    [x => { F0(x).default = { kind: 'boolean', value: 'true' }; },
      'DE_INPUT: aggregates[0] fields[0] default boolean literal must carry a boolean value'],
    [x => { F0(x).default = { kind: 'integer', value: '1.5' }; },
      'DE_INPUT: aggregates[0] fields[0] default integer literal must carry a digit string'],
    [x => { F0(x).default = { kind: 'decimal', value: 'x' }; },
      'DE_INPUT: aggregates[0] fields[0] default decimal literal must carry a numeric string'],
    [x => { F0(x).default = { kind: 'nominal-wrapper', context: 'nope', name: 'Sku', inner: { kind: 'string', value: 's' } }; },
      'DE_INPUT: aggregates[0] fields[0] default nominal context nope has no package binding'],
    [x => { F0(x).default = { kind: 'nominal-exact-decimal', context: 'shop', name: 'Price', amount: 'x' }; },
      'DE_INPUT: aggregates[0] fields[0] default exact decimal amount must be numeric string'],
    [x => { F0(x).default = { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: 'x', unit: 'CNY' }; },
      'DE_INPUT: aggregates[0] fields[0] default exact unit-decimal amount must be numeric string'],
    [x => { F0(x).default = { kind: 'nominal-exact-unit-decimal', context: 'shop', name: 'Money', amount: '1', unit: '' }; },
      'DE_INPUT: aggregates[0] fields[0] default exact unit-decimal unit must be nonempty text'],
    [x => { F0(x).default = { kind: 'nominal-record', context: 'shop', name: 'Address', args: [] }; },
      'DE_INPUT: aggregates[0] fields[0] default nominal record args must be nonempty array'],
    [x => { F0(x).default = { kind: 'optional', present: 'yes' }; },
      'DE_INPUT: aggregates[0] fields[0] default optional literal must carry boolean present'],
    [x => { F0(x).default = { kind: 'sequence', elements: null }; },
      'DE_INPUT: aggregates[0] fields[0] default sequence literal must carry elements array'],
    [x => { F0(x).default = { kind: 'map', entries: null }; },
      'DE_INPUT: aggregates[0] fields[0] default map literal must carry entries array'],
    [x => { F0(x).default = { kind: 'map', entries: [null] }; },
      'DE_INPUT: aggregates[0] fields[0] default.entries[0] must be an object'],
    [x => { F0(x).default = { kind: 'wat' }; },
      'DE_INPUT: aggregates[0] fields[0] default has unsupported literal kind: "wat"'],
    [x => { F0(x).default = null; }, 'DE_INPUT: aggregates[0] fields[0] default must be a literal AST object'],
    [x => { A(x).events = null; }, 'DE_INPUT: aggregates[0] events must be an array'],
    [x => { A(x).events[1].name = 'OrderPlaced'; }, 'DE_INPUT: aggregates[0] events[1] event OrderPlaced is declared twice'],
    [x => { A(x).events[0].slots = null; }, 'DE_INPUT: aggregates[0] events[0] slots must be an array'],
    [x => { A(x).events[0].slots[1].name = 'orderId'; },
      'DE_INPUT: aggregates[0] events[0] slots[1] slot orderId is declared twice'],
    [x => { A(x).events[0].slots[0].valueType = { form: 'tuple' }; },
      'DE_INPUT: aggregates[0] events[0] slots[0] valueType has unsupported form: "tuple"'],
  ]);
  exactError(() => domainEntity.family.checkInput(null), 'DE_INPUT: input must be an object');
});

// ---------- aggregate-invariant-rules ----------
function irInput() {
  const ref = (scope, name) => ({ op: 'ref', scope, name });
  return {
    schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
    packages: [{ context: 'shop', package: 'example.shop' }, { context: 'billing', package: 'example.billing' }],
    aggregates: [
      { context: 'shop', aggregate: 'Order', package: 'example.shop', name: 'Order', source: src,
        commands: [
          { command: 'PlaceOrder', source: src,
            parameters: [
              { name: 'orderId', valueType: prim('string') },
              { name: 'amount', valueType: prim('decimal') },
              { name: 'money', valueType: nom('shop', 'Money') },
              { name: 'invoice', valueType: nom('billing', 'InvoiceRef') },
              { name: 'note', valueType: { form: 'optional', element: prim('string') } },
              { name: 'tags', valueType: { form: 'sequence', element: prim('string') } },
              { name: 'counts', valueType: { form: 'map', key: prim('string'), value: prim('integer') } },
              { name: 'reservation', valueType: nom('shop', 'OrderReservation'),
                accessors: [{ name: 'resAmount', valueType: prim('decimal'), path: 'amount.value' }] },
            ],
            guards: [
              { source: src, text: '!(p.amount > BigDecimal(0))', comment: 'amount must be positive\nsecond line',
                outcome: { kind: 'reject', code: 'BAD_AMOUNT', message: 'amount must be positive' } },
              { source: src, text: 'state.status == "closed"',
                outcome: { kind: 'reject', code: 'CLOSED' } },
              { source: src, text: '!(state.orderId.isEmpty && p.orderId == state.orderId)',
                outcome: { kind: 'succeed-empty' } },
            ],
            emitGuard: { text: 'state.status == "open"', source: src },
            events: [
              { name: 'OrderPlaced', slots: [
                { producer: ref('parameter', 'orderId') },
                { producer: ref('state-field', 'status') },
                { producer: ref('event-slot', 'amount') },
                { producer: { op: 'literal', value: 'placed', valueType: prim('string') } },
                { producer: { op: 'literal', value: true, valueType: prim('boolean') } },
                { producer: { op: 'literal', value: '3', valueType: prim('integer') } },
                { producer: { op: 'literal', value: '1.50', valueType: prim('decimal') } },
                { producer: { op: 'literal', value: { present: true, value: 'n' },
                    valueType: { form: 'optional', element: prim('string') } } },
                { producer: { op: 'literal', value: { present: false },
                    valueType: { form: 'optional', element: prim('string') } } },
                { producer: { op: 'literal', value: ['a', 'b'],
                    valueType: { form: 'sequence', element: prim('string') } } },
                { producer: { op: 'literal', value: [{ key: 'k', value: '2' }],
                    valueType: { form: 'map', key: prim('string'), value: prim('integer') } } },
                { producer: { op: 'host', name: 'ComputeFee' } },
                { producer: { op: 'host', name: 'State' } },
                { producer: { op: 'member', argument: ref('parameter', 'money'), member: 'amount' } },
                { producer: { op: 'map-get', map: ref('parameter', 'counts'), key: ref('parameter', 'orderId') } },
                { producer: { op: 'add', arithmetic: 'primitive', left: ref('parameter', 'amount'), right: ref('state-field', 'balance') } },
                { producer: { op: 'subtract', arithmetic: 'nominal', left: ref('parameter', 'money'), right: ref('parameter', 'money') } },
              ] },
            ] },
          { command: 'Ping', source: src, parameters: [], guards: [],
            events: [{ name: 'OrderPinged', slots: [] }] },
        ],
        eventPostconditions: [
          { event: 'OrderPlaced', checks: [
            { slot: 'orderId', kind: 'non-null', code: 'NULL_ID', message: 'id required' },
            { slot: 'note.text', kind: 'non-empty-text', code: 'EMPTY_NOTE', message: 'note required' },
            { slot: 'sku', kind: 'non-empty-nominal-text', code: 'EMPTY_SKU', message: 'sku required' },
          ] },
        ] },
      { context: 'billing', aggregate: 'Invoice', package: 'example.billing', name: 'Invoice', source: src,
        commands: [{ command: 'IssueInvoice', source: src,
          parameters: [{ name: 'invoiceId', valueType: prim('string') }],
          guards: [], events: [{ name: 'InvoiceIssued', slots: [{ producer: ref('parameter', 'invoiceId') }] }] }] },
    ],
  };
}

test('invariant-rules: rich render exact + negatives', () => {
  const files = invRules.renderInvariantRuleFiles(irInput());
  assert.equal(digest(files), '1f920633228a86da6436dbc3167463d8d7adc40946451053c7b4847ed4433e1b');
  assert.deepEqual(Object.keys(invRules.family.renderAll(irInput())), files.map(f => f.path));
  assert.deepEqual(invRules.runNegatives(irInput()), { expected: 15, rejected: 15, failures: [] });
  assert.deepEqual([invRules.family.id, invRules.family.familyNumber], ['aggregate-invariant-rules', 45]);
});

test('invariant-rules: validation matrix', () => {
  const A = x => x.aggregates[0]; const C = x => x.aggregates[0].commands[0];
  matrix(invRules.family.checkInput, irInput(), [
    [x => { x.schemaVersion = 'v2'; }, 'RULES_INPUT: unsupported schemaVersion: "v2"'],
    [x => { x.packages = []; }, 'RULES_INPUT: packages must be a nonempty array'],
    [x => { x.packages[1].context = 'shop'; }, 'RULES_INPUT: packages[1] duplicate package binding for context shop'],
    [x => { x.packages[0].package = 'example.type'; }, 'RULES_INPUT: packages[0] package must be a dotted lowercase-root Scala package'],
    [x => { x.aggregates = []; }, 'RULES_INPUT: aggregates must be a nonempty array'],
    [x => { A(x).aggregate = 'Bad Name'; }, 'RULES_INPUT: aggregates[0] aggregate must be a safe Scala identifier'],
    [x => { A(x).package = 'Example.Shop'; }, 'RULES_INPUT: aggregates[0] package must be a dotted lowercase-root Scala package'],
    [x => { A(x).commands = null; }, 'RULES_INPUT: aggregates[0] commands must be an array'],
    [x => { C(x).command = 'bad-name'; }, 'RULES_INPUT: aggregates[0].commands[0] command must be a safe Scala identifier'],
    [x => { C(x).emitGuard = 'x'; }, 'RULES_INPUT: aggregates[0].commands[0] emitGuard must be an object'],
    [x => { C(x).emitGuard.text = ''; }, 'RULES_INPUT: aggregates[0].commands[0] emitGuard text must be nonempty text'],
    [x => { C(x).parameters = null; }, 'RULES_INPUT: aggregates[0].commands[0] parameters must be an array'],
    [x => { C(x).parameters[1].name = 'orderId'; },
      'RULES_INPUT: aggregates[0].commands[0] parameters[1] duplicate parameter orderId'],
    [x => { C(x).parameters[0].valueType = prim('float'); },
      'RULES_INPUT: aggregates[0].commands[0] parameters[0] valueType unsupported primitive: "float"'],
    [x => { C(x).parameters[0].valueType = nom('nope', 'Foo'); },
      'RULES_INPUT: aggregates[0].commands[0] parameters[0] valueType unbound context: nope'],
    [x => { C(x).parameters[0].valueType = { form: 'tuple' }; },
      'RULES_INPUT: aggregates[0].commands[0] parameters[0] valueType unsupported type form: "tuple"'],
    [x => { C(x).parameters[7].accessors = null; },
      'RULES_INPUT: aggregates[0].commands[0] parameters[7] accessors must be an array'],
    [x => { C(x).parameters[7].accessors[0].path = 'bad-path'; },
      'RULES_INPUT: aggregates[0].commands[0] parameters[7] accessors[0] path must be a dotted member path'],
    [x => { C(x).guards = null; }, 'RULES_INPUT: aggregates[0].commands[0] guards must be an array'],
    [x => { C(x).guards[0].text = ''; }, 'RULES_INPUT: aggregates[0].commands[0] guards[0] text must be nonempty text'],
    [x => { C(x).guards[0].comment = 'a\r\nb'; },
      'RULES_INPUT: aggregates[0].commands[0] guards[0] comment must not contain carriage returns'],
    [x => { C(x).guards[0].outcome = null; }, 'RULES_INPUT: aggregates[0].commands[0] guards[0] outcome required'],
    [x => { C(x).guards[0].outcome = { kind: 'retry' }; },
      'RULES_INPUT: aggregates[0].commands[0] guards[0] outcome kind must be reject or succeed-empty'],
    [x => { C(x).guards[0].outcome = { kind: 'reject', code: '' }; },
      'RULES_INPUT: aggregates[0].commands[0] guards[0] reject code must be nonempty text'],
    [x => { C(x).guards[0].outcome = { kind: 'reject', code: 'X', message: '' }; },
      'RULES_INPUT: aggregates[0].commands[0] guards[0] reject message must be nonempty text'],
    [x => { C(x).events = []; }, 'RULES_INPUT: aggregates[0].commands[0] events must be a nonempty array'],
    [x => { C(x).events[0].slots = null; }, 'RULES_INPUT: aggregates[0].commands[0] events[0] slots must be an array'],
    [x => { C(x).events[0].slots[0].producer = { op: 'ref', scope: 'wat', name: 'x' }; },
      'RULES_INPUT: aggregates[0].commands[0] events[0] slots[0].producer invalid ref scope: "wat"'],
    [x => { C(x).events[0].slots[0].producer = { op: 'wat' }; },
      'RULES_INPUT: aggregates[0].commands[0] events[0] slots[0].producer unsupported expression op: "wat"'],
    [x => { C(x).events[0].slots[0].producer = null; },
      'RULES_INPUT: aggregates[0].commands[0] events[0] slots[0].producer must be an expression object'],
    [x => { C(x).events[0].slots[15].producer.arithmetic = 'wat'; },
      'RULES_INPUT: aggregates[0].commands[0] events[0] slots[15].producer arithmetic must be primitive or nominal'],
    [x => { A(x).eventPostconditions = null; }, 'RULES_INPUT: aggregates[0] eventPostconditions must be an array'],
    [x => { A(x).eventPostconditions[0].checks = []; },
      'RULES_INPUT: aggregates[0].eventPostconditions[0] checks must be a nonempty array'],
    [x => { A(x).eventPostconditions[0].checks[0].slot = 'bad-slot'; },
      'RULES_INPUT: aggregates[0].eventPostconditions[0] checks[0] slot must be an identifier or dotted member path'],
    [x => { A(x).eventPostconditions[0].checks[0].kind = 'wat'; },
      'RULES_INPUT: aggregates[0].eventPostconditions[0] checks[0] unsupported check kind: "wat"'],
    [x => { A(x).eventPostconditions[0].checks[0].code = ''; },
      'RULES_INPUT: aggregates[0].eventPostconditions[0] checks[0] code must be nonempty text'],
  ]);
  exactError(() => invRules.family.checkInput(null), 'RULES_INPUT: input must be an object');
});

// ---------- orchestration / interfaces pure helpers ----------
test('orchestration helpers: outcomes/grace/default literal matrix', () => {
  assert.deepEqual(normalizeStepOutcomes(null), [
    { code: 'ok', kind: 'success', action: 'continue' },
    { code: 'unknown', kind: 'unknown', action: 'manual-recovery' },
  ]);
  assert.deepEqual(normalizeStepOutcomes([]), normalizeStepOutcomes(null));
  assert.deepEqual(normalizeStepOutcomes('x'), normalizeStepOutcomes(null));
  assert.equal(digest(normalizeStepOutcomes([
    'ok', { code: 'denied', kind: 'failure', action: 'compensate' }, { name: 'retry' }, 7, null,
  ])), '4b41e9e357e51041b7338f0feaee059200cb749b7df481653ee0ea72093638a8');
  const grace = [[null, '0.seconds'], ['', '0.seconds'], ['5ms', '5.millis'], ['5 s', '5.seconds'],
    ['2sec', '2.seconds'], ['3seconds', '3.seconds'], ['4m', '4.minutes'], ['4min', '4.minutes'],
    ['4minutes', '4.minutes'], ['1h', '1.hours'], ['2hrs', '2.hours'], ['3d', '3.days'],
    ['3days', '3.days'], ['5w', '0.seconds'], ['-5s', '0.seconds'], ['1.5h', '0.seconds'],
    [' 10 Minutes ', '10.minutes']];
  for (const [input, expected] of grace) assert.equal(parseGraceWindowToScalaDuration(input), expected, String(input));
  const nominalIdx = {
    exactByName: new Map([['Money', {}]]),
    voByName: new Map([
      ['Address', { fields: [
        { name: 'city', resolvedType: { kind: 'string' } },
        { name: 'zip', resolvedType: { kind: 'int' } },
        { name: 'self', resolvedType: { kind: 'record', typeName: 'Address' } },
      ] }],
      ['Empty', {}],
    ]),
  };
  const dflt = (rt, param = 'x', id = 'orderId') => defaultScalaLiteralForType(rt, nominalIdx, param, id);
  assert.equal(dflt(null), '""');
  assert.equal(dflt(null, 'orderId'), 'entityId');
  assert.equal(dflt('string', 'orderId'), 'entityId');
  assert.equal(dflt({ kind: 'int' }), '0L');
  assert.equal(dflt({ kind: 'bool' }), 'false');
  assert.equal(dflt({ kind: 'decimal' }), 'BigDecimal(0)');
  assert.equal(dflt({ kind: 'string' }), '""');
  assert.equal(dflt({ kind: 'string' }, 'orderId'), 'entityId');
  assert.equal(dflt({ kind: 'optional', element: { kind: 'int' } }), 'None');
  assert.equal(dflt({ kind: 'sequence', element: { kind: 'int' } }), 'Vector.empty');
  assert.equal(dflt({ kind: 'map' }), 'Map.empty');
  assert.equal(dflt({ kind: 'record', typeName: 'Money' }), 'Money.Zero');
  assert.equal(dflt({ kind: 'record', typeName: 'Address' }), 'Address("", 0L, "")');
  assert.equal(dflt({ kind: 'record', typeName: 'Empty' }), 'Empty()');
  assert.equal(dflt({ kind: 'record', typeName: 'Unknown' }), '""');
  assert.equal(dflt({ kind: 'record' }), '""');
  assert.equal(dflt({ kind: 'wat' }), '""');
  assert.equal(toSnake('OrderItem'), 'order_item');
  assert.equal(toSnake('order-item'), 'order_item');
  assert.equal(toSnake(''), '');
});

test('orchestration derive: pipeline/effect specs exact', () => {
  const canonical = {
    structures: {
      pipelines: [
        { name: 'checkout-flow', description: 'Checkout', trigger: 'CheckoutStarted',
          admission: 'manual', stages: [
            'reserve-stock',
            { id: 'pay', name: 'Pay', target: 'Billing.Charge', compensation: 'Billing.Refund',
              outcomes: [{ code: 'ok', kind: 'success', action: 'continue' }] },
            { name: 'ship' },
            {},
          ] },
        { id: 'empty-flow', steps: [] },
        { name: 'obj-admission', admission: { max: 2 }, steps: ['only-step'] },
      ],
      effects: [
        { name: 'payment-gateway', protocol: 'three-phase', operations: ['charge', 'refund'] },
        { name: 'mailer' },
      ],
      stories: [{ name: 'Checkout', pins: ['receipt'], callerContract: { retryPolicy: 'three-phase-reconcile' } }],
    },
  };
  assert.equal(digest(derivePipelineSpecs(canonical)), '2f5ab51ca8a64f766b339da9f753f323113442cf850ec724937484b15478ecd4');
  assert.equal(digest(deriveEffectSpecs(canonical)), '9a1fd9a96e6f8e5fd2a7b3fda9bc52405991d6193617ecd5f98ad1b11be07630');
  assert.deepEqual(derivePipelineSpecs({}), []);
  assert.deepEqual(deriveEffectSpecs({ structures: { stories: [
    { name: 'A', pins: ['x'] }, { name: 'B', pins: [] }, { name: 'C' },
  ] } }), [{ name: 'AEffect', rawName: 'A', protocol: 'idempotent-pin',
              operations: ['pin', 'dispatch', 'reconcile'] }]);
  assert.deepEqual(deriveEffectSpecs({}), []);
});

test('interfaces helpers: dispVoFieldExpr and bridge arg matrix', () => {
  const nominal = new Map([['Money', { kind: 'exact' }]]);
  const cases = [
    [{ name: 'note', type: 'optional-string' }, 'toOpt(m.getOrElse("note", null), toStr)'],
    [{ name: 'note', type: 'Option[String]' }, 'toOpt(m.getOrElse("note", null), toStr)'],
    [{ name: 'qty', type: 'int' }, 'toLongVal(m.getOrElse("qty", 0L))'],
    [{ name: 'qty', type: 'Integer' }, 'toLongVal(m.getOrElse("qty", 0L))'],
    [{ name: 'qty', type: 'long' }, 'toLongVal(m.getOrElse("qty", 0L))'],
    [{ name: 'qty', type: 'int64' }, 'toLongVal(m.getOrElse("qty", 0L))'],
    [{ name: 'rush', type: 'bool' }, 'toBoolVal(m.getOrElse("rush", false))'],
    [{ name: 'rush', type: 'boolean' }, 'toBoolVal(m.getOrElse("rush", false))'],
    [{ name: 'amount', type: 'decimal(2)' }, 'toBigDecimalVal(m.getOrElse("amount", BigDecimal(0)))'],
    [{ name: 'amount', type: 'BigDecimal' }, 'toBigDecimalVal(m.getOrElse("amount", BigDecimal(0)))'],
    [{ name: 'amount', type: 'number' }, 'toBigDecimalVal(m.getOrElse("amount", BigDecimal(0)))'],
    [{ name: 'name', type: 'string' }, 'toStr(m.getOrElse("name", ""))'],
    [{ name: 'name' }, 'toStr(m.getOrElse("name", ""))'],
  ];
  for (const [field, expected] of cases) assert.equal(dispVoFieldExpr(field, nominal), expected, JSON.stringify(field));
  assert.equal(digest([
    dispVoFieldExpr({ name: 'qty', resolvedType: { kind: 'int' } }, nominal),
    dispVoFieldExpr({ name: 'amount', resolvedType: { kind: 'decimal' } }, nominal),
    dispVoFieldExpr({ name: 'money', resolvedType: { kind: 'record', typeName: 'Money' } }, nominal),
    dispVoFieldExpr({ name: 'note', resolvedType: { kind: 'optional', element: { kind: 'string' } } }, nominal),
  ]), '3922f0c63083c7eec156b7866ff390cdf2f957a2cefd44e6d9938853484ffa19');
  const bridge = [
    [{ name: 'qty', resolvedType: { kind: 'int' } }, { name: 'q', matched: true }, 'fallback', 'q'],
    [{ name: 'qty', resolvedType: { kind: 'int' } }, { name: 'q' }, 'fallback', 'toLongVal(q)'],
    [{ name: 'qty', resolvedType: { kind: 'int' } }, null, 'fallback', 'toLongVal(fallback)'],
    [{ name: 'qty', resolvedType: { kind: 'int' } }, null, null, 'toLongVal(qty)'],
    [{ name: 'rush', resolvedType: { kind: 'bool' } }, { name: 'r' }, null, 'toBoolVal(r)'],
    [{ name: 'amount', resolvedType: { kind: 'decimal' } }, { name: 'a' }, null, 'toBigDecimalVal(a)'],
    [{ name: 'money', resolvedType: { kind: 'record', typeName: 'Money' } }, { name: 'm' }, null, 'toMoney(m)'],
    [{ name: 'other', resolvedType: { kind: 'record', typeName: 'Other' } }, { name: 'o' }, null, 'toStr(o)'],
    [{ name: 'name' }, { name: 'n' }, null, 'toStr(n)'],
    [{ name: 'name', resolvedType: { kind: 'string' } }, { name: 'n' }, null, 'toStr(n)'],
  ];
  for (const [ep, tp, fallback, expected] of bridge) {
    assert.equal(renderBridgeExternCallArg(ep, tp, fallback, nominal), expected, JSON.stringify(ep));
  }
});

// ---------- canonical emitters ----------
function canonical() {
  const str = { kind: 'string' }; const dec = { kind: 'decimal', scale: 2 };
  const int = { kind: 'int' }; const bool = { kind: 'bool' };
  const fld = (name, resolvedType, extra = {}) => ({ name, type: 'String', resolvedType, ...extra });
  return {
    schemaVersion: 'co-arising.canonical-v2/v1',
    system: 'demo', context: 'shop', canonicalSha256: 'sha-mut-d',
    runtime: { sqlDialect: 'postgresql' },
    structures: {
      exactTypes: [], valueObjects: [], ports: [
        { name: 'OrderApi', operations: [{ name: 'place', parameters: [fld('orderId', str)] }] },
      ],
      aggregates: [
        { name: 'Order', aliases: ['order', 'state'], idField: 'orderId',
          stateFields: [
            fld('orderId', str, { defaultValue: '' }),
            fld('amount', dec, { defaultValue: '0.00' }),
            fld('quantity', int, { defaultValue: 0 }),
            fld('rush', bool, { defaultValue: false }),
            fld('note', { kind: 'optional', element: str }),
            fld('tags', { kind: 'sequence', element: str }),
          ],
          commands: [
            { name: 'PlaceOrder', produces: ['OrderPlaced'], parameters: [
              fld('orderId', str), fld('amount', dec), fld('quantity', int)] },
            { name: 'CancelOrder', produces: ['OrderCancelled'], parameters: [fld('orderId', str)] },
          ],
          events: [
            { name: 'OrderPlaced', fields: [fld('orderId', str), fld('amount', dec), fld('quantity', int)] },
            { name: 'OrderCancelled', fields: [fld('orderId', str)] },
          ] },
        { name: 'Stock', aliases: ['stock', 'state'], idField: 'sku',
          stateFields: [fld('sku', str, { defaultValue: '' }), fld('available', int, { defaultValue: 0 })],
          commands: [{ name: 'ReserveStock', produces: ['StockReserved'], parameters: [fld('sku', str), fld('quantity', int)] }],
          events: [{ name: 'StockReserved', fields: [fld('sku', str), fld('quantity', int)] }] },
      ],
      stories: [
        { name: 'PlaceOrderStory', parameters: [fld('orderId', str), fld('amount', dec), fld('quantity', int)],
          dispatches: ['Order.PlaceOrder'], pins: [], typedPipeline: true },
        { name: 'Fulfillment', ports: [], responses: [], pins: ['receipt'] },
      ],
      readModels: [
        { name: 'OrderSummaryView', sourceAggregate: 'Order', sourceEvents: ['OrderPlaced', 'OrderCancelled'],
          fields: [
            fld('orderId', str, { source: 'aggregateIdentity' }),
            fld('amount', dec, { source: 'stateField:amount' }),
            fld('quantity', int, { source: 'stateField:quantity' }),
          ] },
        { name: 'StockView', sourceAggregate: 'Stock', sourceEvents: ['StockReserved'],
          fields: [fld('sku', str, { source: 'aggregateIdentity' }),
                   fld('available', int, { source: 'stateField:available' })] },
      ],
      pipelines: [{ name: 'checkout-flow', stages: ['reserve-stock', { id: 'pay', target: 'Order.PlaceOrder' }] }],
      effects: [{ name: 'payment-gateway', operations: ['charge', 'reconcile'] }],
    },
    behaviors: [
      { target: 'PlaceOrderStory', layer: 'application', sourceFile: 'truth/place-order.ears',
        theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
        verification: { canonicalSha256: 'sha-mut-d' }, externs: [], axioms: [],
        testIr: { sha256: 'testir-mut-d', scenarios: [{
          kind: 'rule', command: 'OrderApi.place',
          examples: [
            { ruleId: 'P1', outcome: 'accept',
              actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' }],
              witness: { scalars: { orderId: 'o-1', amount: '10.00', quantity: 2 }, externs: {} } },
            { ruleId: 'P2', outcome: 'reject',
              actions: [{ kind: 'reject', modality: 'SHALL', code: 'ORDER_DENIED' }],
              witness: { scalars: { orderId: 'o-1', amount: '10.00', quantity: 2 }, externs: {} } },
          ] }] },
        rules: [
          { id: 'R1', triggerKind: 'event', command: 'Stock.StockReserved',
            actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' }] },
          { id: 'R2', triggerKind: 'event', command: 'Order.OrderPlaced',
            actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' }] },
        ] },
      { target: 'Fulfillment', layer: 'application',
        rules: [{ id: 'R3', triggerKind: 'event', command: 'Order.OrderCancelled',
          actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.PlaceOrder' }] }] },
      { target: 'Order', layer: 'domain', rules: [] },
    ],
    eventFolds: [],
  };
}

test('canonical emitters: rich suite digests exact', () => {
  const canon = canonical();
  assert.equal(digest(derivePolicySpecs(canon)), 'ffc84092a7af7e81226d126347ee3b191c969e3468c5673e22a8dcb1a27afd19');
  assert.equal(digest(emitV1PolicySuite(canon, { packageName: 'example.shop' })), 'c3007c71afa66057427dfe6812349896bfdfa5ce5d800b549418b1c7a9c05065');
  assert.equal(digest(emitV1ReadsideSuite(canon, { packageName: 'example.shop' })), 'a217e21598306f533a1b4403e94beab647b8142e1e02b445a695e6430bf00a39');
  assert.equal(digest(emitV1OrchestrationSuite(canon, { packageName: 'example.shop' })), '30e6399d6d15f07e37af1f396502213c8979e02a07013a09e11390eb770504be');
  assert.equal(digest(emitV1BlockC(canon, { packageName: 'example.shop' })), '3774186a711d64fbc305504f28104a21eda1dbb8e35b168cb913a060c701fd23');
  assert.equal(digest(emitV1BlockD(canon, { packageName: 'example.shop' })), '1cdca187ac388e19b5e39d8bc41fba183f3fcdcdee9bb4f226bb3bab06573d75');
  assert.equal(digest(emitV1ApiAuthSuite(canon, { packageName: 'example.shop' })), 'c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9');
  assert.equal(digest(emitStrictInterfacesAndAuthz(canon, 'example.shop', 'net.imadz.common')), 'c5d05291ca5f57c1b7f1aa6c63dbd7ce4b7a1d1f7ecd5c418957a35f2c00c4da');
});

test('canonical emitters: mysql and empty variants exact', () => {
  const my = canonical(); my.runtime = { sqlDialect: 'mysql' };
  assert.equal(digest(emitV1ReadsideSuite(my, { packageName: 'example.shop' })), '54c7e8f53416dc093876e80f21fcc6d5d589bc2ee0f61c2e44e877a65567f9a0');
  assert.equal(digest(emitV1BlockD(my, { packageName: 'example.shop' })), '49cc15b17ec996ac67a20ce23febd9bbad08318ba2f103d6895bee17c550194c');
  assert.equal(digest(emitV1PolicySuite(my, { packageName: 'example.shop' })), '739c54662af611fc8ab152a40dc08c2f3cbe481dac29a9b2f177597d7030c5ae');
  const empty = { system: 'demo', context: 'shop', structures: { aggregates: [], stories: [], readModels: [] }, behaviors: [] };
  assert.equal(digest(emitV1PolicySuite(empty, { packageName: 'example.shop' })), '56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d');
  assert.equal(digest(emitV1ReadsideSuite(empty, { packageName: 'example.shop' })), 'e65f6dc88c291040b8c2230286864dd96336b77aea3c0592cc81ece5ecc8903f');
  assert.equal(digest(emitV1OrchestrationSuite(empty, { packageName: 'example.shop' })), '490d99dec54e4f3c2a7510f9775dea5ed9a7fd9c89b3d75c558297cd13437ff1');
  assert.equal(digest(emitV1ApiAuthSuite(empty, { packageName: 'example.shop' })), 'c55e40e7b431f19ebb0b9b083a7cd47af88d8f23dc04c2527fc96b46bfa8cbc9');
  assert.deepEqual(derivePolicySpecs(empty), []);
  assert.deepEqual(derivePolicySpecs({}), []);
});

test('scala-domain plugin: generated tree digest exact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-d-domain-'));
  try {
    const out = scalaStrictCodegenPlugin.generate(canonical(), { outDir: dir, packageName: 'example.shop' });
    const contents = out.files.map(rel => { const rp = typeof rel === 'string' ? rel : rel.path; return [rp, fs.readFileSync(path.isAbsolute(rp) ? rp : path.join(dir, rp), 'utf8')]; });
    assert.equal(digest(contents), '0299af15f831ab32682b3973fbcf5c63fa767f37d735706b225189d831df93cc');
    assert.deepEqual([out.target, out.architecture, out.packageName, out.canonicalSha256],
      ['scala-strict', '1.0-strict-governance', 'example.shop', 'sha-mut-d']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-d-domain2-'));
  try {
    const out = scalaStrictCodegenPlugin.generate(canonical(),
      { outDir: dir2, packageName: 'example.shop', includeCommonKernel: false });
    const contents = out.files.map(rel => { const rp = typeof rel === 'string' ? rel : rel.path; return [rp, fs.readFileSync(path.isAbsolute(rp) ? rp : path.join(dir2, rp), 'utf8')]; });
    assert.equal(digest(contents), '01205d2c3ea301c7286f8fd6fc220148919937c62dace4f7a784e61cdfd87dfe');
  } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
});

test('readside fold/mapping helpers exact', () => {
  assert.equal(digest(resolveReadsideEventMappings(
    canonical().structures.readModels[0], canonical(), { packageName: 'example.shop' })), '4779a2cb1fff4a96366959507fd266d489422308d4c5eac2a034fca710af576f');
  const exprs = [
    { kind: 'var', name: 'amount' },
    { kind: 'arith', op: '+', left: { kind: 'var', name: 'amount' }, right: { kind: 'number', value: '1', scale: 0 } },
  ];
  for (const expr of exprs) {
    const out = compileReadsideFoldExpr(expr, {
      targetType: { kind: 'decimal', scale: 2 },
      evFields: [{ name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } }],
      rmFieldByStateField: new Map([['amount', 'amount']]),
      baseExpr: 'base', nominalIdx: null,
    });
    assert.equal(typeof out, 'string');
    assert.equal(digest(out), expr.kind === 'var' ? '47c1002265f4a4b1cbbe2b8bbeabbddf39b40c106752c150ff9194e1eb0c8907' : 'e71f175bfaaaccc8f665088a65030437607aab6da75c3188c5dcf704c21f7b33');
  }
});

test('collectAggregateHostFnDecls exact', () => {
  const agg = canonical().structures.aggregates[0];
  const behaviors = [{
    target: 'Order', layer: 'domain',
    rules: [{ id: 'R1', guardExpr: { kind: 'binary', op: 'and',
      left: { kind: 'compare', op: '>', left: { kind: 'host', name: 'fee', args: [{ kind: 'var', name: 'amount' }] },
              right: { kind: 'number', value: '0', scale: 0 } },
      right: { kind: 'host', name: 'allowed', args: [] } } }],
  }];
  assert.equal(digest(collectAggregateHostFnDecls(agg, behaviors, 'example.shop', null)), '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
  assert.deepEqual(collectAggregateHostFnDecls(agg, [], 'example.shop', null), []);
});

test('proto families: object guards and converter chunking exact', () => {
  exactError(() => serAdapter.checkInput(null), 'SA_INPUT: input must be an object');
  exactError(() => serAdapter.checkInput([]), 'SA_INPUT: input must be an object');
  exactError(() => serAdapter.checkInput('x'), 'SA_INPUT: input must be an object');
  exactError(() => protoConv.checkInput(null), 'PC_INPUT: input must be an object');
  exactError(() => protoConv.checkInput([]), 'PC_INPUT: input must be an object');
  exactError(() => protoConv.checkInput('x'), 'PC_INPUT: input must be an object');
  const big = pcInput();
  const template = big.contexts[0].valueObjects[0];
  big.contexts[0].valueObjects = Array.from({ length: 90 }, (_, i) => {
    const vo = structuredClone(template);
    vo.typeId = `Vo${i}`; vo.poName = `Vo${i}PO`;
    vo.sources = [{ document: 'truth.yaml', pointer: `/vo/${i}` }];
    return vo;
  });
  const files = protoConv.renderProtoConverterFiles(big);
  assert.deepEqual(files.map(f => f.path), ['app/example/shop/infrastructure/persistence/converters/SharedValueGroup0ProtoConverters.scala','app/example/shop/infrastructure/persistence/converters/SharedValueGroup1ProtoConverters.scala','app/example/shop/infrastructure/persistence/converters/SharedValueGroup2ProtoConverters.scala','app/example/shop/infrastructure/persistence/converters/SharedValueProtoConverters.scala','app/example/shop/infrastructure/persistence/converters/OrderProtoConverters.scala','app/example/shop/infrastructure/persistence/converters/DomainConverters.scala']);
  assert.equal(digest(files), 'e05009967f69c0547eb1760673b9ba62adc783aad5113ccd7261516de0cf5b03');
});

test('aggregate/protocol layer: guard and own-values variants exact', () => {
  const A = x => x.aggregates[0];
  exactError(() => aggLayer.checkInput('x'), 'AL_INPUT: input must be an object');
  exactError(() => aggLayer.checkInput([]), 'AL_INPUT: input must be an object');
  exactError(() => protoLayer.checkInput('x'), 'PL_INPUT: input must be an object');
  exactError(() => protoLayer.checkInput([]), 'PL_INPUT: input must be an object');
  matrix(aggLayer.checkInput, alInput(), [
    [x => { x.packages[0] = 'x'; }, 'AL_INPUT: packages[0] must be an object'],
    [x => { x.aggregates[0] = 'x'; }, 'AL_INPUT: aggregates[0] must be an object'],
    [x => { x.aggregates[0] = []; }, 'AL_INPUT: aggregates[0] must be an object'],
    [x => { A(x).source = 'x'; }, 'AL_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source'],
    [x => { A(x).source = []; }, 'AL_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source'],
    [x => { A(x).commands[0] = 'x'; }, 'AL_INPUT: aggregates[0] commands[0] must be an object'],
    [x => { A(x).commands[0] = []; }, 'AL_INPUT: aggregates[0] commands[0] must be an object'],
    [x => { A(x).reservations = [42]; }, 'AL_INPUT: aggregates[0] reservations[0].reservations must be nonempty text'],
    [x => { A(x).reservations = [[]]; }, 'AL_INPUT: aggregates[0] reservations[0].reservations must be nonempty text'],
    [x => { A(x).externalProducers[0] = 'x'; }, 'AL_INPUT: aggregates[0] externalProducers[0] must be an object'],
    [x => { A(x).externalProducers[0].outputType = 'x'; },
      'AL_INPUT: aggregates[0] externalProducers[0] outputType must be a type tree'],
    [x => { A(x).externalProducers[0].outputType = []; },
      'AL_INPUT: aggregates[0] externalProducers[0] outputType must be a type tree'],
    [x => { A(x).externalProducers[0].outputType = { form: 'sequence', element: prim('float') }; },
      'AL_INPUT: aggregates[0] externalProducers[0] outputType element has unsupported primitive name: "float"'],
  ]);
  matrix(protoLayer.checkInput, plInput(), [
    [x => { x.packages[0] = 'x'; }, 'PL_INPUT: packages[0] must be an object'],
    [x => { x.aggregates[0] = 'x'; }, 'PL_INPUT: aggregates[0] must be an object'],
    [x => { x.aggregates[0] = []; }, 'PL_INPUT: aggregates[0] must be an object'],
    [x => { A(x).source = 'x'; }, 'PL_INPUT: aggregates[0] source must carry a {document, pointer} knowledge source'],
    [x => { A(x).commands[0] = 'x'; }, 'PL_INPUT: aggregates[0] commands[0] must be an object'],
    [x => { A(x).commands[0].parameters[0] = 'x'; },
      'PL_INPUT: aggregates[0] commands[0] parameters[0] must be an object'],
    [x => { A(x).commands[0].parameters[0].valueType = 'x'; },
      'PL_INPUT: aggregates[0] commands[0] parameters[0] valueType must be a type tree'],
    [x => { A(x).commands[0].parameters[0].valueType = []; },
      'PL_INPUT: aggregates[0] commands[0] parameters[0] valueType must be a type tree'],
    [x => { A(x).hosts[0] = 'x'; }, 'PL_INPUT: aggregates[0] hosts[0] must be an object'],
    [x => { A(x).reservations = [42]; }, 'PL_INPUT: aggregates[0] reservations[0].reservations must be nonempty text'],
    [x => { A(x).externalProducers[0] = 'x'; }, 'PL_INPUT: aggregates[0] externalProducers[0] must be an object'],
    [x => { A(x).externalProducers[0] = []; }, 'PL_INPUT: aggregates[0] externalProducers[0] must be an object'],
    [x => { A(x).context = ''; }, 'PL_INPUT: aggregates[0] context must be nonempty text'],
    [x => { A(x).context = 42; }, 'PL_INPUT: aggregates[0] context must be nonempty text'],
  ]);
  const own = plInput();
  own.aggregates[0].commands = [
    { name: 'Four', source: src, parameters: [
      { name: 'a', valueType: prim('string') }, { name: 'b', valueType: prim('integer') },
      { name: 'c', valueType: prim('boolean') }, { name: 'd', valueType: prim('decimal') }] },
    { name: 'Five', source: src, parameters: [
      { name: 'a', valueType: prim('string') }, { name: 'b', valueType: prim('integer') },
      { name: 'c', valueType: prim('boolean') }, { name: 'd', valueType: prim('decimal') },
      { name: 'e', valueType: prim('string') }] },
    { name: 'Wrapped', source: src, parameters: [
      { name: 'optMoney', valueType: { form: 'optional', element: nom('shop', 'Money') } },
      { name: 'seqMoney', valueType: { form: 'sequence', element: nom('shop', 'Money') } },
      { name: 'mapMoney', valueType: { form: 'map', key: prim('string'), value: nom('shop', 'Money') } },
      { name: 'keyMoney', valueType: { form: 'map', key: nom('shop', 'Money'), value: prim('string') } },
      { name: 'other', valueType: nom('billing', 'InvoiceRef') },
      { name: 'otherCtx', valueType: { form: 'tx-context', context: 'billing', payload: 'PayReservation' } },
    ] },
  ];
  own.aggregates[0].hosts = [];
  assert.equal(digest(protoLayer.renderProtocolLayerFiles(own)), '438669a86f073e574d2389956b96f2ecc840db30be41a50fe9c75b19f87d08a8');
  const noProdAl = alInput();
  for (const a of noProdAl.aggregates) a.externalProducers = [];
  assert.deepEqual(aggLayer.runNegatives(noProdAl).failures, []);
  const noProdPl = plInput();
  for (const a of noProdPl.aggregates) a.externalProducers = [];
  assert.deepEqual(protoLayer.runNegatives(noProdPl).failures, [
    'duplicate-external-producer-id', 'invalid-external-producer-id',
    'invalid-external-producer-output-type'].map(name => ({ name,
      reason: "wrong error code: Cannot read properties of undefined (reading 'externalProducers')" })));
});

test('canonical emitters: postgres/routes/exact-types variant exact', () => {
  const c = canonical();
  c.structures.writeAuthority = 'postgres-outbox';
  c.structures.outboxTopic = 'order-events';
  c.structures.stateApi = true;
  c.structures.exactTypes = [
    { name: 'Money', form: 'unit-decimal', scale: 2 },
    { name: 'Price', form: 'unit-decimal', amountField: 'amt', unitField: 'ccy', scale: 0 },
    { name: 'Ratio', form: 'decimal', scale: 4 },
    { name: 'Score', form: 'decimal' },
  ];
  c.structures.valueObjects = [
    { name: 'Address', fields: [
      { name: 'city', type: 'String', resolvedType: { kind: 'string' } },
      { name: 'zip', type: 'String', resolvedType: { kind: 'string' } }] },
    { name: 'EmptyVo', fields: [] },
    { name: 'NoFieldsVo' },
  ];
  c.structures.externContracts = [{ name: 'Files', protocol: { transport: 'sftp' } }];
  c.structures.aggregates[0].tagCount = 8;
  c.structures.aggregates[0].identityField = 'orderId';
  c.structures.aggregates.push({ name: 'Ghost', aliases: ['ghost'], stateFields: [], commands: [], events: [] });
  c.structures.ports = [{ name: 'OrderApi', operations: [
    { name: 'getOrder', callerKind: 'human',
      authz: { mode: 'rbac', action: 'order:read', scope: 'tenant', allowedRoles: ['admin', 'ops'],
        bindPrincipal: [{ field: 'tenantId', from: 'tenant' }] },
      parameters: [{ name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
        { name: 'limit', type: 'Long', resolvedType: { kind: 'optional', element: { kind: 'int' } } }] },
    { name: 'ping', callerKind: 'anonymous', authz: { mode: 'public', action: 'order:ping' }, parameters: [] },
    { name: 'approve', callerKind: 'human',
      authz: { mode: 'external-pdp', action: 'order:approve', scope: 'global', policyRef: 'opa/order' },
      parameters: [{ name: 'orderId', type: 'String', resolvedType: { kind: 'string' } }] },
    { name: 'place', callerKind: 'human', parameters: [
      { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } }] },
  ] }];
  c.structures.stories[0].callerContract = { forbiddenUntrustedFields: ['tenantId', 'role'] };
  c.structures.stories[0].coversUseCases = ['UC1', 'UC2'];
  c.behaviors[0].axioms = [
    { actions: [
      { kind: 'supply', modality: 'SHALL_NOT', fields: ['isAdmin'] },
      { kind: 'supply', modality: 'SHALL', fields: ['ignored'] },
      { kind: 'dispatch', modality: 'SHALL_NOT', fields: ['ignored2'] }] },
    {},
  ];
  c.behaviors[0].rules.push(
    { id: 'R4', triggerKind: 'command', command: 'OrderApi.getOrder', actions: [] },
    { id: 'R5', triggerKind: 'command', command: 'OrderApi.ping', actions: [] },
    { id: 'R6', triggerKind: 'command', command: 'OrderApi.approve', actions: [] },
    { id: 'R7', triggerKind: 'command', command: 'OrderApi.place', actions: [] },
    { id: 'R8', triggerKind: 'event', command: 'Order.OrderPlaced',
      actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Stock.ReserveStock' },
        { kind: 'dispatch', modality: 'SHALL_NOT', target: 'Order.CancelOrder' },
        { kind: 'reject', modality: 'SHALL', target: 'Order.CancelOrder' },
        { kind: 'dispatch', modality: 'SHALL', target: 'Nope.Nope' },
        { kind: 'dispatch', modality: 'SHALL' }] },
    { id: 'R9', triggerKind: 'timer', command: 'Order.OrderPlaced',
      actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.CancelOrder' }] },
  );
  c.behaviors.push({ target: 'Order.PlaceOrder', layer: 'domain', rules: [] },
    { target: 'Stock.ReserveStock', layer: 'domain', rules: [] });
  const opts = { packageName: 'example.shop' };
  assert.equal(digest(derivePolicySpecs(c)), 'a48814c0fd157368eb128c1097f69bf6e3bdf0a1a444dc3598a6f1d233133a7c');
  assert.equal(digest(emitV1PolicySuite(c, opts)), 'de238c3cb65edecc753642e674e0234ee1c6be611b6114c361518cc03808a1ce');
  assert.equal(digest(emitV1BlockC(c, opts)), 'c2d5c0e58f9aef6903a690a5a4d42e4b059dfe4103dbd589e74b02973c1f7765');
  assert.equal(digest(emitV1BlockD(c, opts)), '69c5383e5966d83c5031f01c1c552e77daf3f43bbd3c7edb9c7889ac784297a9');
  assert.equal(digest(emitV1ApiAuthSuite(c, opts)), 'b09ff4e54ae75521465597369f1a73128eb8cba20e55beb11f49af7e54b8e42b');
  assert.equal(digest(emitV1BlockC(c, { ...opts, runtimeProfile: 'scala213-akka' })), 'c2d5c0e58f9aef6903a690a5a4d42e4b059dfe4103dbd589e74b02973c1f7765');
  assert.equal(digest(emitV1BlockD(c, { ...opts, runtimeProfile: 'scala213-akka',
    installProjectionInGeneratedBindings: false })), '69c5383e5966d83c5031f01c1c552e77daf3f43bbd3c7edb9c7889ac784297a9');
  const bare = { subdomain: 'billing', structures: {}, behaviors: undefined };
  assert.equal(digest(emitV1PolicySuite(bare, opts)), '56fe9e5e75f1fb41dc4b781f3c2a57c973c62510b18788a6f2223adb7189be8d');
  assert.equal(digest(emitV1BlockC(bare, opts)), '795af28056b0c2ab43be0699e5f9baab0338cb7b8012a8b3f953b2d0274f53d8');
  assert.equal(digest(emitV1BlockD(bare, opts)), 'b45b0e88b39ab1556dbe93db034470aa0f3e73e8ec14420ed49ce2f4e14f90d2');
  assert.equal(digest(emitV1ApiAuthSuite(bare, opts)), '1611af831b3542db02fa2e2dc5828c8f638cfdb6a12e519c7af4aac3b1cfbd77');
});

test('canonical emitters: sparse structures and profile overrides exact', () => {
  const fld = (name) => ({ name, type: 'String', resolvedType: { kind: 'string' } });
  const sparse = {
    system: 'demo', subdomain: 'billing',
    structures: { aggregates: [
      { name: 'Alpha', identityField: 'alphaKey',
        commands: [{ name: 'Start' }], events: [{ name: 'Started', fields: [fld('alphaKey')] }] },
      { name: 'Beta', idField: 'betaKey',
        commands: [{ name: 'Go', parameters: [] }], events: [{ name: 'Went', fields: [fld('otherId')] }] },
      { name: 'Gamma', commands: [{ name: 'Run', parameters: [fld('gammaId')] }] },
    ], stories: [{ name: 'Flow' }] },
    behaviors: [
      { target: 'Flow', layer: 'application', rules: [
        { id: 'A', triggerKind: 'event', command: 'Alpha.Started',
          actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Beta.Go' }] },
        { id: 'B', triggerKind: 'event', command: 'Beta.Went',
          actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Alpha.Start' },
            { kind: 'dispatch', modality: 'SHALL', target: 'Gamma.Run' },
            { kind: 'dispatch', modality: 'SHALL', target: 'NoDot' },
            { kind: 'dispatch', modality: 'SHALL', target: 'Ghost.Boo' }] },
        { id: 'C', triggerKind: 'event', command: 'Gamma.Ran',
          actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Alpha.Start' }] },
        { id: 'D', triggerKind: 'event', actions: [] },
        { id: 'E', triggerKind: 'event', command: 'Alpha.Started' },
        { id: 'F', triggerKind: 'event', command: '.Started',
          actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Beta.Go' }] },
      ] },
      { target: 'NoRules', layer: 'application' },
    ],
  };
  const opts = { packageName: 'example.shop' };
  assert.equal(digest(derivePolicySpecs(sparse)), 'a1c330497f02e4958a4ac27b33c7eb26bea4019316d6af144d816d4ae654c9ac');
  assert.equal(digest(emitV1PolicySuite(sparse, opts)), 'bc1d86c26a46e98c6b9a38a0f87ab9dd8ca532b16b3f1670a3e86d498d006a0a');
  assert.equal(digest(emitV1BlockC(sparse, opts)), 'af4de1fff702eddd79e4c207a2532e2063e85c51f62a943fac84f2b571eabd8f');
  assert.equal(digest(emitV1BlockD(sparse, opts)), '75a6f4d5b9c6e35eb50553e43894fc610912af75f9a2718a824f6c112d886511');
  assert.equal(digest(emitV1ApiAuthSuite(sparse, opts)), '7669092addf2d22e1989f75becc7a7530cce77a110d5cb8dc4ffa2ec7f425c6c');
  const profile = { organization: 'com.acme', packagePrefix: 'com.acme', monarchArtifacts: [] };
  assert.equal(digest(emitV1BlockC(sparse, { ...opts, runtimeProfile: profile })), '43cf931b2a81e36a7c76eee382a9bdbf90101575b726cceff6140c5af4beffd7');
  assert.equal(digest(emitV1BlockD(sparse, { ...opts, runtimeProfile: profile })), '14ee9839967f1c1b19818f8427662fe6f291bf445385cd98ba6edf79a26f4702');
  assert.equal(digest(emitV1ApiAuthSuite(sparse, { ...opts, runtimeProfile: profile })), '85b4295a440a69c7430f9c5aa450d359b548a1303fd1b5ba58391cb4c3f699ce');
});

test('canonical emitters: saga/extern/deadline variant exact', () => {
  const c = canonical();
  c.structures.sagas = [
    { name: 'checkout-saga', description: 'Checkout flow', triggerEvent: 'CheckoutStarted', steps: [
      'ReserveStock',
      { name: 'charge', target: 'Order.PlaceOrder', compensation: 'Order.CancelOrder' },
      { command: 'Stock.ReserveStock', compensate: 'Stock.ReleaseStock' },
      {},
    ] },
    { name: 'empty-saga' },
  ];
  c.structures.pipelines = [
    { name: 'checkout-flow', admission: 'fifo', stages: [
      'reserve-stock', { id: 'pay', target: 'Order.PlaceOrder' },
      { name: 'ship', command: 'Stock.ReserveStock' }, { invokeSaga: 'checkout-saga' }, {}] },
    { id: 'nightly', steps: [{ name: 'sweep' }], admission: { max: 3 }, trigger: 'NightlyTick' },
    { stages: [] },
  ];
  c.structures.effects = [
    { name: 'payment-gateway', protocol: 'exactly-once', operations: ['charge', 'reconcile'] },
    { name: 'mailer' },
  ];
  c.structures.externContracts = [
    { name: 'creditCheck', ownerPort: 'OrderApi', returnsResolvedType: { kind: 'bool' },
      params: [{ name: 'orderId', resolvedType: { kind: 'string' } }],
      protocol: { transport: 'https', outcomeMapping: [
        { when: { default: true }, result: 'approved', semantics: 'ok' },
        { when: { field: 'code', in: ['A', 'B'] }, result: 'review' },
        { when: { field: 'code' }, result: 'denied' }],
        retries: { max: 3, backoff: 'exp' },
        mq: { channel: 'orders', channelKind: 'topic', direction: 'out', delivery: 'at-least-once',
          dlq: { channel: 'orders-dlq', maxRedeliveries: 5 },
          outbox: { tableKey: 'id', aggregateId: 'orderId' },
          inbox: { dedupKeyField: 'msgId', ttl: '7d' } },
        wire: { format: 'json', envelope: ['id', 'ts'], bodyFields: ['orderId'], responseFields: ['ok'] } } },
    { name: 'existsCheck', returnsResolvedType: { kind: 'decimal', scale: 2 }, params: [] },
  ];
  c.structures.aggregates[0].deadlines = [
    { name: 'payTimeout', triggerCommand: 'CancelOrder', commandArgs: { orderId: 'o-9' } },
    { name: 'remind', triggerCommand: 'PlaceOrder', commandArgs: { amount: '5.00', quantity: 1 } },
    { name: 'bare' },
  ];
  c.structures.aggregates[0].externalProducers = [
    { id: 'ext-paid', event: 'OrderPlaced', fromContext: 'billing' },
    { name: 'ext-shipped', targetEvent: 'OrderCancelled' },
    {},
  ];
  const opts = { packageName: 'example.shop' };
  assert.equal(digest(derivePipelineSpecs(c)), '9783d4265de7f2c4aec1f27aea6b143953ac101177d6321c65f3bdeb74c94822');
  assert.equal(digest(deriveEffectSpecs(c)), 'b6453bb913d7ca3d518d0065440d059d838802e72b12bc5f288a4633516d355c');
  assert.equal(digest(emitV1OrchestrationSuite(c, opts)), '3be71242a68643300aa239ec0e71c554b88a91852ea21fd0414184d91e7852cf');
  assert.equal(digest(emitStrictInterfacesAndAuthz(c, 'example.shop', 'net.imadz.common')), 'aaa045d27596b854a3fdd692bfa9496365c88e026eb42bd0cb3e7d1fe85fdd00');
  const storySaga = canonical();
  delete storySaga.structures.pipelines;
  storySaga.structures.stories[0].dispatches = ['Order.PlaceOrder', 'Stock.ReserveStock'];
  storySaga.structures.stories[1].dispatches = ['Order.CancelOrder'];
  assert.equal(digest(emitV1OrchestrationSuite(storySaga, opts)), 'd531da23738f1e30260d47de5743d241f5d6938d7cc0c21a069e205db8eaaf59');
});

test('canonical emitters: readside folds/queries variant exact', () => {
  const c = canonical();
  const dec = { kind: 'decimal', scale: 2 }; const int = { kind: 'int' };
  const str = { kind: 'string' }; const bool = { kind: 'bool' };
  const fld = (name, resolvedType, extra = {}) => ({ name, type: 'String', resolvedType, ...extra });
  c.structures.readModels = [
    { name: 'OrderSummaryView', sourceAggregate: 'Order',
      sourceEvents: ['OrderPlaced', 'OrderCancelled', 'Stock.StockReserved', 'Ghost.Nope'],
      fields: [
        fld('orderId', str, { source: 'aggregateIdentity' }),
        fld('amount', dec, { source: 'stateField:amount' }),
        fld('quantity', int, { source: 'stateField:quantity' }),
        fld('rush', bool, { source: 'eventField:OrderPlaced.rush' }),
        fld('note', { kind: 'optional', element: str }, { source: 'eventField:Order.OrderPlaced.note' }),
        fld('sku', str, { source: 'eventField:StockReserved.sku' }),
        fld('computed', dec, { source: 'computed' }),
      ],
      queries: [
        { name: 'byOrder', parameters: [fld('orderId', str)] },
        { name: 'bigOrders', parameters: [fld('minAmount', dec), fld('limit', int)] },
      ] },
    { name: 'StockView', sourceAggregate: 'Stock', fields: [
      fld('sku', str, { source: 'aggregateIdentity' }),
      fld('available', int, { source: 'stateField:available' })] },
    { name: 'OrphanView', fields: [fld('id', str, { source: 'aggregateIdentity' })] },
  ];
  c.structures.aggregates[0].events[0].fields.push(
    fld('rush', bool), fld('note', { kind: 'optional', element: str }));
  c.eventFolds = [
    { aggregate: 'Order', event: 'OrderPlaced', assignments: [
      { field: 'amount', value: { kind: 'arith', op: '+',
        left: { kind: 'var', name: 'amount' }, right: { kind: 'number', value: '1', scale: 0 } } },
      { field: 'quantity', value: { kind: 'var', name: 'quantity' } },
    ] },
    { aggregate: 'Stock', event: 'StockReserved', assignments: [
      { field: 'available', value: { kind: 'arith', op: '-',
        left: { kind: 'var', name: 'available' }, right: { kind: 'var', name: 'quantity' } } },
    ] },
  ];
  const opts = { packageName: 'example.shop' };
  assert.equal(digest(emitV1ReadsideSuite(c, opts)), '30e070c9a6637f30fe77ea33cd9ec0bf00b619686623e0219f6a2c490bb413ca');
  const diagnostics = [];
  assert.equal(digest(resolveReadsideEventMappings(c.structures.readModels[0], c,
    { packageName: 'example.shop', diagnostics })), '141a62dbfa86434a1733c76f4c67e4327ceab2fb105a4a8300636676a75d1f7a');
  assert.equal(digest(diagnostics), 'aac0a1866789766248303783d8519fc2929fb57665fab0d24ce66312ade3a6bb');
});
