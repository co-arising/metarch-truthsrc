import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyV2DataLineage } from '../lib/v2/lineage.mjs';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';

function buildSyntheticCanonical({ includeAccountIdOnPort = true } = {}) {
  const portParams = [
    ...(includeAccountIdOnPort ? [{ name: 'accountId', resolvedType: { kind: 'string' } }] : []),
    { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
  ];

  return {
    schemaVersion: 'co-arising.canonical-v2/v1',
    canonicalSha256: 'tck-dispatch-sharding-projection-decoder-0001',
    metadata: {
      subdomain: 'order-billing',
      boundedContext: 'OrderBilling',
      package: 'com.example.orderbilling',
    },
    structures: {
      valueObjects: [],
      enums: [],
      exactTypes: [],
      externContracts: [
        {
          name: 'verifyAccount',
          ownerPort: 'BillingGateway',
          params: [{ name: 'accountId', resolvedType: { kind: 'string' } }],
          returnType: { kind: 'boolean' },
        },
      ],
      aggregates: [
        {
          name: 'OrderAccount',
          idField: 'accountId',
          state: {
            fields: [
              { name: 'status', resolvedType: { kind: 'string' }, initial: '"pending"' },
              { name: 'approvedAmount', resolvedType: { kind: 'decimal', scale: 2 }, initial: '0' },
            ],
          },
          commands: [
            {
              name: 'ApproveOrder',
              parameters: [
                { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
              ],
            },
          ],
          events: [
            {
              name: 'OrderApproved',
              fields: [
                { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
              ],
            },
          ],
        },
      ],
      ports: [
        {
          name: 'BillingGateway',
          kind: 'outbound',
          operations: [
            { name: 'verifyAccount', parameters: [{ name: 'accountId', resolvedType: { kind: 'string' } }] },
          ],
        },
        {
          name: 'OrderPortal',
          kind: 'inbound',
          operations: [
            {
              name: 'approveOrder',
              parameters: portParams,
            },
          ],
        },
      ],
      stories: [
        {
          name: 'OrderApprovalFlow',
          parameters: [],
        },
      ],
      readModels: [
        {
          name: 'order-summary-view',
          storage: 'relational',
          keyField: 'accountId',
          subscribedEvents: ['OrderAccount.OrderApproved'],
          fields: [
            { name: 'accountId', resolvedType: { kind: 'string' }, source: 'entityKey' },
            { name: 'approvedAmount', resolvedType: { kind: 'decimal', scale: 2 }, source: 'eventField:OrderAccount.OrderApproved.amount' },
          ],
        },
      ],
    },
    behaviors: [
      {
        layer: 'domain',
        target: 'OrderAccount',
        rules: [
          {
            id: 'APPROVE_OK',
            command: 'ApproveOrder',
            triggerKind: 'command',
            actions: [
              {
                kind: 'emit',
                modality: 'SHALL',
                target: 'OrderApproved',
                assignments: [],
              },
            ],
          },
        ],
        eventFolds: [
          {
            event: 'OrderApproved',
            assignments: [
              { target: { segments: ['state', 'status'] }, value: { kind: 'literal', value: 'approved' } },
              { target: { segments: ['state', 'approvedAmount'] }, value: { kind: 'path', segments: ['event', 'amount'] } },
            ],
          },
        ],
      },
      {
        layer: 'application',
        target: 'OrderApprovalFlow',
        rules: [
          {
            id: 'US-OA-01',
            command: 'OrderPortal.approveOrder',
            triggerKind: 'operation',
            guard: {
              kind: 'compare',
              op: '==',
              left: { kind: 'member', object: { kind: 'var', name: 'acct' }, field: 'status' },
              right: { kind: 'literal', value: 'pending' },
            },
            actions: [
              {
                kind: 'dispatch',
                modality: 'SHALL',
                target: 'OrderAccount.ApproveOrder',
              },
            ],
          },
        ],
      },
    ],
  };
}

test('TCK-1: verifyV2DataLineage verifies aggregate idField binding on story dispatches', () => {
  const boundCanonical = buildSyntheticCanonical({ includeAccountIdOnPort: true });
  const boundRes = verifyV2DataLineage(
    boundCanonical.behaviors,
    boundCanonical.structures,
    new Map(),
    { strictLineage: false },
  );
  assert.equal(boundRes.lineage.dispatches.length, 1);
  assert.equal(boundRes.lineage.dispatches[0].entityIdBinding.field, 'accountId');
  assert.equal(boundRes.lineage.dispatches[0].entityIdBinding.source, '@PROPAGATED');
  const boundIdDiags = boundRes.diagnostics.filter(
    d => d.code === 'V2_LINEAGE_DISPATCH_UNBOUND_PARAM' && d.message.includes('accountId'),
  );
  assert.equal(boundIdDiags.length, 0);

  const unboundCanonical = buildSyntheticCanonical({ includeAccountIdOnPort: false });
  const unboundRes = verifyV2DataLineage(
    unboundCanonical.behaviors,
    unboundCanonical.structures,
    new Map(),
    { strictLineage: false },
  );
  assert.equal(unboundRes.lineage.dispatches.length, 1);
  assert.equal(unboundRes.lineage.dispatches[0].entityIdBinding.field, 'accountId');
  assert.equal(unboundRes.lineage.dispatches[0].entityIdBinding.source, 'unbound');
  const unboundIdDiags = unboundRes.diagnostics.filter(
    d => d.code === 'V2_LINEAGE_DISPATCH_UNBOUND_PARAM' && d.message.includes('accountId'),
  );
  assert.equal(unboundIdDiags.length, 1);
});

test('TCK-2 & TCK-3: scala-cqrs-play-service-v2 wires Dispatch-to-Sharding and DomainEventDecoder', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'truthsrc-tck-dispatch-proj-'));
  try {
    const canonical = buildSyntheticCanonical({ includeAccountIdOnPort: true });
    const res = generateScalaCqrsPlayServiceV2(canonical, {
      outDir,
      packageName: 'com.example.orderbilling',
    });
    assert.ok(Array.isArray(res.files) && res.files.length > 0);

    const readGen = relPath =>
      readFileSync(join(outDir, 'generated-scaffold', relPath), 'utf8');

    // TCK-2A: AggregateCommandDispatcher routes "<Agg>.<Cmd>" to real ClusterSharding entityRefFor.ask
    const dispatcher = readGen('scala/com/example/orderbilling/infrastructure/connectors/AggregateCommandDispatcher.scala');
    assert.match(dispatcher, /orderAccountRepository:\s*OrderAccountRepository/);
    assert.match(dispatcher, /case\s+"OrderAccount\.ApproveOrder"\s*=>/);
    assert.match(dispatcher, /orderAccountRepository\.entityRefFor\(entityId\)\.ask\[OrderAccountProtocol\.Reply\]/);
    assert.match(dispatcher, /throw new AggregateCommandRefusedException\(err\)/);

    // TCK-2B: ConnectorBackedOutboundConnectors delegates dispatch() to AggregateCommandDispatcher (no no-op stub)
    const connectors = readGen('scala/com/example/orderbilling/infrastructure/connectors/ConnectorBackedOutboundConnectors.scala');
    assert.match(connectors, /dispatcher:\s*AggregateCommandDispatcher/);
    assert.match(connectors, /dispatcher\.dispatch\(target,\s*payload\)/);
    assert.doesNotMatch(connectors, /def dispatch\([^)]*\):\s*Future\[Unit\]\s*=\s*Future\.successful\(\(\)\)/);

    // TCK-2C: the story HTTP core behind the Play controller propagates DispatchContext.withEntityId and maps
    // AggregateCommandRefusedException; the Play controller itself only hands every request over to that core.
    const controller = readGen('scala/controllers/OrderApprovalFlowPlayController.scala');
    assert.match(controller, /new OrderApprovalFlowController\(handler, externs, effects/u, 'PlayController must delegate to the story HTTP core');
    const storyCore = readGen('scala/com/example/orderbilling/interfaces/http/OrderApprovalFlowController.scala');
    assert.match(storyCore, /DispatchContext\.withEntityId\(dispatchEntityId\)/);
    assert.match(storyCore, /case ex:\s*AggregateCommandRefusedException\s*=>\s*Left\(ex\.error\)/);

    // TCK-3A: DomainEventDecoder decodes journal Protobuf *EventPO back to domain events with pass-through
    const decoder = readGen('scala/com/example/orderbilling/infrastructure/persistence/DomainEventDecoder.scala');
    assert.match(decoder, /case po:\s*pb\.OrderAccountEventPO\s*=>\s*DomainConverters\.decodeOrderAccountEventPO\(po\)/);
    assert.match(decoder, /case other\s*=>\s*other/);

    // TCK-3B: ReadSide ProjectionHandler decodes via injected eventDecoder (Onion DIP compliant: zero infrastructure import)
    const readsideHandler = readGen('scala/com/example/orderbilling/application/readmodels/order_summary_readside/OrderSummaryReadsideProjectionHandler.scala');
    assert.doesNotMatch(readsideHandler, /import\s+.*\.infrastructure\./);
    assert.match(readsideHandler, /eventDecoder:\s*Any\s*=>\s*Any\s*=\s*identity/);
    assert.match(readsideHandler, /eventDecoder\(envelope\.event\)\s+match\s*\{/);

    // TCK-3C: Infrastructure ReadsideBootstrap wires DomainEventDecoder.decode into the projection
    const readsideBootstrap = readGen('scala/com/example/orderbilling/infrastructure/bootstrap/OrderSummaryReadsideBootstrap.scala');
    assert.match(readsideBootstrap, /DomainEventDecoder\.decode/);

    // TCK-4: conf/persistence.conf binds MongoDB ObjectIdOffset to jackson-cbor for allow-java-serialization = off
    const persistenceConf = readGen('conf/persistence.conf');
    assert.match(persistenceConf, /"akka\.contrib\.persistence\.mongodb\.ObjectIdOffset"\s*=\s*jackson-cbor/);

    // TCK-5: ProjectionOffsetStoreSchema declares manifest VARCHAR(255) (never VARCHAR(4))
    const offsetSchema = readGen('scala/com/example/orderbilling/infrastructure/persistence/ProjectionOffsetStoreSchema.scala');
    assert.match(offsetSchema, /manifest\s+VARCHAR\(255\)\s+NOT\s+NULL/);
    assert.doesNotMatch(offsetSchema, /VARCHAR\(4\)/);

    // TCK-5B: ScalikeJdbcProjectionSession must reset readOnly=false before setAutoCommit(false)
    const jdbcSession = readGen('scala/com/example/orderbilling/infrastructure/persistence/ScalikeJdbcProjectionSession.scala');
    assert.match(jdbcSession, /c\.setReadOnly\(false\)/, 'ScalikeJdbcProjectionSession must clear pooled readOnly flag before writing offsets');

    // TCK-5C: ReadSide RepositoryImpl must use DB.autoCommit (never DB.readOnly) to avoid poisoning DBCP2 pooled connections on PostgreSQL
    const readsideRepoImpl = readGen('scala/com/example/orderbilling/infrastructure/repositories/projection/OrderSummaryReadsideRepositoryImpl.scala');
    assert.match(readsideRepoImpl, /DB\.autoCommit\s*\{\s*implicit session =>/);
    assert.doesNotMatch(readsideRepoImpl, /DB\.readOnly/, 'ReadSide RepositoryImpl must not call DB.readOnly (poisons Commons DBCP2 pool for subsequent DB.localTx writes)');

    // TCK-6: AggregateBackedServerSnapshotProvider derives Sharding GetState loader + AST state alias ("acct")
    const snapProvider = readGen('scala/com/example/orderbilling/infrastructure/api/AggregateBackedServerSnapshotProvider.scala');
    assert.match(snapProvider, /def loadOrderAccount\(entityId: String\): Future\[Map\[String, Any\]\]/);
    assert.match(snapProvider, /case "OrderPortal\.approveOrder" =>/);
    assert.match(snapProvider, /Seq\("acct", "orderAccount"\)/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('TCK-6B: the server snapshot provider also follows a response built from aggregate state (declared aliases only)', () => {
  // A rule that neither guards on state nor dispatches still needs the snapshot when its response reads one.
  const respondFromState = {
    id: 'US-OA-02',
    command: 'OrderPortal.approveOrder',
    triggerKind: 'operation',
    guard: { kind: 'boolean', value: true },
    actions: [{
      kind: 'respond',
      modality: 'SHALL',
      response: 'OrderAck',
      constraint: {
        kind: 'compare',
        op: '==',
        left: { kind: 'member', object: { kind: 'var', name: 'acct' }, field: 'status' },
        right: { kind: 'string', value: 'pending' },
      },
      assignments: [],
    }],
  };
  const providerOf = aliases => {
    const canonical = buildSyntheticCanonical();
    canonical.structures.aggregates[0].aliases = aliases;
    canonical.behaviors[1].rules = [respondFromState];
    const outDir = mkdtempSync(join(tmpdir(), 'truthsrc-tck-snapshot-response-'));
    try {
      generateScalaCqrsPlayServiceV2(canonical, { outDir, packageName: 'com.example.orderbilling' });
      return readFileSync(join(outDir, 'generated-scaffold/scala/com/example/orderbilling/infrastructure/api/AggregateBackedServerSnapshotProvider.scala'), 'utf8');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  };
  assert.match(providerOf(['acct']), /case "OrderPortal\.approveOrder" =>\s*loadWithAliases\(payload, principal, "accountId", loadOrderAccount, Seq\("acct", "orderAccount"\)\)/u);
  // Inside actions only an alias truth declares for the aggregate counts: `view.<field>` is a read model, not state.
  assert.doesNotMatch(providerOf(['orderAccount']), /case "OrderPortal\.approveOrder" =>/u);
});

test('TCK-6C: an operation that reads aggregate state without a parameter carrying its identity is reported, not silently resolved from the caller', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'truthsrc-tck-snapshot-identity-'));
  try {
    const unbound = generateScalaCqrsPlayServiceV2(buildSyntheticCanonical({ includeAccountIdOnPort: false }), { outDir: join(outDir, 'unbound'), packageName: 'com.example.orderbilling' });
    const reported = (unbound.diagnostics ?? []).filter(d => d.code === 'V2_SNAPSHOT_IDENTITY_UNBOUND');
    assert.equal(reported.length, 1);
    assert.equal(reported[0].severity, 'warning');
    assert.match(
      reported[0].message,
      /operation "OrderPortal\.approveOrder" reads the state of aggregate "OrderAccount" \(identity field "accountId"\) but none of its parameters carries that identity; the server snapshot falls back to the caller's principal id/u,
    );
    const bound = generateScalaCqrsPlayServiceV2(buildSyntheticCanonical({ includeAccountIdOnPort: true }), { outDir: join(outDir, 'bound'), packageName: 'com.example.orderbilling' });
    assert.equal((bound.diagnostics ?? []).filter(d => d.code === 'V2_SNAPSHOT_IDENTITY_UNBOUND').length, 0, 'a parameter named after the identity field binds the snapshot');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('TCK-5D: ApplicationBootstrap scopes each ReadSide projection tags strictly to its subscribed sourceAggregates', () => {
  const canonical = buildSyntheticCanonical();
  canonical.structures.aggregates.push({
    name: 'UnrelatedAuditLog',
    idField: 'auditId',
    stateFields: [{ name: 'auditId', type: 'string' }],
    commands: [],
    events: [{ name: 'AuditRecorded', fields: [{ name: 'auditId', type: 'string' }] }],
  });
  const outDir = mkdtempSync(join(tmpdir(), 'truthsrc-tck-readside-tags-'));
  try {
    generateScalaCqrsPlayServiceV2(canonical, {
      outDir,
      packageName: 'com.example.orderbilling',
      force: true,
    });
    const bootstrap = readFileSync(
      join(outDir, 'generated-scaffold/scala/com/example/orderbilling/infrastructure/bootstrap/ApplicationBootstrap.scala'),
      'utf8',
    );
    const m = bootstrap.match(/initOrderSummaryReadsideProjection\([\s\S]*?\n  \)/);
    assert.ok(m, 'ApplicationBootstrap must call initOrderSummaryReadsideProjection');
    assert.match(m[0], /tags\s*=\s*OrderAccountAggregate\.tags,/);
    assert.doesNotMatch(m[0], /UnrelatedAuditLogAggregate\.tags/, 'ReadSide projection must not subscribe to unrelated aggregate tags');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
