import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderAtlasHtml } from '../lib/v2/atlas-viewer.mjs';
import {
  csvCell,
  escapeMermaidLabel,
  firstNonNull,
  normalizeSystemLineageForDiagrams,
  sanitizeId,
} from '../lib/v2/diagrams/_internal/helpers.mjs';
import {
  buildAuthzMatrixDiagram,
  buildDeploymentTopologyDiagram,
  buildOnionArchitectureDiagram,
  buildReadSideDiagram,
  buildTestingStrategyDiagram,
} from '../lib/v2/diagrams/_internal/solution-diagrams.mjs';

describe('atlas-viewer template & diagrams solution-space _internal modules (#19 Stage 3A)', () => {
  it('renderAtlasHtml renders escaped title, redacted local paths, and preserves $& tokens verbatim', () => {
    const html = renderAtlasHtml({
      title: 'Demo <Atlas> "$&"',
      meta: { system: 'demo', scope: 'core', path: '/Users/alice/secret/file.yaml' },
      diagrams: [{ id: 'd1', text: 'price $& $$ $1' }],
    });
    assert.match(html, /<title>Demo &lt;Atlas&gt; &quot;\$&amp;&quot;<\/title>/u);
    assert.ok(html.includes('price $\\u0026 $$ $1'));
    assert.ok(!html.includes('{{ATLAS_BUNDLE_JSON}}'));
    assert.ok(!html.includes('/Users/alice'));
    assert.ok(html.includes('[local-path-redacted]'));
  });

  it('helpers.mjs sanitizes IDs, escapes Mermaid labels, quotes CSV cells, and normalizes systemLineage', () => {
    assert.equal(sanitizeId('a-b.c/1'), 'a_b_c_1');
    assert.equal(sanitizeId(null), 'N');
    assert.equal(escapeMermaidLabel('hi "a"\nb'), 'hi \'a\' b');
    assert.equal(escapeMermaidLabel(null), '');
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('a"b'), '"a""b"');
    assert.equal(csvCell(null), '');
    assert.equal(firstNonNull(null, undefined, 0, 'x'), 0);
    assert.equal(firstNonNull(null, undefined), '');

    assert.equal(normalizeSystemLineageForDiagrams(null), null);
    const norm = normalizeSystemLineageForDiagrams(
      {
        system: 'SysA',
        subdomains: [
          'orders',
          { system: 'ObjSys', subdomain: 'shipping' },
          { name: 'billing', subdomainType: 'supporting', boundedContext: 'bc-billing' },
          {},
        ],
        integrations: [
          { id: 'int-1', upstreamSubdomain: 'orders', upstreamEvent: 'OrderPlaced', downstreamSubdomain: 'billing', downstreamTarget: 'CreateInvoice', boundaryKind: 'cross-bc' },
          { id: 'int-2' },
        ],
        piiLeaks: [{ field: 'ssn' }],
        cycles: [],
      },
      [{ system: 'CanonSys', subdomain: 'orders', subdomainType: 'supporting', context: 'bc-orders' }],
      {
        integrations: [
          { id: 'int-2', from: { subdomain: 'orders', event: 'Ev2' }, to: { subdomain: 'billing', port: 'PayPort' }, relation: 'OHS' },
        ],
      },
    );
    assert.equal(norm.subdomains[0].system, 'SysA');
    assert.equal(norm.subdomains[0].subdomain, 'orders');
    assert.equal(norm.subdomains[0].subdomainType, 'supporting');
    assert.equal(norm.subdomains[0].boundedContext, 'bc-orders');
    assert.equal(norm.subdomains[1].system, 'ObjSys');
    assert.equal(norm.subdomains[1].boundedContext, 'shipping');
    assert.equal(norm.subdomains[2].system, 'SysA');
    assert.equal(norm.subdomains[2].subdomain, 'billing');
    assert.equal(norm.subdomains[2].subdomainType, 'supporting');
    assert.equal(norm.subdomains[2].boundedContext, 'bc-billing');
    assert.equal(norm.subdomains[3].subdomain, 'default');
    assert.equal(norm.subdomains[3].boundedContext, 'default');
    assert.equal(norm.integrations[0].fromSubdomain, 'orders');
    assert.equal(norm.integrations[0].boundary, 'cross-bc');
    assert.equal(norm.integrations[1].toTarget, 'PayPort');
    assert.equal(norm.integrations[1].relation, 'OHS');
    assert.equal(norm.summary.subdomainCount, 4);
    assert.equal(norm.summary.integrationEdgeCount, 2);
    assert.equal(norm.summary.piiLeakCount, 1);
    assert.equal(norm.summary.cycleCount, 0);

    const normDefaults = normalizeSystemLineageForDiagrams(
      { subdomains: ['lone', 'fromCanon', {}] },
      [{ system: 'CanonOnly', subdomain: 'fromCanon' }],
    );
    assert.equal(normDefaults.subdomains[0].system, 'System');
    assert.equal(normDefaults.subdomains[0].subdomainType, 'core');
    assert.equal(normDefaults.subdomains[0].boundedContext, 'lone');
    assert.equal(normDefaults.subdomains[1].system, 'CanonOnly');
    assert.equal(normDefaults.subdomains[2].system, 'System');
    assert.equal(normDefaults.integrations.length, 0);
  });

  it('solution-diagrams.mjs builds onion, authz, readside, testing, and deployment diagrams across all branches', () => {
    const emptyOnion = buildOnionArchitectureDiagram({});
    assert.match(emptyOnion.mermaid, /IF_NONE/u);
    assert.match(emptyOnion.mermaid, /APP_NONE/u);
    assert.match(emptyOnion.mermaid, /INF_NONE/u);
    assert.match(emptyOnion.summary, /4A 确定性 0/u);
    assert.equal(emptyOnion.structured.layers.length, 4);

    // Outbound port only (no MVs) & MVs only (no outbound ports) must NOT emit INF_NONE
    const mvOnlyOnion = buildOnionArchitectureDiagram({
      readside: { materializedViews: [{ name: 'only_mv', storage: 'mongo' }] },
    });
    assert.ok(!mvOnlyOnion.mermaid.includes('INF_NONE'));
    assert.match(mvOnlyOnion.mermaid, /ReadSide MV: only_mv \(stream\)/u);
    assert.equal(mvOnlyOnion.structured.layers[3].items[0].badge, 'stream · mongo');

    const portOnlyOnion = buildOnionArchitectureDiagram({
      structures: { ports: [{ name: 'MailPort', direction: 'outbound' }] },
    });
    assert.ok(!portOnlyOnion.mermaid.includes('INF_NONE'));

    const richCanonical = {
      system: 'demo',
      context: 'bc-core',
      subdomain: 'orders',
      structures: {
        roles: [{ name: 'Buyer' }],
        aggregates: [{ name: 'Order', commands: [{ name: 'Create' }], events: [{ name: 'Created' }] }],
        ports: [
          {
            name: 'OrderHttp',
            direction: 'inbound',
            operations: [
              { name: 'create', callerKind: 'external-http', authz: { mode: 'roles' } },
              { name: 'cronSync', callerKind: 'cron' },
              { name: 'authOnly', authz: { mode: 'external-pdp' } },
              { name: 'ping' },
            ],
          },
          { name: 'EmptyPort', direction: 'inbound' },
          { name: 'PaymentGateway', direction: 'outbound' },
        ],
        readModels: [
          {
            name: 'OrderView',
            visibleTo: ['Buyer'],
            rowScope: 'owner',
            sourceEvents: ['Order.Created'],
            fields: [{ name: 'id' }],
          },
          {
            name: 'PublicView',
            sourceEvents: ['Order.Created'],
          },
        ],
      },
      behaviors: [
        { layer: 'application', target: 'OrderStory' },
        { layer: 'application', target: 'ClozeStory' },
        { layer: 'domain', target: 'Order.Create' },
      ],
      clozeSlots: [{ target: 'ClozeStory' }],
      verificationSummary: { deterministicCount: 2 },
      readside: {
        materializedViews: [
          {
            name: 'order_mv',
            refreshMode: 'batch',
            storage: 'postgres',
            strategy: 'upsert',
            derivedColumns: ['id'],
            servesReadModels: ['OrderView', 'PublicView'],
          },
          {
            name: 'stream_mv',
            storage: 'mongo',
            strategy: 'append',
            servesReadModels: ['PublicView'],
          },
        ],
      },
      lineage: {
        authzMatrix: [
          {
            operation: 'OrderHttp.create',
            mode: 'external-pdp',
            policyRef: 'opa-orders',
            action: 'write',
            scope: 'tenant',
            resource: { type: 'Order', ownerField: 'buyerId', relation: 'owns' },
            requiresEntitlement: [{ code: 'ENT_CREATE', matchParam: 'tenantId' }, { code: 'ENT_BASIC' }],
          },
          {
            operation: 'OrderHttp.pdpDefault',
            mode: 'external-pdp',
          },
          {
            operation: 'OrderHttp.list',
            mode: 'roles',
            allowedRoles: ['Buyer', 'Admin'],
            action: 'read',
            scope: 'self',
            resource: { type: 'Order' },
          },
          {
            operation: 'OrderHttp.rolesDefault',
            mode: 'roles',
            allowedRoles: ['Buyer'],
          },
          {
            operation: 'OrderHttp.internalOp',
            mode: 'internal-only',
            callerKind: 'scheduler',
          },
          {
            operation: 'OrderHttp.webhookOp',
            callerKind: 'webhook',
          },
          {
            operation: 'OrderHttp.ping',
          },
        ],
      },
      testing: {
        layers: {
          domain: { harness: 'pure-unit', minLineCoverage: 90, mutationGate: true },
          application: { harness: 'akka-testkit', minLineCoverage: 80, doubles: ['PaymentGateway'] },
          interfaces: { harness: 'play-test', verifyAuthzMatrix: true },
          infrastructure: { harness: 'tck', requireTck: true },
        },
        parallelTdd: { workspaceMode: 'share' },
      },
    };

    const onion = buildOnionArchitectureDiagram(richCanonical);
    assert.match(onion.mermaid, /OrderHttp\.create \[external-http\]/u);
    assert.match(onion.mermaid, /OrderHttp\.authOnly \[external-pdp\]/u);
    assert.match(onion.mermaid, /OrderHttp\.ping \[http\]/u);
    assert.match(onion.mermaid, /ClozeStory \[4B @cloze\]/u);
    assert.match(onion.mermaid, /OrderStory \[4A det\]/u);
    assert.match(onion.mermaid, /Aggregate: Order \(1 Z3 slices\)/u);
    assert.match(onion.mermaid, /Adapter: PaymentGateway/u);
    assert.match(onion.mermaid, /ReadSide MV: order_mv \(batch\)/u);
    assert.match(onion.summary, /4A 确定性 2/u);
    const ifBadges = Object.fromEntries(onion.structured.layers[0].items.map(i => [i.label, i.badge]));
    assert.equal(ifBadges['OrderHttp.create'], 'roles');
    assert.equal(ifBadges['OrderHttp.cronSync'], 'cron');
    assert.equal(ifBadges['OrderHttp.ping'], 'http');
    const appBadges = Object.fromEntries(onion.structured.layers[1].items.map(i => [i.label, i.badge]));
    assert.equal(appBadges.OrderStory, '4A deterministic');
    assert.equal(appBadges.ClozeStory, '4B @cloze');
    const infraBadges = Object.fromEntries(onion.structured.layers[3].items.map(i => [i.label, i.badge]));
    assert.equal(infraBadges.order_mv, 'batch · postgres');
    assert.equal(infraBadges.stream_mv, 'stream · mongo');

    const authzEmpty = buildAuthzMatrixDiagram({});
    assert.match(authzEmpty.mermaid, /No inbound authz operations declared/u);
    const authz = buildAuthzMatrixDiagram(richCanonical);
    assert.match(authz.mermaid, /PDP: opa-orders/u);
    assert.match(authz.mermaid, /PDP: external/u);
    assert.match(authz.mermaid, /\|"allow"\| OP_OrderHttp_pdpDefault/u);
    assert.match(authz.mermaid, /Role: Buyer/u);
    assert.match(authz.mermaid, /\|"read"\| OP_OrderHttp_list/u);
    assert.match(authz.mermaid, /\|"roles"\| OP_OrderHttp_rolesDefault/u);
    assert.match(authz.mermaid, /CALLER_internal_only/u);
    assert.match(authz.mermaid, /CALLER_webhook/u);
    assert.match(authz.mermaid, /CALLER_public/u);
    assert.match(authz.mermaid, /OrderHttp\.ping \(undeclared\)/u);
    assert.match(authz.mermaid, /Resource: Order \(buyerId\)/u);
    assert.match(authz.mermaid, /OP_OrderHttp_list -->\|"resource"\| RES_Order/u);
    assert.match(authz.mermaid, /Entitlement: ENT_CREATE/u);
    assert.equal(authz.structured.nodes.filter(n => n.id === 'RES_Order').length, 1);
    assert.ok(authz.structured.edges.some(e => e.label === 'write (tenant)'));
    assert.ok(authz.structured.edges.some(e => e.label === ' ()'));
    assert.ok(authz.structured.edges.some(e => e.label === 'roles · self'));
    assert.ok(authz.structured.edges.some(e => e.label === 'roles · '));
    assert.ok(authz.structured.edges.some(e => e.from === 'CALLER_internal_only' && e.label === 'scheduler'));
    assert.ok(authz.structured.edges.some(e => e.from === 'CALLER_public' && e.label === ''));
    assert.ok(authz.structured.edges.some(e => e.label === 'match:tenantId'));
    assert.ok(authz.structured.edges.some(e => e.label === 'requires'));

    const rsMv = buildReadSideDiagram(richCanonical);
    assert.match(rsMv.mermaid, /MV_order_mv/u);
    assert.match(rsMv.mermaid, /MV_stream_mv\["?"?|\(\["stream_mv \[stream · mongo\]"\]\)/u);
    assert.match(rsMv.mermaid, /RM_OrderView\["RM: OrderView \(Buyer\)"\]/u);
    assert.match(rsMv.mermaid, /RM_PublicView\["RM: PublicView \(default\)"\]/u);
    assert.match(rsMv.mermaid, /EV_Order_Created/u);
    const streamMvNode = rsMv.structured.nodes.find(n => n.id === 'MV_stream_mv');
    assert.equal(streamMvNode.detail, 'append · 0 cols');
    const pubRmNode = rsMv.structured.nodes.find(n => n.id === 'RM_PublicView');
    assert.equal(pubRmNode.detail, '');
    assert.ok(rsMv.structured.edges.some(e => e.from === 'EV_Order_Created' && e.to === 'MV_stream_mv' && e.label === 'stream'));
    assert.equal(rsMv.structured.readModels[0].rowScope, 'owner');
    assert.equal(rsMv.structured.readModels[1].rowScope, null);
    assert.equal(rsMv.structured.readModels[1].fieldCount, 0);

    const rsFallback = buildReadSideDiagram({ structures: richCanonical.structures });
    assert.match(rsFallback.mermaid, /Logical RM: OrderView/u);
    assert.equal(rsFallback.structured.nodes.find(n => n.id === 'RM_OrderView').detail, 'Buyer');
    assert.equal(rsFallback.structured.nodes.find(n => n.id === 'RM_PublicView').detail, '');
    assert.ok(rsFallback.structured.edges.some(e => e.label === 'projects'));

    const testRich = buildTestingStrategyDiagram(richCanonical);
    assert.match(testRich.mermaid, /cov>=90%/u);
    assert.match(testRich.mermaid, /1 doubles/u);
    assert.match(testRich.mermaid, /workspaceMode=share/u);
    assert.match(testRich.summary, /Domain pure-unit/u);
    const testSparse = buildTestingStrategyDiagram({
      testing: {
        layers: {
          domain: { harness: 'unit', mutationGate: false },
          application: { harness: 'stub' },
          interfaces: { harness: 'http', verifyAuthzMatrix: false },
          infrastructure: { harness: 'inmem', requireTck: false },
        },
        parallelTdd: {},
      },
    });
    assert.match(testSparse.mermaid, /cov>=-%/u);
    assert.match(testSparse.mermaid, /0 doubles/u);
    assert.match(testSparse.mermaid, /workspaceMode=share/u);
    const testDef = buildTestingStrategyDiagram({});
    assert.match(testDef.mermaid, /Default v2 Gate/u);
    assert.match(testDef.summary, /默认 v2 锁定测试/u);

    const depSingle = buildDeploymentTopologyDiagram([richCanonical]);
    assert.equal(depSingle.structured.style, 'Single BoundedContext');
    assert.match(depSingle.summary, /承载 1 个问题空间子域/u);

    const depFallback = buildDeploymentTopologyDiagram([{}, { subdomain: 'only-sub' }]);
    assert.equal(depFallback.structured.boundedContexts[0].name, 'default');
    assert.equal(depFallback.structured.boundedContexts[1].name, 'only-sub');

    const depMonolith = buildDeploymentTopologyDiagram(
      [richCanonical, { context: 'bc-core', subdomain: 'billing' }],
      { boundedContexts: [{ name: 'core-bc', subdomains: ['orders', 'billing'] }] },
      {
        subdomains: ['orders', 'billing'],
        integrations: [{ id: 'i1', fromSubdomain: 'orders', fromEvent: 'Created', toSubdomain: 'billing', boundary: 'same-bc' }],
      },
    );
    assert.match(depMonolith.structured.style, /Modular Monolith/u);
    assert.equal(depMonolith.structured.boundedContexts[0].deployableUnit, 'core-bc');
    assert.match(depMonolith.summary, /承载 2 个问题空间子域/u);
    assert.match(depMonolith.mermaid, /SD_orders -->\|"same-bc: Created"\| SD_billing/u);

    const depMicro = buildDeploymentTopologyDiagram(
      [{ context: 'bc-a', subdomain: 'orders' }, { context: 'bc-b', subdomain: 'billing' }],
      { boundedContexts: [{ name: 'bc-a', deployableUnit: 'svc-a' }, { name: 'bc-b', deployableUnit: 'svc-b', subdomains: ['billing'] }] },
      {
        subdomains: ['orders', 'billing'],
        integrations: [{ id: 'i2', fromSubdomain: 'orders', fromEvent: 'Created', toSubdomain: 'billing', boundary: 'cross-bc' }],
      },
    );
    assert.match(depMicro.structured.style, /Distributed Microservices \(2 BCs\)/u);
    assert.deepEqual(depMicro.structured.boundedContexts[0].subdomains, []);
    assert.match(depMicro.mermaid, /SD_orders ==>\|"cross-bc: Created"\| SD_billing/u);
  });
});
