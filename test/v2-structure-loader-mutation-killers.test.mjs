import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';

function withTempStructure(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-struct-mut-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8');
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('structure-loader: authz resource ownerField guard & public callerKind default (L217, L397)', () => {
  withTempStructure({
    'domain.yaml': `
system: shop
subdomain: orders
aggregates:
  - name: Order
    stateFields:
      - name: ownerId
        type: String
    commands:
      - name: CreateOrder
        parameters: []
        produces: [OrderCreated]
    events:
      - name: OrderCreated
ports:
  - name: OrderApi
    kind: inbound
    operations:
      - name: crossSubdomain
        parameters: []
        returns: Unit
        authz:
          mode: resource-policy
          resource:
            type: billing.Invoice
            ownerField: ownerId
      - name: unknownLocalAgg
        parameters: []
        returns: Unit
        authz:
          mode: resource-policy
          resource:
            type: GhostAgg
            ownerField: ownerId
      - name: badLocalField
        parameters: []
        returns: Unit
        authz:
          mode: resource-policy
          resource:
            type: Order
            ownerField: missingField
      - name: publicDefault
        parameters: []
        returns: Unit
        authz:
          mode: public
      - name: publicExplicitHuman
        callerKind: human
        parameters: []
        returns: Unit
        authz:
          mode: public
      - name: authCoreDefault
        parameters:
          - name: orgId
            type: String
          - name: region
            type: String
        returns: Unit
        authz:
          mode: auth-core
          requiresEntitlement:
            - code: PRO
              matchParam: orgId
            - code: BASIC
          contextParams:
            - name: reg
              from: param.region
            - name: bad
              from: param.missing
`,
  }, dir => {
    const res = loadV2Structures(dir);
    const fieldErrors = res.diagnostics.filter(d => d.code === 'V2_AUTHZ_UNKNOWN_RESOURCE_FIELD');
    assert.equal(fieldErrors.length, 1);
    assert.match(fieldErrors[0].message, /missingField/);

    const ctxParamErrors = res.diagnostics.filter(d => d.code === 'V2_AUTHZ_UNKNOWN_CONTEXT_PARAM');
    assert.equal(ctxParamErrors.length, 1);
    assert.match(ctxParamErrors[0].message, /missing/);

    const ops = new Map(res.structures.ports[0].operations.map(o => [o.name, o]));
    assert.equal(ops.get('publicDefault').callerKind, 'anonymous');
    assert.equal(ops.get('publicExplicitHuman').callerKind, 'human');
    assert.equal(ops.get('authCoreDefault').callerKind, undefined);
    const ents = ops.get('authCoreDefault').authz.requiresEntitlement;
    assert.equal(ents[0].matchParam, 'orgId');
    assert.equal('matchParam' in ents[1], false);
  });
});

test('structure-loader: stateApi mismatched resource.type marks rule unusable (L492)', () => {
  withTempStructure({
    'domain.yaml': `
system: shop
subdomain: orders
aggregates:
  - name: Order
    stateFields:
      - name: status
        type: String
    commands: []
    events: []
    stateApi:
      enabled: true
      authz:
        mode: resource-policy
        resource:
          type: OtherAgg
          idFrom: param.id
`,
  }, dir => {
    const res = loadV2Structures(dir);
    const err = res.diagnostics.find(d => d.code === 'V2_STATE_API' && d.message.includes('must be "Order"'));
    assert.ok(err, 'expected V2_STATE_API resource.type mismatch error');
    const agg = res.structures.aggregates[0];
    assert.equal(agg.stateApi?.authz, undefined);
    assert.equal(agg.stateApi?.enabled, true);
  });
});

test('structure-loader: leading-colon waiveLineage, malformed Map types & unresolved saga refs (L589, L719, L1052)', () => {
  withTempStructure({
    'domain.yaml': `
system: shop
subdomain: orders
aggregates:
  - name: Order
    stateFields:
      - name: badVal
        type: "Map[String, ]"
      - name: badKey
        type: "Map[, Int]"
      - name: noComma
        type: "Map[String]"
    commands:
      - name: Submit
        parameters: []
        produces: [Submitted]
    events:
      - name: Submitted
        waiveLineage: ":leading-colon-ref"
      - name: Audited
        waive: audit-only
      - name: Plain
sagas:
  - name: GhostSaga
    triggers:
      - GhostEvent
    invokes:
      - GhostCmd
`,
  }, dir => {
    const res = loadV2Structures(dir);

    const waiveErr = res.diagnostics.find(d => d.code === 'V2_INVALID_LINEAGE_WAIVER');
    assert.ok(waiveErr, 'expected V2_INVALID_LINEAGE_WAIVER for ":leading-colon-ref"');
    assert.match(waiveErr.message, /invalid waiveLineage reason ""/);

    const mapErrs = res.diagnostics.filter(d => d.code === 'V2_UNKNOWN_TYPE' && d.message.includes('expected Map[KeyType, ValueType]'));
    assert.equal(mapErrs.length, 3);
    const sfByName = new Map(res.structures.aggregates[0].stateFields.map(f => [f.name, f]));
    assert.equal(sfByName.get('badVal').resolvedType.kind, 'unknown');
    assert.equal(sfByName.get('badKey').resolvedType.kind, 'unknown');
    assert.equal(sfByName.get('noComma').resolvedType.kind, 'unknown');

    const evByName = new Map(res.structures.aggregates[0].events.map(e => [e.name, e]));
    assert.deepEqual(evByName.get('Audited').waiveLineage, { reason: 'audit-only' });
    assert.equal(evByName.get('Plain').waiveLineage, undefined);

    assert.ok(res.diagnostics.some(d => d.code === 'V2_SAGA_UNKNOWN_EVENT' && d.message.includes('GhostEvent')));
    assert.ok(res.diagnostics.some(d => d.code === 'V2_SAGA_UNKNOWN_COMMAND' && d.message.includes('GhostCmd')));
  });
});

test('structure-loader: single-doc roles, nominalTypes, role description, deadlines & relations (L1174, L1211, L1277, L1372, L1460, L1505)', () => {
  withTempStructure({
    'role-default.yaml': `
kind: role
name: Auditor
description: Reviews ledgers
`,
    'role-system.yaml': `
kind: role
name: SyncBot
roleKind: system
`,
    'domain.yaml': `
system: shop
subdomain: orders
nominalTypes:
  - CurrencyCode
  - name: CountryCode
aggregates:
  - name: Customer
    stateFields:
      - name: name
        type: String
    commands: []
    events: []
  - name: Order
    stateFields:
      - name: customerId
        type: String
      - name: expiresAt
        type: Instant
    commands:
      - name: Expire
        parameters:
          - name: retries
            type: Int
          - name: note
            type: String
        produces: []
    events: []
    deadlines:
      - name: PaymentTimeout
        stateField: expiresAt
        triggerCommand: Expire
        commandArgs:
          retries: not-an-int
          note: null
    relations:
      - target: Customer
        cardinality: "N:1"
        description: Belongs to customer
      - target: Customer
        cardinality: "1:1"
`,
  }, dir => {
    const res = loadV2Structures(dir);

    assert.deepEqual(res.structures.nominalTypes, ['CurrencyCode', 'CountryCode']);

    const roleByName = new Map(res.structures.roles.map(r => [r.name, r]));
    assert.equal(roleByName.get('Auditor').kind, 'human');
    assert.equal(roleByName.get('Auditor').description, 'Reviews ledgers');
    assert.equal(roleByName.get('SyncBot').kind, 'system');
    assert.equal('description' in roleByName.get('SyncBot'), false);

    const defErrs = res.diagnostics.filter(d => d.code === 'V2_INVALID_DEFAULT_VALUE');
    assert.equal(defErrs.length, 1);
    assert.match(defErrs[0].message, /commandArgs\.retries/);

    const orderAgg = res.structures.aggregates.find(a => a.name === 'Order');
    assert.equal(orderAgg.relations[0].meaning, 'Belongs to customer');
    assert.equal('meaning' in orderAgg.relations[1], false);
  });
});

test('structure-loader: readModel rowScope guards & extern examples filtering (L1553, L1747)', () => {
  withTempStructure({
    'domain.yaml': `
system: shop
subdomain: orders
aggregates:
  - name: Order
    stateFields:
      - name: tenantId
        type: String
    commands: []
    events: []
readModels:
  - name: NoScopeView
    sourceAggregate: Order
    fields:
      - name: tenantId
        type: String
  - name: ArrayScopeView
    sourceAggregate: Order
    rowScope: []
    fields:
      - name: tenantId
        type: String
  - name: NumberScopeView
    sourceAggregate: Order
    rowScope: 42
    fields:
      - name: tenantId
        type: String
  - name: TenantScopeView
    sourceAggregate: Order
    rowScope:
      kind: tenant
      matchField: tenantId
    fields:
      - name: tenantId
        type: String
externContracts:
  - name: lookupRate
    params:
      - name: code
        type: String
    returns: String
    examples:
      - null
      - args: not-an-array
        expected: "1.0"
      - args: ["USD"]
      - label: valid-rate
        args: ["EUR"]
        expected: "0.92"
  - name: checkCredit
    params:
      - name: userId
        type: String
    returns: Bool
    examples:
      - args: ["u1"]
        expected: "yes"
      - label: approved
        args: ["u2"]
        expected: true
`,
  }, dir => {
    const res = loadV2Structures(dir);
    assert.equal(res.diagnostics.filter(d => d.code === 'V2_READMODEL_INVALID_ROWSCOPE').length, 0);

    const rmByName = new Map(res.structures.readModels.map(r => [r.name, r]));
    assert.equal(rmByName.get('NoScopeView').rowScope, undefined);
    assert.equal('rowScopeSpec' in rmByName.get('NoScopeView'), false);
    assert.equal(rmByName.get('ArrayScopeView').rowScope, undefined);
    assert.equal(rmByName.get('NumberScopeView').rowScope, undefined);
    assert.equal(rmByName.get('TenantScopeView').rowScope, 'tenant');
    assert.deepEqual(rmByName.get('TenantScopeView').rowScopeSpec, {
      kind: 'tenant',
      matchField: 'tenantId',
      principalKey: 'tenantId',
    });

    const extByName = new Map(res.structures.externContracts.map(e => [e.name, e]));
    assert.deepEqual(extByName.get('lookupRate').examples, [
      { label: 'valid-rate', args: ['EUR'], expected: '0.92' },
    ]);
    assert.deepEqual(extByName.get('checkCredit').examples, [
      { label: 'approved', args: ['u2'], expected: true },
    ]);
  });
});

test('structure-loader: useCases without steps, journey emotionScore, eventFlow hotspots & compliance defaults (L1941, L1976, L2058, L2099, L2161)', () => {
  withTempStructure({
    'domain.yaml': `
system: shop
subdomain: orders
aggregates:
  - name: Order
    stateFields: []
    commands: []
    events:
      - name: OrderPlaced
useCases:
  - id: UC-1
    name: PlaceOrder
journeys:
  - id: J-1
    name: Checkout
    stages:
      - name: Browse
        emotionScore: 4
      - name: Pay
eventFlow:
  timelines:
    - id: main
      events:
        - Order.OrderPlaced
compliance:
  obligations:
    - id: OB-1
`,
  }, dir => {
    const res = loadV2Structures(dir);
    assert.deepEqual(res.structures.useCases[0].steps, []);

    const stages = res.structures.journeys[0].stages;
    assert.equal(stages[0].emotionScore, 4);
    assert.equal('emotionScore' in stages[1], false);

    assert.equal('hotspots' in res.structures.eventFlow, false);

    const ob = res.structures.compliance.obligations[0];
    assert.equal(ob.regulation, '');
    assert.equal(ob.summary, '');
  });

  withTempStructure({
    'domain.yaml': `
system: shop
subdomain: orders
aggregates:
  - name: Order
    stateFields: []
    commands: []
    events:
      - name: OrderPlaced
eventFlow:
  timelines:
    - id: main
      events:
        - Order.OrderPlaced
  hotspots:
    - id: HS-1
      name: Who handles refunds?
      status: open
    - id: HS-2
      status: open
`,
  }, dir => {
    const res = loadV2Structures(dir);
    assert.equal(res.structures.eventFlow.hotspots[0].question, 'Who handles refunds?');
    assert.equal(res.structures.eventFlow.hotspots[1].question, '');
  });
});

test('structure-loader: SFTP missing op diagnostic & MQ inbox optional field (L2492, L2570)', () => {
  withTempStructure({
    'domain.yaml': `
system: shop
subdomain: orders
externContracts:
  - name: uploadBatch
    params: []
    returns: Bool
    protocol:
      transport: sftp
      endpoint: partner-sftp
      sftp:
        remotePath: outbox/batch.csv
  - name: consumeWithInbox
    params: []
    returns: Bool
    protocol:
      transport: mq
      endpoint: broker-main
      mq:
        channel: orders.events
        direction: consume
        delivery: at-least-once
        dlq:
          channel: orders.dlq
          maxRedeliveries: 3
        inbox:
          dedupKeyField: msgId
          ttl: 24h
  - name: produceNoInbox
    params: []
    returns: Bool
    protocol:
      transport: mq
      endpoint: broker-main
      mq:
        channel: orders.out
        direction: produce
        delivery: at-most-once
`,
  }, dir => {
    const res = loadV2Structures(dir);
    const sftpErr = res.diagnostics.find(d => d.code === 'V2_EXTERN_PROTOCOL_INVALID_SFTP_OP');
    assert.ok(sftpErr, 'expected V2_EXTERN_PROTOCOL_INVALID_SFTP_OP');
    assert.match(sftpErr.message, /got ""/);

    const extByName = new Map(res.structures.externContracts.map(e => [e.name, e]));
    assert.deepEqual(extByName.get('consumeWithInbox').protocol.mq.inbox, {
      dedupKeyField: 'msgId',
      ttl: '24h',
    });
    assert.equal('inbox' in extByName.get('produceNoInbox').protocol.mq, false);
  });
});
