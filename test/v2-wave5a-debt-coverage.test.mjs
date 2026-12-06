import test from 'node:test';
import assert from 'node:assert/strict';

import { simplifyValueType } from '../lib/ears/binder.mjs';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { buildEventMatrixFromCanonical } from '../lib/v2/event-matrix.mjs';
import { writeV2KnowledgeGraph } from '../lib/v2/knowledge-db.mjs';

test('Wave5A coverage: simplifyValueType covers primitives, exact unit-decimal/decimal, records, aliases, and containers', () => {
  const exactMap = new Map([
    ['Money', { form: 'unit-decimal', scale: 2, amountMember: { id: 'amount' }, unitMember: { id: 'currency' }, units: ['USD', 'CNY'] }],
    ['Rate', { form: 'fixed-decimal', scale: 4 }],
  ]);
  const typeDecls = new Map([
    ['Address', { valueType: { form: 'record', members: [{ id: 'city' }, { id: 'zip' }] } }],
    ['Address.city', { valueType: { form: 'primitive', name: 'string' } }],
    ['Address.zip', { valueType: { form: 'primitive', name: 'integer' } }],
    ['ScoreAlias', { valueType: { form: 'primitive', name: 'decimal' } }],
  ]);

  assert.deepEqual(simplifyValueType(null, exactMap, typeDecls), { kind: 'unknown' });
  assert.deepEqual(simplifyValueType({ form: 'primitive', name: 'integer' }, exactMap, typeDecls), { kind: 'int' });
  assert.deepEqual(simplifyValueType({ form: 'primitive', name: 'decimal' }, exactMap, typeDecls), { kind: 'decimal', scale: 2 });
  assert.deepEqual(simplifyValueType({ form: 'primitive', name: 'boolean' }, exactMap, typeDecls), { kind: 'bool' });
  assert.deepEqual(simplifyValueType({ form: 'primitive', name: 'string' }, exactMap, typeDecls), { kind: 'string' });
  assert.deepEqual(simplifyValueType({ form: 'primitive', name: 'bytes' }, exactMap, typeDecls), { kind: 'unknown' });

  const money = simplifyValueType({ form: 'nominal', ref: { id: 'Money' } }, exactMap, typeDecls);
  assert.equal(money.kind, 'record');
  assert.equal(money.exactForm, 'unit-decimal');
  assert.deepEqual(money.fields.amount, { kind: 'decimal', scale: 2 });
  assert.deepEqual(money.fields.currency, { kind: 'string', units: ['USD', 'CNY'] });

  assert.deepEqual(
    simplifyValueType({ form: 'nominal', ref: { id: 'Rate' } }, exactMap, typeDecls),
    { kind: 'decimal', typeName: 'Rate', scale: 4 },
  );

  const addr = simplifyValueType({ form: 'nominal', ref: { id: 'Address' } }, exactMap, typeDecls);
  assert.equal(addr.kind, 'record');
  assert.equal(addr.typeName, 'Address');
  assert.deepEqual(addr.fields, { city: { kind: 'string' }, zip: { kind: 'int' } });

  assert.deepEqual(
    simplifyValueType({ form: 'nominal', ref: { id: 'ScoreAlias' } }, exactMap, typeDecls),
    { kind: 'decimal', scale: 2, typeName: 'ScoreAlias' },
  );
  assert.deepEqual(
    simplifyValueType({ form: 'nominal', ref: { id: 'CustomerId' } }, exactMap, typeDecls),
    { kind: 'string', typeName: 'CustomerId', nominal: true },
  );

  assert.deepEqual(
    simplifyValueType({ form: 'optional', element: { form: 'primitive', name: 'boolean' } }, exactMap, typeDecls),
    { kind: 'optional', element: { kind: 'bool' } },
  );
  assert.deepEqual(
    simplifyValueType({
      form: 'map',
      key: { form: 'primitive', name: 'string' },
      value: { form: 'sequence', element: { form: 'primitive', name: 'integer' } },
    }, exactMap, typeDecls),
    { kind: 'map', key: { kind: 'string' }, value: { kind: 'sequence', element: { kind: 'int' } } },
  );
  assert.deepEqual(simplifyValueType({ form: 'unsupported' }, exactMap, typeDecls), { kind: 'unknown' });
});

