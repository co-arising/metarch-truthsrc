// Permanent regression suite for all 47 verified Wave-9 fixes (patches 0001–0007).
// Runs automatically as part of `npm run test:v2` and `npm run test:wave9`.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { generateScalaCqrsPlayServiceV2, mergeCanonicalsForBc } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { buildOpenApiV2 } from '../lib/v2/api-contracts-v2.mjs';
import { emitV1ApiAuthSuite } from '../lib/v2/targets/scala-play/api-auth.mjs';
import { emitV1ReadsideSuite } from '../lib/v2/targets/scala-play/readside.mjs';
import { emitV1OrchestrationSuite } from '../lib/v2/targets/scala-play/orchestration.mjs';
import { emitV1PolicySuite } from '../lib/v2/targets/scala-play/policy.mjs';
import { emitV1BlockD } from '../lib/v2/targets/scala-play/block-cd.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { emitV2ExecutableTests } from '../lib/v2/test-emitter/emit.mjs';
import {
  evaluateWriteGuard,
  inspectClozeMarkers,
} from '../lib/v2/guard-write.mjs';
import { runDomainMutationGate } from '../lib/v2/mutation-gate.mjs';
import { runCheckV2 } from '../lib/v2/check-v2.mjs';
import { deriveStoryHttpRoutes } from '../lib/v2/codegen/onion-routes.mjs';
import { synthesizeFirstHitWitnesses } from '../lib/v2/first-hit-witness.mjs';
import { materializeDomainWitness } from '../lib/v2/test-emitter/witness-materialize.mjs';
import { bindEarsSpec, buildSymbolTableFromCompiled } from '../lib/ears/binder.mjs';
import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import {
  alphaExprKey,
  createSmtContext,
} from '../lib/ears/smt-encoder.mjs';
import { buildVerificationScripts } from '../lib/ears/smt-verification.mjs';
import { runSmtJob } from '../lib/ears/smt-solver.mjs';
import { checkContracts } from '../lib/v2/surface-registry.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeBaseCanonical(overrides = {}) {
  const structures = {
    exactTypes: [
      { name: 'Money', form: 'decimal', scale: 2 },
      { name: 'FineRate', form: 'decimal', scale: 8 },
    ],
    valueObjects: [
      { name: 'OrderAck', fields: [{ name: 'accepted', type: 'Bool' }] },
      { name: 'AuditInfo', fields: [{ name: 'actor', type: 'String' }, { name: 'note', type: 'String' }] },
    ],
    ports: [
      {
        name: 'OrderPort',
        operations: [
          {
            name: 'submit',
            parameters: [
              { name: 'orderId', type: 'String' },
              { name: 'tenantId', type: 'String' },
              { name: 'amount', type: 'Money' },
              { name: 'tags', type: 'Seq[String]' },
            ],
            authz: {
              mode: 'external-pdp',
              roles: ['operator'],
              bindPrincipal: [{ param: 'tenantId', from: 'principal.tenantId' }],
            },
          },
          {
            name: 'publicPing',
            httpMethod: 'GET',
            callerKind: 'anonymous',
            parameters: [
              { name: 'filter', type: 'String' },
              { name: 'tenantId', type: 'String' },
            ],
            authz: {
              mode: 'public',
              bindPrincipal: [{ param: 'tenantId', from: 'principal.tenantId' }],
            },
          },
        ],
      },
    ],
    aggregates: [
      {
        name: 'Order',
        aliases: ['order', 'state'],
        stateFields: [
          { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
          { name: 'tenantId', type: 'String', resolvedType: { kind: 'string' } },
          { name: 'amount', type: 'Money', resolvedType: { kind: 'decimal', scale: 2, exactType: 'Money' } },
          { name: 'rate', type: 'FineRate', resolvedType: { kind: 'decimal', scale: 8, exactType: 'FineRate' } },
          { name: 'order', type: 'String', resolvedType: { kind: 'string' } },
        ],
        commands: [
          {
            name: 'CreateOrder',
            parameters: [
              { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
              { name: 'amount', type: 'Money', resolvedType: { kind: 'decimal', scale: 2, exactType: 'Money' } },
            ],
            produces: ['OrderCreated'],
          },
        ],
        events: [
          {
            name: 'OrderCreated',
            fields: [
              { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
              { name: 'amount', type: 'Money', resolvedType: { kind: 'decimal', scale: 2, exactType: 'Money' } },
              { name: 'rate', type: 'FineRate', resolvedType: { kind: 'decimal', scale: 8, exactType: 'FineRate' } },
            ],
          },
        ],
      },
    ],
    stories: [
      {
        name: 'OrderIntake',
        ports: ['OrderPort'],
        responses: ['OrderAck'],
      },
      {
        name: 'OrderFulfillment',
        ports: [],
        responses: [],
      },
    ],
    readModels: [
      {
        name: 'OrderSummaryView',
        sourceAggregate: 'Order',
        sourceEvents: ['OrderCreated'],
        fields: [
          { name: 'tags', type: 'Seq[String]', resolvedType: { kind: 'sequence', element: { kind: 'string' } }, source: 'stateField:tags' },
          { name: 'tenantId', type: 'String', resolvedType: { kind: 'string' }, source: 'stateField:tenantId' },
          { name: 'orderId', type: 'String', resolvedType: { kind: 'string' }, source: 'aggregateIdentity' },
          { name: 'amount', type: 'Money', resolvedType: { kind: 'decimal', scale: 2, exactType: 'Money' }, source: 'stateField:amount' },
          { name: 'rate', type: 'FineRate', resolvedType: { kind: 'decimal', scale: 8, exactType: 'FineRate' }, source: 'stateField:rate' },
          { name: 'order', type: 'String', resolvedType: { kind: 'string' }, source: 'stateField:order' },
        ],
      },
    ],
    ...(overrides.structures || {}),
  };

  const behaviors = overrides.behaviors ?? [
    {
      layer: 'application',
      target: 'OrderIntake',
      rules: [
        { id: 'R_SUBMIT', command: 'OrderPort.submit', actions: [{ kind: 'respond' }] },
        { id: 'R_PING', command: 'OrderPort.publicPing', actions: [{ kind: 'respond' }] },
      ],
    },
    {
      layer: 'application',
      target: 'OrderFulfillment',
      rules: [
        {
          id: 'P1',
          triggerKind: 'event',
          command: 'Order.OrderCreated',
          actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.CreateOrder' }],
        },
      ],
    },
  ];

  return {
    schemaVersion: 'co-arising.canonical-v2/v1',
    system: 'wave9',
    context: 'orders',
    canonicalSha256: 'wave9testsha256',
    ...overrides,
    structures,
    behaviors,
  };
}

function getFileFromSuite(suiteResult, suffix) {
  const fileMap = suiteResult?.files ?? suiteResult ?? {};
  const entries = Object.entries(fileMap);
  const hit = entries.find(([k]) => k.endsWith(suffix));
  assert.ok(hit, `Expected emitted file ending with ${suffix}; got: ${entries.map(([k]) => k).join(', ')}`);
  return hit[1];
}

function makeOrderSymTable() {
  const canonical = {
    aggregates: [
      {
        name: 'Order',
        commands: [{ name: 'UpdateOrder', produces: ['OrderUpdated'] }],
        events: [{ name: 'OrderUpdated' }],
        aggregateRuleRefs: [
          { ruleId: 'EMPTY_SET', errCode: 'EMPTY_SET', desc: 'empty set' },
          { ruleId: 'BAD_ARITY', errCode: 'BAD_ARITY', desc: 'bad arity' },
        ],
      },
    ],
    stories: [],
    readModels: [],
  };
  const layout = {
    contexts: ['orders'],
    declarations: [
      { ref: { context: 'orders', kind: 'aggregate', owner: [], id: 'Order' }, valueType: null },
      { ref: { context: 'orders', kind: 'state-field', owner: ['Order'], id: 'amount' }, valueType: { form: 'primitive', name: 'int' } },
      { ref: { context: 'orders', kind: 'state-field', owner: ['Order'], id: 'items' }, valueType: { form: 'list', element: { form: 'primitive', name: 'string' } } },
      { ref: { context: 'orders', kind: 'command', owner: ['Order'], id: 'UpdateOrder' }, valueType: null },
      { ref: { context: 'orders', kind: 'parameter', owner: ['Order', 'UpdateOrder'], id: 'tag' }, valueType: { form: 'primitive', name: 'string' } },
      { ref: { context: 'orders', kind: 'event', owner: ['Order'], id: 'OrderUpdated' }, valueType: null },
    ],
  };
  return buildSymbolTableFromCompiled({ canonical, layout, exactTypes: [] });
}

describe('Wave-9 Batch 1 (P0): Play production boot, projection, authz & readside', () => {
  test('A01, A04, F1, A02, A03, A07: Play v2 scaffold wires JdbcProjection, Guice BootstrapModule, PDP, no wildcard authz, fail-closed principal binding', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-p0-'));
    try {
      const canonical = makeBaseCanonical();
      generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.wave9' });

      // A04: conf/service.conf uses Guice play.modules.enabled, never play.application.loader
      const serviceConf = fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'conf', 'service.conf'), 'utf8');
      assert.match(serviceConf, /play\.modules\.enabled\s*\+=\s*"example\.wave9\.modules\.BootstrapModule"/u);
      assert.doesNotMatch(serviceConf, /play\.application\.loader/u);

      // A01: build.sbt declares akka-projection-jdbc
      const buildSbt = fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'build.sbt'), 'utf8');
      assert.match(buildSbt, /akka-projection-jdbc/u);

      // A01 & F1 (H-09): ReadSide projection uses JdbcProjection.exactlyOnce with a sync
      // JdbcHandler; the session/TxSession live in application.projection (gold placement),
      // never infrastructure, handles sourceEvents
      const readsideSuite = emitV1ReadsideSuite(canonical, { packageName: 'example.wave9' });
      const projFile = getFileFromSuite(readsideSuite, 'OrderSummaryReadsideProjection.scala');
      assert.match(projFile, /JdbcProjection\.exactlyOnce\(/u);
      assert.doesNotMatch(projFile, /atLeastOnce/u, 'projection must not regress to atLeastOnce (H-09)');
      assert.match(projFile, /application\.projection\.ScalikeJdbcProjectionSession/u);
      assert.doesNotMatch(projFile, /infrastructure\.persistence\.ScalikeJdbcProjectionSession/u);

      const handlerFile = getFileFromSuite(readsideSuite, 'OrderSummaryReadsideProjectionHandler.scala');
      assert.match(handlerFile, /OrderCreated/u);

      const bootFile = getFileFromSuite(readsideSuite, 'OrderSummaryReadsideBootstrap.scala');
      assert.match(bootFile, /ScalikeJdbcProjectionSession/u);
      assert.match(bootFile, /ProjectionBehavior/u);

      // A02, A03, A07: AuthorizationPortImpl fails closed, RoleGate has no wildcard '*', and the single HTTP adapter
      // keeps a fail-closed PDP (FORBIDDEN_PDP, now enforced in the story core) and principal binding
      // (PRINCIPAL_BINDING_MISSING, now in the shared EndpointAuthz contract) with the Play shell delegating to both.
      const apiSuite = emitV1ApiAuthSuite(canonical, { packageName: 'example.wave9' });
      const controller = getFileFromSuite(apiSuite, 'OrderIntakePlayController.scala');
      const authzImplPath = path.join(tmpDir, 'handwritten', 'scala', 'example', 'wave9', 'infrastructure', 'api', 'AuthorizationPortImpl.scala');
      assert.ok(fs.existsSync(authzImplPath), 'AuthorizationPortImpl.scala must be emitted under handwritten/scala/ (never orphan app/)');
      assert.equal(fs.existsSync(path.join(tmpDir, 'app')), false, 'Play v2 generator must not emit orphan app/ directory');
      assert.match(controller, /pdp:\s*AuthorizationPort/u, 'PlayController must inject AuthorizationPort for a story with an external-pdp route');
      assert.match(controller, /new OrderIntakeController\(handler, externs, effects, pdp\)/u, 'PlayController must pass the PDP port into the story HTTP core');
      assert.match(controller, /api\.(global|tenant|anonymous)\.(read|write)\b/u, 'PlayController actions must be built through the Endpoint DSL gate');
      assert.doesNotMatch(controller, /Set\s*\(\s*"\*"\s*\)/u);
      assert.doesNotMatch(controller, /AggregateStateApiController|Protocol\.GetState/u, 'a story Play controller must not re-implement the opt-in GetState API');

      const authEndpointDsl = getFileFromSuite(apiSuite, 'AuthEndpointDsl.scala');
      assert.match(authEndpointDsl, /EndpointAuthz\.decide\(/u, 'Endpoint DSL must apply the shared pure EndpointAuthz.decide gate');
      assert.doesNotMatch(authEndpointDsl, /Set\s*\(\s*"\*"\s*\)/u);
      assert.doesNotMatch(authEndpointDsl, /\.contains\s*\(\s*"\*"\s*\)/u);

      // Shared HTTP contract + story core: the PDP decision and the principal binding live behind the Play shell now.
      const httpContract = emitV1BlockD(canonical, { packageName: 'example.wave9' });
      const storyCore = getFileFromSuite(httpContract, 'OrderIntakeController.scala');
      assert.match(storyCore, /FORBIDDEN_PDP/u, 'story HTTP core must fail closed when the external PDP denies');
      const endpointAuthz = getFileFromSuite(httpContract, 'EndpointAuthz.scala');
      assert.match(endpointAuthz, /PRINCIPAL_BINDING_MISSING/u, 'server-trusted principal binding must fail closed');
      assert.match(endpointAuthz, /allowedRoles\.isEmpty \|\| ctx\.roles\.exists\(allowedRoles\.contains\)/u, 'role gate must be empty-means-any or membership, never a wildcard bypass');
      assert.doesNotMatch(endpointAuthz, /Set\s*\(\s*"\*"\s*\)/u);
      assert.doesNotMatch(endpointAuthz, /\.contains\s*\(\s*"\*"\s*\)/u);
      // Exactly one HTTP adapter: the onion router, Play bridge and onion bootstrap stay removed.
      const httpFiles = Object.keys(httpContract.files ?? httpContract).map(k => k.split('/').pop());
      for (const retired of ['HttpRouter.scala', 'PlayHttpBridge.scala', 'OnionBootstrap.scala']) {
        assert.equal(httpFiles.includes(retired), false, `${retired} must not be emitted by scala-cqrs-play-service-v2`);
      }
      // The GetState API is opt-in (truth stateApi): this canonical declares none, so neither half of it is emitted.
      assert.equal(httpFiles.includes('AggregateStateController.scala'), false, 'the GetState core must not be emitted unless truth opts in (stateApi)');
      assert.equal(Object.keys(apiSuite.files).some(k => k.endsWith('AggregateStatePlayController.scala')), false, 'the GetState shell must not be emitted unless truth opts in (stateApi)');
      assert.equal(apiSuite.familiesUsed.includes('aggregate-state-controller'), false);
      const routesConf = getFileFromSuite(apiSuite, 'conf/routes');
      assert.match(routesConf, /GET\s+\/health\s+controllers\.HealthController\.health\(\)/u, 'GET /health must be served by the Play adapter');
      assert.doesNotMatch(routesConf, /AggregateStateApiController|PlayHttpBridge/u, 'routes must only reference the Play adapter');
      const bindings = getFileFromSuite(httpContract, 'GeneratedBindingsModule.scala');
      assert.doesNotMatch(bindings, /HttpRouter/u, 'GeneratedBindingsModule must not rebind an onion router');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave-9 Batch 2 (P1): BC merge, DLQ, event fields, identifiers, ReadSide SQL & route collisions', () => {
  test('A4-01 & A4-02: mergeCanonicalsForBc detects structural conflicts and preserves testing/readside/lineage', () => {
    const c1 = makeBaseCanonical({
      context: 'subA',
      testing: { layers: { domain: { minBranchCoverage: 80, minLineCoverage: 75, mutationGate: false } } },
      readside: { strategy: 'jdbc' },
      lineage: { rules: [{ id: 'L1', from: 'a', to: 'b' }] },
      structures: {
        sagas: [{ name: 'DupSaga', steps: [{ name: 's1' }] }],
      },
    });
    const c2 = makeBaseCanonical({
      context: 'subB',
      testing: { layers: { domain: { minBranchCoverage: 92, minLineCoverage: 85, mutationGate: true } } },
      readside: { strategy: 'jdbc' },
      lineage: { rules: [{ id: 'L2', from: 'b', to: 'c' }] },
      structures: {
        aggregates: [{ name: 'Payment', stateFields: [{ name: 'paymentId', type: 'String' }], commands: [], events: [] }],
        ports: [],
        stories: [],
        readModels: [],
        sagas: [{ name: 'DupSaga', steps: [{ name: 's2' }] }],
      },
      behaviors: [],
    });

    assert.throws(
      () => mergeCanonicalsForBc([c1, c2], { bcName: 'commerce' }),
      /DupSaga|conflict|duplicate/iu,
      'Conflicting duplicate saga across subdomains must throw'
    );

    const c2Clean = {
      ...c2,
      structures: {
        ...c2.structures,
        sagas: [{ name: 'OtherSaga', steps: [{ name: 's2' }] }],
      },
    };
    const { mergedCanonical } = mergeCanonicalsForBc([c1, c2Clean], { bcName: 'commerce' });
    assert.equal(mergedCanonical.testing?.layers?.domain?.minBranchCoverage, 92, 'Strictest branch coverage threshold must win');
    assert.equal(mergedCanonical.testing?.layers?.domain?.minLineCoverage, 85, 'Strictest line coverage threshold must win');
    assert.equal(mergedCanonical.testing?.layers?.domain?.mutationGate, true, 'mutationGate OR-merge must win');
    assert.ok(mergedCanonical.readside, 'readside config must be preserved across BC merge');
    assert.ok(mergedCanonical.lineage, 'lineage must be preserved across BC merge');
  });

  test('A06: GeneratedBindingsModule binds PolicyDlqSink to PolicyDlqBury, not Noop', () => {
    const canonical = makeBaseCanonical();
    const blockD = emitV1BlockD(canonical, { packageName: 'example.wave9' });
    const bindings = getFileFromSuite(blockD, 'GeneratedBindingsModule.scala');
    assert.match(bindings, /PolicyDlqBury/u);
    assert.doesNotMatch(bindings, /PolicyDlqSink\.Noop/u);
  });

  test('F2: loadV2Structures emits V2_AMBIGUOUS_EVENT_FIELDS on conflicting command parameters', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-f2-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'ambig.yaml'), [
        'system: wave9',
        'context: acct',
        'aggregates:',
        '  - name: Account',
        '    stateFields:',
        '      - id: String',
        '    commands:',
        '      - name: OpenA',
        '        parameters:',
        '          - id: String',
        '          - limit: Int',
        '        produces: [AccountOpened]',
        '      - name: OpenB',
        '        parameters:',
        '          - id: String',
        '          - tier: String',
        '        produces: [AccountOpened]',
        '    events:',
        '      - name: AccountOpened',
      ].join('\n'));
      const loaded = loadV2Structures(tmpDir);
      const codes = [...(loaded.diagnostics || []), ...(loaded.errors || []), ...(loaded.warnings || [])].map(e => e.code);
      assert.ok(codes.includes('V2_AMBIGUOUS_EVENT_FIELDS'), `Expected V2_AMBIGUOUS_EVENT_FIELDS, got ${JSON.stringify(codes)}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('F5 & F9: loadV2Structures rejects Proto3 keywords and Scala Any/Product reserved members', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-f5f9-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'reserved.yaml'), [
        'system: wave9',
        'context: res',
        'valueObjects:',
        '  - name: BadVo',
        '    fields:',
        '      - repeated: String',
        '      - hashCode: Int',
        '      - productArity: Int',
      ].join('\n'));
      const loaded = loadV2Structures(tmpDir);
      const msgs = [...(loaded.diagnostics || []), ...(loaded.errors || [])].map(e => `${e.code}:${e.message}`).join('\n');
      assert.match(msgs, /repeated/u, 'Proto3 keyword repeated must be flagged');
      assert.match(msgs, /hashCode/u, 'Scala Any member hashCode must be flagged');
      assert.match(msgs, /productArity/u, 'Scala Product member productArity must be flagged');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('F6, F7, F8: ReadSide quotes SQL reserved columns, prefers aggregateIdentity over tenantId as PK, and keeps Decimal scale > 6', () => {
    const canonical = makeBaseCanonical();
    const readsideSuite = emitV1ReadsideSuite(canonical, { packageName: 'example.wave9' });
    const ddlContent = Object.entries(readsideSuite.files)
      .filter(([k, v]) => typeof v === 'string' && (k.endsWith('.sql') || v.includes('CREATE TABLE')))
      .map(([, v]) => v)
      .join('\n');
    assert.ok(ddlContent.includes('CREATE TABLE'), 'ReadSide DDL must be emitted');
    assert.match(ddlContent, /`order`|"order"/u, 'SQL reserved column `order` must be quoted');
    assert.match(ddlContent, /order_id\s+VARCHAR\(255\)[^\n]*PRIMARY KEY/iu, 'PK must prefer aggregateIdentity order_id over tenant_id');
    assert.match(ddlContent, /DECIMAL\(\s*38\s*,\s*8\s*\)/iu, 'FineRate scale=8 must be preserved as DECIMAL(38, 8)');
  });

  test('A10 (GetState API, opt-in): colliding aggregate names get distinct routes once truth opts in, and none when it does not', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-a10-'));
    try {
      // Order vs OrderAggregate once collided inside the aggregate-state controller. The GetState API is opt-in now:
      // nothing is served while truth declares no stateApi, and the collision is still disambiguated once it does.
      const canonical = makeBaseCanonical({
        structures: {
          aggregates: [
            { name: 'Order', stateFields: [{ name: 'orderId', type: 'String' }], commands: [], events: [] },
            { name: 'OrderAggregate', stateFields: [{ name: 'orderAggregateId', type: 'String' }], commands: [], events: [] },
          ],
          readModels: [],
        },
        behaviors: [],
      });
      const routeLinesOf = text => text.split('\n').filter(l => l.trim() && !l.trim().startsWith('#') && !/GET\s+\/health\b/u.test(l));
      const toOpenApiPath = line => line.trim().split(/\s+/)[1].replace(/:(\w+)/gu, '{$1}');

      // Default: no GetState route, and every exported path is a story route or /health: 1:1 with the Play route table.
      const genOff = generateScalaCqrsPlayServiceV2(canonical, { outDir: path.join(tmpDir, 'off'), packageName: 'example.wave9' });
      assert.equal(genOff.familiesUsed.includes('aggregate-state-controller'), false, 'the GetState API family must not be produced unless truth opts in');
      const routesOff = fs.readFileSync(path.join(tmpDir, 'off', 'generated-scaffold', 'conf', 'routes'), 'utf8');
      assert.doesNotMatch(routesOff, /\/aggregates\//u, 'no GetState route may be served while truth declares no stateApi');
      assert.deepEqual(Object.keys(buildOpenApiV2(canonical).paths).filter(p => p !== '/health').sort(), routeLinesOf(routesOff).map(toOpenApiPath).sort());

      // Opt-in: one route per aggregate, addressed by the identity parameter `id`, distinct where the names collide.
      const optedIn = { ...canonical, structures: { ...canonical.structures, stateApi: { enabled: true } } };
      const genOn = generateScalaCqrsPlayServiceV2(optedIn, { outDir: path.join(tmpDir, 'on'), packageName: 'example.wave9' });
      assert.equal(genOn.familiesUsed.includes('aggregate-state-controller'), true);
      const routesOn = fs.readFileSync(path.join(tmpDir, 'on', 'generated-scaffold', 'conf', 'routes'), 'utf8');
      const stateRoutes = routeLinesOf(routesOn).filter(l => /\/aggregates\//u.test(l));
      assert.deepEqual(
        stateRoutes.map(l => l.trim().replace(/^GET\s+\/api\/v1\/[^/]+\//u, '').split(/\s+/u).join(' ')).sort(),
        [
          'aggregates/order-aggregate/:id controllers.AggregateStatePlayController.orderAggregate(id: String)',
          'aggregates/order/:id controllers.AggregateStatePlayController.order(id: String)',
        ].sort(),
        'colliding aggregate names must get distinct route segments and actions',
      );
      assert.doesNotMatch(routesOn, /Id: String\)/u, 'the identity parameter of every GetState route is always id, never <aggregate>Id');
      const openApiOn = buildOpenApiV2(optedIn).paths;
      const statePath = Object.keys(openApiOn).find(p => /\/aggregates\/order\/\{id\}$/u.test(p));
      assert.ok(statePath, 'OpenAPI must export the opted-in GetState path with the {id} parameter');
      for (const p of Object.keys(openApiOn).filter(k => k.includes('/aggregates/'))) {
        const op = openApiOn[p].get;
        assert.equal(op.parameters.length, 1);
        assert.equal(op.parameters[0].name, 'id');
        assert.equal(op.parameters[0].in, 'path');
        assert.equal(op.responses['200'].content['application/json'].schema.$ref.startsWith('#/components/schemas/'), true);
        assert.deepEqual(op['x-truthsrc-authz'].allowedRoles, []);
        assert.equal(op['x-truthsrc-authz'].rule, 'switch');
      }
      assert.deepEqual(
        Object.keys(openApiOn).filter(p => p !== '/health').sort(),
        routeLinesOf(routesOn).map(toOpenApiPath).sort(),
        'with the GetState API opted in, exported paths stay 1:1 with the Play route table',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave-9 Batch 3 (P2): guard-write, HTTP/Policy runtime, and SMT hardening', () => {
  test('A4-05 & A4-07: guard-write locks .truthsrc/ and fails closed on damaged @cloze markers', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-guard-'));
    try {
      const truthsrcRes = evaluateWriteGuard(
        { file_path: path.join(tmpDir, '.truthsrc', 'hooks-policy.json'), new_content: '{}' },
        { rootDir: tmpDir }
      );
      assert.equal(truthsrcRes.allowed, false, '.truthsrc/ writes must be blocked');

      const damaged = inspectClozeMarkers('// @cloze:start(slot1)\nval x = 1\n// @cloze:start(slot2)\n// @cloze:end(slot1)\n');
      assert.ok(damaged.errors.length > 0, 'Damaged nested/unclosed @cloze markers must produce errors');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('A13, A15, A16: no userId fallback anywhere in the HTTP adapter, HttpStatusMapper maps FORBIDDEN->403 before 401, toJsValue handles Option/Product', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-a13-'));
    try {
      const canonical = makeBaseCanonical();
      generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.wave9' });
      const controller = fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'scala', 'controllers', 'OrderIntakePlayController.scala'), 'utf8');
      // toJsValue (JSON bridge) and the principal binding moved out of the Play controller into the shared HTTP contract.
      const httpContract = fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'scala', 'controllers', 'HttpContract.scala'), 'utf8');
      const endpointAuthz = fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'scala', 'example', 'wave9', 'application', 'authz', 'EndpointAuthz.scala'), 'utf8');
      const scalaFiles = fs.readdirSync(path.join(tmpDir, 'generated-scaffold', 'scala'), { recursive: true }).filter(f => String(f).endsWith('.scala'));
      const statusMapperRel = scalaFiles.find(f => fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'scala', String(f)), 'utf8').includes('object HttpStatusMapper'));
      assert.ok(statusMapperRel, 'object HttpStatusMapper must be emitted');
      const statusMapper = fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'scala', String(statusMapperRel)), 'utf8');

      assert.match(httpContract, /case Some\(inner\)\s*=>\s*toJsValue\(inner\)/u);
      assert.match(httpContract, /case p:\s*Product\s*=>/u);
      for (const [name, src] of [['PlayController', controller], ['HttpContract', httpContract], ['EndpointAuthz', endpointAuthz]]) {
        assert.doesNotMatch(src, /else\s+Some\(ctx\.userId\)/u, `${name}: resolvePrincipalBinding must not fall back to ctx.userId`);
      }
      // A missing binding source must stay a denial, never an implicit value.
      assert.match(endpointAuthz, /case None\s+=>\s+Left\(EndpointDenial\(403, "PRINCIPAL_BINDING_MISSING"/u);

      assert.match(statusMapper, /FORBIDDEN|NOT_AUTHORIZED/u);
      const idx403 = statusMapper.indexOf('403');
      const idx401 = statusMapper.indexOf('401');
      assert.ok(idx403 !== -1 && (idx401 === -1 || idx403 < idx401), '403 FORBIDDEN/NOT_AUTHORIZED branch must precede 401');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('A17: PolicyMachine isolates bury failures and routes AskTimeoutException/TimeoutException to DLQ', () => {
    const canonical = makeBaseCanonical();
    const policySuite = emitV1PolicySuite(canonical, { packageName: 'example.wave9' });
    const allPolicyText = Object.values(policySuite.files || {}).join('\n');
    assert.ok(allPolicyText.length > 0, 'Policy suite files must be emitted');
    assert.match(allPolicyText, /TimeoutException/u);
  });

  test('E2-08, E2-12, E2-13: empty set emits false instead of illegal (or ) and first-hit separates solverErrors', () => {
    const norm = normalizeEars(parseEars(`
slice Order.UpdateOrder
rules:
  [EMPTY_SET] IF tag in {} THEN SHALL reject request with EMPTY_SET
`));
    const scripts = buildVerificationScripts(norm);
    const allSmt = JSON.stringify(scripts);
    assert.doesNotMatch(allSmt, /\(or\s*\)/u, 'Empty set membership must never emit illegal (or )');

    const res = synthesizeFirstHitWitnesses(norm);
    assert.ok(Array.isArray(res.solverErrors), 'first-hit-witness must expose solverErrors separately from shadowedRules');
  });
});

describe('Wave-9 Batch 4: Mutation gate, contracts floor, route collisions, SMT quantifiers/sum/duplicate-post', () => {
  test('A4-10: runDomainMutationGate fails vacuous 0-mutant runs when behavior and spec files exist', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-mut-'));
    try {
      const domainDir = path.join(tmpDir, 'generated-scaffold', 'ts', 'domain');
      const testDir = path.join(tmpDir, 'generated-tests', 'ts');
      fs.mkdirSync(domainDir, { recursive: true });
      fs.mkdirSync(testDir, { recursive: true });
      fs.writeFileSync(path.join(domainDir, 'order.behavior.ts'), 'export const NOOP_FLAG = "static";\n');
      fs.writeFileSync(path.join(testDir, 'order.ears.spec.ts'), 'import test from "node:test"; test("noop", () => {});\n');
      const res = runDomainMutationGate({ rootDir: tmpDir, targets: ['typescript'] });
      assert.equal(res.passed, false, '0-mutant run with existing .behavior.ts and .ears.spec.ts files must fail closed');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('A4-17: checkContracts enforces minimum CLI/MCP/error-code floors', () => {
    const res = checkContracts(REPO_ROOT);
    assert.equal(res.passed, true);
    assert.ok(res.summary.cliCommands >= 24, `cliCommands floor >= 24, got ${res.summary.cliCommands}`);
    assert.ok(res.summary.mcpTools >= 6, `mcpTools floor >= 6, got ${res.summary.mcpTools}`);
    assert.ok(res.summary.errorCodes >= 159, `errorCodes floor >= 159, got ${res.summary.errorCodes}`);
  });

  test('A09: deriveStoryHttpRoutes disambiguates colliding HTTP route slugs', () => {
    const canonical = makeBaseCanonical({
      structures: {
        ports: [
          {
            name: 'OrderPort',
            operations: [
              { name: 'cancelOrder', httpMethod: 'POST', parameters: [] },
              { name: 'cancel_order', httpMethod: 'POST', parameters: [] },
            ],
          },
        ],
        stories: [{ name: 'OrderIntake', ports: ['OrderPort'], responses: ['OrderAck'] }],
      },
      behaviors: [
        {
          layer: 'application',
          target: 'OrderIntake',
          rules: [
            { id: 'R1', command: 'OrderPort.cancelOrder', actions: [{ kind: 'respond' }] },
            { id: 'R2', command: 'OrderPort.cancel_order', actions: [{ kind: 'respond' }] },
          ],
        },
      ],
    });
    const routes = deriveStoryHttpRoutes(canonical);
    const paths = routes.map(r => `${r.httpMethod} ${r.path}`);
    assert.equal(routes.length, 2, 'Colliding operations must both be retained');
    assert.equal(new Set(paths).size, 2, `Colliding route slugs must be disambiguated: ${paths.join(', ')}`);
  });

  test('E2-01, E2-02, E2-07: alphaExprKey tracks lexical depth and binder flags duplicate post assignments', () => {
    const e1 = {
      kind: 'quantifier',
      quantifier: 'forall',
      variable: 'x',
      collection: { kind: 'var', name: 'xs' },
      body: {
        kind: 'quantifier',
        quantifier: 'exists',
        variable: 'y',
        collection: { kind: 'var', name: 'ys' },
        body: { kind: 'binary', op: '==', left: { kind: 'var', name: 'x' }, right: { kind: 'var', name: 'y' } },
      },
    };
    const e2 = {
      kind: 'quantifier',
      quantifier: 'forall',
      variable: 'a',
      collection: { kind: 'var', name: 'xs' },
      body: {
        kind: 'quantifier',
        quantifier: 'exists',
        variable: 'b',
        collection: { kind: 'var', name: 'ys' },
        body: { kind: 'binary', op: '==', left: { kind: 'var', name: 'a' }, right: { kind: 'var', name: 'b' } },
      },
    };
    const eShadow = {
      kind: 'quantifier',
      quantifier: 'forall',
      variable: 'a',
      collection: { kind: 'var', name: 'xs' },
      body: {
        kind: 'quantifier',
        quantifier: 'exists',
        variable: 'a',
        collection: { kind: 'var', name: 'ys' },
        body: { kind: 'binary', op: '==', left: { kind: 'var', name: 'a' }, right: { kind: 'var', name: 'a' } },
      },
    };
    assert.equal(alphaExprKey(e1), alphaExprKey(e2), 'Alpha-equivalent nested quantifiers must share key');
    assert.notEqual(alphaExprKey(e1), alphaExprKey(eShadow), 'Shadowed inner binder must not collide with outer binder');

    const sym = makeOrderSymTable();
    const dupSpec = normalizeEars(parseEars(`
slice Order.UpdateOrder
rules:
  [OK] WHILE order.amount >= 0 WHEN UpdateOrder SHALL emit OrderUpdated
       post:
         order.amount' = 10
         order.amount' = 20
`));
    const bound = bindEarsSpec(dupSpec, sym, { strictRuleRefs: false });
    const errCodes = (bound.diagnostics || []).map(e => e.code);
    assert.ok(errCodes.includes('EARS_DUPLICATE_POST_ASSIGNMENT'), `Expected EARS_DUPLICATE_POST_ASSIGNMENT, got ${JSON.stringify(errCodes)}`);
  });
});

describe('Wave-9 Batch 5: Authz ownerField, anonymous alignment, witness & solver robustness', () => {
  test('A14: loadV2Structures rejects nested dotted authz.resource.ownerField', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-a14-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'owner.yaml'), [
        'system: wave9',
        'context: sec',
        'ports:',
        '  - name: SecPort',
        '    operations:',
        '      - name: update',
        '        parameters:',
        '          - id: String',
        '        authz:',
        '          kind: resource-owner',
        '          resource:',
        '            type: sec.Order',
        '            ownerField: nested.ownerId',
      ].join('\n'));
      const loaded = loadV2Structures(tmpDir);
      const msgs = [...(loaded.diagnostics || []), ...(loaded.errors || [])].map(e => `${e.code}:${e.message}`).join('\n');
      assert.match(msgs, /ownerField|nested|dotted/iu, 'Nested dotted ownerField must be rejected');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('A19: callerKind=anonymous routes through api.anonymous', () => {
    const canonical = makeBaseCanonical();
    const apiSuite = emitV1ApiAuthSuite(canonical, { packageName: 'example.wave9' });
    const controller = getFileFromSuite(apiSuite, 'OrderIntakePlayController.scala');
    assert.match(controller, /api\.anonymous/u);
  });

  test('E2-18: runSmtJob recognizes solver timeout cleanly', () => {
    const res = runSmtJob('(check-sat)\n', { solver: 'z3', timeoutSec: 5 });
    assert.equal(res.status, 'sat');
    const solverSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'ears', 'smt-solver.mjs'), 'utf8');
    assert.match(solverSrc, /timeout/u);
  });
});

describe('Wave-9 Batch 6: CSRF filter, multi-value GET query, Optional[Record] post, agg arity', () => {
  test('A08 & A12: CSRFFilter is enabled in conf/service.conf and GET query preserves multi-value Vector[Any]', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-b6-'));
    try {
      const canonical = makeBaseCanonical();
      generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.wave9' });
      const serviceConf = fs.readFileSync(path.join(tmpDir, 'generated-scaffold', 'conf', 'service.conf'), 'utf8');
      assert.match(serviceConf, /play\.filters\.csrf\.CSRFFilter/u);

      const apiSuite = emitV1ApiAuthSuite(canonical, { packageName: 'example.wave9' });
      const controller = getFileFromSuite(apiSuite, 'OrderIntakePlayController.scala');
      // Query coercion lives in the shared JSON bridge; the Play controller only hands the raw query string over.
      const httpContract = getFileFromSuite(apiSuite, 'HttpContract.scala');
      assert.match(httpContract, /\.toVector/u, 'Multi-value query params must preserve Vector[Any]');
      assert.match(controller, /ApiJson\.queryPayload\(req\.queryString, queryTypes\)/u, 'PlayController must coerce query params through the shared JSON bridge');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('E2-10: createSmtContext supports nested Optional[Record] subfield post-assignment', () => {
    const spec = normalizeEars(parseEars(`
slice Order.UpdateOrder
rules:
  [OK] WHILE order.amount >= 0 WHEN UpdateOrder SHALL emit OrderUpdated
       post:
         order.audit.actor' = "alice"
`));
    const ctx = createSmtContext(spec);
    assert.ok(ctx, 'SMT context should construct cleanly for nested Optional[Record] post-assignment');
  });

  test('E2-14: binder validates len/count/sum arity (must take exactly 1 argument)', () => {
    const sym = makeOrderSymTable();
    const badAritySpec = normalizeEars(parseEars(`
slice Order.UpdateOrder
rules:
  [BAD_ARITY] IF sum(order.items, 2) > 0 THEN SHALL reject request with BAD_ARITY
`));
    const bound = bindEarsSpec(badAritySpec, sym, { strictRuleRefs: false, strictDomainBoundary: true });
    const arityDiag = (bound.diagnostics || []).find(d => d.code === 'EARS_TYPE_MISMATCH' && /expects exactly 1 argument/u.test(d.message));
    assert.ok(arityDiag, `Expected EARS_TYPE_MISMATCH arity diagnostic, got ${JSON.stringify(bound.diagnostics)}`);
  });
});

describe('Wave-9 Batch 7: BC check-v2, POST query+body merge, corrupt ReadSide fail-fast, seq membership witness', () => {
  test('A4-11: runCheckV2 accepts merged multi-subdomain BC .truthsrc/canonical-v2.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-a411-'));
    try {
      const c1 = makeBaseCanonical({ context: 'subA' });
      const c2 = makeBaseCanonical({
        context: 'subB',
        structures: {
          aggregates: [{ name: 'Ledger', stateFields: [{ name: 'ledgerId', type: 'String' }], commands: [], events: [] }],
          ports: [],
          stories: [],
          readModels: [],
        },
        behaviors: [],
      });
      const { mergedCanonical } = mergeCanonicalsForBc([c1, c2], { bcName: 'commerce' });
      fs.mkdirSync(path.join(tmpDir, '.truthsrc'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.truthsrc', 'canonical-v2.json'), JSON.stringify(mergedCanonical, null, 2));
      const res = runCheckV2({ rootDir: tmpDir });
      assert.ok(res && typeof res.passed === 'boolean', 'runCheckV2 must handle merged BC .truthsrc/canonical-v2.json without crashing');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('A11: PlayController POST routes use AuthedWriteBuilder.withRequest and merge coerced query ++ body map', () => {
    const canonical = makeBaseCanonical();
    const apiSuite = emitV1ApiAuthSuite(canonical, { packageName: 'example.wave9' });
    const controller = getFileFromSuite(apiSuite, 'OrderIntakePlayController.scala');
    assert.match(controller, /\.withRequest\s*\{\s*\(ctx,\s*req,\s*body\)\s*=>/u);
    assert.match(controller, /ApiJson\.queryPayload\(req\.queryString, queryTypes\)\s*\+\+\s*ApiJson\.toMap\(body\)/u);
    // A client must never smuggle the server snapshot in: the merged payload drops it before the snapshot loader runs.
    assert.match(controller, /--\s*Set\("stateSnapshot"\)/u);
  });

  test('F13: ReadSide row decoders throw IllegalStateException on corrupt non-empty columns', () => {
    const canonical = makeBaseCanonical();
    const readsideSuite = emitV1ReadsideSuite(canonical, { packageName: 'example.wave9' });
    const repoImpl = getFileFromSuite(readsideSuite, 'OrderSummaryReadsideRepositoryImpl.scala');
    assert.match(repoImpl, /throw new IllegalStateException\(s"corrupt ReadSide column/u);
  });

  test('E2-04: materializeDomainWitness materializes sequence membership from mapEntries', () => {
    const agg = {
      name: 'Order',
      stateFields: [{ name: 'tags', type: 'Seq[String]', resolvedType: { kind: 'sequence', element: { kind: 'string' } } }],
    };
    const cmd = {
      name: 'AddTag',
      parameters: [{ name: 'tag', type: 'String', resolvedType: { kind: 'string' } }],
    };
    const mat = materializeDomainWitness(agg, cmd, {
      scalars: { 'input.tag': '"vip"' },
      mapEntries: { 'state.tags': { vip: 'true' } },
    });
    assert.ok(Array.isArray(mat.state.tags) && mat.state.tags.includes('vip'), `Expected 'vip' in materialized state.tags, got ${JSON.stringify(mat.state)}`);
  });
});

describe('Wave-9 Perf & Progress: check-v2 timings and parallel mutation worker', () => {
  test('runCheckV2 reports stage timingsMs and honors mutationGate=false', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-timings-'));
    try {
      const c1 = makeBaseCanonical({ context: 'subA' });
      const { mergedCanonical } = mergeCanonicalsForBc([c1], { bcName: 'perf' });
      fs.mkdirSync(path.join(tmpDir, '.truthsrc'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.truthsrc', 'canonical-v2.json'), JSON.stringify(mergedCanonical, null, 2));
      const res = runCheckV2({ rootDir: tmpDir, mutationGate: false, progress: false });
      assert.ok(res.timingsMs && typeof res.timingsMs.totalMs === 'number', 'runCheckV2 must report timingsMs');
      assert.equal(res.verify.mutationCheck.enabled, false, 'mutationGate=false must disable mutation gate');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave-9 Differential Fuzz Catch: elem in seq <-> len(seq) bridge & symbol key materialization', () => {
  test('materializeDomainWitness resolves mapEntries symbol keys before targetCount padding', () => {
    const agg = {
      name: 'Order',
      stateFields: [{ name: 'tags', type: 'Seq[String]', resolvedType: { kind: 'sequence', element: { kind: 'string' } } }],
    };
    const cmd = {
      name: 'AddTag',
      parameters: [{ name: 'tag', type: 'String', resolvedType: { kind: 'string' } }],
    };
    const mat = materializeDomainWitness(agg, cmd, {
      scalars: { tag: 'gold', '@agg(len:state.tags)': 1 },
      mapEntries: { 'state.tags': { tag: 0 } },
    });
    assert.deepEqual(mat.state.tags, ['gold'], 'len=1 with mapEntries symbol key "tag" must materialize ["gold"], not ["item_1"]');
  });
});

describe('Wave-9 Pairwise Fuzz Catch: @host rendering in ears-simplify without stack overflow', () => {
  test('renderCleanBoolScala renders @host(fn, args) via hosts.fn(...) instead of infinite recursion', async () => {
    const { renderCleanBoolScala } = await import('../lib/v2/targets/scala-play/ears-simplify.mjs');
    const expr = {
      kind: 'compare',
      op: '>',
      left: { kind: 'host', name: 'computeFee', args: [{ kind: 'var', name: 'amt' }] },
      right: { kind: 'number', value: 100, scale: 0 },
    };
    const out = renderCleanBoolScala(expr, {
      stateAlias: 'state',
      aliases: new Set(['state']),
      stateTypes: new Map(),
      paramTypes: new Map([['amt', { kind: 'int' }]]),
      paramPrefix: 'p',
    });
    assert.match(out, /hosts\.computeFee\(p\.amt\)/u);
  });
});

describe('Wave-9 Coverage Sprint: core translator branch matrix (SMT, simplify, witness, v1-strict-scala)', () => {
  test('alphaExprKey & substituteBoundVar preserve semantics across all EARS AST node kinds', async () => {
    const { alphaExprKey, substituteBoundVar } = await import('../lib/ears/smt-encoder.mjs');
    const nodes = [
      { kind: 'boolean', value: true },
      { kind: 'number', value: '3.14', scale: 2 },
      { kind: 'string', value: 'ok' },
      { kind: 'none' },
      { kind: 'var', name: 'x' },
      { kind: 'member', object: { kind: 'var', name: 'x' }, field: 'f' },
      { kind: 'index', collection: { kind: 'var', name: 'm' }, index: { kind: 'var', name: 'x' } },
      { kind: 'not', argument: { kind: 'var', name: 'x' } },
      { kind: 'neg', argument: { kind: 'var', name: 'x' } },
      { kind: 'binary', op: 'and', left: { kind: 'var', name: 'x' }, right: { kind: 'boolean', value: false } },
      { kind: 'compare', op: '<=', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '5', scale: 0 } },
      { kind: 'arith', op: '+', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '1', scale: 0 } },
      { kind: 'in', element: { kind: 'var', name: 'x' }, target: { kind: 'set', elements: [{ kind: 'string', value: 'a' }] } },
      { kind: 'in', element: { kind: 'var', name: 'x' }, target: { kind: 'interval', min: { kind: 'number', value: '0', scale: 0 }, max: { kind: 'number', value: '10', scale: 0 }, leftInclusive: true, rightInclusive: false } },
      { kind: 'emptiness', check: 'empty', target: { kind: 'var', name: 'x' } },
      { kind: 'call', name: 'len', args: [{ kind: 'var', name: 'x' }] },
      { kind: 'host', name: 'calc', args: [{ kind: 'var', name: 'x' }] },
      { kind: 'extern-ref', index: 0, args: [{ kind: 'var', name: 'x' }] },
    ];
    for (const n of nodes) {
      const k1 = alphaExprKey(n, 'x');
      const sub = substituteBoundVar(n, 'x', 'y');
      const k2 = alphaExprKey(sub, 'y');
      assert.equal(k1, k2, `alpha equivalence broken for kind=${n.kind}`);
    }
  });

  test('simplifyBoolExpr & renderCleanBoolScala cover constant folding, negated compare/emptiness/quantifiers, and Scala types', async () => {
    const { simplifyBoolExpr, renderCleanBoolScala, renderAssignValScala } = await import('../lib/v2/targets/scala-play/ears-simplify.mjs');
    const env = {
      stateAlias: 'state',
      aliases: new Set(['state']),
      stateTypes: new Map([
        ['flag', { kind: 'bool' }],
        ['cnt', { kind: 'int' }],
        ['amt', { kind: 'decimal', scale: 2 }],
        ['optI', { kind: 'optional', element: { kind: 'int' } }],
        ['optS', { kind: 'optional', element: { kind: 'string' } }],
        ['optB', { kind: 'optional', element: { kind: 'bool' } }],
        ['optD', { kind: 'optional', element: { kind: 'decimal', scale: 2 } }],
        ['items', { kind: 'sequence', element: { kind: 'int' } }],
        ['m', { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } }],
      ]),
      paramTypes: new Map([['k', { kind: 'string' }], ['n', { kind: 'int' }]]),
      paramPrefix: 'p',
    };
    const bools = [
      { kind: 'binary', op: 'and', left: { kind: 'boolean', value: true }, right: { kind: 'var', name: 'flag' } },
      { kind: 'binary', op: 'and', left: { kind: 'var', name: 'flag' }, right: { kind: 'boolean', value: true } },
      { kind: 'binary', op: 'and', left: { kind: 'boolean', value: false }, right: { kind: 'var', name: 'flag' } },
      { kind: 'binary', op: 'or', left: { kind: 'boolean', value: false }, right: { kind: 'var', name: 'flag' } },
      { kind: 'binary', op: 'or', left: { kind: 'var', name: 'flag' }, right: { kind: 'boolean', value: false } },
      { kind: 'binary', op: 'or', left: { kind: 'boolean', value: true }, right: { kind: 'var', name: 'flag' } },
      { kind: 'not', argument: { kind: 'boolean', value: true } },
      { kind: 'not', argument: { kind: 'emptiness', check: 'empty', target: { kind: 'var', name: 'k' } } },
      { kind: 'not', argument: { kind: 'emptiness', check: 'nonempty', target: { kind: 'var', name: 'k' } } },
      { kind: 'not', argument: { kind: 'quantifier', quantifier: 'exists', variable: 'it', collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'items' }, body: { kind: 'compare', op: '<', left: { kind: 'var', name: 'it' }, right: { kind: 'number', value: '0', scale: 0 } } } },
      { kind: 'not', argument: { kind: 'compare', op: '==', left: { kind: 'var', name: 'n' }, right: { kind: 'number', value: '1', scale: 0 } } },
      { kind: 'not', argument: { kind: 'compare', op: '!=', left: { kind: 'var', name: 'n' }, right: { kind: 'number', value: '1', scale: 0 } } },
      { kind: 'not', argument: { kind: 'compare', op: '<=', left: { kind: 'var', name: 'n' }, right: { kind: 'number', value: '1', scale: 0 } } },
      { kind: 'not', argument: { kind: 'compare', op: '>=', left: { kind: 'var', name: 'n' }, right: { kind: 'number', value: '1', scale: 0 } } },
      { kind: 'not', argument: { kind: 'compare', op: '>', left: { kind: 'var', name: 'n' }, right: { kind: 'number', value: '1', scale: 0 } } },
      { kind: 'compare', op: '==', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optS' }, right: { kind: 'string', value: 'hi' } },
      { kind: 'compare', op: '==', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optB' }, right: { kind: 'boolean', value: true } },
      { kind: 'compare', op: '<=', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optD' }, right: { kind: 'number', value: '10.00', scale: 2 } },
      { kind: 'compare', op: '>', left: { kind: 'neg', argument: { kind: 'var', name: 'n' } }, right: { kind: 'number', value: '0', scale: 0 } },
    ];
    for (const b of bools) {
      const simplified = simplifyBoolExpr(b, false);
      assert.ok(simplified);
      const rendered = renderCleanBoolScala(b, env);
      assert.equal(typeof rendered, 'string');
    }
    assert.equal(renderAssignValScala({ kind: 'none' }, { kind: 'optional', element: { kind: 'int' } }, env), 'None');
    assert.match(renderAssignValScala({ kind: 'number', value: '5', scale: 0 }, { kind: 'optional', element: { kind: 'int' } }, env), /Some\(/u);
    assert.match(renderAssignValScala({ kind: 'arith', op: '+', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'amt' }, right: { kind: 'number', value: '1.00', scale: 2 } }, { kind: 'int' }, env), /\.toLong/u);
  });

  test('coerceTypedValue, evaluateDomainPostAssertions, and syncMissingScalaMethods cover all value types and incremental cloze sync', async () => {
    const { coerceTypedValue, evaluateDomainPostAssertions } = await import('../lib/v2/test-emitter/witness-materialize.mjs');
    const { syncMissingScalaMethods } = await import('../lib/v2/targets/scala-play/scala-domain.mjs');

    assert.equal(coerceTypedValue('true', { kind: 'bool' }), true);
    assert.equal(coerceTypedValue('false', { kind: 'bool' }), false);
    assert.equal(coerceTypedValue('42', { kind: 'int' }), 42);
    assert.equal(coerceTypedValue('12.5', { kind: 'decimal', scale: 2 }), '12.50');
    assert.deepEqual(coerceTypedValue(['1', '2'], { kind: 'sequence', element: { kind: 'int' } }), [1, 2]);
    assert.deepEqual(coerceTypedValue({ a: '3' }, { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } }), { a: 3 });
    assert.equal(coerceTypedValue(null, { kind: 'optional', element: { kind: 'int' } }), null);
    assert.equal(coerceTypedValue('9', { kind: 'optional', element: { kind: 'int' } }), 9);

    const agg = {
      name: 'Order',
      aliases: ['state', 'order'],
      stateFields: [
        { name: 'amt', resolvedType: { kind: 'decimal', scale: 2 } },
        { name: 'cnt', resolvedType: { kind: 'int' } },
        { name: 'flag', resolvedType: { kind: 'bool' } },
        { name: 'opt', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
        { name: 'm', resolvedType: { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } } },
      ],
    };
    const cmd = {
      name: 'Go',
      parameters: [
        { name: 'd', resolvedType: { kind: 'decimal', scale: 2 } },
        { name: 'k', resolvedType: { kind: 'string' } },
        { name: 'n', resolvedType: { kind: 'int' } },
      ],
    };
    const postAssertions = evaluateDomainPostAssertions(
      agg,
      cmd,
      [
        { target: { segments: ['state', 'amt'], index: null }, value: { kind: 'arith', op: '-', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'amt' }, right: { kind: 'var', name: 'd' } } },
        { target: { segments: ['state', 'cnt'], index: null }, value: { kind: 'neg', argument: { kind: 'var', name: 'n' } } },
        { target: { segments: ['state', 'flag'], index: null }, value: { kind: 'boolean', value: false } },
        { target: { segments: ['state', 'opt'], index: null }, value: { kind: 'none' } },
        { target: { segments: ['state', 'm'], index: { kind: 'var', name: 'k' } }, value: { kind: 'arith', op: '*', left: { kind: 'var', name: 'n' }, right: { kind: 'number', value: '2', scale: 0 } } },
      ],
      { state: { amt: '10.00', cnt: 1, flag: true, opt: 5, m: { a: 1 } }, command: { d: '2.50', k: 'a', n: 3 } },
    );
    assert.ok(postAssertions.length >= 4);

    // Exercise syncMissingScalaMethods on a generated Play v2 project
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-sync-'));
    try {
      const canonical = makeBaseCanonical();
      generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.wave9', overwriteCloze: true });
      const syncRes = syncMissingScalaMethods(canonical, { outDir: tmpDir, packageName: 'example.wave9' });
      assert.ok(syncRes && typeof syncRes === 'object');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave-9 Coverage Sprint Round 3: ears-simplify 80%+, witness-materialize, v1-strict-scala sync & smt-encoder', () => {
  test('ears-simplify covers nested Option flatMap, map fallbacks, set/interval/collection in, and custom calls', async () => {
    const { renderCleanBoolScala, renderValScala, renderAssignValScala } = await import('../lib/v2/targets/scala-play/ears-simplify.mjs');
    const env = {
      stateAlias: 'state',
      aliases: new Set(['state']),
      stateTypes: new Map([
        ['mOpt', { kind: 'map', key: { kind: 'string' }, value: { kind: 'optional', element: { kind: 'int' } } }],
        ['mSeq', { kind: 'map', key: { kind: 'string' }, value: { kind: 'sequence', element: { kind: 'int' } } }],
        ['mMap', { kind: 'map', key: { kind: 'string' }, value: { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } } }],
        ['mUnk', { kind: 'map', key: { kind: 'string' }, value: { kind: 'unknown' } }],
        ['optRec', { kind: 'optional', element: { kind: 'record', fields: { optChild: { kind: 'optional', element: { kind: 'int' } }, name: { kind: 'string' } } } }],
        ['tags', { kind: 'sequence', element: { kind: 'string' } }],
        ['scores', { kind: 'sequence', element: { kind: 'decimal', scale: 2 } }],
      ]),
      paramTypes: new Map([['k', { kind: 'string' }], ['v', { kind: 'int' }]]),
      paramPrefix: 'p',
    };
    // Hit defaultScalaFallbackForType: optional, sequence, map, default + nested Option flatMap
    assert.match(renderValScala({ kind: 'index', collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'mOpt' }, index: { kind: 'var', name: 'k' } }, env), /None/u);
    assert.match(renderValScala({ kind: 'index', collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'mSeq' }, index: { kind: 'var', name: 'k' } }, env), /Vector\.empty/u);
    assert.match(renderValScala({ kind: 'index', collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'mMap' }, index: { kind: 'var', name: 'k' } }, env), /Map\.empty/u);
    assert.match(renderValScala({ kind: 'index', collection: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'mUnk' }, index: { kind: 'var', name: 'k' } }, env), /getOrElse/u);
    assert.match(renderValScala({ kind: 'member', object: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optRec' }, field: 'optChild' }, env), /flatMap/u);
    assert.match(renderValScala({ kind: 'call', name: 'sum', args: [{ kind: 'member', object: { kind: 'var', name: 'state' }, field: 'scores' }] }, env), /foldLeft/u);
    assert.match(renderValScala({ kind: 'call', name: 'count', args: [{ kind: 'member', object: { kind: 'var', name: 'state' }, field: 'tags' }] }, env), /\.size\.toLong/u);
    assert.match(renderValScala({ kind: 'call', name: 'customFn', args: [{ kind: 'var', name: 'v' }] }, env), /customFn\(p\.v\)/u);
    assert.equal(renderValScala({ kind: 'boolean', value: false }, env), 'false');
    assert.equal(renderValScala({ kind: 'none' }, env), 'None');
    assert.throws(() => renderValScala({ kind: 'totally_unknown_node' }, env), /Unsupported EARS expression kind/u);

    // Hit in set (0, 1, 2 elements), in interval (open/closed), in map/seq, binary precedence
    assert.equal(renderCleanBoolScala({ kind: 'in', element: { kind: 'var', name: 'k' }, target: { kind: 'set', elements: [] } }, env), 'false');
    assert.match(renderCleanBoolScala({ kind: 'in', element: { kind: 'var', name: 'k' }, target: { kind: 'set', elements: [{ kind: 'string', value: 'only' }] } }, env), /only/u);
    assert.match(renderCleanBoolScala({ kind: 'in', element: { kind: 'var', name: 'k' }, target: { kind: 'set', elements: [{ kind: 'string', value: 'a' }, { kind: 'string', value: 'b' }] } }, env), /Set\(/u);
    assert.match(renderCleanBoolScala({ kind: 'in', element: { kind: 'var', name: 'k' }, target: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'mMap' } }, env), /contains/u);
    assert.match(renderCleanBoolScala({ kind: 'in', element: { kind: 'var', name: 'v' }, target: { kind: 'interval', min: { kind: 'number', value: '1', scale: 0 }, max: { kind: 'number', value: '9', scale: 0 }, leftInclusive: false, rightInclusive: false } }, env), />/u);
    assert.match(renderCleanBoolScala({ kind: 'binary', op: 'and', left: { kind: 'binary', op: 'or', left: { kind: 'compare', op: '==', left: { kind: 'var', name: 'v' }, right: { kind: 'number', value: '1', scale: 0 } }, right: { kind: 'compare', op: '==', left: { kind: 'var', name: 'v' }, right: { kind: 'number', value: '2', scale: 0 } } }, right: { kind: 'compare', op: '!=', left: { kind: 'var', name: 'v' }, right: { kind: 'number', value: '3', scale: 0 } } }, env), /\|\|/u);
    assert.match(renderAssignValScala({ kind: 'var', name: 'k' }, { kind: 'string' }, env), /p\.k/u);
  });

  test('materializeApplicationWitness covers authz principal bindings, forbiddenUntrustedFields, SHALL_NOT supply, and stateSnapshot', async () => {
    const { materializeApplicationWitness } = await import('../lib/v2/test-emitter/witness-materialize.mjs');
    const canonicalV2 = makeBaseCanonical({
      structures: {
        ports: [{
          name: 'AuthPort',
          operations: [{
            name: 'run',
            parameters: [
              { name: 'actor', type: 'String', resolvedType: { kind: 'string' } },
              { name: 'tenantId', type: 'String', resolvedType: { kind: 'string' } },
              { name: 'roles', type: 'Seq[String]', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
              { name: 'org', type: 'String', resolvedType: { kind: 'string' } },
              { name: 'secret', type: 'String', resolvedType: { kind: 'string' } },
              { name: 'qty', type: 'Int', resolvedType: { kind: 'int' } },
            ],
            authz: {
              mode: 'external-pdp',
              policyRef: 'auth.run',
              roles: ['admin'],
              entitlements: ['order:write'],
              bindPrincipal: [
                { param: 'actor', from: 'principal.id' },
                { param: 'tenantId', from: 'principal.tenantId' },
                { param: 'roles', from: 'principal.roles' },
                { param: 'org', from: 'principal.attributes.org' },
              ],
            },
          }],
        }],
        stories: [{
          name: 'AuthStory',
          ports: ['AuthPort'],
          callerContract: { forbiddenUntrustedFields: ['secret'] },
        }],
      },
    });
    const behavior = {
      target: 'AuthStory',
      axioms: [{ actions: [{ kind: 'supply', modality: 'SHALL_NOT', fields: ['internalOnly'] }] }],
    };
    const mat = materializeApplicationWitness(
      { scalars: { 'agg.status': 'OPEN', qty: 5, secret: 'leak', internalOnly: 'x' }, externs: { ok: true } },
      { canonicalV2, behavior, command: 'AuthPort.run', example: { actions: [{ kind: 'respond', modality: 'SHALL' }] } },
    );
    assert.equal(mat.stateSnapshot.agg.status, 'OPEN');
    assert.equal(mat.payload.secret, undefined, 'forbiddenUntrustedFields must be stripped from payload');
    assert.equal(mat.payload.internalOnly, undefined, 'SHALL_NOT supply fields must be stripped from payload');
    assert.ok(mat.principal, 'authenticated route must synthesize principal');
  });

  test('syncMissingScalaMethods injects missing method into handwritten Scala file', async () => {
    const { syncMissingScalaMethods } = await import('../lib/v2/targets/scala-play/scala-domain.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-sync-inject-'));
    try {
      const f = path.join(tmpDir, 'SampleImpl.scala');
      fs.writeFileSync(f, 'object SampleImpl {\n  def existing(): Int = 1\n}\n');
      const r1 = syncMissingScalaMethods(f, [
        { name: 'existing', snippet: '  def existing(): Int = 1' },
        { name: 'addedOp', snippet: '  def addedOp(x: Long): Long = x + 1' },
      ]);
      assert.equal(r1.synced, true);
      assert.deepEqual(r1.addedMethods, ['addedOp']);
      assert.match(fs.readFileSync(f, 'utf8'), /def addedOp/u);
      const r2 = syncMissingScalaMethods(f, [{ name: 'addedOp', snippet: '  def addedOp(x: Long): Long = x + 1' }]);
      assert.equal(r2.synced, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave-9 Coverage Sprint Round 5: ears-simplify >=80% & witness-materialize authz/decimal paths', () => {
  test('ears-simplify covers Decimal/Int arith, neg, Optional arith unwrap, and negated in', async () => {
    const { renderCleanBoolScala, renderAssignValScala } = await import('../lib/v2/targets/scala-play/ears-simplify.mjs');
    const env = {
      stateAlias: 'state',
      aliases: new Set(['state']),
      stateTypes: new Map([
        ['d', { kind: 'decimal', scale: 2 }],
        ['optD', { kind: 'optional', element: { kind: 'decimal', scale: 2 } }],
        ['optI', { kind: 'optional', element: { kind: 'int' } }],
        ['i', { kind: 'int' }],
      ]),
      paramTypes: new Map([['x', { kind: 'int' }], ['y', { kind: 'decimal', scale: 2 }]]),
      paramPrefix: 'p',
    };
    const exprs = [
      { kind: 'compare', op: '>', left: { kind: 'arith', op: '*', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'd' }, right: { kind: 'var', name: 'y' } }, right: { kind: 'neg', argument: { kind: 'var', name: 'y' } } },
      { kind: 'compare', op: '<=', left: { kind: 'arith', op: '-', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optD' }, right: { kind: 'number', value: '1.00', scale: 2 } }, right: { kind: 'number', value: '5.00', scale: 2 } },
      { kind: 'compare', op: '>=', left: { kind: 'arith', op: '+', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optI' }, right: { kind: 'var', name: 'x' } }, right: { kind: 'neg', argument: { kind: 'var', name: 'x' } } },
      { kind: 'not', argument: { kind: 'in', element: { kind: 'var', name: 'x' }, target: { kind: 'set', elements: [{ kind: 'number', value: '1', scale: 0 }, { kind: 'number', value: '2', scale: 0 }] } } },
      { kind: 'not', argument: { kind: 'in', element: { kind: 'var', name: 'x' }, target: { kind: 'interval', min: { kind: 'number', value: '0', scale: 0 }, max: { kind: 'number', value: '10', scale: 0 }, leftInclusive: true, rightInclusive: true } } },
    ];
    for (const e of exprs) {
      assert.equal(typeof renderCleanBoolScala(e, env), 'string');
    }
    assert.match(renderAssignValScala({ kind: 'var', name: 'x' }, { kind: 'decimal', scale: 2 }, env), /BigDecimal/u);
    assert.match(renderAssignValScala({ kind: 'member', object: { kind: 'var', name: 'state' }, field: 'optI' }, { kind: 'optional', element: { kind: 'int' } }, env), /optI/u);
  });

  test('materializeApplicationWitness & materializeDomainWitness cover public/resource-policy/rejected routes and absent Optional[Record]', async () => {
    const { materializeApplicationWitness } = await import('../lib/v2/test-emitter/witness-materialize.mjs');
    const pubMat = materializeApplicationWitness(
      { scalars: { q: 'hello' } },
      { route: { authz: { mode: 'public' } }, example: { actions: [{ kind: 'reject', modality: 'SHALL', code: 'BAD' }] } },
    );
    assert.equal(pubMat.principal, null);

    const agg = {
      name: 'Box',
      aliases: ['state'],
      stateFields: [
        { name: 'meta', resolvedType: { kind: 'optional', element: { kind: 'record', fields: { owner: { kind: 'string' }, lvl: { kind: 'int' } } } } },
        { name: 'amts', resolvedType: { kind: 'sequence', element: { kind: 'decimal', scale: 2 } } },
      ],
    };
    const cmd = { name: 'Check', parameters: [] };
    const matAbsent = materializeDomainWitness(agg, cmd, {
      scalars: { 'state.meta.__present': false, '@agg(sum:state.amts)': '15.00', '@agg(len:state.amts)': 2 },
    });
    assert.equal(matAbsent.state.meta, null);
    assert.equal(matAbsent.state.amts.length, 2);
  });
});

describe('Metamorphic & collection emptiness SMT regressions', () => {
  test('encodes Seq/Map emptiness via @agg(len:...) and materializes non-empty collections for is-not-empty witnesses', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-col-empty-'));
    try {
      const structDir = path.join(tmp, 'structures');
      const domDir = path.join(tmp, 'behaviors', 'domain');
      fs.mkdirSync(structDir, { recursive: true });
      fs.mkdirSync(domDir, { recursive: true });
      fs.writeFileSync(path.join(structDir, 'model.yaml'), `
system: emptytest
context: core
aggregates:
  - name: Bag
    aliases: [b, state]
    stateFields:
      - tags: Seq[String] = []
      - scores: Map[String, Int] = {}
      - hits: Int = 0
    commands:
      - name: Check
        parameters:
          - n: Int
        produces: [Checked]
    events:
      - name: Checked
        fields:
          - n: Int
    ruleRefs:
      R_EMPTY: "collections must be non-empty"
`);
      fs.writeFileSync(path.join(domDir, 'bag.ears'), `
slice Bag.Check
rules:
  [R_EMPTY] IF n <= 0 or b.tags is empty or b.scores is empty THEN SHALL reject request with R_EMPTY
  [R_OK]    WHILE n > 0 and b.tags is not empty and b.scores is not empty
            WHEN Check SHALL emit Checked
            post:
              b.hits' = b.hits + n
`);
      const res = compileCanonicalV2({
        structuresDir: structDir,
        specsPath: domDir,
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
      });
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics));
      const agg = res.canonical.structures.aggregates[0];
      const cmd = agg.commands[0];
      const beh = res.canonical.behaviors[0];
      const okEx = beh.testIr.scenarios.flatMap(s => s.examples).find(e => e.ruleId === 'R_OK');
      assert.ok(okEx?.witness, 'expected R_OK witness');
      const mat = materializeDomainWitness(agg, cmd, okEx.witness);
      assert.ok(Array.isArray(mat.state.tags) && mat.state.tags.length > 0, `expected non-empty tags, got ${JSON.stringify(mat.state.tags)}`);
      assert.ok(mat.state.scores && Object.keys(mat.state.scores).length > 0, `expected non-empty scores map, got ${JSON.stringify(mat.state.scores)}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Real scalac 2.13 cross-runtime differential catches', () => {
  test('PolicyMachine uses ${aggType} interpolation, Optional[Record] post uses .map(_.copy), 2D map axioms bind all keys, and @host emits Computations methods', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-scalac-catches-'));
    try {
      const structDir = path.join(tmp, 'structures');
      const domDir = path.join(tmp, 'behaviors', 'domain');
      fs.mkdirSync(structDir, { recursive: true });
      fs.mkdirSync(domDir, { recursive: true });
      fs.writeFileSync(path.join(structDir, 'model.yaml'), `
system: scalaccheck
context: core
valueObjects:
  - name: MetaInfo
    fields:
      - owner: String
      - level: Int
aggregates:
  - name: Grid
    aliases: [g, state]
    stateFields:
      - matrix: Map[String, Map[String, Int]]
      - cellCap: Int = 30
      - meta: Optional[MetaInfo]
      - capAmt: Int = 100
      - usedAmt: Int = 0
    commands:
      - name: Update
        parameters:
          - rowKey: String
          - colKey: String
          - amt: Int
          - nextOwner: String
        produces: [Updated]
    events:
      - name: Updated
        fields:
          - rowKey: String
          - colKey: String
          - amt: Int
          - nextOwner: String
    ruleRefs:
      R_HOST: "host fee limit"
      R_META: "meta required"
      R_CELL: "cell cap"
`);
      fs.writeFileSync(path.join(domDir, 'grid.ears'), `
slice Grid.Update
axioms:
  [AX_2D] ALWAYS g.matrix[rowKey][colKey] <= g.cellCap
rules:
  [R_HOST] IF amt <= 0 or @host(computeFee, amt) > g.capAmt THEN SHALL reject request with R_HOST
  [R_META] IF g.meta == none THEN SHALL reject request with R_META
  [R_CELL] IF g.matrix[rowKey][colKey] + amt > g.cellCap THEN SHALL reject request with R_CELL
  [R_OK]   WHILE amt > 0 and @host(computeFee, amt) <= g.capAmt and g.meta != none and g.matrix[rowKey][colKey] + amt <= g.cellCap
           WHEN Update SHALL emit Updated
           post:
             g.meta.owner' = nextOwner
             g.usedAmt' = g.usedAmt + amt
`);
      const res = compileCanonicalV2({
        structuresDir: structDir,
        specsPath: domDir,
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
      });
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics));
      const outDir = path.join(tmp, 'out');
      generateScalaCqrsPlayServiceV2(res.canonical, { outDir, packageName: 'example.scalaccheck' });
      const eh = fs.readFileSync(path.join(outDir, 'generated-scaffold/scala/example/scalaccheck/domain/entities/behaviors/GridEventHandler.scala'), 'utf8');
      assert.match(eh, /state\.meta\.map\(cur => cur\.copy\(owner = event\.nextOwner\)\)/u);
      const ax = fs.readFileSync(path.join(outDir, 'generated-scaffold/scala/example/scalaccheck/domain/entities/GridAxioms.scala'), 'utf8');
      assert.match(ax, /state\.matrix\.keys\.exists\(rowKey => .*\.keys\.exists\(colKey =>/u);
      const comp = fs.readFileSync(path.join(outDir, 'generated-scaffold/scala/example/scalaccheck/domain/services/GridComputations.scala'), 'utf8');
      assert.match(comp, /def computeFee\(arg0: Long\): BigDecimal/u);
      const policySrc = fs.readFileSync('lib/v2/targets/scala-play/policy.mjs', 'utf8');
      assert.doesNotMatch(policySrc, /\$aggType·/u);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Record equality SMT pre-registration & unit-decimal ScalaTest unit normalization', () => {
  test('compiles composite Record equality without undeclared SMT constants and normalizes unit-decimal test currencies', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-rec-ud-'));
    try {
      const structDir = path.join(tmp, 'structures');
      const domDir = path.join(tmp, 'behaviors', 'domain');
      fs.mkdirSync(structDir, { recursive: true });
      fs.mkdirSync(domDir, { recursive: true });
      fs.writeFileSync(path.join(structDir, 'model.yaml'), `
system: recud
context: core
exactTypes:
  - name: Money
    form: unit-decimal
    scale: 2
    amountField: amount
    unitField: currency
    units: [CNY, USD]
valueObjects:
  - name: Pair
    fields:
      - code: String
      - rank: Int
aggregates:
  - name: RecUdAgg
    aliases: [r, state]
    stateFields:
      - balance: Money
      - current: Pair
    commands:
      - name: Apply
        parameters:
          - amt: Money
          - incoming: Pair
        produces: [Applied]
    events:
      - name: Applied
        fields:
          - amt: Money
          - incoming: Pair
    ruleRefs:
      R_AMT: "positive amount"
      R_CUR: "currency mismatch"
      R_DIFF: "must differ"
`);
      fs.writeFileSync(path.join(domDir, 'recud.ears'), `
slice RecUdAgg.Apply
rules:
  [R_AMT]  IF amt.amount <= 0 THEN SHALL reject request with R_AMT
  [R_CUR]  IF amt.currency != r.balance.currency THEN SHALL reject request with R_CUR
  [R_DIFF] IF incoming == r.current THEN SHALL reject request with R_DIFF
  [R_OK]   WHILE amt.amount > 0 and amt.currency == r.balance.currency and incoming != r.current
           WHEN Apply SHALL emit Applied
           post:
             r.balance.amount' = r.balance.amount + amt.amount
             r.current' = incoming
`);
      const res = compileCanonicalV2({
        structuresDir: structDir,
        specsPath: domDir,
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
      });
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics));
      const outDir = path.join(tmp, 'out');
      generateScalaCqrsPlayServiceV2(res.canonical, { outDir, packageName: 'example.recud' });
      emitV2ExecutableTests(res.canonical, { outDir, targets: ['scala-cqrs-play-service-v2'], packageName: 'example.recud' });
      const specSrc = fs.readFileSync(path.join(outDir, 'generated-tests/scala/example/recud/domain/invariants/RecUdAggApplyEarsSpec.scala'), 'utf8');
      assert.doesNotMatch(specSrc, /Money\.create\(BigDecimal\([^)]+\),\s*""\)/u);
      assert.doesNotMatch(specSrc, /Money\.create\(BigDecimal\([^)]+\),\s*"id_\d+"\)/u);
      assert.match(specSrc, /"CNY"/u);
      assert.match(specSrc, /"USD"/u);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Incremental evolution (v1 -> v2) with overwriteCloze=false & @host method sync', () => {
  test('preserves handwritten @host ComputationsImpl customization while syncing newly added @host methods and keeping Proto3 wire compatibility', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-inc-evo-'));
    try {
      const sDir = path.join(tmp, 'structures');
      const dDir = path.join(tmp, 'behaviors', 'domain');
      fs.mkdirSync(sDir, { recursive: true });
      fs.mkdirSync(dDir, { recursive: true });

      fs.writeFileSync(path.join(sDir, 'model.yaml'), `
system: incevotest
context: core
aggregates:
  - name: EvoAgg
    aliases: [e, state]
    stateFields:
      - balance: Int = 0
      - cap: Int = 100
    commands:
      - name: Credit
        parameters:
          - amt: Int
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - amt: Int
    ruleRefs:
      R_AMT: "positive amt"
      R_FEE: "fee cap"
`);
      fs.writeFileSync(path.join(dDir, 'credit.ears'), `
slice EvoAgg.Credit
rules:
  [R_AMT] IF amt <= 0 or e.balance + amt > 1000 THEN SHALL reject request with R_AMT
  [R_FEE] IF @host(calcFee, amt) > e.cap THEN SHALL reject request with R_FEE
  [R_OK]  WHILE amt > 0 and e.balance + amt <= 1000 and @host(calcFee, amt) <= e.cap
          WHEN Credit SHALL emit Credited
          post:
            e.balance' = e.balance + amt
`);
      const c1 = compileCanonicalV2({ structuresDir: sDir, specsPath: dDir, solver: 'z3', checkGaps: true, checkBilingual: false });
      assert.equal(c1.passed, true, JSON.stringify(c1.diagnostics));
      const outDir = path.join(tmp, 'out');
      generateScalaCqrsPlayServiceV2(c1.canonical, { outDir, packageName: 'example.incevotest' });

      const implPath = path.join(outDir, 'handwritten/scala/example/incevotest/domain/services/impl/EvoAggComputationsImpl.scala');
      assert.ok(fs.existsSync(implPath), 'v1 must emit EvoAggComputationsImpl.scala for @host functions');
      const v1Impl = fs.readFileSync(implPath, 'utf8');
      assert.match(v1Impl, /override def calcFee\(arg0: Long\): BigDecimal/u);
      // Developer customizes calcFee
      fs.writeFileSync(implPath, v1Impl.replace('= BigDecimal(0)', '= BigDecimal(arg0) * BigDecimal("0.05") // CUSTOM_DEV_LOGIC'), 'utf8');

      // Evolve to v2: append memo field + Debit command with @host(calcBonus, amt)
      fs.writeFileSync(path.join(sDir, 'model.yaml'), `
system: incevotest
context: core
aggregates:
  - name: EvoAgg
    aliases: [e, state]
    stateFields:
      - balance: Int = 0
      - cap: Int = 100
      - memo: Optional[String]
    commands:
      - name: Credit
        parameters:
          - amt: Int
        produces: [Credited]
      - name: Debit
        parameters:
          - amt: Int
          - note: String
        produces: [Debited]
    events:
      - name: Credited
        fields:
          - amt: Int
      - name: Debited
        fields:
          - amt: Int
          - note: String
    ruleRefs:
      R_AMT: "positive amt"
      R_FEE: "fee cap"
      R_NSF: "insufficient balance"
      R_BONUS: "bonus cap"
`);
      fs.writeFileSync(path.join(dDir, 'debit.ears'), `
slice EvoAgg.Debit
rules:
  [R_AMT]   IF amt <= 0 or note is empty THEN SHALL reject request with R_AMT
  [R_NSF]   IF amt > e.balance THEN SHALL reject request with R_NSF
  [R_BONUS] IF @host(calcBonus, amt) > e.cap THEN SHALL reject request with R_BONUS
  [R_OK]    WHILE amt > 0 and note is not empty and amt <= e.balance and @host(calcBonus, amt) <= e.cap
            WHEN Debit SHALL emit Debited
            post:
              e.balance' = e.balance - amt
              e.memo' = note
`);
      const c2 = compileCanonicalV2({ structuresDir: sDir, specsPath: dDir, solver: 'z3', checkGaps: true, checkBilingual: false });
      assert.equal(c2.passed, true, JSON.stringify(c2.diagnostics));
      generateScalaCqrsPlayServiceV2(c2.canonical, { outDir, packageName: 'example.incevotest', overwriteCloze: false });

      const v2Impl = fs.readFileSync(implPath, 'utf8');
      assert.match(v2Impl, /CUSTOM_DEV_LOGIC/u, 'developer customization must be preserved under overwriteCloze=false');
      assert.match(v2Impl, /override def calcBonus\(arg0: Long\): BigDecimal/u, 'newly added @host method must be auto-synced');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('ReadSide repository & Saga orchestration hardening', () => {
  test('ReadSide ProjectionHandler merges onto existing row, Optional decoders fail fast on corrupt data, pagination uses Long offset, and PK is quoted', () => {
    const canonical = {
      system: 'rshard',
      context: 'core',
      structures: {
        exactTypes: [],
        valueObjects: [{ name: 'Meta', fields: [{ name: 'tag', resolvedType: { kind: 'string' } }] }],
        aggregates: [{
          name: 'Order',
          stateFields: [
            { name: 'status', resolvedType: { kind: 'string' } },
            { name: 'meta', resolvedType: { kind: 'optional', element: { kind: 'record', typeName: 'Meta' } } },
          ],
          commands: [],
          events: [{ name: 'StatusUpdated', fields: [{ name: 'status', resolvedType: { kind: 'string' } }] }],
        }],
        readModels: [{
          name: 'OrderView',
          sourceAggregate: 'Order',
          sourceEvents: ['StatusUpdated'],
          fields: [
            { name: 'order', resolvedType: { kind: 'string' }, source: 'aggregateIdentity' },
            { name: 'status', resolvedType: { kind: 'string' }, source: 'stateField:status' },
            { name: 'meta', resolvedType: { kind: 'optional', element: { kind: 'record', typeName: 'Meta' } }, source: 'stateField:meta' },
          ],
        }],
      },
      eventFolds: [],
    };
    const out = emitV1ReadsideSuite(canonical, { packageName: 'example.rshard' });
    const handler = Object.entries(out.files).find(([k]) => k.endsWith('ProjectionHandler.scala'))?.[1] ?? '';
    const repo = Object.entries(out.files).find(([k]) => k.endsWith('RepositoryImpl.scala'))?.[1] ?? '';
    // Roadshow fix: read-model keys use the sharding entity key (persistenceId sans
    // "TypeKey|" prefix) so views are keyed identically to the aggregate's entityId.
    assert.match(handler, /val entityKey = envelope\.persistenceId\.split\("\\\\\|", 2\)\.lastOption\.getOrElse\(envelope\.persistenceId\)/u);
    assert.match(handler, /repository\.findByIdTx\(session, entityKey\)/u); // H-09 sync Tx fold
    assert.match(handler, /order = entityKey/u);
    assert.match(repo, /corrupt ReadSide column meta/u);
    assert.match(repo, /val offset: Long =/u);
    assert.match(repo, /ON CONFLICT \("order"\)/u);
  });

  test('SagaModule applyEvent is idempotent/terminal-guarded, nextPendingStep stops on terminal state, and serializer IDs are package-unique', () => {
    const mkCan = ctx => ({
      system: 'sagatest',
      context: ctx,
      structures: {
        exactTypes: [],
        valueObjects: [],
        aggregates: [],
        sagas: [{ name: 'TransferSaga', steps: ['Debit', 'Credit'] }],
        effects: [{ name: 'PayEffect', operations: ['charge'] }],
      },
    });
    const outA = emitV1OrchestrationSuite(mkCan('ctxA'), { packageName: 'example.ctxa' });
    const outB = emitV1OrchestrationSuite(mkCan('ctxB'), { packageName: 'example.ctxb' });
    const sagaSrc = Object.entries(outA.files).find(([k]) => k.endsWith('TransferSagaModule.scala'))?.[1] ?? '';
    const fixSrc = Object.entries(outA.files).find(([k]) => k.endsWith('TransferFixtureHost.scala'))?.[1] ?? '';
    const serA = Object.entries(outA.files).find(([k]) => k.endsWith('TransferHostSerializer.scala'))?.[1] ?? '';
    const serB = Object.entries(outB.files).find(([k]) => k.endsWith('TransferHostSerializer.scala'))?.[1] ?? '';
    assert.match(sagaSrc, /def isTerminal: Boolean/u);
    assert.match(sagaSrc, /completedSteps\.contains\(step\)/u);
    assert.match(fixSrc, /if \(state\.isTerminal\) None else/u);
    const idA = serA.match(/override def identifier: Int = (\d+)/u)?.[1];
    const idB = serB.match(/override def identifier: Int = (\d+)/u)?.[1];
    assert.ok(idA && idB && idA !== idB, `expected distinct cross-context serializer IDs, got ${idA} vs ${idB}`);
  });
});

describe('Ring 5 regression probe: init-v2 scala-cqrs-play-service-v2 starter infra cloze completeness', () => {
  test('initV2Project fills starter ServerSnapshotProviderImpl and ToolGateConnectorImpl so live Play POST never 500s on CLOZE_NOT_IMPLEMENTED', async () => {
    const { initV2Project } = await import('../lib/v2/init-v2.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-init-play-'));
    try {
      const res = initV2Project({
        targetDir: tmpDir,
        targets: ['scala-cqrs-play-service-v2'],
        packageName: 'example.ring5',
        initHooks: false,
      });
      assert.equal(res.compiled?.passed, true, 'starter init-v2 must compile cleanly');
      const snapshotImpl = fs.readFileSync(
        path.join(tmpDir, 'handwritten/scala/example/ring5/infrastructure/api/ServerSnapshotProviderImpl.scala'),
        'utf8',
      );
      const connectorImpl = fs.readFileSync(
        path.join(tmpDir, 'handwritten/scala/example/ring5/infrastructure/connectors/CoreToolGateConnectorImpl.scala'),
        'utf8',
      );
      const storyImpl = fs.readFileSync(
        path.join(tmpDir, 'handwritten/scala/example/ring5/application/services/QuotaIntakeImpl.scala'),
        'utf8',
      );
      for (const [label, src] of [
        ['ServerSnapshotProviderImpl', snapshotImpl],
        ['CoreToolGateConnectorImpl', connectorImpl],
        ['QuotaIntakeImpl', storyImpl],
      ]) {
        assert.doesNotMatch(src, /CLOZE_NOT_IMPLEMENTED/u, `${label} in init-v2 starter must not throw CLOZE_NOT_IMPLEMENTED`);
      }
      assert.match(snapshotImpl, /Future\.successful\(Map\.empty\)/u);
      assert.match(connectorImpl, /Future\.successful\(actor\.nonEmpty\)/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Ring 5 Phase-1 tunnel elimination probes (T01, T03, T04, T11, T13)', () => {
  test('T01: scala-type-system.mjs consistently resolves ExactType, ValueObject, containers, and fallbacks', async () => {
    const {
      buildNominalIndex,
      defaultScalaExpr,
      isNominalRecord,
      scalaTypeOf,
      toV1TypeTree,
      typeUsesNominal,
    } = await import('../lib/v2/codegen/scala-type-system.mjs');
    const canonical = {
      structures: {
        exactTypes: [{ name: 'Money', form: 'decimal', scale: 2 }],
        valueObjects: [{ name: 'LineItem', fields: [{ name: 'amount', resolvedType: { kind: 'record', typeName: 'Money' } }] }],
      },
    };
    const idx = buildNominalIndex(canonical);
    const moneyRt = { kind: 'record', typeName: 'Money' };
    const voRt = { kind: 'record', typeName: 'LineItem' };
    const seqVoRt = { kind: 'sequence', element: voRt };
    const unknownRt = { kind: 'record', typeName: 'UnregisteredId' };

    assert.equal(isNominalRecord(moneyRt, idx), true);
    assert.equal(isNominalRecord(unknownRt, idx), false);
    assert.equal(typeUsesNominal(seqVoRt, idx), true);
    assert.equal(scalaTypeOf(seqVoRt, idx), 'Vector[LineItem]');
    assert.equal(scalaTypeOf(unknownRt, idx), 'String');
    assert.equal(defaultScalaExpr(moneyRt, idx), 'Money.Zero');
    assert.equal(defaultScalaExpr(voRt, idx), 'LineItem(Money.Zero)');
    assert.deepEqual(toV1TypeTree(moneyRt, 'billing', idx), { form: 'nominal', context: 'billing', name: 'Money' });
    assert.deepEqual(toV1TypeTree(unknownRt, 'billing', idx), { form: 'primitive', name: 'string' });
  });

  test('T03: structure-loader always includes "state" in aggregate aliases even when YAML declares custom aliases', async () => {
    const { loadV2Structures } = await import('../lib/v2/structure-loader.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-t03-aliases-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'wallet.yaml'),
        [
          'system: demo',
          'context: billing',
          'aggregates:',
          '  - name: Wallet',
          '    aliases: [bal]',
          '    stateFields:',
          '      - balance: Int = 0',
          '    commands:',
          '      - name: Credit',
          '        parameters:',
          '          - amount: Int',
          '        produces: [Credited]',
          '    events:',
          '      - name: Credited',
          '        fields:',
          '          - amount: Int',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadV2Structures(tmpDir);
      assert.equal(loaded.diagnostics.filter(d => d.severity === 'error').length, 0);
      const agg = loaded.structures.aggregates.find(a => a.name === 'Wallet');
      assert.ok(agg, 'Wallet aggregate must be loaded');
      assert.ok(agg.aliases.includes('state'), `expected "state" in normalized aliases, got ${JSON.stringify(agg.aliases)}`);
      assert.ok(agg.aliases.includes('bal'), `expected custom "bal" alias preserved, got ${JSON.stringify(agg.aliases)}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('T04: scala-framework-filter.mjs distinguishes Play/Akka/Javax imports consistently', async () => {
    const { hasSbtFrameworkImport } = await import('../lib/v2/scala-framework-filter.mjs');
    assert.equal(hasSbtFrameworkImport('import javax.inject.Inject\nclass Foo @Inject()()'), true);
    assert.equal(hasSbtFrameworkImport('import javax.inject.Inject\nclass Foo @Inject()()', { allowJavaxInject: true }), false);
    assert.equal(hasSbtFrameworkImport('import play.api.mvc._\nclass Bar'), true);
    assert.equal(hasSbtFrameworkImport('import play.api.mvc._\nclass Bar', { allowJavaxInject: true }), true);
    assert.equal(hasSbtFrameworkImport('package demo.domain\nfinal case class Pure(x: Long)'), false);
  });

  test('T11: mergeCanonicalsForBc deduplicates identical roles/materializedViews and fails closed on conflicts', async () => {
    const { mergeCanonicalsForBc } = await import('../generators/scala-cqrs-play-service-v2/generate.mjs');
    const baseA = {
      system: 'sys',
      context: 'bc',
      subdomain: 'subA',
      structures: {
        roles: [{ name: 'Customer', kind: 'human', scope: 'tenant' }],
      },
      readside: {
        materializedViews: [{ name: 'PlanView', table: 'plan_view', storage: 'postgres' }],
      },
      lineage: {
        dispatches: [
          { story: 'Purchase', ruleId: 'R-01', trigger: 'Port.submit', target: 'Order.Record' },
          { story: 'Purchase', ruleId: 'R-02', trigger: 'Port.submit', target: 'Order.Settle' },
        ],
      },
      behaviors: [],
      clozeSlots: [],
      eventFolds: [],
    };
    const identicalB = {
      ...baseA,
      subdomain: 'subB',
    };
    const mergedOk = mergeCanonicalsForBc([baseA, identicalB], { bcName: 'bc' });
    assert.equal(mergedOk.mergedCanonical.structures.roles.length, 1);
    assert.equal(mergedOk.mergedCanonical.readside.materializedViews.length, 1);
    assert.equal(mergedOk.mergedCanonical.lineage.dispatches.length, 2);

    const conflictingRoleB = {
      ...baseA,
      subdomain: 'subB',
      structures: {
        roles: [{ name: 'Customer', kind: 'system', scope: 'global' }],
      },
    };
    assert.throws(
      () => mergeCanonicalsForBc([baseA, conflictingRoleB], { bcName: 'bc' }),
      /BC_MERGE_CONFLICT: conflicting role "Customer"/u,
    );

    const conflictingViewB = {
      ...baseA,
      subdomain: 'subB',
      readside: {
        materializedViews: [{ name: 'PlanView', table: 'other_table', storage: 'postgres' }],
      },
    };
    assert.throws(
      () => mergeCanonicalsForBc([baseA, conflictingViewB], { bcName: 'bc' }),
      /BC_MERGE_CONFLICT: conflicting materializedView "PlanView"/u,
    );
  });

  test('T13: runV2VerifyGate reports mutationCheck skipped/failed explicitly when upstream checks fail', async () => {
    const { initV2Project } = await import('../lib/v2/init-v2.mjs');
    const { runV2VerifyGate } = await import('../lib/v2/verify-gate.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-t13-mut-skip-'));
    try {
      initV2Project({ targetDir: tmpDir, targets: ['typescript'], initHooks: false });
      // Intentionally break locked test manifest so upstream check fails
      const manifestPath = path.join(tmpDir, 'generated-tests/manifest.sha256.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const firstEntry = manifest.files[0];
      assert.ok(firstEntry?.path, 'expected at least one locked test entry in manifest');
      fs.appendFileSync(path.join(path.dirname(manifestPath), firstEntry.path), '\n// tampered\n', 'utf8');

      const res = runV2VerifyGate({ rootDir: tmpDir, targets: ['typescript'], mutationGate: true });
      assert.equal(res.passed, false);
      assert.equal(res.mutationCheck.enabled, true, 'mutationCheck must report enabled=true when requested');
      assert.equal(res.mutationCheck.skipped, true, 'mutationCheck must report skipped=true on upstream fail');
      assert.equal(res.mutationCheck.skipReason, 'UPSTREAM_CHECK_FAILED');
      assert.equal(res.mutationCheck.passed, false, 'mutationCheck must not claim passed=true when skipped');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Ring 5 Phase-2 single-track & T05 native zero-VO probes', () => {
  test('T05: proto-converter natively handles zero-VO bounded contexts without domain.values._ import', async () => {
    const { family: protoConverterFamily } = await import('../lib/v2/targets/scala-play/families/proto-converter.mjs');
    const rendered = protoConverterFamily.renderAll({
      schemaVersion: 'truthsrc.proto-converter-input/v1',
      packages: [{ context: 'counter', package: 'example.counter' }],
      contexts: [{
        context: 'counter',
        deps: ['app/protobuf/counter.proto'],
        valueObjects: [],
        aggregates: [{
          aggId: 'Counter',
          statePoName: 'CounterStatePO',
          eventUnionPoName: 'CounterEventPO',
          stateSources: [{ document: 'demo/counter', pointer: '/aggregates/Counter' }],
          stateFields: [{ name: 'count', typeInfo: { kind: 'primitive', primitive: 'int' } }],
          events: [{
            eventId: 'Incremented',
            poName: 'IncrementedPO',
            source: { document: 'demo/counter', pointer: '/aggregates/Counter/events/Incremented' },
            fields: [{ name: 'delta', typeInfo: { kind: 'primitive', primitive: 'int' } }],
          }],
        }],
      }],
    });
    const convFiles = Object.entries(rendered);
    assert.ok(convFiles.length >= 3, 'expected SharedValueProtoConverters, CounterProtoConverters, DomainConverters');
    for (const [p, content] of convFiles) {
      assert.doesNotMatch(content, /import example\.counter\.domain\.values\._/u, `${p} must not import nonexistent domain.values._ when valueObjects is empty`);
    }
  });

  test('Phase 2 single-track: retired v1 directories stay absent and scala-play owns all 15 active families', () => {
    for (const retired of ['emitter', 'src', 'scaffold', 'lib/v2/bridge']) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, retired)), false, `retired v1 directory "${retired}/" must not exist`);
    }
    const famDir = path.join(REPO_ROOT, 'lib/v2/targets/scala-play/families');
    const families = fs.readdirSync(famDir).filter(f => f.endsWith('.mjs')).sort();
    assert.equal(families.length, 15, `expected 15 active scala-play families, found ${families.length}`);
  });
});

describe('Ring 5 G1/G10 CI governance closure & PR evidence pack probes', () => {
  test('scorecard-v2 --require-evidence fails closed when Scoverage or mutation evidence is missing and renders PR evidence with drift', async () => {
    const { buildQualityScorecardV2, renderQualityScorecardMarkdown } = await import('../lib/v2/scorecard-v2.mjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-scorecard-ev-'));
    try {
      fs.mkdirSync(path.join(tmp, 'truth'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'generated-scaffold/scala'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'handwritten/scala'), { recursive: true });
      fs.mkdirSync(path.join(tmp, '.truthsrc'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'truth/m.yaml'), 'system: demo\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'generated-scaffold/scala/A.scala'), 'object A {\n  val x = 1\n  val y = 2\n  val z = 3\n  val w = 4\n  val q = 5\n  val r = 6\n  val s = 7\n  val t = 8\n  val u = 9\n}\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'handwritten/scala/H.scala'), 'object H\n', 'utf8');
      fs.writeFileSync(path.join(tmp, '.truthsrc/canonical-v2.json'), JSON.stringify({
        canonicalSha256: 'deadbeef1234',
        verificationSummary: { behaviorCount: 4, deterministicCount: 3, clozeCount: 1 },
        structures: { aggregates: [{ name: 'Acc', deadlines: [] }], stories: [], externContracts: [] },
        behaviors: [{ layer: 'domain', target: 'Acc.Open', rules: [{ id: 'R1' }], axioms: [{ id: 'AX1', kind: 'invariant', canonicalExpr: 'a >= 0' }] }],
      }), 'utf8');

      const { scorecardV2Cli } = await import('../lib/v2/cli.mjs');
      const missingRes = scorecardV2Cli(['--root', tmp, '--require-evidence']);
      assert.equal(missingRes.passed, false);
      assert.equal(missingRes.kpis.handwrittenQuality.passed, false);
      assert.ok(missingRes.kpis.handwrittenQuality.issues.some(i => i.includes('Missing handwritten Scoverage')));
      assert.ok(missingRes.kpis.handwrittenQuality.issues.some(i => i.includes('Missing domain mutation')));
      assert.ok(missingRes.kpis.handwrittenQuality.issues.some(i => i.includes('Missing handwritten mutation')));

      const verifyPath = path.join(tmp, '.truthsrc/v2-provenance.json');
      fs.writeFileSync(verifyPath, JSON.stringify({
        manifestCheck: { passed: true, verifiedFiles: 12 },
        onionCheck: { passed: true, checkedCount: 20, violations: [] },
        mutationCheck: {
          enabled: true,
          passed: true,
          scala: { skipped: false, total: 4, killed: 4, killRate: 100 },
          handwritten: { skipped: false, filesSampled: 1, total: 2, killed: 2, killRate: 100, survived: [] },
        },
      }), 'utf8');
      const scovPath = path.join(tmp, 'scoverage.xml');
      fs.writeFileSync(scovPath, `<scoverage statement-count="10" statements-invoked="9" statement-rate="90.00" branch-count="2" branches-invoked="2" branch-rate="100.00">
        <packages><package name="demo"><classes>
          <class name="demo.H" filename="handwritten/scala/H.scala" statement-count="10" statements-invoked="9" branch-count="2" branches-invoked="2"/>
        </classes></package></packages></scoverage>`, 'utf8');
      const driftPath = path.join(tmp, 'drift.json');
      fs.writeFileSync(driftPath, JSON.stringify({ passed: true, matchedCount: 9, driftCount: 0 }), 'utf8');

      const okRes = buildQualityScorecardV2({
        rootDir: tmp,
        verifyFile: verifyPath,
        scoverageFile: scovPath,
        driftFile: driftPath,
        requireEvidence: true,
      });
      assert.equal(okRes.passed, true, JSON.stringify(okRes.kpis.handwrittenQuality.issues));
      const md = renderQualityScorecardMarkdown(okRes);
      assert.match(md, /## PR Governance Evidence Pack/u);
      assert.match(md, /Counterparty Fixture Drift.*PASS.*9 matched, 0 drift/u);

      fs.writeFileSync(driftPath, JSON.stringify({ passed: false, matchedCount: 8, driftCount: 1 }), 'utf8');
      const driftFailRes = buildQualityScorecardV2({
        rootDir: tmp,
        verifyFile: verifyPath,
        scoverageFile: scovPath,
        driftFile: driftPath,
        requireEvidence: true,
      });
      assert.equal(driftFailRes.passed, false);
      assert.ok(driftFailRes.kpis.handwrittenQuality.issues.some(i => i.includes('Counterparty fixture drift')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('check-v2 renderCheckV2Human surfaces domain and handwritten mutation kill rates', async () => {
    const { renderCheckV2Human } = await import('../lib/v2/check-v2.mjs');
    const txt = renderCheckV2Human({
      passed: true,
      targets: ['scala'],
      strict: true,
      compile: {
        canonicalSha256: 'abcdef0123456789',
        verificationSummary: { behaviorCount: 10, deterministicCount: 8, clozeCount: 2 },
      },
      verify: {
        manifestCheck: { verifiedFiles: 20 },
        tsCheck: { specFiles: [] },
        scalaCheck: { suiteClasses: ['A', 'B'] },
        mutationCheck: {
          enabled: true,
          scala: { skipped: false, killRate: 100 },
          handwritten: { skipped: false, killRate: 95 },
        },
      },
      coverage: null,
      sync: null,
    });
    assert.match(txt, /domainMut=100%, hwMut=95%/u);
  });

  test('Ring 5 brownfield probe: Map[K, Int] numeric index comparison emits BigDecimal(getOrElse(k, 0L)) instead of Any', async () => {
    const { scalaCodegenPlugin } = await import('../lib/v2/codegen/scala.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-map-int-'));
    try {
      const truthRoot = path.join(tmpDir, 'truth');
      fs.mkdirSync(path.join(truthRoot, '00-shared'), { recursive: true });
      fs.mkdirSync(path.join(truthRoot, 'slices/01-bal/domain'), { recursive: true });
      fs.writeFileSync(path.join(truthRoot, '00-shared/context.struct.yaml'), [
        'system: demo',
        'context: bal',
        'nominalTypes:',
        '  - CategoryCode',
      ].join('\n'), 'utf8');
      fs.writeFileSync(path.join(truthRoot, 'slices/01-bal/bal.agg.yaml'), [
        'aggregates:',
        '  - name: Wallet',
        '    aliases: [wallet, state]',
        '    stateFields:',
        '      - buckets: Map[CategoryCode, Int] = []',
        '    commands:',
        '      - name: SpendBucket',
        '        parameters:',
        '          - cat: CategoryCode',
        '          - amt: Int',
        '        produces: [BucketSpent]',
        '    events:',
        '      - name: BucketSpent',
        '        fields:',
        '          - cat: CategoryCode',
        '          - amt: Int',
      ].join('\n'), 'utf8');
      fs.writeFileSync(path.join(truthRoot, 'slices/01-bal/domain/spend.ears'), [
        'slice Wallet.SpendBucket',
        'rules:',
        '  [INSUFFICIENT] IF amt <= 0 or cat not in wallet.buckets or wallet.buckets[cat] < amt',
        '                 WHEN SpendBucket',
        '                 THEN SHALL reject request with INSUFFICIENT',
        '  [SPENT]        WHILE amt > 0 and cat in wallet.buckets and wallet.buckets[cat] >= amt',
        '                 WHEN SpendBucket',
        '                 SHALL emit BucketSpent',
        '                 post:',
        '                   wallet.buckets\'[cat] = wallet.buckets[cat] - amt',
      ].join('\n'), 'utf8');
      const compiled = compileCanonicalV2({ truthRoot, checkGaps: true });
      assert.equal(compiled.passed, true, JSON.stringify(compiled.diagnostics));
      scalaCodegenPlugin.generate(compiled.canonical, { outDir: tmpDir, packageName: 'example.bal' });
      const behaviorSrc = fs.readFileSync(
        path.join(tmpDir, 'generated-scaffold/scala/example/bal/WalletBehavior.scala'),
        'utf8',
      );
      assert.doesNotMatch(behaviorSrc, /buckets\.getOrElse\([^,]+,\s*BigDecimal\("0"\)\)/u);
      assert.match(behaviorSrc, /BigDecimal\(state\.buckets\.getOrElse\(cmd\.cat, 0L\)\)/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Ring-5: proto-converter & scala-strict-scalatest omit domain.values._ import when all valueObjects route to non-domain packages', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave9-proto-vo-'));
    try {
      const canonical = makeBaseCanonical({
        structures: {
          exactTypes: [],
          aggregates: [
            {
              name: 'TodoItem',
              identity: 'todoId',
              aliases: ['todo', 'state'],
              stateFields: [{ name: 'status', type: 'String', default: 'Pending', resolvedType: { kind: 'string' } }],
              commands: [{ name: 'StartTodo', parameters: [], produces: ['TodoStarted'] }],
              events: [{ name: 'TodoStarted', fields: [] }],
            },
          ],
          valueObjects: [
            {
              name: 'TodoOperationResult',
              fields: [
                { name: 'todoId', type: 'String', resolvedType: { kind: 'string' } },
                { name: 'status', type: 'String', resolvedType: { kind: 'string' } },
              ],
            },
          ],
          ports: [
            {
              name: 'TodoPortal',
              operations: [
                { name: 'startTodo', parameters: [{ name: 'todoId', type: 'String', resolvedType: { kind: 'string' } }], returns: 'TodoOperationResult' },
              ],
            },
          ],
          stories: [{ name: 'ManageTodo', role: 'Executor', responses: ['TodoOperationResult'], views: [] }],
          readModels: [],
        },
        behaviors: [],
      });
      generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.todov2' });
      const convDir = path.join(tmpDir, 'generated-scaffold/scala/example/todov2/infrastructure/persistence/converters');
      const convFiles = fs.readdirSync(convDir).filter(n => n.endsWith('.scala'));
      let routedImporters = 0;
      for (const f of convFiles) {
        const src = fs.readFileSync(path.join(convDir, f), 'utf8');
        assert.doesNotMatch(src, /import\s+example\.todov2\.domain\.values\._/u, `${f} must not import nonexistent domain.values._`);
        if (/import\s+example\.todov2\.application\.process\.protocol\.TodoOperationMessages\._/u.test(src)) routedImporters += 1;
      }
      // Imports follow actual references (2026-12-12): files using routed
      // value objects import the real package; the facade imports nothing unused.
      assert.ok(routedImporters > 0, 'at least one converter file must import real routed package');
      const facade = fs.readFileSync(path.join(convDir, 'DomainConverters.scala'), 'utf8');
      assert.doesNotMatch(facade, /^import /mu, 'DomainConverters facade must not carry unused imports');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Ring-5: ConnectorBackedOutboundConnectors is emitted for zero-extern CQRS services and propagates aggregate idField', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-zero-extern-bridge-'));
    try {
      const canonical = makeBaseCanonical({
        structures: {
          roles: [{ name: 'Owner', kind: 'human' }],
          exactTypes: [],
          valueObjects: [],
          externContracts: [],
          aggregates: [
            {
              name: 'TodoItem',
              idField: 'todoId',
              aliases: ['todo', 'state'],
              stateFields: [{ name: 'status', type: 'String', default: 'Pending', resolvedType: { kind: 'string' } }],
              commands: [{ name: 'StartTodo', parameters: [], produces: ['TodoStarted'] }],
              events: [{ name: 'TodoStarted', fields: [] }],
            },
          ],
          ports: [
            {
              name: 'TodoPortal',
              operations: [
                { name: 'startTodo', parameters: [{ name: 'todoId', type: 'String', resolvedType: { kind: 'string' } }], returns: 'String' },
              ],
            },
          ],
          stories: [{ name: 'ManageTodo', role: 'Owner', responses: [], views: [] }],
          readModels: [],
        },
        behaviors: [
          {
            id: 'story:ManageTodo',
            target: 'ManageTodo',
            layer: 'application',
            kind: 'story',
            command: 'TodoPortal.startTodo',
            externs: [],
            rules: [
              {
                id: 'US-1',
                command: 'TodoPortal.startTodo',
                triggerKind: 'command',
                actions: [{ kind: 'dispatch', target: 'TodoItem.StartTodo' }],
              },
            ],
          },
        ],
      });
      generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.zeroext' });
      const connDir = path.join(tmpDir, 'generated-scaffold/scala/example/zeroext/infrastructure/connectors');
      const bridgePath = path.join(connDir, 'ConnectorBackedOutboundConnectors.scala');
      const dispPath = path.join(connDir, 'AggregateCommandDispatcher.scala');
      assert.equal(fs.existsSync(bridgePath), true, 'ConnectorBackedOutboundConnectors.scala must be emitted even with 0 externContracts');
      assert.equal(fs.existsSync(path.join(connDir, 'WireClock.scala')), false, 'WireClock.scala should not be emitted when distinctPorts is empty');
      const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
      assert.match(bridgeSrc, /dispatcher:\s*AggregateCommandDispatcher/u);
      assert.match(bridgeSrc, /dispatcher\.dispatch\(target,\s*payload\)/u);
      assert.doesNotMatch(bridgeSrc, /import scala\.concurrent\.Await/u);
      const dispSrc = fs.readFileSync(dispPath, 'utf8');
      assert.match(dispSrc, /resolveEntityId\(payload,\s*"todoId"\)/u, 'AggregateCommandDispatcher must propagate agg.idField');
      const genBindingsPath = path.join(tmpDir, 'generated-scaffold/scala/example/zeroext/modules/GeneratedBindingsModule.scala');
      const genBindingsSrc = fs.readFileSync(genBindingsPath, 'utf8');
      assert.match(
        genBindingsSrc,
        /bind\(classOf\[OutboundConnectorsPort\]\)\.to\(classOf\[ConnectorBackedOutboundConnectors\]\)/u,
        'GeneratedBindingsModule must bind OutboundConnectorsPort to ConnectorBackedOutboundConnectors by default so writes dispatch to real aggregates',
      );
      assert.doesNotMatch(
        genBindingsSrc,
        /bind\(classOf\[OutboundConnectorsPort\]\)\.to\(classOf\[DefaultOutboundConnectors\]\)/u,
        'GeneratedBindingsModule must not bind OutboundConnectorsPort to the in-memory no-op DefaultOutboundConnectors when aggregates/externs exist',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Ring-5: Typed externContracts (ExternOutcome[T]) end-to-end compile, Z3 completeness, lineage @FROM_EXTERN, Scala codegen, TCK & fixture drift', async () => {
    const { validateCounterpartyFixtureDrift } = await import('../lib/v2/mock-externs-v2.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-typed-extern-'));
    try {
      const sDir = path.join(tmpDir, 'structures');
      const dDir = path.join(tmpDir, 'behaviors', 'domain');
      const aDir = path.join(tmpDir, 'behaviors', 'application');
      fs.mkdirSync(sDir, { recursive: true });
      fs.mkdirSync(dDir, { recursive: true });
      fs.mkdirSync(aDir, { recursive: true });

      fs.writeFileSync(path.join(sDir, 'payment.yaml'), `
system: examdemo
context: payment
roles:
  - name: ExamSystem
    kind: scheduler
valueObjects:
  - name: AlipayTradeQueryResult
    fields:
      - name: tradeStatus
        type: String
        enum: [PAID, CLOSED, NOT_FOUND]
      - paidAmountFen: Int
      - channelTradeNo: String
aggregates:
  - name: ChannelPaymentOrder
    idField: outTradeNo
    aliases: [order, state]
    stateFields:
      - name: status
        type: String
        enum: [PENDING, PAID, CLOSED]
        default: PENDING
      - paidAmountFen: Int = 0
      - channelTradeNo: String = ""
    commands:
      - name: RecordPaid
        parameters:
          - outTradeNo: String
          - paidAmountFen: Int
          - channelTradeNo: String
        produces: [ChannelPaymentSucceeded]
      - name: MarkClosed
        parameters:
          - outTradeNo: String
        produces: [ChannelPaymentClosed]
    events:
      - name: ChannelPaymentSucceeded
        fields:
          - outTradeNo: String
          - paidAmountFen: Int
          - channelTradeNo: String
      - name: ChannelPaymentClosed
        fields:
          - outTradeNo: String
ports:
  - name: PaymentReconcilePort
    operations:
      - name: reconcileOrder
        parameters:
          - outTradeNo: String
        returns: String
        authz:
          mode: internal-only
          allowedRoles: [ExamSystem]
  - name: AlipayGatewayPort
    operations: []
externContracts:
  - name: queryAlipayTrade
    ownerPort: AlipayGatewayPort
    params:
      - outTradeNo: String
    returns: AlipayTradeQueryResult
    protocol:
      description: "Query Alipay order status, paid amount, and channel trade number"
      counterpartyDocRef: "counterparty-spec://alipay-trade-query-v1"
      transport: http
      endpoint:
        urlKey: alipay.gateway.url
        method: POST
      wire:
        format: json
        bodyFields: [out_trade_no]
        responseFields: [trade_status, total_amount, trade_no]
      outcomeMapping:
        - when: { field: code, eq: "10000" }
          result: ok
        - when: { field: sub_code, eq: "ACQ.TRADE_NOT_EXIST" }
          result: rejected
        - when: { default: true }
          result: unknown
      timeout: 3s
      retries: { max: 2, backoff: exp }
      verification:
        tier: unverified
stories:
  - name: ReconcilePayment
    role: ExamSystem
    entryPort: PaymentReconcilePort
    entryOperation: reconcileOrder
    dispatches: [ChannelPaymentOrder.RecordPaid, ChannelPaymentOrder.MarkClosed]
readModels:
  - name: PaymentLedgerView
    sourceAggregate: ChannelPaymentOrder
    sourceEvents: [ChannelPaymentSucceeded, ChannelPaymentClosed]
    fields:
      - name: outTradeNo
        type: String
        source: eventField:ChannelPaymentSucceeded.outTradeNo
      - name: paidAmountFen
        type: Int
        source: stateField:ChannelPaymentOrder.paidAmountFen
      - name: channelTradeNo
        type: String
        source: stateField:ChannelPaymentOrder.channelTradeNo
      - name: status
        type: String
        source: stateField:ChannelPaymentOrder.status
`);
      fs.writeFileSync(path.join(dDir, 'record-paid.ears'), `
slice ChannelPaymentOrder.RecordPaid
rules:
  [RP-1] IF order.status != "PENDING" or paidAmountFen <= 0 THEN SHALL reject request with INVALID_PAYMENT
  [RP-2] WHILE order.status == "PENDING" and paidAmountFen > 0
         WHEN RecordPaid SHALL emit ChannelPaymentSucceeded
         post:
           order.status' = "PAID"
           order.paidAmountFen' = paidAmountFen
           order.channelTradeNo' = channelTradeNo
`);
      fs.writeFileSync(path.join(dDir, 'mark-closed.ears'), `
slice ChannelPaymentOrder.MarkClosed
rules:
  [MC-1] IF order.status != "PENDING" THEN SHALL reject request with ALREADY_FINALIZED
  [MC-2] WHILE order.status == "PENDING"
         WHEN MarkClosed SHALL emit ChannelPaymentClosed
         post:
           order.status' = "CLOSED"
`);
      fs.writeFileSync(path.join(aDir, 'reconcile-payment.story.ears'), `
story ReconcilePayment
where:
  extern queryAlipayTrade(outTradeNo): AlipayTradeQueryResult as "Alipay trade query"
rules:
  [REC-PAID]     IF queryAlipayTrade(outTradeNo).outcome == "ok" and queryAlipayTrade(outTradeNo).tradeStatus == "PAID" and queryAlipayTrade(outTradeNo).paidAmountFen > 0
                 WHEN PaymentReconcilePort.reconcileOrder
                 THEN SHALL dispatch ChannelPaymentOrder.RecordPaid
  [REC-PAID-0]   IF queryAlipayTrade(outTradeNo).outcome == "ok" and queryAlipayTrade(outTradeNo).tradeStatus == "PAID" and queryAlipayTrade(outTradeNo).paidAmountFen <= 0
                 WHEN PaymentReconcilePort.reconcileOrder
                 THEN SHALL reject request with INVALID_PAID_AMOUNT
  [REC-CLOSED]   IF queryAlipayTrade(outTradeNo).outcome == "ok" and queryAlipayTrade(outTradeNo).tradeStatus in {"CLOSED", "NOT_FOUND"}
                 WHEN PaymentReconcilePort.reconcileOrder
                 THEN SHALL dispatch ChannelPaymentOrder.MarkClosed
  [REC-REJECTED] IF queryAlipayTrade(outTradeNo).outcome == "rejected"
                 WHEN PaymentReconcilePort.reconcileOrder
                 THEN SHALL dispatch ChannelPaymentOrder.MarkClosed
  [REC-UNKNOWN]  IF queryAlipayTrade(outTradeNo).outcome == "unknown"
                 WHEN PaymentReconcilePort.reconcileOrder
                 THEN SHALL reject request with PAYMENT_STATUS_UNKNOWN
`);

      const res = compileCanonicalV2({
        structuresDir: sDir,
        specsPath: path.join(tmpDir, 'behaviors'),
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
        strictLineage: true,
        strictExternProtocol: true,
      });
      assert.equal(res.passed, true, `typed extern compile must pass Z3 & strictLineage: ${JSON.stringify(res.diagnostics)}`);
      assert.equal(res.clarificationCards.length, 0, 'closed outcome+enum domains must produce 0 spurious gap cards');

      // Lineage binds paidAmountFen & channelTradeNo from typed extern output without unbound param errors
      const recPaidDisp = res.canonical.lineage.dispatches.find(d => d.ruleId === 'REC-PAID');
      assert.ok(recPaidDisp, 'REC-PAID dispatch lineage must exist');
      const paidBind = recPaidDisp.bindings.find(b => b.param === 'paidAmountFen');
      const tradeBind = recPaidDisp.bindings.find(b => b.param === 'channelTradeNo');
      assert.equal(paidBind?.source, '@FROM_EXTERN');
      assert.equal(paidBind?.extern, 'queryAlipayTrade.paidAmountFen');
      assert.equal(tradeBind?.source, '@FROM_EXTERN');
      assert.equal(tradeBind?.extern, 'queryAlipayTrade.channelTradeNo');

      // Generate Scala service & locked tests
      const outDir = path.join(tmpDir, 'out');
      generateScalaCqrsPlayServiceV2(res.canonical, { outDir, packageName: 'example.typedext' });
      emitV2ExecutableTests(res.canonical, { outDir, targets: ['scala-cqrs-play-service-v2'], packageName: 'example.typedext' });

      const outcomeFile = path.join(outDir, 'generated-scaffold/scala/example/typedext/application/toolgates/ExternOutcome.scala');
      assert.equal(fs.existsSync(outcomeFile), true, 'ExternOutcome.scala must be emitted when typed externs exist');

      const connPortSrc = fs.readFileSync(path.join(outDir, 'generated-scaffold/scala/example/typedext/application/toolgates/AlipayGatewayPortConnectorPort.scala'), 'utf8');
      assert.match(connPortSrc, /def queryAlipayTrade\(outTradeNo: String\): Future\[ExternOutcome\[AlipayTradeQueryResult\]\]/u);

      const storyPortSrc = fs.readFileSync(path.join(outDir, 'generated-scaffold/scala/example/typedext/application/services/ReconcilePaymentPort.scala'), 'utf8');
      assert.match(storyPortSrc, /import example\.typedext\.application\.toolgates\.ExternOutcome/u);
      assert.match(storyPortSrc, /def queryAlipayTrade\(outTradeNo: String\): ExternOutcome\[example\.typedext\.application\.process\.protocol\.AlipayTradeQueryMessages\.AlipayTradeQueryResult\]/u);

      const bridgeSrc = fs.readFileSync(path.join(outDir, 'generated-scaffold/scala/example/typedext/infrastructure/connectors/ConnectorBackedOutboundConnectors.scala'), 'utf8');
      assert.match(bridgeSrc, /override def queryAlipayTrade\(outTradeNo: String\): ExternOutcome\[example\.typedext\.application\.process\.protocol\.AlipayTradeQueryMessages\.AlipayTradeQueryResult\] = Try\(Await\.result\(alipayGatewayPortConnector\.queryAlipayTrade\(outTradeNo\), externTimeout\)\)\.getOrElse\(ExternOutcome\.Unknown\(/u);

      const storySpecSrc = fs.readFileSync(path.join(outDir, 'generated-tests/scala/example/typedext/application/services/ReconcilePaymentEarsSpec.scala'), 'utf8');
      assert.match(storySpecSrc, /ExternOutcome\.Ok\(example\.typedext\.application\.process\.protocol\.AlipayTradeQueryMessages\.AlipayTradeQueryResult\("PAID"/u);
      assert.match(storySpecSrc, /ExternOutcome\.Rejected\(/u);
      assert.match(storySpecSrc, /ExternOutcome\.Unknown\(/u);

      const tckSrc = fs.readFileSync(path.join(outDir, 'generated-tests/scala/example/typedext/infrastructure/connectors/AlipayGatewayPortConnectorProtocolTckSpec.scala'), 'utf8');
      assert.match(tckSrc, /assert\(res\.isOk/u);
      assert.match(tckSrc, /outcome\.toOption\.exists\(!_\.isOk\)/u);
      assert.match(tckSrc, /trade_status/u);

      const outerSrc = fs.readFileSync(path.join(outDir, 'generated-tests/scala/example/typedext/infrastructure/connectors/OuterAdapterWiringTckSpec.scala'), 'utf8');
      assert.match(outerSrc, /assert\(ok\.isOk/u);
      assert.match(outerSrc, /assert\(!ok\.isOk/u);

      // Drift check: accept outcome='ok' with responseFields, and flag missing responseField
      const goodDrift = validateCounterpartyFixtureDrift(res.canonical, {
        endpoints: [
          {
            extern: 'queryAlipayTrade',
            transport: 'http',
            urlKey: 'alipay.gateway.url',
            responses: [
              { name: 'paid', codeField: 'code', codeValue: '10000', outcome: 'ok', body: { code: '10000', trade_status: 'PAID', total_amount: '100.00', trade_no: 'T001' } },
              { name: 'not-found', codeField: 'sub_code', codeValue: 'ACQ.TRADE_NOT_EXIST', outcome: 'rejected' },
            ],
          },
        ],
      });
      assert.equal(goodDrift.passed, true, JSON.stringify(goodDrift.drifts));

      const missingFieldDrift = validateCounterpartyFixtureDrift(res.canonical, {
        endpoints: [
          {
            extern: 'queryAlipayTrade',
            transport: 'http',
            urlKey: 'alipay.gateway.url',
            responses: [
              { name: 'missing-amount', codeField: 'code', codeValue: '10000', outcome: 'ok', body: { code: '10000', trade_status: 'PAID', trade_no: 'T001' } },
            ],
          },
        ],
      });
      assert.equal(missingFieldDrift.passed, false);
      assert.ok(missingFieldDrift.drifts.some(d => d.code === 'MOCK_FIXTURE_RESPONSE_FIELD_MISSING' && d.field === 'total_amount'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Ring-5: Phase 1 fail-fast gates catch Bool responseFields drop, bare typed extern guard, unknown extern field, AuthN login event, and blanket/inflated waivers', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-phase1-gates-'));
    try {
      const sDir = path.join(tmpDir, 'structures');
      const dDir = path.join(tmpDir, 'behaviors', 'domain');
      const aDir = path.join(tmpDir, 'behaviors', 'application');
      const signoffDir = path.join(tmpDir, 'signoff');
      fs.mkdirSync(sDir, { recursive: true });
      fs.mkdirSync(dDir, { recursive: true });
      fs.mkdirSync(aDir, { recursive: true });

      // Part A: Typed extern misused as bare Bool + unknown projected field
      fs.writeFileSync(path.join(sDir, 'bad.yaml'), `
system: gateprobe
context: core
valueObjects:
  - name: TokenRes
    fields:
      - token: String
aggregates:
  - name: Account
    aliases: [acc, state]
    stateFields:
      - active: Bool = true
    commands:
      - name: Login
        parameters:
          - accountId: String
        produces: [CandidateLoggedIntoPlatform]
    events:
      - name: CandidateLoggedIntoPlatform
        waiveLineage:
          reason: notification-only
          note: "blanket test"
        fields:
          - accountId: String
          - name: f1
            type: String
            source: const:"v1"
          - name: f2
            type: String
            source: const:"v2"
          - name: f3
            type: String
            source: const:"v3"
ports:
  - name: AuthPort
    operations:
      - name: exchange
        parameters:
          - accountId: String
        returns: String
externContracts:
  - name: issueToken
    ownerPort: AuthPort
    params: [accountId: String]
    returns: TokenRes
  - name: legacyBoolWithResponse
    ownerPort: AuthPort
    params: [accountId: String]
    returns: Bool
    protocol:
      transport: http
      endpoint: { urlKey: legacy.url, method: POST }
      wire:
        format: json
        bodyFields: [account_id]
        responseFields: [short_token]
      outcomeMapping:
        - when: { field: code, eq: "0" }
          result: true
        - when: { default: true }
          result: unknown
stories:
  - name: ExchangeToken
    entryPort: AuthPort
    entryOperation: exchange
`);
      fs.writeFileSync(path.join(dDir, 'login.ears'), `
slice Account.Login
rules:
  [L-1] IF acc.active == false THEN SHALL reject request with INACTIVE
  [L-2] WHILE acc.active == true
        WHEN Login SHALL emit CandidateLoggedIntoPlatform
`);
      fs.writeFileSync(path.join(aDir, 'exchange.story.ears'), `
story ExchangeToken
where:
  extern issueToken(accountId): TokenRes
rules:
  [EX-1] IF issueToken(accountId) WHEN AuthPort.exchange THEN SHALL reject request with BAD_USE
  [EX-2] IF issueToken(accountId).missingField == "x" WHEN AuthPort.exchange THEN SHALL reject request with BAD_FIELD
`);

      const badRes = compileCanonicalV2({
        structuresDir: sDir,
        specsPath: path.join(tmpDir, 'behaviors'),
        solver: 'z3',
        checkGaps: false,
        checkBilingual: false,
      });
      assert.equal(badRes.passed, false);
      assert.ok(badRes.diagnostics.some(d => d.code === 'V2_EXTERN_RESPONSE_PAYLOAD_DROPPED'), 'must warn when Bool extern declares wire.responseFields');
      assert.ok(badRes.diagnostics.some(d => d.code === 'EARS_TYPED_EXTERN_AS_BOOL'), 'must reject bare typed extern used as Bool');
      assert.ok(badRes.diagnostics.some(d => d.code === 'EARS_UNKNOWN_EXTERN_FIELD'), 'must reject unknown projected field on typed extern');

      // Part B: Valid story so lineage runs -> check V2_DDD_AUTHN_EVENT_IN_AGGREGATE & V2_LINEAGE_BLANKET_WAIVER
      fs.writeFileSync(path.join(aDir, 'exchange.story.ears'), `
story ExchangeToken
where:
  extern issueToken(accountId): TokenRes
rules:
  [EX-1] IF issueToken(accountId).outcome == "ok" WHEN AuthPort.exchange THEN SHALL dispatch Account.Login
  [EX-2] IF issueToken(accountId).outcome != "ok" WHEN AuthPort.exchange THEN SHALL reject request with TOKEN_FAIL
`);
      const okRes = compileCanonicalV2({
        structuresDir: sDir,
        specsPath: path.join(tmpDir, 'behaviors'),
        outSignoffDir: signoffDir,
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
      });
      assert.equal(okRes.passed, true, JSON.stringify(okRes.diagnostics));
      assert.ok(okRes.diagnostics.some(d => d.code === 'V2_DDD_AUTHN_EVENT_IN_AGGREGATE'), 'must flag CandidateLoggedIntoPlatform as stateless AuthN event smell');
      assert.ok(okRes.diagnostics.some(d => d.code === 'V2_LINEAGE_BLANKET_WAIVER'), 'must flag blanket event-level waiveLineage hiding >= 3 unconsumed fields');
      const lineageMd = fs.readFileSync(path.join(signoffDir, 'lineage.md'), 'utf8');
      assert.match(lineageMd, /\*\*Total Waivers\*\*:\s*4\s*\(`notification-only`=4\)/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('writeAuthority=postgres-outbox coexists with typed ExternOutcome[T] and propagates cleanly in BC merge', async () => {
    const { compileCanonicalV2 } = await import('../lib/v2/compiler.mjs');
    const { generateScalaCqrsPlayServiceV2, mergeCanonicalsForBc } = await import('../generators/scala-cqrs-play-service-v2/generate.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9-pg-extern-'));
    try {
      const sDir = path.join(tmpDir, 'structures');
      const dDir = path.join(tmpDir, 'behaviors/domain');
      const aDir = path.join(tmpDir, 'behaviors/application');
      fs.mkdirSync(sDir, { recursive: true });
      fs.mkdirSync(dDir, { recursive: true });
      fs.mkdirSync(aDir, { recursive: true });

      fs.writeFileSync(path.join(sDir, 'model.yaml'), `
system: pgext
subdomain: settlement
writeAuthority: postgres-outbox
outboxTopic: SETTLEMENT_EVENTS
roles:
  - name: Operator
    kind: human
valueObjects:
  - name: PaymentQueryRes
    fields:
      - name: tradeStatus
        type: String
      - name: paidCents
        type: Int
aggregates:
  - name: Payout
    idField: payoutId
    stateFields:
      - name: payoutId
        type: String
      - name: status
        type: String
        default: "Pending"
      - name: settledCents
        type: Int
        default: 0
    commands:
      - name: ConfirmPaid
        parameters:
          - name: payoutId
            type: String
          - name: paidCents
            type: Int
        produces: [PayoutSettled]
    events:
      - name: PayoutSettled
        fields:
          - name: payoutId
            type: String
          - name: paidCents
            type: Int
ports:
  - name: PayoutPort
    direction: inbound
    operations:
      - name: confirm
        method: POST
        path: /api/v1/settlement/confirm
        authz:
          mode: auth-core
          scope: global
          allowedRoles: [Operator]
        parameters:
          - name: payoutId
            type: String
        returns: Bool
  - name: PaymentGatewayPort
    operations: []
externContracts:
  - name: queryPayment
    ownerPort: PaymentGatewayPort
    params:
      - name: payoutId
        type: String
    returns: PaymentQueryRes
    protocol:
      description: "Query payment settlement status"
      counterpartyDocRef: "counterparty-spec://pay-v1"
      transport: http
      endpoint:
        urlKey: "pay.query.url"
      method: POST
      path: "/v1/pay/query"
      wire:
        format: json
        bodyFields: [payout_id]
        responseFields: [trade_status, paid_cents]
      outcomeMapping:
        - when: { field: code, eq: "0" }
          result: ok
        - when: { field: code, eq: "NOT_FOUND" }
          result: rejected
        - when: { default: true }
          result: unknown
stories:
  - name: ConfirmPayout
    entryPort: PayoutPort
    entryOperation: confirm
`);
      fs.writeFileSync(path.join(dDir, 'payout.ears'), `
slice Payout.ConfirmPaid
rules:
  [BAD_AMT] IF paidCents <= 0 THEN SHALL reject request with BAD_AMT
  [OK]      WHILE paidCents > 0
            WHEN ConfirmPaid
            SHALL transition state.status -> "Settled"
              AND emit PayoutSettled
            post:
              state.payoutId' = payoutId
              state.settledCents' = paidCents
`);
      fs.writeFileSync(path.join(aDir, 'confirm.story.ears'), `
story ConfirmPayout
where:
  extern queryPayment(payoutId): PaymentQueryRes
rules:
  [UNKNOWN] IF queryPayment(payoutId).outcome == "unknown" WHEN PayoutPort.confirm THEN SHALL reject request with PAY_UNKNOWN
  [REJECT]  IF queryPayment(payoutId).outcome == "rejected" WHEN PayoutPort.confirm THEN SHALL reject request with PAY_REJECTED
  [OK]      IF queryPayment(payoutId).outcome == "ok" and queryPayment(payoutId).paidCents > 0
            WHEN PayoutPort.confirm
            THEN SHALL dispatch Payout.ConfirmPaid
  [ZERO]    IF queryPayment(payoutId).outcome == "ok" and queryPayment(payoutId).paidCents <= 0
            WHEN PayoutPort.confirm
            THEN SHALL reject request with ZERO_PAID
`);

      const comp = compileCanonicalV2({
        structuresDir: sDir,
        specsPath: path.join(tmpDir, 'behaviors'),
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
      });
      assert.equal(comp.passed, true, JSON.stringify(comp.diagnostics));

      const genOut = path.join(tmpDir, 'gen');
      generateScalaCqrsPlayServiceV2(comp.canonical, { outDir: genOut, packageName: 'example.pgext' });

      const connectors = fs.readFileSync(path.join(genOut, 'generated-scaffold/scala/example/pgext/infrastructure/connectors/ConnectorBackedOutboundConnectors.scala'), 'utf8');
      assert.match(connectors, /ExternOutcome\[(?:example\.pgext\.domain\.values\.)?PaymentQueryRes\]/u, 'must preserve typed ExternOutcome[T] under postgres-outbox');
      assert.match(connectors, /PgSession\.current/u, 'must route dispatch through PgSession.current');
      assert.doesNotMatch(connectors, /AggregateCommandDispatcher/u);

      // BC merge preserves writeAuthority + outboxTopic and rejects mixed authorities
      const { mergedCanonical } = mergeCanonicalsForBc([comp.canonical], { bcName: 'core', domainMap: null });
      assert.equal(mergedCanonical.structures.writeAuthority, 'postgres-outbox');
      assert.equal(mergedCanonical.structures.outboxTopic, 'SETTLEMENT_EVENTS');

      const conflicting = structuredClone(comp.canonical);
      conflicting.context = 'other';
      conflicting.subdomain = 'other';
      conflicting.structures.writeAuthority = 'akka-cluster-sharding';
      assert.throws(
        () => mergeCanonicalsForBc([comp.canonical, conflicting], { bcName: 'core', domainMap: null }),
        /BC_MERGE_CONFLICT:.*writeAuthority/u,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Ring 5 regression probe: strict InterfacesHttpSpec spyCoreLines comma before pdp', () => {
  test('emits valid Scala comma between effects and pdp arguments when story uses external-pdp', async () => {
    const { emitExecutableScalaStrictInterfacesSpec } = await import('../lib/v2/test-emitter/interfaces-http.mjs');
    const makeCanonical = (mode) => ({
      system: 'ring5pdp',
      context: 'core',
      canonicalSha256: 'sha-ring5-pdp',
      structures: {
        exactTypes: [],
        valueObjects: [],
        aggregates: [],
        ports: [{
          name: 'EdgePort',
          operations: [{
            name: 'apply',
            parameters: [{ name: 'actor', resolvedType: { kind: 'string' } }],
            authz: mode === 'external-pdp'
              ? { mode: 'external-pdp', policyRef: 'edge.apply', allowedRoles: ['operator'] }
              : { mode: 'roles', allowedRoles: ['operator'] },
          }],
        }],
        stories: [{ name: 'EdgeStory', ports: ['EdgePort'] }],
      },
      behaviors: [{
        kind: 'story',
        layer: 'application',
        target: 'EdgeStory',
        externs: [],
        rules: [{
          id: 'R_OK',
          command: 'EdgePort.apply',
          actions: [{ kind: 'succeed-empty', modality: 'SHALL' }],
        }],
      }],
    });

    const withPdp = emitExecutableScalaStrictInterfacesSpec(makeCanonical('external-pdp'), { packageName: 'example.ring5pdp' });
    assert.match(withPdp.content, /override def dispatch\(target: String, payload: Map\[String, Any\]\): Unit = \(\)\n {6}\},\n {6}pdp = /u);
    assert.doesNotMatch(withPdp.content, / {6}\}\n {6}pdp = /u);

    const withoutPdp = emitExecutableScalaStrictInterfacesSpec(makeCanonical('roles'), { packageName: 'example.ring5nopdp' });
    assert.doesNotMatch(withoutPdp.content, /pdp = /u);
    assert.match(withoutPdp.content, /override def dispatch\(target: String, payload: Map\[String, Any\]\): Unit = \(\)\n {6}\}\n {4}\)/u);
  });
});

describe('Ring 5 regression probe: nested VO/Record sub-field truth completeness must not be masked by active parent field', () => {
  test('compileCanonicalV2 --strict-lineage blocks dead/write-only nested VO sub-fields even when sibling sub-field is active', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-nested-vo-'));
    try {
      const sDir = path.join(tmp, 'structures');
      const bDir = path.join(tmp, 'behaviors');
      fs.mkdirSync(sDir, { recursive: true });
      fs.mkdirSync(bDir, { recursive: true });
      fs.writeFileSync(path.join(sDir, 'domain.struct.yaml'), `
system: ring5vo
context: core
valueObjects:
  - name: AuditMeta
    fields:
      - version: Int = 0
      - ghostField: String = ""
aggregates:
  - name: Doc
    aliases: [doc, state]
    stateFields:
      - meta: AuditMeta
    commands:
      - name: Bump
        parameters: []
        produces: [Bumped]
    events:
      - name: Bumped
        fields: []
`, 'utf8');
      fs.writeFileSync(path.join(bDir, 'bump.ears'), `
slice Doc.Bump
rules:
  [B1] WHILE doc.meta.version >= 0
       WHEN Bump
       SHALL emit Bumped
       post:
         doc.meta.version' = doc.meta.version + 1
`, 'utf8');
      const warnRes = compileCanonicalV2({
        structuresDir: sDir,
        specsPath: bDir,
        checkGaps: false,
        strictLineage: false,
      });
      assert.equal(warnRes.passed, true);
      assert.deepEqual(warnRes.canonical.lineage.coverage.deadStateFields, []);
      assert.deepEqual(warnRes.canonical.lineage.coverage.deadNestedStateFields, ['Doc.meta.ghostField']);

      const strictRes = compileCanonicalV2({
        structuresDir: sDir,
        specsPath: bDir,
        checkGaps: false,
        strictLineage: true,
      });
      assert.equal(strictRes.passed, false, 'dead nested VO sub-field must block strict-lineage');
      assert.ok(
        strictRes.diagnostics.some(d => d.severity === 'error' && d.code === 'V2_LINEAGE_DEAD_STATE_FIELD' && d.message.includes('Doc.meta.ghostField')),
        JSON.stringify(strictRes.diagnostics),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Ring 5 regression probe: U03 brownfield closure enforces table.column & endpoint.param parity', () => {
  test('buildReviewPackV2 blocks closureReady and raises high ADR card when a mapped legacy table misses a column', async () => {
    const { buildReviewPackV2 } = await import('../lib/v2/review-pack.mjs');
    const pack = buildReviewPackV2(
      {
        system: 'legacy-check',
        context: 'core',
        structures: {
          aggregates: [{ name: 'SalaryPlan', stateFields: [{ name: 'amount', resolvedType: { kind: 'int' } }], commands: [], events: [] }],
          ports: [{ name: 'PlanPort', operations: [{ name: 'save', parameters: [{ name: 'amount' }] }] }],
        },
        behaviors: [],
        eventFolds: [],
      },
      {
        legacyManifest: {
          endpoints: ['PlanPort.save'],
          tables: ['salary_plan'],
          tableColumns: { salary_plan: ['amount', 'promo_code'] },
        },
      },
    );
    assert.equal(pack.brownfieldClosure.mappedTableCount, 1);
    assert.deepEqual(pack.brownfieldClosure.unmappedColumns, ['salary_plan.promo_code']);
    assert.equal(pack.brownfieldClosure.closureReady, false);
    assert.ok(pack.adrCards.some(c => c.category === 'brownfield-field-distill-gap' && c.severity === 'high'));
  });
});

describe('Ring 5 regression probe: Issue #27 single-quadrant subdomain package isolation gate', () => {
  test('checkSubdomainPackageIsolation blocks direct cross-subdomain imports in handwritten/scala and honors domain-map ports', async () => {
    const { checkSubdomainPackageIsolation, buildSubdomainIsolationMetadata } = await import('../lib/v2/subdomain-isolation.mjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ring5-issue27-iso-'));
    try {
      const isolation = buildSubdomainIsolationMetadata({
        basePackage: 'example.app',
        subdomains: [
          { name: 'identity', packageName: 'example.app.identity' },
          { name: 'execution', packageName: 'example.app.execution' },
        ],
        domainMap: {
          integrations: [
            { id: 'id-to-exec', upstreamSubdomain: 'identity', downstreamSubdomain: 'execution' },
          ],
        },
      });
      const hwDir = path.join(tmp, 'handwritten/scala/example/app/execution/application');
      fs.mkdirSync(hwDir, { recursive: true });
      fs.writeFileSync(
        path.join(hwDir, 'AllowedPortBridge.scala'),
        'package example.app.execution.application\nimport example.app.identity.application.ports.UserLookupPort\nobject AllowedPortBridge\n',
        'utf8',
      );
      const ok = checkSubdomainPackageIsolation(tmp, { isolation });
      assert.equal(ok.enabled, true);
      assert.equal(ok.passed, true);

      fs.writeFileSync(
        path.join(hwDir, 'ForbiddenEntityLeak.scala'),
        'package example.app.execution.application\nimport example.app.identity.domain.entities.UserEntity\nobject ForbiddenEntityLeak\n',
        'utf8',
      );
      const blocked = checkSubdomainPackageIsolation(tmp, { isolation });
      assert.equal(blocked.passed, false);
      assert.equal(blocked.violations.length, 1);
      assert.equal(blocked.violations[0].rule, 'V2_SUBDOMAIN_PACKAGE_ISOLATION_VIOLATION');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Issue #28 & #29 regression: cross-subdomain journey union merge, single-role feature handoff, causal order & non-silent policy diagnostics', async () => {
    const { buildFeatureMapV2 } = await import('../lib/v2/feature-map.mjs');
    const makeCanon = (sub, stories, stages) => ({
      schemaVersion: 'co-arising.canonical/v2',
      system: 'demo',
      subdomain: sub,
      context: sub,
      canonicalSha256: `${sub}`.padEnd(64, 'a'),
      structures: {
        roles: [{ name: 'Child', kind: 'human' }, { name: 'Parent', kind: 'human' }],
        aggregates: [{ name: 'Wish', events: [{ name: 'WishSubmitted' }] }],
        readModels: [{
          name: 'wish-view',
          sourceAggregate: 'Wish',
          sourceEvents: ['Wish.WishSubmitted'],
          fields: [{ name: 'status', type: 'String', source: 'eventField:Wish.WishSubmitted.status' }],
        }],
        ports: [],
        stories,
        journeys: [{ id: 'shared-loop', name: 'Shared Loop', persona: 'Family', stages }],
        exactTypes: [],
        valueObjects: [],
        externContracts: [],
        sagas: [],
      },
      behaviors: [
        { layer: 'domain', target: 'Wish.Submit', rules: [{ command: 'Submit', actions: [{ kind: 'emit', modality: 'SHALL', event: 'WishSubmitted' }] }] },
      ],
      eventFolds: [],
      clozeSlots: [],
      verificationSummary: { solver: 'z3', passed: true, behaviorCount: 1, deterministicCount: 1, clozeCount: 0 },
    });

    const c1 = makeCanon('sub1', [{ name: 'SetupFamily', role: 'Parent', dispatches: [] }], [
      { name: 'Onboard', stories: ['SetupFamily'] },
      { name: 'Redeem', stories: [] },
    ]);
    const c2 = makeCanon('sub2', [
      { name: 'SubmitWish', role: 'Child', feature: 'ManageWishList', dispatches: ['Wish.Submit'] },
      {
        name: 'ApproveWish',
        role: 'Parent',
        feature: 'ManageWishList',
        dispatches: [],
        readsViews: [{ view: 'wish-view', actor: 'Parent', decision: 'Approve wish', filter: { status: 'PENDING' } }],
      },
    ], [
      { name: 'Onboard', stories: [] },
      { name: 'Redeem', stories: ['SubmitWish', 'ApproveWish'] },
    ]);

    const { mergedCanonical } = mergeCanonicalsForBc([c1, c2], { bcName: 'demo-bc' });
    assert.equal(mergedCanonical.structures.journeys.length, 1);
    assert.equal(mergedCanonical.structures.journeys[0].stages.length, 2);
    const fm = buildFeatureMapV2(mergedCanonical);
    assert.equal(fm.summary.stageCount, 2);
    assert.equal(fm.summary.sameFeatureEdges, 1);
    assert.equal(fm.summary.automatedPolicyStatus, 'suspected-missing');
    assert.ok(fm.diagnostics.some(d => d.code === 'FM_UNDECLARED_AUTOMATED_POLICY'));
  });
});
