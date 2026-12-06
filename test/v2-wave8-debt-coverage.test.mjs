import test from 'node:test';
import assert from 'node:assert/strict';

import { emitV1ReadsideSuite } from '../lib/v2/targets/scala-play/readside.mjs';
import { family as aggregateBootstrapFamily } from '../lib/v2/targets/scala-play/families/aggregate-bootstrap.mjs';
import { family as aggregateRepositoryFamily } from '../lib/v2/targets/scala-play/families/aggregate-repository.mjs';
import { family as aggregateLayerFamily } from '../lib/v2/targets/scala-play/families/aggregate-layer.mjs';
import { family as protocolLayerFamily } from '../lib/v2/targets/scala-play/families/protocol-layer.mjs';
import { family as eventHandlerFamily } from '../lib/v2/targets/scala-play/families/event-handler.mjs';
import { family as aggregateInvariantRulesFamily } from '../lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs';
import { family as externalEventBridgeFamily } from '../lib/v2/targets/scala-play/families/external-event-bridge.mjs';
import { family as protoSchemaFamily } from '../lib/v2/targets/scala-play/families/proto-schema.mjs';
import { family as serializationAdapterFamily } from '../lib/v2/targets/scala-play/families/serialization-adapter.mjs';
import { family as projectScaffoldFamily } from '../lib/v2/targets/scala-play/families/project-scaffold.mjs';
import { family as serviceRuntimeFamily } from '../lib/v2/targets/scala-play/families/service-runtime.mjs';

