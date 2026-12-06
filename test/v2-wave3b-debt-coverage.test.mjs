import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compileSagas } from '../lib/saga/compile.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { auditSystemLineageV2 } from '../lib/v2/system-lineage.mjs';
import { checkInput } from '../lib/v2/targets/scala-play/families/service-runtime.mjs';
import { buildV2WorkshopView } from '../lib/v2/view-v2.mjs';

const SAGA_CAPABILITIES = [
  'durable-commit-decision',
  'durable-abort-decision',
  'typed-nonterminal-unknown',
  'safe-status-reattach',
  'receipt-reconciliation',
  'participant-idempotency-query',
  'pinned-definition-codec',
  'manual-evidence-authorization',
  'cancel-before-prepare-fencing',
  'durable-manifest',
];

const RECEIPT_ID = ['txid', 'definition-version', 'args-digest', 'participant', 'resource', 'step', 'phase'];
const OP_ID = ['txid', 'definition-version', 'participant', 'resource', 'step', 'phase'];

function makeV2SagaFixture() {
  const resultKinds = ['succeeded', 'rejected-before-effects', 'compensated', 'recovery-required', 'outcome-unknown'];
  const canonical = {
    schemaVersion: 'truthsrc/v1',
    workshop: 'wave3b-saga-v2',
    valueObjects: [
      {
        name: 'OrderArgs',
        fields: [
          { name: 'walletId', dataType: 'WalletId' },
          { name: 'note', dataType: 'NoteText' },
        ],
      },
      {
        name: 'SagaOutcomeRecord',
        fields: [
          { name: 'txid', dataType: 'TxId' },
          { name: 'args', dataType: 'OrderArgs' },
        ],
      },
    ],
    ports: [
      {
        schemaVersion: 'truthsrc.saga-result-port/v1',
        name: 'OrderResultPort',
        version: 'v1',
        context: 'orders',
        payloadType: 'SagaOutcomeRecord',
        delivery: 'durable-keyed-terminal',
        query: 'read-only-original-identity',
      },
    ],
    aggregates: [
      {
        name: 'Wallet',
        identifier: { name: 'walletId', dataType: 'WalletId' },
        commands: [
          {
            name: 'HoldFunds',
            parameters: [
              { name: 'walletId', dataType: 'WalletId' },
              { name: 'txId', dataType: 'TxId' },
            ],
            produces: ['FundsHeld'],
          },
          {
            name: 'SettleFunds',
            parameters: [{ name: 'walletId', dataType: 'WalletId' }],
            produces: ['FundsSettled'],
          },
          {
            name: 'ReleaseFunds',
            parameters: [{ name: 'walletId', dataType: 'WalletId' }],
            produces: ['FundsReleased'],
          },
          {
            name: 'StartOrder',
            parameters: [
              { name: 'opId', dataType: 'OpId', origin: 'BUSINESS_INPUT' },
              { name: 'walletId', dataType: 'WalletId', origin: 'BUSINESS_INPUT' },
              { name: 'note', dataType: 'NoteText', origin: 'BUSINESS_INPUT' },
            ],
            produces: [],
          },
        ],
        events: [
          { name: 'FundsHeld', payloads: [] },
          { name: 'FundsSettled', payloads: [] },
          { name: 'FundsReleased', payloads: [] },
        ],
      },
    ],
    sagas: [
      {
        id: 'order-saga-v2',
        name: 'OrderSaga',
        seq: 1,
        version: 'v1',
        payload: {
          schemaVersion: 'truthsrc.saga/v2',
          purpose: 'Wave 3B v2 result-port and value-object verification',
          invariants: ['Single serial barrier'],
          transactionIdType: 'TxId',
          argsType: 'OrderArgs',
          args: [
            { slot: 'walletId', type: 'WalletId' },
            { slot: 'note', type: 'NoteText' },
          ],
          participants: [
            { id: 'wallet', aggregate: 'Wallet', resourceRef: { ref: 'args:walletId', type: 'WalletId' } },
          ],
          groups: [{ id: 1, dependsOn: [] }],
          steps: [
            {
              id: 'hold-wallet',
              participant: 'wallet',
              group: 1,
              phases: {
                prepare: {
                  kind: 'command',
                  commandRef: { aggregate: 'Wallet', name: 'HoldFunds' },
                  bindings: [
                    { slot: 'walletId', ref: 'args:walletId', type: 'WalletId' },
                    { slot: 'txId', ref: 'txid', type: 'TxId' },
                  ],
                  outputs: [],
                },
                commit: {
                  kind: 'command',
                  commandRef: { aggregate: 'Wallet', name: 'SettleFunds' },
                  bindings: [{ slot: 'walletId', ref: 'args:walletId', type: 'WalletId' }],
                  outputs: [],
                },
                compensate: {
                  kind: 'command',
                  commandRef: { aggregate: 'Wallet', name: 'ReleaseFunds' },
                  bindings: [{ slot: 'walletId', ref: 'args:walletId', type: 'WalletId' }],
                  outputs: [],
                },
              },
            },
          ],
          resilience: {
            mode: 'per-interaction',
            interactionTimeoutMs: 5000,
            automaticPhaseAttempts: 1,
            recovery: 'explicit-authorized',
            maxReconcileInteractions: 3,
            totalDeadline: 'unsupported',
          },
          safety: {
            commitDecision: 'durable-before-commit',
            abortDecision: 'durable-before-compensate',
            afterCommit: 'forward-recovery',
            unknown: 'reconcile-before-resume',
            compensation: 'confirmed-reservations',
            cancelBeforePrepare: 'empty-release-and-fence',
            retryIdentity: 'stable-operation',
            manualRecovery: 'authorized-reconciliation-evidence',
          },
          admission: {
            maxParticipants: 4,
            maxInFlight: 1,
            maxItemsPerChunk: 100,
            manifest: { mode: 'static', durable: true },
          },
          triggers: [
            {
              id: 'on-start',
              kind: 'command',
              sourceRef: { aggregate: 'Wallet', name: 'StartOrder' },
              idempotency: {
                ref: 'source:opId',
                type: 'OpId',
                scope: 'saga-version',
                conflict: 'reject-different-args',
              },
              argsMapping: [
                { slot: 'walletId', ref: 'source:walletId', type: 'WalletId' },
                { slot: 'note', ref: 'source:note', type: 'NoteText' },
              ],
            },
          ],
          resultKinds,
          completions: resultKinds.map(kind => ({
            kind,
            portRef: { name: 'OrderResultPort', version: 'v1' },
            bindings: [
              { slot: 'txid', ref: 'txid', type: 'TxId' },
              { slot: 'args', ref: 'args', type: 'OrderArgs' },
            ],
          })),
        },
      },
    ],
  };

  const makePhase = (cmd, ev) => ({
    kind: 'command',
    port: 'wallet.ports.WalletPort',
    commandMapper: `wallet.mappers.${cmd}`,
    confirmation: {
      kind: 'durable-receipt',
      eventRef: { aggregate: 'Wallet', name: ev },
      mapper: `wallet.mappers.${ev}`,
      outputs: [],
    },
    query: {
      mapper: `wallet.queries.${cmd}`,
      mode: 'read-only',
      identity: RECEIPT_ID,
      resultKinds: ['confirmed', 'not-executed', 'unknown'],
    },
    receipt: {
      mapper: `wallet.receipts.${cmd}`,
      version: 'r1',
      durable: true,
      identity: RECEIPT_ID,
      payloadCompatibility: 'exact',
      evidence: 'reservation-decision-effect-reconciliation',
    },
    idempotency: {
      mapper: `wallet.idempotency.${cmd}`,
      identity: OP_ID,
      payloadConflict: 'reject',
      attemptIdentity: 'excluded',
    },
  });

  const binding = {
    schemaVersion: 'truthsrc.saga-binding/v2',
    sagas: [
      {
        sagaId: 'order-saga-v2',
        version: 'v1',
        module: 'wallet.saga.OrderSaga',
        engine: {
          artifact: 'net.imadz:saga-core_2.13:0.2.1',
          apiMode: 'strict',
          entrypoint: 'net.imadz.infra.saga.strict.StrictSagaCoordinator',
          capabilities: { required: SAGA_CAPABILITIES },
        },
        codec: { id: 'order-saga-codec', version: 'c1', compatibleVersions: ['c1'], mapper: 'wallet.codecs.OrderCodec' },
        types: [
          { id: 'TxId', canonicalType: 'TxId', implementation: 'wallet.model.TxId', kind: 'id', minLength: 1, maxLength: 64 },
          { id: 'OpId', canonicalType: 'OpId', implementation: 'wallet.model.OpId', kind: 'id', minLength: 1, maxLength: 64 },
          { id: 'WalletId', canonicalType: 'WalletId', implementation: 'wallet.model.WalletId', kind: 'id', minLength: 1, maxLength: 64 },
          { id: 'NoteText', canonicalType: 'NoteText', implementation: 'wallet.model.NoteText', kind: 'string', minLength: 1, maxLength: 200 },
          {
            id: 'OrderArgs',
            canonicalType: 'OrderArgs',
            implementation: 'wallet.model.OrderArgs',
            kind: 'value-object',
            fields: [
              { slot: 'walletId', type: 'WalletId' },
              { slot: 'note', type: 'NoteText' },
            ],
          },
        ],
        participants: [
          {
            participantId: 'wallet',
            addressing: {
              resolver: 'wallet.addressing.WalletResolver',
              aggregate: 'Wallet',
              resourceType: 'WalletId',
              mode: 'exact-resource',
            },
          },
        ],
        steps: [
          {
            stepId: 'hold-wallet',
            phases: {
              prepare: makePhase('HoldFunds', 'FundsHeld'),
              commit: makePhase('SettleFunds', 'FundsSettled'),
              compensate: makePhase('ReleaseFunds', 'FundsReleased'),
            },
          },
        ],
        triggerMappers: [
          { triggerId: 'on-start', argsMapper: 'wallet.triggers.StartArgs', idempotencyMapper: 'wallet.triggers.StartIdem' },
        ],
        completionMappers: resultKinds.map(kind => ({ kind, mapper: `wallet.completions.${kind.replace(/-/gu, '_')}` })),
      },
    ],
  };

  return { canonical, binding };
}