test('Wave5A coverage: compileCanonicalV2 option guards and buildEventMatrixFromCanonical fallback synthesis', () => {
  assert.throws(() => compileCanonicalV2({}), /requires structuresDir or truthRoot/u);
  assert.throws(() => compileCanonicalV2({ structuresDir: '/tmp/nonexistent' }), /requires specsPath or truthRoot/u);

  const matrix = buildEventMatrixFromCanonical({
    system: 'shop',
    context: 'orders',
    structures: {
      aggregates: [
        {
          name: 'Order',
          commands: [{ name: 'Place', produces: ['OrderPlaced'] }],
          events: [
            { name: 'OrderPlaced', fields: [{ name: 'email', sensitivity: 'pii' }] },
            { name: 'OrderArchived', fields: [] },
          ],
        },
      ],
      readModels: [
        { name: 'OrderView', sourceEvents: ['Order.OrderPlaced'], fields: [{ name: 'email', source: 'eventField:Order.OrderPlaced.email' }] },
      ],
      sagas: [
        { name: 'FulfillSaga', triggers: [{ aggregate: 'Order', event: 'OrderPlaced' }, 'OrderArchived'] },
      ],
      useCases: [
        {
          id: 'uc-1',
          name: 'Checkout',
          actor: 'Buyer',
          steps: [{ aggregate: 'Order', intent: 'place order', emissions: ['OrderPlaced'] }],
        },
      ],
    },
    behaviors: [
      { layer: 'application', target: 'NotifyPolicy', rules: [{ triggerKind: 'event', command: 'Order.OrderPlaced' }] },
    ],
  });

  assert.equal(matrix.cells.length, 2);
  const placed = matrix.cells.find(c => c.event === 'OrderPlaced');
  assert.ok(placed);
  assert.deepEqual(placed.actors, ['Buyer']);
  assert.deepEqual(placed.consumerReadModels, ['OrderView']);
  assert.ok(placed.consumerPolicies.includes('Saga:FulfillSaga'));
  assert.ok(placed.consumerPolicies.includes('Policy:NotifyPolicy'));
  assert.deepEqual(placed.piiFields, ['email:pii']);
});

test('Wave5A coverage: writeV2KnowledgeGraph indexes explicit sagas/pipelines and synthesized multi-dispatch sagas', () => {
  const baseCanonical = {
    system: 'shop',
    context: 'orders',
    canonicalSha256: 'deadbeef',
    structures: {
      roles: ['Admin', { name: 'Buyer' }],
      aggregates: [{ name: 'Order', commands: [{ name: 'Create' }], events: [{ name: 'Created' }] }],
      stories: [
        { name: 'Checkout', dispatches: ['Order.Create', 'Payment.Charge'], pins: ['receipt'], callerContract: { retryPolicy: 'three-phase' } },
      ],
      sagas: [{ name: 'CheckoutSaga' }],
      pipelines: [{ id: 'daily-settle', name: 'DailySettle' }],
      useCases: [{ id: 'uc1', name: 'Buy' }],
      journeys: [{ id: 'j1', name: 'BuyerJourney' }],
      compliance: { industry: 'fintech' },
    },
    behaviors: [],
    eventFolds: [],
    clozeSlots: [],
  };

  const withExplicit = writeV2KnowledgeGraph(':memory:', baseCanonical);
  assert.ok(withExplicit.nodeCount >= 10);

  const withoutExplicitSagas = structuredClone(baseCanonical);
  withoutExplicitSagas.structures.sagas = [];
  const withSynth = writeV2KnowledgeGraph(':memory:', withoutExplicitSagas);
  assert.ok(withSynth.nodeCount >= 10);
  assert.ok(withSynth.edgeCount >= 1);
});
