// Saga-segment mutation E-batch killers (part 1: pure small modules).
// Exact-output / exact-error / negative-matrix assertions only; no substring
// presence checks. Equivalent mutants found while writing are registered in
// the header of part 2.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  filterStandaloneScalaFiles, hasSbtFrameworkImport, isConverterPath,
} from '../lib/v2/scala-framework-filter.mjs';
import {
  hasHttpApiDeclaration, hasOutboundConnectorDeclaration,
} from '../lib/v2/codegen/http-api-declaration.mjs';
import {
  LEGACY_STATE_API_AUTHZ, deriveStateApiRoutes, deriveStoryHttpRoutes,
  hasExternalPdpRoute, inferHttpMethod, toCamel, toPascal, toSlug,
} from '../lib/v2/codegen/onion-routes.mjs';
import {
  DEFAULT_SAGA_TIMEOUT_SECONDS, DEFAULT_SQL_DIALECT, SQL_DIALECTS,
  isValidSagaTimeoutSeconds, loadAndValidateRuntimeBindings,
  resolveSagaTimeoutSeconds,
} from '../lib/v2/runtime-binding.mjs';
import {
  DEFAULT_RUNTIME_PROFILE, mavenJarRelPath, parseMavenCoordinate,
  resolveRuntimeProfile, runtimeFromContract,
} from '../lib/runtime-profile.mjs';
import { formatType, isTypeCompatible, validateDefaultValue } from '../lib/ears/type-compat.mjs';
import {
  candidateMavenRoots, findScalaTestJarsInRoot, partitionStandaloneScalaFiles,
  readExpectedScalaVersion, resolveScalaTestClasspath,
} from '../lib/v2/verify-gate/_internal/classpath.mjs';
import { collectReadModelConsumers } from '../lib/v2/lineage/_internal/readmodel-consumers.mjs';

function throwsExact(fn, message) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  assert.ok(err, `expected throw: ${message}`);
  assert.equal(err.message, message);
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'mut-e-')); }
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// ---------- scala-framework-filter ----------
describe('scala-framework-filter killers', () => {
  test('hasSbtFrameworkImport: every framework prefix, javax gate, negatives', () => {
    const positives = [
      'import akka.actor.Actor', 'import play.api.mvc._', 'import com.google.inject.Guice',
      'import com.google.protobuf.Message', 'import scalapb.GeneratedMessage',
      'import scalikejdbc._', 'import com.acme.monarch.core.X',
      'import com.acme.application.aggregates.Order',
      'import com.acme.application.process.TransferSagaModule',
      'import com.acme.application.process.RunMonarchExecution',
      'import com.acme.infrastructure.proto.OrderProto',
      'import com.acme.infrastructure.{proto => p}',
      'import com.acme.infrastructure.persistence.converters.OrderConverter',
      'import com.acme.infrastructure.bootstrap.Main',
      'import com.acme.infrastructure.readside.Projection',
      'import com.acme.infrastructure.api.Controller',
      'import com.acme.common.application.Service',
      'import com.acme.common.serialization.Codec',
      'import com.acme.common.auth.Principal',
      'import com.acme.infra.saga.Coordinator',
      '  import akka.actor.Actor', 'package x\nimport play.api.mvc._',
    ];
    for (const src of positives) assert.equal(hasSbtFrameworkImport(src), true, src);
    const negatives = [
      'import java.util.UUID', 'import scala.collection.immutable.List',
      'import com.acme.domain.Order', 'import akka', 'import play',
      'val x = "import akka.actor"', 'import com.acme.application.queries.Q',
      'import com.acme.infrastructure.persistence.OrderRepo',
      'import com.acme.common.util.Helper', '',
    ];
    for (const src of negatives) assert.equal(hasSbtFrameworkImport(src), false, src);
    assert.equal(hasSbtFrameworkImport('import javax.inject.Inject'), true);
    assert.equal(hasSbtFrameworkImport('import javax.inject.Inject', { allowJavaxInject: true }), false);
    assert.equal(hasSbtFrameworkImport('import javax.inject.Inject\nimport akka.actor.Actor',
      { allowJavaxInject: true }), true);
    assert.equal(hasSbtFrameworkImport('import javax.inject.Inject', { allowJavaxInject: false }), true);
  });

  test('isConverterPath: separators and boundaries exact', () => {
    assert.equal(isConverterPath('/a/infrastructure/persistence/converters/Foo.scala'), true);
    assert.equal(isConverterPath('C:\\a\\infrastructure\\persistence\\converters\\Foo.scala'), true);
    assert.equal(isConverterPath('infrastructure/persistence/converters/Foo.scala'), false);
    assert.equal(isConverterPath('/a/infrastructure/persistence/converters'), false);
    assert.equal(isConverterPath('/a/infrastructure/persistence/converter/Foo.scala'), false);
    assert.equal(isConverterPath('/a/infrastructure/persistence/convertersX/Foo.scala'), false);
    assert.equal(isConverterPath('/a/domain/converters/Foo.scala'), false);
  });

  test('filterStandaloneScalaFiles: exact kept set, javax option flips only javax file', () => {
    const dir = tmpDir();
    const plain = write(path.join(dir, 'Plain.scala'), 'object Plain');
    const akka = write(path.join(dir, 'Akka.scala'), 'import akka.actor.Actor\nobject A');
    const javax = write(path.join(dir, 'Javax.scala'), 'import javax.inject.Inject\nclass J');
    const conv = write(path.join(dir, 'infrastructure/persistence/converters/C.scala'), 'object C');
    const all = [plain, akka, javax, conv];
    assert.deepEqual(filterStandaloneScalaFiles(all), [plain]);
    assert.deepEqual(filterStandaloneScalaFiles(all, { allowJavaxInject: true }), [plain, javax]);
    assert.deepEqual(filterStandaloneScalaFiles([]), []);
  });
});

