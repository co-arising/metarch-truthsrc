import test from 'node:test';
import assert from 'node:assert/strict';

import { synthValidValue, synthSequenceElement } from '../lib/v2/test-emitter/witness-materialize.mjs';
import { emitExecutableScalaStrictInterfacesSpec } from '../lib/v2/test-emitter/interfaces-http.mjs';
import { compileValScala } from '../lib/v2/codegen/scala.mjs';
import { family as aggregateInvariantRulesFamily } from '../lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs';

test('Wave5B coverage: synthValidValue and synthSequenceElement cover all resolved types', () => {
  assert.equal(synthValidValue(null, 'foo', 0), 'sample_foo');
  assert.equal(synthValidValue(undefined, '', 2), 'sample_v_3');
  assert.equal(synthValidValue({ kind: 'int' }, 'createdAt', 0), 1700000000000);
  assert.equal(synthValidValue({ kind: 'int' }, 'qty', 3), 4);
  assert.equal(synthValidValue({ kind: 'decimal', scale: 3 }, 'price', 1), '11.000');
  assert.equal(synthValidValue({ kind: 'bool' }, 'active', 0), true);
  assert.equal(synthValidValue({ kind: 'string', enumValues: ['OPEN', 'CLOSED'] }, 'status', 0), 'OPEN');
  assert.equal(synthValidValue({ kind: 'string', units: ['USD'] }, 'ccy', 0), 'USD');
  assert.equal(synthValidValue({ kind: 'string' }, 'note', 0), 'sample_note');
  assert.equal(synthValidValue({ kind: 'optional', element: { kind: 'int' } }, 'opt', 0), null);
  assert.deepEqual(synthValidValue({ kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } }, 'm', 0), {});
  assert.deepEqual(synthValidValue({ kind: 'sequence', element: { kind: 'int' } }, 'nums', 0), [1]);
  assert.deepEqual(
    synthValidValue({ kind: 'record', fields: { id: { kind: 'string' }, count: { kind: 'int' } } }, 'rec', 0),
    { id: 'sample_id', count: 1 },
  );
  assert.equal(synthValidValue({ kind: 'custom' }, 'raw', 0), 'sample_raw');

  assert.equal(synthSequenceElement(null, 0), 'item_1');
  assert.equal(synthSequenceElement({ kind: 'int' }, 2), 3);
  assert.equal(synthSequenceElement({ kind: 'decimal', scale: 2 }, 1), '2.00');
  assert.equal(synthSequenceElement({ kind: 'bool' }, 0), true);
  assert.equal(synthSequenceElement({ kind: 'string', enumValues: ['A'] }, 0), 'A');
  assert.equal(synthSequenceElement({ kind: 'string', units: ['CNY'] }, 0), 'CNY');
  assert.equal(synthSequenceElement({ kind: 'string' }, 4), 'item_5');
  assert.equal(synthSequenceElement({ kind: 'optional', element: { kind: 'int' } }, 1), 2);
  assert.deepEqual(
    synthSequenceElement({ kind: 'record', fields: { ok: { kind: 'bool' } } }, 0),
    { ok: true },
  );
  assert.equal(synthSequenceElement({ kind: 'other' }, 0), 'item_1');
});