test('emitV1ReadsideSuite covers all optional and non-optional SQL/JSON/ResultSet column types', () => {
  const canonicalV2 = {
    system: 'wave8',
    context: 'ledger',
    structures: {
      exactTypes: [
        { name: 'Money', form: 'unit-decimal', scale: 2, units: ['USD'], amountField: 'amount', unitField: 'currency' },
        { name: 'Rate', form: 'decimal', scale: 4, amountField: 'value' },
      ],
      valueObjects: [
        {
          name: 'TagInfo',
          fields: [
            { name: 'code', resolvedType: { kind: 'string' } },
            { name: 'weight', resolvedType: { kind: 'int' } },
          ],
        },
      ],
      aggregates: [
        {
          name: 'Account',
          idField: 'accountId',
          stateFields: [
            { name: 'accountId', resolvedType: { kind: 'string' } },
          ],
          events: [
            {
              name: 'AccountUpdated',
              fields: [
                { name: 'accountId', resolvedType: { kind: 'string' } },
                { name: 'optCount', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
              ],
            },
          ],
        },
      ],
      readModels: [
        {
          name: 'AccountFullView',
          sourceAggregate: 'Account',
          sourceEvents: ['AccountUpdated'],
          queries: [
            { name: 'findByBalance', by: 'balance' },
            { name: 'findByCode', by: 'label' },
          ],
          fields: [
            { name: 'accountId', source: 'aggregateIdentity', resolvedType: { kind: 'string' } },
            { name: 'label', source: 'eventField:AccountUpdated.accountId', resolvedType: { kind: 'string' } },
            { name: 'countVal', resolvedType: { kind: 'int' } },
            { name: 'active', resolvedType: { kind: 'bool' } },
            { name: 'ratio', resolvedType: { kind: 'decimal', scale: 4 } },
            { name: 'balance', resolvedType: { kind: 'record', typeName: 'Money' } },
            { name: 'rate', resolvedType: { kind: 'record', typeName: 'Rate' } },
            { name: 'info', resolvedType: { kind: 'record', typeName: 'TagInfo' } },
            { name: 'rawRec', resolvedType: { kind: 'record', typeName: 'OpaqueRec' } },
            { name: 'tags', resolvedType: { kind: 'sequence', element: { kind: 'record', typeName: 'TagInfo' } } },
            { name: 'scores', resolvedType: { kind: 'map', value: { kind: 'record', typeName: 'Money' } } },
            { name: 'optInt', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
            { name: 'optBool', resolvedType: { kind: 'optional', element: { kind: 'bool' } } },
            { name: 'optDec', resolvedType: { kind: 'optional', element: { kind: 'decimal', scale: 8 } } },
            { name: 'optDecDefault', resolvedType: { kind: 'optional', element: { kind: 'decimal' } } },
            { name: 'optSeq', resolvedType: { kind: 'optional', element: { kind: 'sequence', element: { kind: 'string' } } } },
            { name: 'optMap', resolvedType: { kind: 'optional', element: { kind: 'map', value: { kind: 'int' } } } },
            { name: 'optExact', resolvedType: { kind: 'optional', element: { kind: 'record', typeName: 'Money' } } },
            { name: 'optVo', resolvedType: { kind: 'optional', element: { kind: 'record', typeName: 'TagInfo' } } },
            { name: 'optRawRec', resolvedType: { kind: 'optional', element: { kind: 'record', typeName: 'OpaqueRec' } } },
            { name: 'optStr', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
          ],
        },
      ],
    },
    eventFolds: [],
  };

  const out = emitV1ReadsideSuite(canonicalV2, { packageName: 'example.ledger' });
  const schema = out.files['app/example/ledger/infrastructure/repositories/projection/AccountFullReadsideSchema.scala'];
  const repo = out.files['app/example/ledger/infrastructure/repositories/projection/AccountFullReadsideRepositoryImpl.scala'];
  assert.ok(schema, 'AccountFullReadsideSchema.scala should be emitted');
  assert.ok(repo, 'AccountFullReadsideRepositoryImpl.scala should be emitted');
  assert.match(schema, /opt_int BIGINT NULL/u);
  assert.match(schema, /opt_bool BOOLEAN NULL/u);
  assert.match(schema, /opt_dec DECIMAL\(38, 8\) NULL/u);
  assert.match(schema, /opt_dec_default DECIMAL\(38, 6\) NULL/u);
  assert.match(schema, /opt_seq TEXT NULL/u);
  assert.match(schema, /opt_map TEXT NULL/u);
  assert.match(schema, /opt_exact TEXT NULL/u);
  assert.match(schema, /opt_str VARCHAR\(512\) NULL/u);
  assert.match(repo, /rs\.longOpt\("opt_int"\)/u);
  assert.match(repo, /rs\.booleanOpt\("opt_bool"\)/u);
  assert.match(repo, /rs\.bigDecimalOpt\("opt_dec"\)/u);
  assert.match(repo, /rs\.stringOpt\("opt_raw_rec"\)/u);
  assert.match(repo, /row\.optSeq\.map/u);
  assert.match(repo, /row\.optExact\.map/u);
  assert.match(repo, /row\.optVo\.map/u);
});

function assertNegativesPass(name, res) {
  if (Array.isArray(res)) {
    assert.ok(res.length > 0, `${name}: expected non-empty negative results`);
    const failed = res.filter(r => !r.ok && !r.rejected && !r.passed);
    assert.equal(failed.length, 0, `${name}: negative failures: ${JSON.stringify(failed)}`);
    return;
  }
  assert.ok(res && typeof res === 'object', `${name}: expected result object`);
  if (Array.isArray(res.failures)) {
    assert.deepEqual(res.failures, [], `${name}: unexpected failures`);
  }
  if (typeof res.expected === 'number' && typeof res.rejected === 'number') {
    assert.equal(res.rejected, res.expected, `${name}: all negatives must be rejected`);
  }
}

test('Scala-Play emitter families runNegatives batteries reject all malformed inputs fail-closed', () => {
  const pkg = 'example.demo';
  const doc = 'demo/core';
  const src = { document: doc, pointer: '/aggregates/Order' };
  const packages = [{ context: 'core', package: pkg }];

  assertNegativesPass('aggregate-bootstrap', aggregateBootstrapFamily.runNegatives({
    schemaVersion: 'truthsrc.aggregate-bootstrap-input/v1',
    packages,
    bootstraps: [{ context: 'core', name: 'Order', persistenceIdentity: 'unique-id', authority: false, source: src }],
  }));

  assertNegativesPass('aggregate-repository', aggregateRepositoryFamily.runNegatives({
    schemaVersion: 'truthsrc.aggregate-repository-input/v1',
    packages,
    repositories: [{ context: 'core', name: 'Order', lookup: 'owned-local-actor-cache', source: src }],
  }));

  assertNegativesPass('aggregate-layer', aggregateLayerFamily.runNegatives({
    schemaVersion: 'truthsrc.aggregate-layer-input/v1',
    packages,
    aggregates: [{
      context: 'core',
      name: 'Order',
      source: src,
      commands: [{ name: 'CreateOrder', source: { document: doc, pointer: '/aggregates/Order/commands/CreateOrder' } }],
      externalProducers: [],
    }],
  }));

  assertNegativesPass('protocol-layer', protocolLayerFamily.runNegatives({
    schemaVersion: 'truthsrc.protocol-layer-input/v1',
    packages,
    aggregates: [{
      context: 'core',
      name: 'Order',
      source: src,
      commands: [{
        name: 'CreateOrder',
        source: { document: doc, pointer: '/aggregates/Order/commands/CreateOrder' },
        parameters: [{ name: 'orderId', valueType: { form: 'primitive', name: 'text' } }],
      }],
      hosts: [{ command: 'CreateOrder', fn: 'computeFee', outputType: { form: 'primitive', name: 'text' }, source: src }],
      externalProducers: [{ id: 'ext-1', outputType: { form: 'nominal', context: 'core', name: 'Ext1' } }],
    }],
  }));

  assertNegativesPass('event-handler', eventHandlerFamily.runNegatives({
    schemaVersion: 'truthsrc.event-handler-input/v1',
    packages,
    handlers: [{
      context: 'core',
      name: 'Order',
      source: src,
      events: [{
        name: 'OrderCreated',
        source: { document: doc, pointer: '/aggregates/Order/events/OrderCreated' },
        assignments: [{
          target: 'orderId',
          valueType: 'String',
          expression: 'event.orderId',
          source: { document: doc, pointer: '/aggregates/Order/events/OrderCreated/fold/orderId' },
        }],
      }],
    }],
  }));

  assertNegativesPass('aggregate-invariant-rules', aggregateInvariantRulesFamily.runNegatives({
    schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
    packages,
    aggregates: [{
      context: 'core',
      aggregate: 'Order',
      package: pkg,
      name: 'Order',
      source: src,
      commands: [{
        command: 'CreateOrder',
        source: { document: doc, pointer: '/aggregates/Order/commands/CreateOrder' },
        parameters: [{ name: 'orderId', valueType: { form: 'primitive', name: 'text' } }],
        guards: [{
          source: { document: doc, pointer: '/behaviors/Order/rules/R1' },
          text: '!(p.orderId.isEmpty)',
          outcome: { kind: 'reject', code: 'EMPTY_ID', message: 'EMPTY_ID' },
        }],
        events: [{
          name: 'OrderCreated',
          slots: [{ producer: { kind: 'param', name: 'orderId' } }],
        }],
      }],
    }],
  }));

  assertNegativesPass('external-event-bridge', externalEventBridgeFamily.runNegatives({
    schemaVersion: 'truthsrc.external-event-bridge-input/v1',
    packages,
    bridges: [{
      context: 'core',
      aggregate: 'Order',
      producers: [{
        id: 'ext-paid',
        event: 'OrderPaid',
        outputType: { form: 'nominal', context: 'core', name: 'ExtPaidPayload' },
        slotMembers: ['orderId'],
        identityKeys: [{ member: 'orderId', unwrapDepth: 0 }],
        source: { document: doc, pointer: '/aggregates/Order/externalProducers/ext-paid' },
      }],
    }],
  }));

  assertNegativesPass('proto-schema', protoSchemaFamily.runNegatives({
    schemaVersion: 'truthsrc.proto-schema-input/v1',
    files: [{
      path: 'app/protobuf/order.proto',
      kind: 'proto',
      packageName: `${pkg}.infrastructure.proto`,
      imports: ['scalapb/scalapb.proto'],
      messages: [
        { name: 'OrderStatePO', fields: [{ modifier: '', type: 'string', name: 'orderId', number: 1 }] },
        {
          name: 'OrderEventPO',
          fields: [],
          oneofs: [{ name: 'event', fields: [{ modifier: '', type: 'OrderStatePO', name: 'order_created', number: 1 }] }],
        },
      ],
      deps: [],
      sources: [src],
    }],
  }));

  assertNegativesPass('serialization-adapter', serializationAdapterFamily.runNegatives({
    schemaVersion: 'truthsrc.serialization-adapter-input/v1',
    packages,
    serializers: [{
      context: 'core',
      identifier: 741000,
      protoPaths: ['app/protobuf/order.proto'],
      entries: [
        { poName: 'OrderStatePO', sources: [src] },
        { poName: 'OrderCreatedPO', sources: [src] },
        { poName: 'OrderEventPO', sources: [src] },
      ],
    }],
    adapters: [{
      context: 'core',
      aggregate: 'Order',
      eventUnionPoName: 'OrderEventPO',
      statePoName: 'OrderStatePO',
      aggregateSource: src,
      events: [{ eventName: 'OrderCreated', poName: 'OrderCreatedPO', source: src }],
    }],
  }));

  assertNegativesPass('project-scaffold', projectScaffoldFamily.runNegatives({
    schemaVersion: 'truthsrc.project-scaffold-input/v1',
    serialization: {
      domainSerializers: [{ key: 'domainProto0', className: `${pkg}.infrastructure.persistence.DomainProtoSerializer` }],
      hosts: [{ key: 'h1', serializerClass: 'a.B', eventClass: 'a.E' }],
      effects: [{ key: 'e1', serializerClass: 'a.C', eventClass: 'a.F' }],
      sources: [src],
    },
    files: [{ path: 'build.sbt', kind: 'build', content: 'name := "demo"\n', deps: [], sources: [src] }],
  }));

  assertNegativesPass('service-runtime', serviceRuntimeFamily.runNegatives({
    schemaVersion: 'truthsrc.service-runtime-input/v1',
    package: pkg,
    serviceName: 'CoreService',
    bootstrap: { id: `${pkg}.modules.BootstrapModule`, version: 'v2-service-1' },
    journalConnection: 'core-journal',
    readSideConnection: 'core-readside',
    endpoints: [{
      id: 'health',
      name: 'CoreHealthEndpoint',
      method: 'GET',
      path: '/api/v1/core/health',
      audience: 'public',
      csrf: false,
      inputType: 'JsValue',
      outputType: 'JsValue',
      implId: 'controllers.HealthController',
      implVersion: 'v2-service-1',
    }],
    pages: null,
    artifactSource: { document: doc, pointer: '/service' },
    configurationScala: `package ${pkg}.infrastructure.bootstrap\nobject CoreServiceConfiguration {}\n`,
    aggregates: [{ name: 'Order', authority: false }],
    readsideProjections: [],
    readsideFiles: [],
  }));
});