// ---------- onion-routes + http-api-declaration ----------
describe('onion-routes killers', () => {
  test('toSlug/toCamel/toPascal exact matrices', () => {
    assert.equal(toSlug('PlaceOrder'), 'place-order');
    assert.equal(toSlug('place_order Now!'), 'place-order-now');
    assert.equal(toSlug('ABCDef'), 'abcdef');
    assert.equal(toSlug('a1B2'), 'a1-b2');
    assert.equal(toSlug(''), '');
    assert.equal(toSlug(null), '');
    assert.equal(toSlug(undefined), '');
    assert.equal(toSlug('--x--'), 'x');
    assert.equal(toCamel('PlaceOrder'), 'placeOrder');
    assert.equal(toCamel('x'), 'x');
    assert.equal(toCamel(''), '');
    assert.equal(toCamel(null), '');
    assert.equal(toCamel(undefined), '');
    assert.equal(toPascal('place-order now'), 'PlaceOrderNow');
    assert.equal(toPascal('placeOrder'), 'PlaceOrder');
    assert.equal(toPascal(''), '');
    assert.equal(toPascal(null), '');
    assert.equal(toPascal('--a--b--'), 'AB');
  });

  test('inferHttpMethod: verb prefixes and query-port suffix, negatives are POST', () => {
    for (const op of ['getOrder', 'listOrders', 'findOne', 'queryX', 'readState',
      'fetchAll', 'describeIt', 'lookupKey', 'checkStatus', 'GETThing']) {
      assert.equal(inferHttpMethod('OrderPort', op), 'GET', op);
    }
    assert.equal(inferHttpMethod('OrderQuery', 'place'), 'GET');
    assert.equal(inferHttpMethod('orderquery', 'place'), 'GET');
    for (const op of ['placeOrder', 'targetGet', 'deleteOrder', '', null, undefined]) {
      assert.equal(inferHttpMethod('OrderPort', op), 'POST', String(op));
    }
    assert.equal(inferHttpMethod(null, null), 'POST');
    assert.equal(inferHttpMethod('QueryPort', 'place'), 'POST');
  });

  const canon = (over = {}) => ({
    context: 'ShopCore',
    structures: { ports: [], readModels: [], aggregates: [] },
    behaviors: [],
    ...over,
  });

  test('deriveStoryHttpRoutes: exact route, layer filter, event-only and default op', () => {
    const c = canon({
      structures: {
        ports: [{ name: 'OrderPort', operations: [{ name: 'placeOrder' }] }],
        readModels: [], aggregates: [],
      },
      behaviors: [
        { layer: 'domain', target: 'Ignored', rules: [{ command: 'OrderPort.placeOrder' }] },
        { layer: 'application', target: 'PlaceOrder', rules: [{ command: 'OrderPort.placeOrder' }] },
        { layer: 'application', target: 'OnEvent', rules: [{ triggerKind: 'event', command: 'OrderPort.placeOrder' }] },
        { layer: 'application', target: 'BareStory', rules: [] },
        { layer: 'application', target: 'NoRules' },
      ],
    });
    assert.deepEqual(deriveStoryHttpRoutes(c), [
      {
        storyName: 'PlaceOrder', storySlug: 'place-order', storyPascal: 'PlaceOrder',
        operation: 'OrderPort.placeOrder', portName: 'OrderPort', opName: 'placeOrder',
        method: 'POST', path: '/api/v1/shop-core/order-port/place-order',
        callerKind: 'human', authz: null,
      },
      {
        storyName: 'BareStory', storySlug: 'bare-story', storyPascal: 'BareStory',
        operation: 'BareStoryPort.execute', portName: 'BareStoryPort', opName: 'execute',
        method: 'POST', path: '/api/v1/shop-core/bare-story-port/execute',
        callerKind: 'human', authz: null,
      },
      {
        storyName: 'NoRules', storySlug: 'no-rules', storyPascal: 'NoRules',
        operation: 'NoRulesPort.execute', portName: 'NoRulesPort', opName: 'execute',
        method: 'POST', path: '/api/v1/shop-core/no-rules-port/execute',
        callerKind: 'human', authz: null,
      },
    ]);
    assert.deepEqual(deriveStoryHttpRoutes({}), []);
    assert.deepEqual(deriveStoryHttpRoutes(canon({ context: undefined,
      behaviors: [{ layer: 'application', target: 'S', rules: [{ when: 'getThing' }] }] })),
    [{
      storyName: 'S', storySlug: 's', storyPascal: 'S', operation: 'getThing',
      portName: 'SPort', opName: 'getThing', method: 'GET',
      path: '/api/v1/core/sport/get-thing', callerKind: 'human', authz: null,
    }]);
  });

  test('deriveStoryHttpRoutes: dedupe ops, command wins over when, duplicate operation dropped, path suffixes', () => {
    const c = canon({
      behaviors: [
        { layer: 'application', target: 'A', rules: [
          { command: 'P.go', when: 'P.other' }, { command: 'P.go' }, { when: 'P.go' },
          { triggerKind: 'event', command: 'P.skip' }, {},
        ] },
        { layer: 'application', target: 'B', rules: [{ command: 'P.go' }] },
        { layer: 'application', target: 'C', rules: [{ command: 'Q.go' }] },
        { layer: 'application', target: 'D', rules: [{ command: 'q.go' }] },
      ],
    });
    const routes = deriveStoryHttpRoutes(c);
    assert.deepEqual(routes.map(r => [r.operation, r.method, r.path]), [
      ['P.go', 'POST', '/api/v1/shop-core/p/go'],
      ['Q.go', 'POST', '/api/v1/shop-core/q/go'],
      ['q.go', 'POST', '/api/v1/shop-core/q/go-2'],
    ]);
  });

  test('deriveStoryHttpRoutes: authz/callerKind/queryParamTypes/rowScope exact, non-http dropped', () => {
    const op = (name, extra) => ({ name, ...extra });
    const c = canon({
      structures: {
        ports: [{ name: 'P', operations: [
          op('internal', { authz: { mode: 'internal-only' } }),
          op('scheduled', { callerKind: 'scheduler' }),
          op('systemic', { callerKind: 'system' }),
          op('open', { authz: { mode: 'public' } }),
          op('guarded', {
            callerKind: 'partner',
            authz: { mode: 'external-pdp', action: 'p:guarded', scope: 'tenant',
              allowedRoles: ['admin'], policyRef: 'pol-1', contextParams: ['tenantId'],
              resource: 'Order', bindPrincipal: ['sub'], requiresEntitlement: ['pro'] },
            returns: 'OrderView',
            parameters: [
              { name: 'limit', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
              { name: 'flag', resolvedType: { kind: 'bool' } },
              { name: 'price', resolvedType: { kind: 'decimal' } },
              { name: 'name', resolvedType: { kind: 'string' } },
              { name: 'maybeName', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
              { name: 'bare' },
            ],
          }),
          op('plain', { authz: { mode: 'auth-core' }, returns: 'MissingView' }),
        ] }],
        readModels: [{ name: 'OrderView', rowScopeSpec: { field: 'tenantId' } }],
        aggregates: [],
      },
      behaviors: [{ layer: 'application', target: 'S', rules: [
        { command: 'P.internal' }, { command: 'P.scheduled' }, { command: 'P.systemic' },
        { command: 'P.open' }, { command: 'P.guarded' }, { command: 'P.plain' },
      ] }],
    });
    const routes = deriveStoryHttpRoutes(c);
    assert.deepEqual(routes.map(r => r.opName), ['open', 'guarded', 'plain']);
    assert.equal(routes[0].callerKind, 'anonymous');
    assert.deepEqual(routes[0].authz, {
      mode: 'public', action: undefined, scope: null, allowedRoles: [],
      policyRef: null, contextParams: [],
    });
    assert.equal(routes[1].callerKind, 'partner');
    assert.deepEqual(routes[1].authz, {
      mode: 'external-pdp', action: 'p:guarded', scope: 'tenant',
      allowedRoles: ['admin'], policyRef: 'pol-1', contextParams: ['tenantId'],
      resource: 'Order', bindPrincipal: ['sub'], requiresEntitlement: ['pro'],
    });
    assert.deepEqual(routes[1].queryParamTypes, { limit: 'int', flag: 'bool', price: 'decimal' });
    assert.deepEqual(routes[1].rowScope, { field: 'tenantId' });
    assert.equal(routes[2].callerKind, 'human');
    assert.equal('queryParamTypes' in routes[2], false);
    assert.equal('rowScope' in routes[2], false);
    assert.equal(hasExternalPdpRoute(c), true);
    assert.equal(hasExternalPdpRoute(canon()), false);
  });

  test('deriveStateApiRoutes: opt-in matrix exact', () => {
    const agg = (name, extra = {}) => ({ name, ...extra });
    const withAggs = (structures, context = 'Shop') => ({ context, structures });
    assert.deepEqual(deriveStateApiRoutes(withAggs({ aggregates: [agg('Order')] })), []);
    assert.deepEqual(deriveStateApiRoutes({}), []);
    const ctxOn = deriveStateApiRoutes(withAggs({
      stateApi: { enabled: true }, aggregates: [agg('OrderAggregate'), agg('Customer', { idField: 'customerId' })],
    }));
    assert.deepEqual(ctxOn, [
      {
        aggregate: 'OrderAggregate', idField: 'id', operation: 'OrderAggregate.getState',
        method: 'GET', path: '/api/v1/shop/aggregates/order/:id', pathParam: 'id',
        methodName: 'order', routeSegment: 'order', callerKind: 'human', authzSource: 'switch',
        authz: { mode: 'auth-core', action: 'Shop:stateApi:OrderAggregate', scope: 'tenant',
          allowedRoles: [], policyRef: null },
      },
      {
        aggregate: 'Customer', idField: 'customerId', operation: 'Customer.getState',
        method: 'GET', path: '/api/v1/shop/aggregates/customer/:id', pathParam: 'id',
        methodName: 'customer', routeSegment: 'customer', callerKind: 'human', authzSource: 'switch',
        authz: { mode: 'auth-core', action: 'Shop:stateApi:Customer', scope: 'tenant',
          allowedRoles: [], policyRef: null },
      },
    ]);
    // agg disabled beats ctx switch; agg own authz beats disabled; ctx authz applies
    const mixed = deriveStateApiRoutes(withAggs({
      stateApi: { enabled: true, authz: { mode: 'external-pdp', action: 'ctx:read', scope: 'org',
        allowedRoles: ['ops'], policyRef: 'p', resource: 'R', requiresEntitlement: ['e'] } },
      aggregates: [
        agg('Off', { stateApi: { enabled: false } }),
        agg('Own', { stateApi: { enabled: false, authz: { mode: 'public' } } }),
        agg('CtxRule'),
        agg('SelfOn', { stateApi: { enabled: true } }),
      ],
    }));
    assert.deepEqual(mixed.map(r => [r.aggregate, r.authzSource, r.authz.mode, r.authz.action]), [
      ['Own', 'truth', 'public', 'Shop:stateApi:Own'],
      ['CtxRule', 'truth', 'external-pdp', 'ctx:read'],
      ['SelfOn', 'truth', 'external-pdp', 'ctx:read'],
    ]);
    assert.deepEqual(mixed[1].authz, { mode: 'external-pdp', action: 'ctx:read', scope: 'org',
      allowedRoles: ['ops'], policyRef: 'p', resource: 'R', requiresEntitlement: ['e'] });
    assert.deepEqual(mixed[0].authz, { mode: 'public', action: 'Shop:stateApi:Own', scope: null,
      allowedRoles: [], policyRef: null });
    assert.deepEqual(LEGACY_STATE_API_AUTHZ, { mode: 'auth-core', scope: 'tenant' });
    assert.equal(Object.isFrozen(LEGACY_STATE_API_AUTHZ), true);
  });

  test('deriveStateApiRoutes: name collisions get Aggregate form then numeric suffix', () => {
    const routes = deriveStateApiRoutes({ context: 'C', structures: {
      stateApi: { enabled: true },
      aggregates: [{ name: 'Order' }, { name: 'OrderAggregate' }, { name: 'OrderAggregate' }],
    } });
    assert.deepEqual(routes.map(r => [r.methodName, r.routeSegment]), [
      ['order', 'order'], ['orderAggregate', 'order-aggregate'], ['orderAggregate2', 'order-aggregate-2'],
    ]);
  });

  test('hasHttpApiDeclaration / hasOutboundConnectorDeclaration matrices', () => {
    assert.equal(hasHttpApiDeclaration(canon()), false);
    assert.equal(hasHttpApiDeclaration(canon({
      behaviors: [{ layer: 'application', target: 'S', rules: [{ command: 'P.go' }] }] })), true);
    assert.equal(hasHttpApiDeclaration({ context: 'C', structures: {
      stateApi: { enabled: true }, aggregates: [{ name: 'Order' }] } }), true);
    assert.equal(hasHttpApiDeclaration({ context: 'C', structures: {
      stateApi: { enabled: true }, aggregates: [] } }), false);
    assert.equal(hasOutboundConnectorDeclaration({}), false);
    assert.equal(hasOutboundConnectorDeclaration({ behaviors: [{ layer: 'domain' }] }), false);
    assert.equal(hasOutboundConnectorDeclaration({ behaviors: [{ layer: 'application' }] }), true);
    assert.equal(hasOutboundConnectorDeclaration({ structures: { externContracts: [] } }), false);
    assert.equal(hasOutboundConnectorDeclaration({ structures: { externContracts: [{ name: 'X' }] } }), true);
    assert.equal(hasOutboundConnectorDeclaration({ behaviors: null, structures: null }), false);
  });
});

// ---------- runtime-binding ----------
describe('runtime-binding killers', () => {
  test('constants and isValidSagaTimeoutSeconds matrix', () => {
    assert.deepEqual([...SQL_DIALECTS], ['postgresql', 'mysql']);
    assert.equal(DEFAULT_SQL_DIALECT, 'postgresql');
    assert.equal(DEFAULT_SAGA_TIMEOUT_SECONDS, 5);
    for (const v of [1, 0.5, 3600]) assert.equal(isValidSagaTimeoutSeconds(v), true, String(v));
    for (const v of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', null, undefined, true, {}]) {
      assert.equal(isValidSagaTimeoutSeconds(v), false, String(v));
    }
  });

  test('resolveSagaTimeoutSeconds precedence and exact invalid errors', () => {
    assert.equal(resolveSagaTimeoutSeconds(null, null), 5);
    assert.equal(resolveSagaTimeoutSeconds({}, {}), 5);
    assert.equal(resolveSagaTimeoutSeconds({ runtime: { sagaTimeoutSeconds: 9 } }, {}), 9);
    assert.equal(resolveSagaTimeoutSeconds({ runtime: { sagaTimeoutSeconds: 9 } },
      { name: 'T', resilience: { timeoutPerAttemptSeconds: 3 } }), 3);
    assert.equal(resolveSagaTimeoutSeconds({ runtime: { sagaTimeoutSeconds: 9 } },
      { name: 'T', resilience: {} }), 9);
    throwsExact(() => resolveSagaTimeoutSeconds({}, { name: 'T', resilience: { timeoutPerAttemptSeconds: 0 } }),
      'INVALID_SAGA_TIMEOUT: saga "T" resilience.timeoutPerAttemptSeconds must be a positive number, got 0');
    throwsExact(() => resolveSagaTimeoutSeconds({}, { name: 'T', resilience: { timeoutPerAttemptSeconds: 'x' } }),
      'INVALID_SAGA_TIMEOUT: saga "T" resilience.timeoutPerAttemptSeconds must be a positive number, got "x"');
    throwsExact(() => resolveSagaTimeoutSeconds({ runtime: { sagaTimeoutSeconds: -2 } }, {}),
      'INVALID_SAGA_TIMEOUT: runtime.sagaTimeoutSeconds must be a positive number, got -2');
  });

  test('loadAndValidateRuntimeBindings: absent, non-runtime file, empty dir', () => {
    assert.deepEqual(loadAndValidateRuntimeBindings(null), { runtime: null, diagnostics: [] });
    assert.deepEqual(loadAndValidateRuntimeBindings(''), { runtime: null, diagnostics: [] });
    assert.deepEqual(loadAndValidateRuntimeBindings('/nonexistent/mut-e'), { runtime: null, diagnostics: [] });
    const dir = tmpDir();
    const other = write(path.join(dir, 'other.yaml'), 'sqlDialect: mysql\n');
    assert.deepEqual(loadAndValidateRuntimeBindings(other), { runtime: null, diagnostics: [] });
    assert.deepEqual(loadAndValidateRuntimeBindings(dir), { runtime: null, diagnostics: [] });
  });

  test('loadAndValidateRuntimeBindings: nested merge, top-level wins, same value no conflict', () => {
    const dir = tmpDir();
    write(path.join(dir, 'a-runtime.yaml'),
      'schemaVersion: co-arising.runtime-binding/v2\nsqlDialect: mysql\nsagaTimeoutSeconds: 7\n');
    write(path.join(dir, 'sub/b-runtime.yml'), 'runtime:\n  sqlDialect: mysql\n  sagaTimeoutSeconds: 7\n');
    write(path.join(dir, 'c-runtime.json'), '{"sqlDialect":"mysql","runtime":{"sqlDialect":"postgresql"}}');
    write(path.join(dir, 'ignored.txt'), 'sqlDialect: postgresql\n');
    assert.deepEqual(loadAndValidateRuntimeBindings(dir),
      { runtime: { sqlDialect: 'mysql', sagaTimeoutSeconds: 7 }, diagnostics: [] });
    const single = write(path.join(dir, 'x-RUNTIME.yaml'), 'runtime:\n  sagaTimeoutSeconds: 2\n');
    assert.deepEqual(loadAndValidateRuntimeBindings(single),
      { runtime: { sagaTimeoutSeconds: 2 }, diagnostics: [] });
  });

  test('loadAndValidateRuntimeBindings: invalid schema/dialect/timeout and conflicts exact diagnostics', () => {
    const dir = tmpDir();
    const bad = write(path.join(dir, 'a-runtime.yaml'),
      'schemaVersion: wrong/v1\nsqlDialect: mysql\n');
    assert.deepEqual(loadAndValidateRuntimeBindings(bad), {
      runtime: null,
      diagnostics: [{ severity: 'error', code: 'V2_RUNTIME_INVALID_SCHEMA', file: bad,
        message: 'runtime binding schemaVersion must be "co-arising.runtime-binding/v2", got "wrong/v1"' }],
    });
    const dir2 = tmpDir();
    const f1 = write(path.join(dir2, 'a-runtime.yaml'), 'sqlDialect: sqlite\nsagaTimeoutSeconds: -1\n');
    const f2 = write(path.join(dir2, 'b-runtime.yaml'), 'sqlDialect: mysql\nsagaTimeoutSeconds: 7\n');
    const f3 = write(path.join(dir2, 'c-runtime.yaml'), 'sqlDialect: postgresql\nsagaTimeoutSeconds: 8\n');
    assert.deepEqual(loadAndValidateRuntimeBindings(dir2), {
      runtime: { sqlDialect: 'mysql', sagaTimeoutSeconds: 7 },
      diagnostics: [
        { severity: 'error', code: 'V2_RUNTIME_INVALID_SAGA_TIMEOUT', file: f1,
          message: 'sagaTimeoutSeconds must be a positive number, got -1' },
        { severity: 'error', code: 'V2_RUNTIME_INVALID_SQL_DIALECT', file: f1,
          message: 'sqlDialect must be one of postgresql | mysql, got "sqlite"' },
        { severity: 'error', code: 'V2_RUNTIME_CONFLICTING_SAGA_TIMEOUT', file: f3,
          message: `sagaTimeoutSeconds 8 conflicts with 7 declared in ${f2}` },
        { severity: 'error', code: 'V2_RUNTIME_CONFLICTING_SQL_DIALECT', file: f3,
          message: `sqlDialect "postgresql" conflicts with "mysql" declared in ${f2}` },
      ],
    });
  });
});

// ---------- runtime-profile ----------
describe('runtime-profile killers', () => {
  test('parseMavenCoordinate matrix', () => {
    assert.deepEqual(parseMavenCoordinate('net.imadz:saga-core_2.13:0.3.1'),
      { organization: 'net.imadz', artifact: 'saga-core', scalaBinaryVersion: '2.13', version: '0.3.1' });
    assert.deepEqual(parseMavenCoordinate('org.example:lib:1.0-SNAPSHOT'),
      { organization: 'org.example', artifact: 'lib', scalaBinaryVersion: null, version: '1.0-SNAPSHOT' });
    for (const bad of [null, undefined, 42, '', 'a:b', 'a:b:c:d', 'Org:lib:1', 'org:Lib:1',
      'org:lib_2:1', 'org:lib:-1', 'org..x:lib:1', 'org:lib_2.13.1:1']) {
      assert.equal(parseMavenCoordinate(bad), null, String(bad));
    }
  });

  test('mavenJarRelPath with and without scala suffix', () => {
    assert.equal(mavenJarRelPath('net.imadz', 'saga-core', '2.13', '0.3.1'),
      'net/imadz/saga-core_2.13/0.3.1/saga-core_2.13-0.3.1.jar');
    assert.equal(mavenJarRelPath('org.example', 'lib', null, '1.0'),
      'org/example/lib/1.0/lib-1.0.jar');
    assert.equal(mavenJarRelPath('org', 'lib', '', '2'), 'org/lib/2/lib-2.jar');
  });

  test('resolveRuntimeProfile defaults exact and frozen', () => {
    const p = resolveRuntimeProfile();
    assert.deepEqual(p, {
      organization: 'net.imadz', packagePrefix: 'net.imadz',
      commonPackage: 'net.imadz.common', strictSagaPackage: 'net.imadz.infra.saga.strict',
      retrySagaPackage: 'net.imadz.infra.saga.retry', legacySagaPackage: 'net.imadz.infra.saga',
      monarchPackage: 'net.imadz.monarch', monarchPersistencePackage: 'net.imadz.monarch.persistence',
      commonCoreArtifact: 'common-core', commonCoreVersion: '0.2.2', scalaBinaryVersion: '2.13',
      sagaArtifact: 'saga-core', sagaVersion: '0.3.1',
      sagaSha256: DEFAULT_RUNTIME_PROFILE.sagaSha256,
      sagaSymbolicVersion: 'strict-runtime-binding-v1-SNAPSHOT', monarchVersion: '0.3.0',
      monarchArtifacts: [
        { organization: 'net.imadz', name: 'monarch-core', scalaBinaryVersion: '2.13',
          version: '0.3.0', sha256: DEFAULT_RUNTIME_PROFILE.monarchArtifacts[0].sha256 },
        { organization: 'net.imadz', name: 'monarch-persistence', scalaBinaryVersion: '2.13',
          version: '0.3.0', sha256: DEFAULT_RUNTIME_PROFILE.monarchArtifacts[1].sha256 },
      ],
    });
    assert.equal(Object.isFrozen(p), true);
    assert.equal(Object.isFrozen(p.monarchArtifacts), true);
    assert.equal(Object.isFrozen(p.monarchArtifacts[0]), true);
  });

  test('resolveRuntimeProfile precedence: raw > coordinate > default, derived packages', () => {
    const fromCoord = resolveRuntimeProfile({
      runtimeArtifact: { coordinate: 'com.acme:custom-saga_2.12:9.9', sha256: 'abc' } });
    assert.equal(fromCoord.organization, 'com.acme');
    assert.equal(fromCoord.packagePrefix, 'com.acme');
    assert.equal(fromCoord.commonPackage, 'com.acme.common');
    assert.equal(fromCoord.scalaBinaryVersion, '2.12');
    assert.equal(fromCoord.sagaArtifact, 'custom-saga');
    assert.equal(fromCoord.sagaVersion, '9.9');
    assert.equal(fromCoord.sagaSha256, 'abc');
    assert.deepEqual(fromCoord.monarchArtifacts.map(a => [a.organization, a.scalaBinaryVersion]),
      [['com.acme', '2.12'], ['com.acme', '2.12']]);
    const raw = resolveRuntimeProfile({
      runtimeProfile: { organization: 'io.raw', monarchPackage: 'io.raw.mk',
        sagaVersion: null, commonCoreVersion: '1.2' },
      runtimeArtifact: { coordinate: 'com.acme:custom-saga_2.12:9.9' },
    });
    assert.equal(raw.organization, 'io.raw');
    assert.equal(raw.packagePrefix, 'io.raw');
    assert.equal(raw.monarchPackage, 'io.raw.mk');
    assert.equal(raw.monarchPersistencePackage, 'io.raw.mk.persistence');
    assert.equal(raw.sagaVersion, '9.9');
    assert.equal(raw.commonCoreVersion, '1.2');
    const customArtifacts = resolveRuntimeProfile({
      runtimeProfile: { monarchVersion: '4.0', monarchArtifacts: [
        { name: 'only', sha256: 's1' },
        { name: 'two', organization: 'org.two', scalaBinaryVersion: '3', version: '5', sha256: 's2' },
      ] },
    });
    assert.deepEqual(customArtifacts.monarchArtifacts, [
      { organization: 'net.imadz', name: 'only', scalaBinaryVersion: '2.13', version: '4.0', sha256: 's1' },
      { organization: 'org.two', name: 'two', scalaBinaryVersion: '3', version: '5', sha256: 's2' },
    ]);
  });

  test('resolveRuntimeProfile invalid packages exact TypeErrors; runtimeFromContract identity', () => {
    throwsExact(() => resolveRuntimeProfile({ runtimeProfile: { organization: 'Bad Org' } }),
      'invalid runtime organization: Bad Org');
    throwsExact(() => resolveRuntimeProfile({ runtimeProfile: { packagePrefix: '9bad' } }),
      'invalid runtime packagePrefix: 9bad');
    throwsExact(() => resolveRuntimeProfile({ runtimeProfile: { commonPackage: 'Bad' } }),
      'invalid runtime commonPackage: Bad');
    throwsExact(() => resolveRuntimeProfile({ runtimeProfile: { monarchPersistencePackage: 'a..b' } }),
      'invalid runtime monarchPersistencePackage: a..b');
    assert.equal(runtimeFromContract(null), DEFAULT_RUNTIME_PROFILE);
    assert.equal(runtimeFromContract({}), DEFAULT_RUNTIME_PROFILE);
    assert.equal(runtimeFromContract({ runtimeProfile: { organization: 'io.x' } }).organization, 'io.x');
  });
});

// ---------- type-compat ----------
describe('type-compat killers', () => {
  const T = {
    int: { kind: 'int' }, bool: { kind: 'bool' }, str: { kind: 'string' },
    dec2: { kind: 'decimal', scale: 2 }, dec4: { kind: 'decimal', scale: 4 },
    dec: { kind: 'decimal' }, none: { kind: 'none' }, unknown: { kind: 'unknown' },
  };
  const opt = element => ({ kind: 'optional', element });
  const seq = element => ({ kind: 'sequence', element });
  const map = (key, value) => ({ kind: 'map', key, value });

  test('formatType exact matrix', () => {
    const cases = [
      [null, 'unknown'], [undefined, 'unknown'], ['int', 'unknown'], [{}, 'unknown'],
      [T.int, 'Int'], [{ kind: 'int', typeName: 'Long' }, 'Long'], [T.bool, 'Bool'],
      [{ kind: 'record' }, 'Record'], [{ kind: 'record', typeName: 'Order' }, 'Order'],
      [T.dec, 'Decimal'], [T.dec2, 'Decimal(2)'],
      [{ kind: 'decimal', scale: 2, typeName: 'Money' }, 'Money'],
      [T.str, 'String'], [{ kind: 'string', typeName: 'OrderId' }, 'OrderId'],
      [{ kind: 'string', enumValues: ['A', 'B'] }, 'String[A|B]'],
      [{ kind: 'string', typeName: 'Status', enumValues: ['A'] }, 'Status[A]'],
      [{ kind: 'string', enumValues: [] }, 'String'],
      [T.none, 'None'], [opt(T.int), 'Optional[Int]'], [seq(opt(T.str)), 'Seq[Optional[String]]'],
      [map(T.str, T.int), 'Map[String, Int]'], [{ kind: 'custom' }, 'custom'],
    ];
    for (const [input, expected] of cases) assert.equal(formatType(input), expected, JSON.stringify(input));
  });

  test('isTypeCompatible optional/none/wrap matrix', () => {
    const cases = [
      [null, T.int, {}, true], [T.int, null, {}, true],
      [T.unknown, T.str, {}, true], [T.int, T.unknown, {}, true],
      [T.none, opt(T.int), {}, true], [T.none, T.int, {}, false],
      [opt(T.int), T.none, {}, true], [T.int, T.none, {}, false],
      [opt(T.int), opt(T.int), {}, true], [opt(T.int), opt(T.str), {}, false],
      [T.int, opt(T.int), {}, false], [T.int, opt(T.int), { allowOptionalWrap: true }, true],
      [T.str, opt(T.int), { allowOptionalWrap: true }, false],
      [opt(T.int), T.int, {}, false], [opt(T.int), T.int, { allowOptionalWrap: true }, false],
    ];
    for (const [a, e, opts, expected] of cases) {
      assert.equal(isTypeCompatible(a, e, opts), expected,
        `${formatType(a)} -> ${formatType(e)} ${JSON.stringify(opts)}`);
    }
  });

  test('isTypeCompatible numeric/scale/promotion/unit-decimal matrix', () => {
    assert.equal(isTypeCompatible(T.int, T.int), true);
    assert.equal(isTypeCompatible(T.dec2, T.dec2), true);
    assert.equal(isTypeCompatible(T.dec2, T.dec4), false);
    assert.equal(isTypeCompatible(T.dec2, T.dec4, { exactScale: false }), true);
    assert.equal(isTypeCompatible(T.dec, T.dec4), true);
    assert.equal(isTypeCompatible(T.dec2, T.dec), true);
    assert.equal(isTypeCompatible(T.int, T.dec2), false);
    assert.equal(isTypeCompatible(T.int, T.dec2, { allowNumericPromotion: true }), true);
    assert.equal(isTypeCompatible(T.dec2, T.int, { allowNumericPromotion: true }), true);
    assert.equal(isTypeCompatible(T.str, T.int, { allowNumericPromotion: true }), false);
    const money = { kind: 'record', exactForm: 'unit-decimal',
      fields: { amount: T.dec2, currency: T.str } };
    assert.equal(isTypeCompatible(money, T.dec2), false);
    assert.equal(isTypeCompatible(money, T.dec2, { allowUnitDecimalUnwrap: true }), true);
    assert.equal(isTypeCompatible(money, T.dec4, { allowUnitDecimalUnwrap: true }), false);
    const noAmount = { kind: 'record', exactForm: 'unit-decimal', fields: { currency: T.str } };
    assert.equal(isTypeCompatible(noAmount, T.dec2, { allowUnitDecimalUnwrap: true }), false);
    const plainRecord = { kind: 'record', fields: { amount: T.dec2 } };
    assert.equal(isTypeCompatible(plainRecord, T.dec2, { allowUnitDecimalUnwrap: true }), false);
  });

  test('isTypeCompatible string nominal/enum, seq/map/record/default matrix', () => {
    const nominal = name => ({ kind: 'string', nominal: true, typeName: name });
    assert.equal(isTypeCompatible(T.bool, T.bool), true);
    assert.equal(isTypeCompatible(T.bool, T.int), false);
    assert.equal(isTypeCompatible(nominal('OrderId'), nominal('OrderId')), true);
    assert.equal(isTypeCompatible(nominal('OrderId'), nominal('CustomerId')), false);
    assert.equal(isTypeCompatible(nominal('OrderId'), T.str), true);
    assert.equal(isTypeCompatible(nominal('OrderId'), T.str, { strictNominal: true }), false);
    assert.equal(isTypeCompatible(T.str, nominal('OrderId'), { strictNominal: true }), false);
    assert.equal(isTypeCompatible({ kind: 'string', nominal: true, typeName: 'String' }, T.str,
      { strictNominal: true }), true);
    const en = vals => ({ kind: 'string', enumValues: vals });
    assert.equal(isTypeCompatible(en(['A']), en(['A', 'B'])), true);
    assert.equal(isTypeCompatible(en(['A', 'C']), en(['A', 'B'])), false);
    assert.equal(isTypeCompatible(en(['A']), T.str), true);
    assert.equal(isTypeCompatible(T.str, en(['A'])), true);
    assert.equal(isTypeCompatible(seq(T.int), seq(T.int)), true);
    assert.equal(isTypeCompatible(seq(T.int), seq(T.str)), false);
    assert.equal(isTypeCompatible(map(T.str, T.int), map(T.str, T.int)), true);
    assert.equal(isTypeCompatible(map(T.int, T.int), map(T.str, T.int)), false);
    assert.equal(isTypeCompatible(map(T.str, T.str), map(T.str, T.int)), false);
    const rec = (typeName, fields) => ({ kind: 'record', typeName, fields });
    assert.equal(isTypeCompatible(rec('Order', { id: T.str }), rec('Order', { id: T.str })), true);
    assert.equal(isTypeCompatible(rec('Order', { id: T.str }), rec('Customer', { id: T.str })), false);
    assert.equal(isTypeCompatible(rec(null, { id: T.str }), rec('Order', { id: T.str })), true);
    assert.equal(isTypeCompatible(rec('Order', { id: T.str, n: T.int }), rec('Order', { id: T.str })), false);
    assert.equal(isTypeCompatible(rec('Order', { id: T.str }), rec('Order', { name: T.str })), false);
    assert.equal(isTypeCompatible(rec('Order', { id: T.int }), rec('Order', { id: T.str })), false);
    assert.equal(isTypeCompatible({ kind: 'record' }, { kind: 'record' }), true);
    assert.equal(isTypeCompatible({ kind: 'custom' }, { kind: 'custom' }), true);
    assert.equal(isTypeCompatible({ kind: 'custom' }, { kind: 'other' }), false);
  });

  test('validateDefaultValue exact errors and valid matrix', () => {
    const cases = [
      [undefined, T.int, null], [1, null, null], [1, T.unknown, null],
      [null, opt(T.int), null], ['null', opt(T.int), null], ['none', opt(T.int), null],
      [3, opt(T.int), null],
      ['x', opt(T.int), 'expected integer default for Int, got "x"'],
      [null, T.int, 'cannot assign null default to non-optional type Int'],
      [3, T.int, null], [-3, T.int, null], [3.5, T.int, 'expected integer default for Int, got 3.5'],
      ['3', T.int, 'expected integer default for Int, got "3"'],
      [true, T.bool, null], [0, T.bool, 'expected boolean default for Bool, got 0'],
      [1.5, T.dec2, null], ['-12.30', T.dec2, null], [' 12 ', T.dec2, null],
      ['12a', T.dec2, 'expected numeric/decimal string default for Decimal(2), got "12a"'],
      [Number.NaN, T.dec2, 'expected numeric/decimal string default for Decimal(2), got null'],
      ['hi', T.str, null], [5, T.str, 'expected string default for String, got 5'],
      ['A', { kind: 'string', enumValues: ['A', 'B'] }, null],
      ['C', { kind: 'string', enumValues: ['A', 'B'] },
        'default "C" is outside declared closed enum [A, B]'],
      [[1, 2], seq(T.int), null], [[1, 'x'], seq(T.int),
        'sequence default[1]: expected integer default for Int, got "x"'],
      ['x', seq(T.int), 'expected array default for Seq[Int], got "x"'],
      [{}, map(T.str, T.int), null], [[], map(T.str, T.int), null],
      [{ a: 1 }, map(T.str, T.int), null],
      [{ a: 'x' }, map(T.str, T.int), 'map default["a"]: expected integer default for Int, got "x"'],
      [[1], map(T.str, T.int), 'expected map default ({} or []) for Map[String, Int], got [1]'],
      ['x', map(T.str, T.int), 'expected map default ({} or []) for Map[String, Int], got "x"'],
      [{}, { kind: 'record', typeName: 'Order' }, null],
      [[], { kind: 'record', typeName: 'Order' }, 'expected record object default for Order, got []'],
      ['x', { kind: 'record', typeName: 'Order' }, 'expected record object default for Order, got "x"'],
      ['anything', { kind: 'custom' }, null],
      [null, T.none, 'cannot assign null default to non-optional type None'],
    ];
    for (const [value, type, expected] of cases) {
      assert.equal(validateDefaultValue(value, type), expected,
        `${JSON.stringify(value)} : ${formatType(type)}`);
    }
    // map key validation: int key type rejects string keys from JS objects
    assert.equal(validateDefaultValue({ a: 1 }, map(T.int, T.int)),
      'map default key "a": expected integer default for Int, got "a"');
    assert.equal(validateDefaultValue({ a: 1 }, { kind: 'map', value: T.int }), null);
  });
});

// ---------- classpath ----------
describe('classpath killers', () => {
  test('readExpectedScalaVersion precedence, fallthrough, absence', () => {
    const dir = tmpDir();
    assert.equal(readExpectedScalaVersion(dir), null);
    write(path.join(dir, 'build.sbt'), 'name := "x"\nscalaVersion := "2.13.14"\n');
    assert.deepEqual(readExpectedScalaVersion(dir),
      { fullVersion: '2.13.14', binaryVersion: '2.13', sourceFile: 'build.sbt' });
    write(path.join(dir, 'generated-scaffold/build.sbt'), 'scalaVersion := "3.3.1"\n');
    assert.deepEqual(readExpectedScalaVersion(dir),
      { fullVersion: '3.3.1', binaryVersion: '3.3', sourceFile: 'generated-scaffold/build.sbt' });
    write(path.join(dir, 'generated-scaffold/build.sbt'), 'name := "no version"\n');
    assert.deepEqual(readExpectedScalaVersion(dir),
      { fullVersion: '2.13.14', binaryVersion: '2.13', sourceFile: 'build.sbt' });
    const dir2 = tmpDir();
    write(path.join(dir2, 'build.sbt'), 'scalaVersion := "2.12"\n');
    assert.deepEqual(readExpectedScalaVersion(dir2),
      { fullVersion: '2.12', binaryVersion: '2.12', sourceFile: 'build.sbt' });
  });

  test('candidateMavenRoots exact env matrix', () => {
    assert.deepEqual(candidateMavenRoots({}, ''), []);
    assert.deepEqual(candidateMavenRoots({ HOME: '/h' }, ''), [
      '/h/Library/Caches/Coursier/v1/https/repo1.maven.org/maven2',
      '/h/.cache/coursier/v1/https/repo1.maven.org/maven2',
      '/h/.m2/repository', '/h/.ivy2/cache',
    ]);
    assert.deepEqual(candidateMavenRoots({ XDG_CACHE_HOME: '/xdg' }, '/h'), [
      '/h/Library/Caches/Coursier/v1/https/repo1.maven.org/maven2',
      '/xdg/coursier/v1/https/repo1.maven.org/maven2',
      '/h/.m2/repository', '/h/.ivy2/cache',
    ]);
    assert.deepEqual(candidateMavenRoots({ COURSIER_CACHE: '/cc', LOCALAPPDATA: '/la' }, ''), [
      '/cc/https/repo1.maven.org/maven2', '/cc',
      '/la/Coursier/cache/v1/https/repo1.maven.org/maven2',
    ]);
    assert.deepEqual(candidateMavenRoots({ USERPROFILE: '/up' }, ''), [
      '/up/Library/Caches/Coursier/v1/https/repo1.maven.org/maven2',
      '/up/.cache/coursier/v1/https/repo1.maven.org/maven2',
      '/up/.m2/repository', '/up/.ivy2/cache',
    ]);
  });

  test('findScalaTestJarsInRoot maven highest version, sources excluded, ivy fallback', () => {
    const dir = tmpDir();
    assert.deepEqual(findScalaTestJarsInRoot(path.join(dir, 'missing'), '2.13'), []);
    const jar = (rel) => write(path.join(dir, rel), 'jar');
    jar('org/scalatest/scalatest-funsuite_2.13/3.2.9/scalatest-funsuite.jar');
    jar('org/scalatest/scalatest-funsuite_2.13/3.2.19/scalatest-funsuite-sources.jar');
    jar('org/scalatest/scalatest-funsuite_2.13/3.2.19/scalatest-funsuite-javadoc.jar');
    const newest = jar('org/scalatest/scalatest-funsuite_2.13/3.2.19/scalatest-funsuite.jar');
    write(path.join(dir, 'org/scalatest/scalatest-core_2.13/9.9.9'), 'file not dir');
    const core = jar('org/scalatest/scalatest-core_2.13/3.2.19/scalatest-core.jar');
    const ivy = jar('org.scalactic/scalactic_2.13/jars/scalactic.jar');
    jar('org.scalactic/scalactic_2.13/jars/scalactic-sources.jar');
    assert.deepEqual(findScalaTestJarsInRoot(dir, '2.13'), [newest, core, ivy]);
    assert.deepEqual(findScalaTestJarsInRoot(dir, '2.12'), []);
    assert.deepEqual(findScalaTestJarsInRoot(dir, null), []);
  });

  test('resolveScalaTestClasspath explicit, missing, cache threshold and version fallback', () => {
    const dir = tmpDir();
    const j1 = write(path.join(dir, 'a.jar'), 'x');
    const j2 = write(path.join(dir, 'b.jar'), 'x');
    assert.deepEqual(resolveScalaTestClasspath({ scalaClasspath: `${j1}:${j2}`, env: {}, homeDir: '' }),
      { jars: [j1, j2], source: 'flag', searchedRoots: [] });
    assert.deepEqual(resolveScalaTestClasspath({ env: { COARISING_SCALA_CP: ` ${j1} : /missing.jar ` }, homeDir: '' }),
      { jars: [j1], source: 'env', searchedRoots: [] });
    assert.deepEqual(resolveScalaTestClasspath({ scalaClasspath: '/missing.jar', env: {}, homeDir: '' }),
      { jars: [], source: 'explicit-missing', searchedRoots: ['/missing.jar'] });
    // cache: 2 jars is below threshold, third makes it resolve
    const home = tmpDir();
    const m2 = path.join(home, '.m2/repository');
    write(path.join(m2, 'org/scalatest/scalatest-funsuite_2.13/3.2.19/f.jar'), 'x');
    write(path.join(m2, 'org/scalatest/scalatest-core_2.13/3.2.19/c.jar'), 'x');
    const notFound = resolveScalaTestClasspath({ env: {}, homeDir: home, scalaBinaryVersion: '2.13' });
    assert.equal(notFound.source, 'not-found');
    assert.deepEqual(notFound.jars, []);
    write(path.join(m2, 'org/scalactic/scalactic_2.13/3.2.19/s.jar'), 'x');
    const found = resolveScalaTestClasspath({ env: {}, homeDir: home, scalaBinaryVersion: '2.13' });
    assert.equal(found.source, `cache:${m2}`);
    assert.equal(found.binaryVersion, '2.13');
    assert.equal(found.jars.length, 3);
    // requesting 2.12 falls back to 2.13 jars
    const fallback = resolveScalaTestClasspath({ env: {}, homeDir: home, scalaBinaryVersion: '2.12' });
    assert.equal(fallback.binaryVersion, '2.13');
    assert.equal(fallback.jars.length, 3);
  });

  test('partitionStandaloneScalaFiles exact partition incl dispatcher and javax option', () => {
    const dir = tmpDir();
    const plain = write(path.join(dir, 'Plain.scala'), 'object Plain');
    const akka = write(path.join(dir, 'Akka.scala'), 'import akka.actor.Actor');
    const javax = write(path.join(dir, 'Javax.scala'), 'import javax.inject.Inject');
    const disp = write(path.join(dir, 'Disp.scala'), 'class X(d: AggregateCommandDispatcher)');
    const conv = write(path.join(dir, 'infrastructure/persistence/converters/C.scala'), 'object C');
    assert.deepEqual(partitionStandaloneScalaFiles([plain, akka, javax, disp, conv]),
      { standalone: [plain], sbtFramework: [akka, javax, disp, conv] });
    assert.deepEqual(partitionStandaloneScalaFiles([plain, javax], { allowJavaxInject: true }),
      { standalone: [plain, javax], sbtFramework: [] });
  });
});

// ---------- readmodel-consumers ----------
describe('readmodel-consumers killers', () => {
  function setup(readModels) {
    const aggregates = [
      { name: 'Order', commands: [], events: [
        { name: 'Placed', fields: [{ name: 'total' }, { name: 'buyer' }] },
        { name: 'Shipped', fields: [{ name: 'carrier' }] },
      ] },
      { name: 'Customer', commands: [], events: [
        { name: 'Placed', fields: [{ name: 'email' }] },
      ] },
    ];
    const aggMap = new Map(aggregates.map(a => [a.name, a]));
    const nestedCalls = [];
    const state = {
      consumedEventFields: new Set(), readStateFields: new Set(),
      nested: {
        recordEventPathConsumed: (k, segs) => nestedCalls.push(['event', k, segs]),
        recordStatePathRead: (agg, segs) => nestedCalls.push(['state', agg, segs]),
      },
    };
    collectReadModelConsumers({ aggregates, readModels }, aggMap, state);
    return { state, nestedCalls };
  }

  test('eventField three-part, sourceAggregate two-part, unscoped two-part, one-part subscribed', () => {
    const { state, nestedCalls } = setup([
      { name: 'A', sourceEvents: ['Order.Placed'], fields: [
        { name: 'f1', source: 'eventField: Order.Placed.total.amount' },
        { name: 'f2', source: 'eventField: total' },
        { name: 'f3', source: 'eventField: unknown' },
      ] },
      { name: 'B', sourceAggregate: 'Customer', sourceEvents: [], fields: [
        { name: 'g1', source: 'eventField: Placed.email' },
      ] },
      { name: 'C', sourceEvents: [], fields: [
        { name: 'h1', source: 'eventField: Shipped.carrier' },
        { name: 'h2', source: 'eventField: Placed.total' },
      ] },
    ]);
    assert.deepEqual([...state.consumedEventFields].sort(), [
      'Customer.Placed.email', 'Customer.Placed.total', 'Order.Placed.total',
      'Order.Shipped.carrier',
    ]);
    // f1 marks via three-part path AND subscribed-root match; f2 via subscribed
    // root; h2 (unscoped Placed.total) marks every aggregate owning Placed.
    assert.deepEqual(nestedCalls.filter(c => c[0] === 'event' && c[1] === 'Order.Placed'),
      [['event', 'Order.Placed', ['total', 'amount']],
       ['event', 'Order.Placed', ['total', 'amount']],
       ['event', 'Order.Placed', ['total']],
       ['event', 'Order.Placed', ['total']]]);
  });

  test('stateField scoped/unscoped, derived examples, ignored sources, invalid eventFields throws', () => {
    const { state, nestedCalls } = setup([
      { name: 'A', sourceAggregate: 'Order', sourceEvents: ['Placed'], fields: [
        { name: 's1', source: 'stateField: Customer.balance.amount' },
        { name: 's2', source: 'stateField: status' },
        { name: 'd1', source: 'derived', examples: [
          { event: 'Placed', eventFields: { total: 1, buyer: 'x' } },
          { event: 'Customer.Placed', eventFields: { email: 'e' } },
          { event: 'Missing', eventFields: { nope: 1 } },
          { event: 'Shipped' },
        ] },
        { name: 'x1', source: 'computed: whatever' },
        { name: 'x2' },
        { name: 'x3', source: '   ' },
      ] },
      { name: 'B', sourceEvents: [], fields: [
        { name: 's3', source: 'stateField: orphan' },
        { name: 'd2', source: 'derived: sum', examples: [
          { event: 'Shipped', eventFields: { carrier: 'ups' } }] },
        { name: 'd3', source: 'derived' },
      ] },
    ]);
    assert.deepEqual([...state.readStateFields].sort(), ['Customer.balance', 'Order.status']);
    assert.deepEqual([...state.consumedEventFields].sort(), [
      'Customer.Placed.email', 'Order.Placed.buyer', 'Order.Placed.total',
      'Order.Shipped.carrier',
    ]);
    assert.deepEqual(nestedCalls.filter(c => c[0] === 'state'), [
      ['state', 'Customer', ['balance', 'amount']],
      ['state', 'Order', ['status']],
    ]);
    assert.throws(() => setup([
      { name: 'Bad', sourceEvents: [], fields: [
        { name: 'd', source: 'derived', examples: [{ event: 'Placed', eventFields: [1] }] }] },
    ]), { message: '' });
    assert.throws(() => setup([
      { name: 'Bad', sourceEvents: [], fields: [
        { name: 'd', source: 'derived', examples: [{ event: 'Placed', eventFields: 'x' }] }] },
    ]), { message: '' });
  });

  test('no readModels / no sourceEvents is a no-op', () => {
    const aggregates = [{ name: 'Order', commands: [], events: [] }];
    const state = { consumedEventFields: new Set(), readStateFields: new Set(), nested: undefined };
    collectReadModelConsumers({ aggregates }, new Map([['Order', aggregates[0]]]), state);
    assert.deepEqual([...state.consumedEventFields], []);
    assert.deepEqual([...state.readStateFields], []);
  });
});