test('Wave5B coverage: compileValScala covers literals, vars, members, map indexes, arith, calls, and bool fallback', () => {
  const env = {
    aliases: new Set(['state', 'order']),
    paramPrefix: 'cmd',
    paramTypes: new Map([
      ['qty', { kind: 'int' }],
      ['amount', { kind: 'decimal', scale: 2 }],
      ['items', { kind: 'sequence', element: { kind: 'decimal', scale: 2 } }],
    ]),
    stateTypes: new Map([
      ['counts', { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } }],
      ['balances', { kind: 'map', key: { kind: 'string' }, value: { kind: 'decimal', scale: 2 } }],
      ['labels', { kind: 'map', key: { kind: 'string' }, value: { kind: 'string' } }],
    ]),
  };

  assert.equal(compileValScala(null, env), '""');
  assert.equal(compileValScala({ kind: 'boolean', value: true }, env), 'true');
  assert.equal(compileValScala({ kind: 'boolean', value: false }, env), 'false');
  assert.equal(compileValScala({ kind: 'none' }, env), 'None');
  assert.equal(compileValScala({ kind: 'string', value: 'hi' }, env), '"hi"');
  assert.equal(compileValScala({ kind: 'number', value: '5', scale: 0 }, env), '5L');
  assert.equal(compileValScala({ kind: 'number', value: '12.50', scale: 2 }, env), 'BigDecimal("12.50")');
  assert.equal(compileValScala({ kind: 'var', name: 'qty' }, env), 'cmd.qty');
  assert.equal(compileValScala({ kind: 'var', name: 'unbound' }, env), 'unbound');
  assert.equal(
    compileValScala({ kind: 'member', object: { kind: 'var', name: 'state' }, field: 'counts' }, env),
    'state.counts',
  );
  assert.equal(
    compileValScala({
      kind: 'index',
      collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'counts' },
      index: { kind: 'string', value: 'a' },
    }, env),
    'state.counts.getOrElse("a", 0L)',
  );
  assert.equal(
    compileValScala({
      kind: 'index',
      collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'balances' },
      index: { kind: 'string', value: 'a' },
    }, env),
    'state.balances.getOrElse("a", BigDecimal("0"))',
  );
  assert.equal(
    compileValScala({
      kind: 'index',
      collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'labels' },
      index: { kind: 'string', value: 'a' },
    }, env),
    'state.labels.getOrElse("a", "")',
  );
  assert.equal(
    compileValScala({ kind: 'arith', op: '+', left: { kind: 'var', name: 'qty' }, right: { kind: 'number', value: '1', scale: 0 } }, env),
    '(cmd.qty + 1L)',
  );
  assert.equal(
    compileValScala({ kind: 'neg', argument: { kind: 'var', name: 'amount' } }, env),
    '(-(cmd.amount))',
  );
  assert.equal(
    compileValScala({ kind: 'call', name: 'count', args: [{ kind: 'var', name: 'items' }] }, env),
    'cmd.items.size.toLong',
  );
  assert.equal(
    compileValScala({ kind: 'call', name: 'sum', args: [{ kind: 'var', name: 'items' }] }, env),
    'cmd.items.foldLeft(BigDecimal("0.00"))((a, b) => a + BigDecimal(b.toString))',
  );
  assert.equal(
    compileValScala({ kind: 'call', name: 'customFn', args: [{ kind: 'var', name: 'qty' }] }, env),
    'customFn(cmd.qty)',
  );
  assert.equal(
    compileValScala({ kind: 'not', argument: { kind: 'boolean', value: true } }, env),
    '!(true)',
  );
});