function makeValidServiceRuntimeInput() {
  return {
    schemaVersion: 'truthsrc.service-runtime-input/v1',
    package: 'com.acme.demo',
    serviceName: 'DemoService',
    bootstrap: { id: 'demo-boot', version: 'v1' },
    journalConnection: 'jdbc.journal',
    readSideConnection: 'jdbc.readside',
    artifactSource: { document: 'truth/demo.yaml', pointer: '/service' },
    configurationScala: 'object DemoServiceConfiguration {}\n',
    endpoints: [
      {
        id: 'ep-1',
        name: 'createOrder',
        method: 'POST',
        path: '/api/orders',
        audience: 'authenticated',
        csrf: true,
        inputType: 'CreateOrderReq',
        outputType: 'CreateOrderResp',
        implId: 'order-impl',
        implVersion: 'v1',
      },
    ],
    pages: null,
    readsideFiles: [
      {
        path: 'app/com/acme/demo/readside/OrderReadside.scala',
        kind: 'service-runtime',
        content: 'object OrderReadside\n',
        deps: [],
        sources: [{ document: 'truth/demo.yaml', pointer: '/readModels/0' }],
        codeMappings: [],
      },
    ],
  };
}

describe('Wave 3B debt coverage: saga v2, single-doc loader, lineage edges, service-runtime & workshop view', () => {
  it('compileSagas v2 validates value-object types and resultPort completions (valid + error paths)', () => {
    const { canonical, binding } = makeV2SagaFixture();
    const ok = compileSagas(canonical, binding);
    assert.deepEqual(ok.diagnostics, [], `expected clean v2 saga compile, got: ${JSON.stringify(ok.diagnostics)}`);
    assert.ok(ok.ir?.sagas?.[0]?.resultPort, 'v2 IR should attach resolved resultPort');

    // Error paths for validateValueObjectType
    const badVo = structuredClone({ canonical, binding });
    badVo.canonical.valueObjects[0].fields = [
      { name: 'walletId', dataType: 'WrongType' },
      { name: 'walletId', dataType: 'WalletId' },
      { name: 'extra', dataType: 'NoteText' },
    ];
    const voErr = compileSagas(badVo.canonical, badVo.binding);
    const voCodes = new Set(voErr.diagnostics.map(d => d.code));
    assert.ok(voCodes.has('SAGA_DUPLICATE'), 'duplicate canonical VO fields rejected');
    assert.ok(voCodes.has('SAGA_TYPE_MISMATCH'), 'mismatched VO field dataType rejected');
    assert.ok(voCodes.has('SAGA_COVERAGE'), 'VO field count mismatch rejected');

    const missingVo = structuredClone({ canonical, binding });
    missingVo.canonical.valueObjects = missingVo.canonical.valueObjects.filter(v => v.name !== 'OrderArgs');
    const missingVoRes = compileSagas(missingVo.canonical, missingVo.binding);
    assert.ok(missingVoRes.diagnostics.some(d => d.code === 'SAGA_REFERENCE_INSUFFICIENT'));

    // Error paths for validateSagaResultPortCompletion
    const badPort = structuredClone({ canonical, binding });
    badPort.canonical.sagas[0].payload.completions[1].portRef.version = 'v2';
    badPort.canonical.ports[0].payloadType = 'MissingRecord';
    const portErr = compileSagas(badPort.canonical, badPort.binding);
    const portCodes = new Set(portErr.diagnostics.map(d => d.code));
    assert.ok(portCodes.has('SAGA_RESULT_PORT'), 'mixed result port versions rejected');
    assert.ok(portCodes.has('SAGA_RESULT_PORT_VERSION'), 'port version mismatch rejected');
    assert.ok(portCodes.has('SAGA_RESULT_PORT_TYPE'), 'missing result port payload record rejected');

    const missingPort = structuredClone({ canonical, binding });
    missingPort.canonical.ports = [];
    const missingPortRes = compileSagas(missingPort.canonical, missingPort.binding);
    assert.ok(missingPortRes.diagnostics.some(d => d.code === 'SAGA_RESULT_PORT'));
  });

  it('loadV2Structures handles single-document kind dispatches and extern examples', () => {
    const dir = mkdtempSync(join(tmpdir(), 'truthsrc-wave3b-singlekind-'));
    try {
      writeFileSync(join(dir, '01-system.yaml'), 'kind: system\nname: acme-sys\n', 'utf8');
      writeFileSync(join(dir, '02-sub.yaml'), 'kind: subdomain\nname: billing\n', 'utf8');
      writeFileSync(join(dir, '03-ctx.yaml'), 'kind: context\nname: billing-ctx\n', 'utf8');
      writeFileSync(join(dir, '04-role.yaml'), 'kind: role\nname: admin\n', 'utf8');
      writeFileSync(join(dir, '05-exact.yaml'), 'kind: exact-type\nname: FeeAmount\nform: decimal\nscale: 2\n', 'utf8');
      writeFileSync(join(dir, '06-vo.yaml'), 'kind: value-object\nname: BillingRef\nfields:\n  - name: code\n    type: String\n', 'utf8');
      writeFileSync(join(dir, '07-agg.yaml'), [
        'kind: aggregate',
        'name: Invoice',
        'stateFields:',
        '  - name: invoiceId',
        '    type: String',
        'commands:',
        '  - name: IssueInvoice',
        '    parameters:',
        '      - name: invoiceId',
        '        type: String',
        '    produces: [InvoiceIssued]',
        'events:',
        '  - name: InvoiceIssued',
        '    fields:',
        '      - name: invoiceId',
        '        type: String',
      ].join('\n'), 'utf8');
      writeFileSync(join(dir, '08-port.yaml'), [
        'kind: port',
        'name: BillingPort',
        'operations:',
        '  - name: issue',
        '    parameters:',
        '      - name: invoiceId',
        '        type: String',
        '    returns: Unit',
      ].join('\n'), 'utf8');
      writeFileSync(join(dir, '09-extern.yaml'), [
        'kind: extern-contract',
        'name: verifyTaxId',
        'ownerPort: BillingPort',
        'params:',
        '  - name: taxId',
        '    type: String',
        'returns: Bool',
        'examples:',
        '  - label: valid tax id',
        '    args: ["TX-001"]',
        '    expected: true',
        '  - args: ["BAD"]',
        '    expected: false',
      ].join('\n'), 'utf8');
      writeFileSync(join(dir, '10-usecases.yaml'), [
        'kind: use-cases',
        'payload:',
        '  useCases:',
        '    - id: UC-1',
        '      name: IssueInvoiceUC',
        '      actor: admin',
        '      steps:',
        '        - id: s1',
        '          aggregate: Invoice',
        '          command: IssueInvoice',
      ].join('\n'), 'utf8');
      writeFileSync(join(dir, '11-eventflow.yaml'), [
        'kind: event-flow',
        'timelines:',
        '  - id: tl-1',
        '    name: Main',
        '    events:',
        '      - event: Invoice.InvoiceIssued',
        '        sequence: 1',
        '        step: 1',
        'hotspots:',
        '  - id: HS-1',
        '    question: Confirm tax rules',
        '    status: resolved',
        '    linkedEvents: [Invoice.InvoiceIssued]',
      ].join('\n'), 'utf8');

      const loaded = loadV2Structures(dir);
      assert.equal(loaded.system, 'acme-sys');
      assert.equal(loaded.subdomain, 'billing');
      assert.equal(loaded.context, 'billing-ctx');
      assert.equal(loaded.structures.exactTypes.length, 1);
      assert.equal(loaded.structures.valueObjects.length, 1);
      assert.equal(loaded.structures.aggregates.length, 1);
      assert.equal(loaded.structures.externContracts[0].examples.length, 2);
      assert.equal(loaded.structures.externContracts[0].examples[1].label, 'example-false');
      assert.equal(loaded.structures.useCases.length, 1);
      assert.equal(loaded.structures.eventFlow.timelines.length, 1);
      assert.equal(loaded.diagnostics.filter(d => d.severity === 'error').length, 0, JSON.stringify(loaded.diagnostics));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auditSystemLineageV2 indexes readModel stateField/eventField edges and port/event dispatches', () => {
    const canonical = {
      subdomain: 'orders',
      context: 'orders',
      structures: {
        aggregates: [
          {
            name: 'Order',
            stateFields: [{ name: 'customerId', resolvedType: { kind: 'string' }, sensitivity: 'pii' }],
            commands: [
              { name: 'PlaceOrder', parameters: [{ name: 'customerId', resolvedType: { kind: 'string' } }] },
              { name: 'AuditOrder', parameters: [{ name: 'customerId', resolvedType: { kind: 'string' } }] },
            ],
            events: [
              { name: 'OrderPlaced', fields: [{ name: 'customerId', resolvedType: { kind: 'string' }, sensitivity: 'pii' }] },
            ],
          },
        ],
        ports: [
          {
            name: 'OrderPort',
            operations: [
              {
                name: 'submit',
                parameters: [{ name: 'customerId', resolvedType: { kind: 'string' } }],
                returns: 'OrderView',
                authz: { mode: 'public' },
              },
            ],
          },
        ],
        readModels: [
          {
            name: 'OrderView',
            fields: [
              { name: 'f1', source: 'stateField:Order.customerId', resolvedType: { kind: 'string' } },
              { name: 'f2', source: 'eventField:Order.OrderPlaced.customerId', resolvedType: { kind: 'string' } },
              { name: 'f3', source: 'eventField:OrderPlaced.customerId', resolvedType: { kind: 'string' } },
              { name: 'f4', resolvedType: { kind: 'string' } },
            ],
          },
          {
            name: 'OrderStateView',
            sourceAggregate: 'Order',
            fields: [
              { name: 'cust', source: 'stateField:customerId', resolvedType: { kind: 'string' } },
            ],
          },
        ],
      },
      behaviors: [],
      eventFolds: [],
      lineage: {
        dispatches: [
          {
            trigger: 'OrderPort.submit',
            target: 'Order.PlaceOrder',
            ruleId: 'R1',
            bindings: [
              { param: 'customerId', source: '@PROPAGATED' },
              { param: 'ignored', source: '@CONST' },
            ],
          },
          {
            trigger: 'Order.OrderPlaced',
            target: 'Order.AuditOrder',
            ruleId: 'R2',
            bindings: [{ param: 'customerId', source: '@PROPAGATED' }],
          },
        ],
      },
    };
    const res = auditSystemLineageV2({ canonicals: [canonical], domainMap: { integrations: [] } });
    assert.ok(res.graphStats.nodeCount > 0);
    assert.ok(res.graphStats.edgeCount >= 6, `expected >=6 lineage edges, got ${res.graphStats.edgeCount}`);
  });

  it('service-runtime checkInput validates valid and invalid readsideFiles entries', () => {
    const valid = makeValidServiceRuntimeInput();
    assert.doesNotThrow(() => checkInput(valid));

    const badCases = [
      inp => { inp.readsideFiles = 'not-array'; },
      inp => { inp.readsideFiles.push({ ...inp.readsideFiles[0] }); },
      inp => { inp.readsideFiles[0].kind = 'invalid-kind'; },
      inp => { inp.readsideFiles[0].deps = 'nope'; },
      inp => { inp.readsideFiles[0].sources = []; },
      inp => { inp.readsideFiles[0].codeMappings = null; },
    ];
    for (const mutate of badCases) {
      const copy = structuredClone(valid);
      mutate(copy);
      assert.throws(() => checkInput(copy), /SR_INPUT:/u);
    }
  });

  it('buildV2WorkshopView maps read-model, saga, and pipeline nodes across truth, scaffold, and handwritten files', () => {
    const root = mkdtempSync(join(tmpdir(), 'truthsrc-wave3b-view-'));
    try {
      mkdirSync(join(root, '.truthsrc'), { recursive: true });
      mkdirSync(join(root, 'truth/demo/structures'), { recursive: true });
      mkdirSync(join(root, 'generated-scaffold/scala/com/acme/readside'), { recursive: true });
      mkdirSync(join(root, 'generated-scaffold/scala/com/acme/saga'), { recursive: true });
      mkdirSync(join(root, 'handwritten/scala/com/acme'), { recursive: true });

      writeFileSync(join(root, 'truth/demo/structures/model.yaml'), [
        'readModels:',
        '  - name: OrderSummaryView',
        '    fields:',
        '      - name: orderId',
        '        type: String',
        'sagas:',
        '  - name: CheckoutSaga',
        '    steps: []',
        'pipelines:',
        '  - name: SettlementPipeline',
        '    steps: []',
      ].join('\n'), 'utf8');

      writeFileSync(
        join(root, 'generated-scaffold/scala/com/acme/readside/OrderSummaryView.scala'),
        '// @ProvenanceId(readmodel:OrderSummaryView)\n// @knowledge OrderSummaryView\nfinal case class OrderSummaryView(orderId: String)\n',
        'utf8',
      );
      writeFileSync(
        join(root, 'handwritten/scala/com/acme/CustomReadModel.scala'),
        'object CustomReadModel { val ref = "OrderSummaryView" }\n',
        'utf8',
      );
      writeFileSync(
        join(root, 'generated-scaffold/scala/com/acme/saga/CheckoutSagaModule.scala'),
        'object CheckoutSagaModule\n',
        'utf8',
      );
      writeFileSync(
        join(root, 'generated-scaffold/scala/com/acme/saga/SettlementPipelineProcessBootstrap.scala'),
        'object SettlementPipelineProcessBootstrap\n',
        'utf8',
      );

      const dbPath = join(root, '.truthsrc/knowledge.sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, layer TEXT, payload TEXT);
        CREATE TABLE edges (from_id TEXT, to_id TEXT, relation TEXT);
        CREATE TABLE cloze_slots (slot_id TEXT PRIMARY KEY, target TEXT, kind TEXT, layer TEXT, tier TEXT, rule_ids TEXT, provenance TEXT);
        CREATE TABLE file_coverage (path TEXT PRIMARY KEY, branch TEXT, tier TEXT, stage TEXT, evidence_tier TEXT, contract_ref TEXT, file_sha256 TEXT);
      `);
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('system', 'acme');
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('context', 'demo');
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('canonicalSha256', 'deadbeef');
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('schemaVersion', 'co-arising.canonical/v2');
      const insNode = db.prepare('INSERT INTO nodes (id, kind, name, layer, payload) VALUES (?, ?, ?, ?, ?)');
      insNode.run('readmodel:OrderSummaryView', 'read-model', 'OrderSummaryView', 'infrastructure', '{}');
      insNode.run('saga:CheckoutSaga', 'saga', 'CheckoutSaga', 'application', '{"steps":[]}');
      insNode.run('pipeline:SettlementPipeline', 'pipeline', 'SettlementPipeline', 'application', '{}');
      db.close();

      const view = buildV2WorkshopView({ rootDir: root });
      const byId = new Map(view.nodes.map(n => [n.id, n]));
      assert.equal(byId.get('readmodel:OrderSummaryView')?.state, 'mapped');
      assert.ok(byId.get('readmodel:OrderSummaryView').locations.length >= 2);
      assert.equal(byId.get('saga:CheckoutSaga')?.state, 'mapped');
      assert.equal(byId.get('pipeline:SettlementPipeline')?.state, 'mapped');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