test('Wave5B coverage: aggregate-invariant-rules checkExpr validates all expression ops and rejects invalid shapes', () => {
  const baseInput = {
    schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
    packages: [{ context: 'orders', package: 'example.orders' }],
    aggregates: [
      {
        context: 'orders',
        aggregate: 'Order',
        package: 'example.orders',
        name: 'Order',
        source: { document: 'orders.yaml', pointer: '/aggregates/0' },
        commands: [
          {
            command: 'Place',
            source: { document: 'orders.yaml', pointer: '/aggregates/0/commands/0' },
            parameters: [{ name: 'amount', valueType: { form: 'primitive', name: 'decimal' } }],
            guards: [],
            events: [
              {
                name: 'OrderPlaced',
                slots: [
                  { producer: { op: 'ref', scope: 'parameter', name: 'amount' } },
                  { producer: { op: 'literal', valueType: { form: 'primitive', name: 'string' }, value: 'ok' } },
                  { producer: { op: 'host', name: 'nowMillis' } },
                  { producer: { op: 'member', argument: { op: 'ref', scope: 'state-field', name: 'info' }, member: 'code' } },
                  {
                    producer: {
                      op: 'map-get',
                      map: { op: 'ref', scope: 'state-field', name: 'balances' },
                      key: { op: 'literal', valueType: { form: 'primitive', name: 'string' }, value: 'k' },
                    },
                  },
                  {
                    producer: {
                      op: 'add',
                      arithmetic: 'primitive',
                      left: { op: 'ref', scope: 'state-field', name: 'total' },
                      right: { op: 'ref', scope: 'parameter', name: 'amount' },
                    },
                  },
                  {
                    producer: {
                      op: 'subtract',
                      arithmetic: 'nominal',
                      left: { op: 'ref', scope: 'state-field', name: 'balance' },
                      right: { op: 'ref', scope: 'parameter', name: 'amount' },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  assert.doesNotThrow(() => aggregateInvariantRulesFamily.checkInput(baseInput));

  const badExprs = [
    null,
    { op: 'ref', scope: 'invalid-scope', name: 'x' },
    { op: 'add', arithmetic: 'floating', left: { op: 'host', name: 'a' }, right: { op: 'host', name: 'b' } },
    { op: 'multiply', left: { op: 'host', name: 'a' }, right: { op: 'host', name: 'b' } },
  ];
  for (const bad of badExprs) {
    const mutated = structuredClone(baseInput);
    mutated.aggregates[0].commands[0].events[0].slots = [{ producer: bad }];
    assert.throws(() => aggregateInvariantRulesFamily.checkInput(mutated), /RULES_INPUT/u);
  }
});

test('Wave5B coverage: emitExecutableScalaStrictInterfacesSpec covers public, external-pdp, role, IDOR, entitlement, and tenant authz matrix', () => {
  const canonicalV2 = {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'shop',
    context: 'orders',
    canonicalSha256: 'abc123',
    structures: {
      ports: [
        {
          name: 'OrderPort',
          operations: [
            { name: 'healthPing', method: 'GET', authz: { mode: 'public' } },
            {
              name: 'approvePdp',
              method: 'POST',
              authz: {
                mode: 'external-pdp',
                action: 'order:approve',
                policyRef: 'pol-approve',
                resource: { type: 'Order', idFrom: 'param.orderId', ownerField: 'ownerId' },
              },
            },
            {
              name: 'cancelOrder',
              method: 'POST',
              authz: {
                mode: 'role',
                allowedRoles: ['OrderAdmin'],
                scope: 'tenant',
                resource: { type: 'Order', idFrom: 'param.orderId', ownerField: 'ownerId' },
                requiresEntitlement: [{ code: 'order:cancel', matchParam: 'region' }],
              },
            },
          ],
        },
      ],
      stories: [
        { name: 'PingStory', entryPort: 'OrderPort', entryOperation: 'healthPing' },
        { name: 'ApproveStory', entryPort: 'OrderPort', entryOperation: 'approvePdp' },
        { name: 'CancelStory', entryPort: 'OrderPort', entryOperation: 'cancelOrder' },
      ],
    },
    behaviors: [
      { layer: 'application', target: 'PingStory', externs: [], rules: [{ id: 'R1', command: 'OrderPort.healthPing' }], testIr: { scenarios: [] } },
      { layer: 'application', target: 'ApproveStory', externs: [], rules: [{ id: 'R2', command: 'OrderPort.approvePdp' }], testIr: { scenarios: [] } },
      { layer: 'application', target: 'CancelStory', externs: [], rules: [{ id: 'R3', command: 'OrderPort.cancelOrder' }], testIr: { scenarios: [] } },
    ],
  };

  const spec = emitExecutableScalaStrictInterfacesSpec(canonicalV2, { packageName: 'example.orders' });
  assert.match(spec.content, /_PUBLIC\]/u);
  assert.match(spec.content, /_403_PDP_DENY\]/u);
  assert.match(spec.content, /_ALLOW_PDP\]/u);
  assert.match(spec.content, /_403_ROLE\]/u);
  assert.match(spec.content, /_ALLOW_ROLE\]/u);
  assert.match(spec.content, /_403_IDOR\]/u);
  assert.match(spec.content, /_403_ENTITLEMENT\]/u);
  assert.match(spec.content, /_403_TENANT\]/u);
  assert.match(spec.content, /_403_CSRF\]/u);
});
