// Wave-1 Mutation Ratchet: fast, direct unit tests targeting surviving mutants
// across Tier 1 core compiler files (#16).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAuthCoreEndpointCall,
  buildEndpointAuthzSpec,
} from '../lib/v2/targets/scala-play/endpoint-authz-spec.mjs';
import {
  deriveStateApiRoutes,
  deriveStoryHttpRoutes,
  inferHttpMethod,
  LEGACY_STATE_API_AUTHZ,
  toCamel,
  toPascal,
  toSlug,
} from '../lib/v2/codegen/onion-routes.mjs';
import {
  alphaExprKey,
  createSmtContext,
  extractIndexedAccess,
  extractScalarLiteralBounds,
  nestedArraySort,
  nestedSelect,
  substituteBoundVar,
} from '../lib/ears/smt-encoder.mjs';
import { buildVerificationScripts } from '../lib/ears/smt-verification.mjs';
import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import { synthesizeFirstHitWitnesses } from '../lib/v2/first-hit-witness.mjs';
import {
  loadV2Structures,
  parseTypeExpr,
  resolveCanonicalEventFields,
} from '../lib/v2/structure-loader.mjs';

test('endpoint-authz-spec: covers public, anonymous, global/tenant, GET/POST, CSRF and roles matrix', () => {
  // Public via authz.mode === 'public' ignores tenant scope, roles, and CSRF
  const pubGet = {
    method: 'GET',
    callerKind: 'human',
    authz: { mode: 'public', scope: 'tenant', allowedRoles: ['admin'] },
  };
  assert.deepEqual(buildEndpointAuthzSpec(pubGet), {
    requireAuth: false,
    requireTenant: false,
    allowedRoles: [],
    requireCsrf: false,
    internalOnly: false,
  });
  assert.equal(buildAuthCoreEndpointCall(pubGet), 'api.anonymous.read');

  const pubPost = { ...pubGet, method: 'POST' };
  assert.equal(buildEndpointAuthzSpec(pubPost).requireCsrf, false);
  assert.equal(buildAuthCoreEndpointCall(pubPost), 'api.anonymous.write[JsObject]');

  // Public via callerKind === 'anonymous' even when authz.mode !== 'public'
  const anonRoute = {
    method: 'POST',
    callerKind: 'anonymous',
    authz: { mode: 'rbac', scope: 'tenant', allowedRoles: ['user'] },
  };
  assert.deepEqual(buildEndpointAuthzSpec(anonRoute), {
    requireAuth: false,
    requireTenant: false,
    allowedRoles: [],
    requireCsrf: false,
    internalOnly: false,
  });
  assert.equal(buildAuthCoreEndpointCall(anonRoute), 'api.anonymous.write[JsObject]');

  // Authenticated global GET without roles vs with roles
  const globalGetNoRoles = { method: 'GET', authz: { mode: 'rbac', scope: 'global' } };
  assert.deepEqual(buildEndpointAuthzSpec(globalGetNoRoles), {
    requireAuth: true,
    requireTenant: false,
    allowedRoles: [],
    requireCsrf: false,
    internalOnly: false,
  });
  assert.equal(buildAuthCoreEndpointCall(globalGetNoRoles), 'api.global.read()');

  const globalGetRoles = {
    method: 'GET',
    authz: { mode: 'static-roles', scope: 'global', allowedRoles: ['ops', 'auditor'] },
  };
  assert.deepEqual(buildEndpointAuthzSpec(globalGetRoles).allowedRoles, ['ops', 'auditor']);
  assert.equal(buildAuthCoreEndpointCall(globalGetRoles), 'api.global.read("ops", "auditor")');

  // Authenticated tenant POST without roles vs with roles
  const tenantPostNoRoles = { method: 'POST', authz: { mode: 'auth-core', scope: 'tenant' } };
  assert.deepEqual(buildEndpointAuthzSpec(tenantPostNoRoles), {
    requireAuth: true,
    requireTenant: true,
    allowedRoles: [],
    requireCsrf: true,
    internalOnly: false,
  });
  assert.equal(buildAuthCoreEndpointCall(tenantPostNoRoles), 'api.tenant.write[JsObject]()');

  const tenantPostRoles = {
    method: 'POST',
    authz: { mode: 'static-roles', scope: 'tenant', allowedRoles: ['admin'] },
  };
  assert.equal(buildAuthCoreEndpointCall(tenantPostRoles), 'api.tenant.write[JsObject]("admin")');

  // Tenant GET requires tenant but NOT CSRF
  const tenantGet = { method: 'GET', authz: { mode: 'auth-core', scope: 'tenant' } };
  assert.equal(buildEndpointAuthzSpec(tenantGet).requireTenant, true);
  assert.equal(buildEndpointAuthzSpec(tenantGet).requireCsrf, false);
  assert.equal(buildAuthCoreEndpointCall(tenantGet), 'api.tenant.read()');

  // Missing authz defaults to authenticated global route
  const barePost = { method: 'POST' };
  assert.deepEqual(buildEndpointAuthzSpec(barePost), {
    requireAuth: true,
    requireTenant: false,
    allowedRoles: [],
    requireCsrf: true,
    internalOnly: false,
  });
});

test('onion-routes: helpers handle null/empty inputs and HTTP method inference', () => {
  assert.equal(toSlug(null), '');
  assert.equal(toSlug(undefined), '');
  assert.equal(toSlug('OrderItemAPI'), 'order-item-api');
  assert.equal(toCamel(''), '');
  assert.equal(toCamel('OrderItem'), 'orderItem');
  assert.equal(toPascal(null), '');
  assert.equal(toPascal(undefined), '');
  assert.equal(toPascal('order-item_v2'), 'OrderItemV2');

  assert.equal(inferHttpMethod(null, 'createOrder'), 'POST');
  assert.equal(inferHttpMethod('OrderPort', 'getOrder'), 'GET');
  assert.equal(inferHttpMethod('OrderQuery', 'runReport'), 'GET');
  assert.equal(inferHttpMethod('OrderPort', 'submitOrder'), 'POST');
});

test('onion-routes: deriveStoryHttpRoutes handles event triggers, collisions, non-HTTP callers, query types, and rowScope', () => {
  // Missing context, structures, and behaviors default cleanly
  assert.deepEqual(deriveStoryHttpRoutes({}), []);

  const canonical = {
    structures: {
      ports: [
        { name: 'EmptyPort' },
        {
          name: 'OrderPort',
          operations: [
            {
              name: 'getOrder',
              parameters: [
                { name: 'id', resolvedType: { kind: 'string' } },
                { name: 'limit', resolvedType: { kind: 'int' } },
                { name: 'active', resolvedType: { kind: 'bool' } },
                { name: 'minTotal', resolvedType: { kind: 'decimal' } },
                { name: 'optPage', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
              ],
              returns: 'OrderView',
              authz: {
                mode: 'static-roles',
                action: 'order:read',
                scope: 'tenant',
                allowedRoles: ['reader'],
                resource: { type: 'Order', idFrom: 'param.id' },
                bindPrincipal: [{ param: 'userId', from: 'principal.id' }],
              },
            },
            {
              name: 'publicPing',
              authz: { mode: 'public', action: 'ping' },
            },
            {
              name: 'internalSync',
              authz: { mode: 'internal-only', action: 'sync' },
            },
            {
              name: 'cronSweep',
              callerKind: 'scheduler',
              authz: { mode: 'rbac', action: 'sweep' },
            },
            {
              name: 'serviceCall',
              callerKind: 'service',
              authz: { mode: 'rbac', action: 'svc' },
            },
          ],
        },
      ],
      readModels: [
        { name: 'OrderView', rowScopeSpec: { tenantField: 'tenantId' } },
      ],
    },
    behaviors: [
      // Domain behavior must be ignored
      { layer: 'domain', target: 'Order', rules: [{ command: 'PlaceOrder' }] },
      // Event-only story produces zero HTTP routes
      { layer: 'application', target: 'OnOrderPaid', rules: [{ triggerKind: 'event', event: 'OrderPaid' }] },
      // Story with undefined rules falls back to <StoryPascal>Port.execute
      { layer: 'application', target: 'FallbackStory' },
      // Story with duplicate ops, blank op, dotted op, undotted op, non-HTTP ops, public & service ops
      {
        layer: 'application',
        target: 'OrderFlow',
        rules: [
          { command: '' },
          { command: 'OrderPort.getOrder' },
          { command: 'OrderPort.getOrder' },
          { command: 'OrderPort.publicPing' },
          { command: 'OrderPort.internalSync' },
          { command: 'OrderPort.cronSweep' },
          { command: 'OrderPort.serviceCall' },
          { command: 'approve' },
        ],
      },
      // Second story colliding on exact path with different operation name gets -2 suffix
      {
        layer: 'application',
        target: 'OrderFlowClone',
        rules: [
          { command: 'OrderPort.getOrder' }, // exact same op -> skipped
          { command: 'order_port.get_order' }, // same slug, different op -> -2 suffix
        ],
      },
    ],
  };

  const routes = deriveStoryHttpRoutes(canonical);
  const byOp = new Map(routes.map((r) => [r.operation, r]));

  assert.equal(byOp.has('OrderPort.internalSync'), false);
  assert.equal(byOp.has('OrderPort.cronSweep'), false);
  assert.equal(routes.some((r) => r.storyName === 'OnOrderPaid'), false);

  const fallback = byOp.get('FallbackStoryPort.execute');
  assert.ok(fallback);
  assert.equal(fallback.path, '/api/v1/core/fallback-story-port/execute');
  assert.equal(fallback.authz, null);
  assert.equal(fallback.callerKind, 'human');
  assert.equal(Object.hasOwn(fallback, 'queryParamTypes'), false);
  assert.equal(Object.hasOwn(fallback, 'rowScope'), false);

  const getOrder = byOp.get('OrderPort.getOrder');
  assert.equal(getOrder.method, 'GET');
  assert.equal(getOrder.path, '/api/v1/core/order-port/get-order');
  assert.deepEqual(getOrder.queryParamTypes, {
    limit: 'int',
    active: 'bool',
    minTotal: 'decimal',
    optPage: 'int',
  });
  assert.deepEqual(getOrder.rowScope, { tenantField: 'tenantId' });
  assert.deepEqual(getOrder.authz.contextParams, []);
  assert.deepEqual(getOrder.authz.resource, { type: 'Order', idFrom: 'param.id' });
  assert.deepEqual(getOrder.authz.bindPrincipal, [{ param: 'userId', from: 'principal.id' }]);

  const pub = byOp.get('OrderPort.publicPing');
  assert.equal(pub.callerKind, 'anonymous');
  assert.equal(Object.hasOwn(pub.authz, 'resource'), false);
  assert.equal(Object.hasOwn(pub.authz, 'bindPrincipal'), false);

  const svc = byOp.get('OrderPort.serviceCall');
  assert.equal(svc.callerKind, 'service');

  const undotted = byOp.get('approve');
  assert.equal(undotted.portName, 'OrderFlowPort');
  assert.equal(undotted.opName, 'approve');

  const collided = byOp.get('order_port.get_order');
  assert.equal(collided.path, '/api/v1/core/order-port/get-order-2');
});

test('onion-routes: deriveStateApiRoutes covers opt-in precedence, collisions, defaults, and authz formatting', () => {
  // Missing structures/aggregates and explicit enabled:false produce no routes
  assert.deepEqual(deriveStateApiRoutes({}), []);
  assert.deepEqual(
    deriveStateApiRoutes({
      structures: {
        stateApi: { enabled: false },
        aggregates: [{ name: 'Order' }],
      },
    }),
    [],
  );

  // Context switch ON with Aggregate-suffix collision, explicit idField, and per-aggregate opt-out
  const switchRoutes = deriveStateApiRoutes({
    structures: {
      stateApi: { enabled: true },
      aggregates: [
        { name: 'Order', idField: 'orderId' },
        { name: 'OrderAggregate' }, // collides with 'Order' after stripping 'Aggregate' -> falls back to orderAggregate
        { name: 'Hidden', stateApi: { enabled: false } },
      ],
    },
  });
  assert.equal(switchRoutes.length, 2);
  assert.equal(switchRoutes[0].methodName, 'order');
  assert.equal(switchRoutes[0].idField, 'orderId');
  assert.equal(switchRoutes[0].path, '/api/v1/core/aggregates/order/:id');
  assert.deepEqual(switchRoutes[0].authz, {
    mode: LEGACY_STATE_API_AUTHZ.mode,
    action: 'core:stateApi:Order',
    scope: LEGACY_STATE_API_AUTHZ.scope,
    allowedRoles: [],
    policyRef: null,
  });
  assert.equal(switchRoutes[1].methodName, 'orderAggregate');
  assert.equal(switchRoutes[1].routeSegment, 'order-aggregate');
  assert.equal(switchRoutes[1].idField, 'id');

  // Context OFF + per-aggregate enabled:true, per-aggregate authz overriding enabled:false, and context authz with resource
  const ruleRoutes = deriveStateApiRoutes({
    context: 'Billing',
    structures: {
      stateApi: {
        enabled: false,
        authz: { mode: 'static-roles', scope: 'tenant', resource: { type: 'Invoice' } },
      },
      aggregates: [
        { name: 'Invoice' }, // inherits ctxAuthz
        { name: 'OptOut', stateApi: { enabled: false } }, // opts out of ctxAuthz
        {
          name: 'Forced',
          stateApi: {
            enabled: false,
            authz: { mode: 'auth-core', action: 'billing:forced', allowedRoles: ['ops'] },
          },
        },
      ],
    },
  });
  assert.equal(ruleRoutes.length, 2);
  assert.equal(ruleRoutes[0].aggregate, 'Invoice');
  assert.equal(ruleRoutes[0].authz.action, 'Billing:stateApi:Invoice');
  assert.deepEqual(ruleRoutes[0].authz.allowedRoles, []);
  assert.deepEqual(ruleRoutes[0].authz.resource, { type: 'Invoice' });
  assert.equal(ruleRoutes[1].aggregate, 'Forced');
  assert.equal(ruleRoutes[1].authz.action, 'billing:forced');
  assert.deepEqual(ruleRoutes[1].authz.allowedRoles, ['ops']);
  assert.equal(Object.hasOwn(ruleRoutes[1].authz, 'resource'), false);

  // Context completely OFF, per-aggregate enabled:true turns ON legacy rule
  const perAggOn = deriveStateApiRoutes({
    structures: {
      aggregates: [
        { name: 'OffAgg' },
        { name: 'OnAgg', stateApi: { enabled: true } },
      ],
    },
  });
  assert.deepEqual(perAggOn.map((r) => r.aggregate), ['OnAgg']);
  assert.equal(perAggOn[0].authzSource, 'switch');
});

function makeNormalizedSpec(earsText, { boundTypes = {}, externs = [] } = {}) {
  const norm = normalizeEars(parseEars(earsText));
  norm.resolvedSymbols = new Map(
    Object.entries(boundTypes).map(([k, type]) => [`sym::${k}`, { type }]),
  );
  if (externs.length > 0) {
    const extByName = new Map(externs.map((e) => [e.name, e]));
    norm.externs = (norm.externs ?? []).map((e) => ({ ...e, ...(extByName.get(e.name) ?? {}) }));
  }
  return norm;
}

test('smt-encoder: pure helpers (literal bounds, indexed access, alpha key, substitution, model decoding)', () => {
  // Negative decimal + negation + AND merging with one null hi bound
  const andExpr = {
    kind: 'binary',
    op: 'and',
    left: { kind: 'compare', op: '>=', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '-1.25', scale: 2 } },
    right: { kind: 'compare', op: '<=', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '5.00', scale: 2 } },
  };
  assert.deepEqual(extractScalarLiteralBounds(andExpr, 'x', 2), { lo: -125n, hi: 500n });

  // Negated comparison flips > to <=
  const notGt = {
    kind: 'not',
    argument: { kind: 'compare', op: '>', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '3.00', scale: 2 } },
  };
  assert.deepEqual(extractScalarLiteralBounds(notGt, 'x', 2), { lo: null, hi: 300n });

  // Non-literal compare returns empty bounds
  assert.deepEqual(
    extractScalarLiteralBounds(
      { kind: 'compare', op: '>', left: { kind: 'var', name: 'x' }, right: { kind: 'var', name: 'y' } },
      'x',
      0,
    ),
    { lo: null, hi: null },
  );

  // Interval bounds (closed vs open, wrong varName rejected, negated interval rejected)
  const intervalExpr = {
    kind: 'in',
    element: { kind: 'var', name: 'x' },
    target: {
      kind: 'interval',
      min: { kind: 'number', value: '1', scale: 0 },
      max: { kind: 'number', value: '10', scale: 0 },
      leftInclusive: false,
      rightInclusive: true,
    },
  };
  assert.deepEqual(extractScalarLiteralBounds(intervalExpr, 'x', 0), { lo: 2n, hi: 10n });
  assert.deepEqual(extractScalarLiteralBounds(intervalExpr, 'y', 0), { lo: null, hi: null });
  assert.deepEqual(extractScalarLiteralBounds(intervalExpr, 'x', 0, true), { lo: null, hi: null });

  // extractIndexedAccess, nestedArraySort, nestedSelect, alphaExprKey, substituteBoundVar
  assert.equal(extractIndexedAccess(null), null);
  assert.equal(nestedArraySort(2, 'Int'), '(Array Int (Array Int Int))');
  assert.equal(nestedSelect('m', ['k1', 'k2']), '(select (select m k1) k2)');
  assert.equal(alphaExprKey({ kind: 'var', name: 'x' }, 'x'), 'var($0)');
  assert.equal(alphaExprKey({ kind: 'var', name: 'y' }, 'x'), 'var(y)');
  assert.deepEqual(substituteBoundVar({ kind: 'var', name: 'x' }, 'x', 'z'), { kind: 'var', name: 'z' });
  assert.deepEqual(substituteBoundVar({ kind: 'var', name: 'y' }, 'x', 'z'), { kind: 'var', name: 'y' });
});

test('smt-encoder: scale propagation, booleans, host calls, enums, maps, records, quantifiers, and conflict scripts', () => {
  const spec = makeNormalizedSpec(
    [
      'slice Order.Submit',
      'where:',
      '  extern riskService(orderId) as "Risk service lookup"',
      'rules:',
      '  [R1] WHILE amount * rate <= 100.0000 and order.status in {"OPEN", "HOLD"} and order.active == true and order.tags[code] == "VIP" and order.items[code].label == "A" and order.recA == order.recB and riskService(orderId).tier == "GOLD" and host(calcFee, amount) >= 0.00 and host(baseFlag) == false and sum(order.weights) > 0 and forall w in order.weights: w >= 0',
      '       WHEN Submit',
      '       SHALL emit Done',
      '       post:',
      '         order.tags\'[code] = "DONE"',
      '         order.lastStatus\' = order.status',
      '         order.flag\' = false',
      '  [R2] WHILE order.active == false and order.recA != order.recB',
      '       WHEN Submit',
      '       SHALL succeed-empty',
      '  [R3] WHILE amount > 0.00',
      '       WHEN Submit',
      '       SHALL NOT emit Done',
    ].join('\n'),
    {
      boundTypes: {
        'order.status': { kind: 'string' },
        'order.lastStatus': { kind: 'string' },
        'order.active': { kind: 'bool' },
        'order.flag': { kind: 'bool' },
        'order.tags': { kind: 'map', key: { kind: 'string' }, value: { kind: 'string' } },
        'order.items': { kind: 'map', key: { kind: 'string' }, value: { kind: 'record', fields: { label: { kind: 'string' } } } },
        'order.recA': { kind: 'record', fields: { code: { kind: 'string' }, qty: { kind: 'int' } } },
        'order.recB': { kind: 'record', fields: { code: { kind: 'string' }, qty: { kind: 'int' } } },
        'order.weights': { kind: 'sequence', element: { kind: 'int' } },
        orderId: { kind: 'string' },
        amount: { kind: 'decimal', scale: 2 },
        rate: { kind: 'decimal', scale: 2 },
        code: { kind: 'string' },
      },
      externs: [
        {
          name: 'riskService',
          returns: {
            kind: 'record',
            fields: {
              tier: { kind: 'string', enumValues: ['GOLD', 'SILVER'] },
              fee: { kind: 'decimal', scale: 2 },
            },
          },
        },
      ],
    },
  );

  const ctx = createSmtContext(spec);
  // Decimal scale decoding: 0 must format as '0.00' (not '-0.00'), negative as '-1.25'
  const decodedZero = ctx.decodeModel({ v__amount: 0n });
  assert.equal(decodedZero.amount, '0.00');
  const decodedNeg = ctx.decodeModel({ v__amount: -125n });
  assert.equal(decodedNeg.amount, '-1.25');

  // Boolean literals encode faithfully
  assert.equal(ctx.encodeExpr({ kind: 'boolean', value: true }), 'true');
  assert.equal(ctx.encodeExpr({ kind: 'boolean', value: false }), 'false');

  // Host calls with and without args get distinct scaled keys
  const hostWithArgs = ctx.encodeExpr({ kind: 'host', name: 'calcFee', args: [{ kind: 'var', name: 'amount' }] });
  const hostNoArgs = ctx.encodeExpr({ kind: 'host', name: 'baseFlag', args: [] });
  assert.notEqual(hostWithArgs, hostNoArgs);
  assert.match(hostWithArgs, /calcFee/u);

  // Sum + forall without explicit len synthesizes @agg(len:order.weights)
  assert.equal([...ctx.vars.keys()].some((k) => k.includes('agg_len_order_weights')), true);

  // Enum & map propagation
  assert.equal(ctx.vars.get('v__order_status')?.isEnum, true);
  assert.equal(ctx.maps.get('order.tags')?.valIsEnum, true);

  // Conflict jobs detect emit vs succeed-empty AND SHALL emit vs SHALL NOT emit
  const scripts = buildVerificationScripts(spec);
  const conflictPairs = scripts.jobs
    .filter((j) => j.kind === 'conflict')
    .map((j) => j.ruleIds.join(':'))
    .sort();
  assert.equal(conflictPairs.includes('R1:R2'), true);
  assert.equal(conflictPairs.includes('R1:R3'), true);

  // Multiplication scale: scale 2 * scale 2 -> scale 4 (no extra * 100 on 100.0000)
  const r1GuardSmt = ctx.encodeExpr(spec.rules[0].expandedGuard);
  assert.match(r1GuardSmt, /1000000/u);
  assert.match(r1GuardSmt, /\(and \(= v__order_recA_code v__order_recB_code\)/u);
});

test('first-hit-witness: synthesizes decimal, bool, enum, 1D/2D map, extern, optional, sibling-axiom, and shadowed witnesses', () => {
  const spec = makeNormalizedSpec(
    [
      'slice Vault.Adjust',
      'where:',
      '  extern checkGate(id) as "External risk gate"',
      'axioms:',
      '  [AX_NONNEG] ALWAYS vault.balance >= 0.00',
      'rules:',
      '  [R_ACTIVE] WHILE delta > -5.50 and delta <= 10.00 and vault.active == false and vault.tier == "PRO" and k in vault.slots and vault.slots[k] > 1.00 and vault.grid[k][k2] > 0 and checkGate(id).outcome == "ok" and checkGate(id).score >= 50 and vault.optTag != none',
      '             WHEN Adjust',
      '             SHALL emit Updated',
      '             post:',
      '               vault.balance\' = vault.balance + delta',
      '  [R_SHADOWED] WHILE delta > 0.00 and delta <= 5.00 and vault.active == false and vault.tier == "PRO" and k in vault.slots and vault.slots[k] > 1.00 and vault.grid[k][k2] > 0 and checkGate(id).outcome == "ok" and checkGate(id).score >= 50 and vault.optTag != none',
      '               WHEN Adjust',
      '               SHALL emit Done',
      '  [R_FALLBACK] IF vault.active == true THEN SHALL reject request with BLOCKED',
    ].join('\n'),
    {
      boundTypes: {
        'vault.balance': { kind: 'decimal', scale: 2 },
        'vault.active': { kind: 'bool' },
        'vault.tier': { kind: 'string' },
        'vault.slots': { kind: 'map', key: { kind: 'string' }, value: { kind: 'decimal', scale: 2 } },
        'vault.grid': { kind: 'map', key: { kind: 'string' }, value: { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } } },
        'vault.optTag': { kind: 'optional', element: { kind: 'string' } },
        id: { kind: 'string' },
        delta: { kind: 'decimal', scale: 2 },
        k: { kind: 'string' },
        k2: { kind: 'string' },
      },
      externs: [
        {
          name: 'checkGate',
          returns: {
            kind: 'record',
            fields: {
              ok: { kind: 'bool' },
              score: { kind: 'int' },
            },
          },
        },
      ],
    },
  );

  const extraAxiom = {
    kind: 'invariant',
    id: 'AX_SIBLING',
    expandedExpr: {
      kind: 'compare',
      op: '<=',
      left: { kind: 'member', object: { kind: 'var', name: 'vault' }, field: 'balance' },
      right: { kind: 'number', value: '1000.00', scale: 2 },
    },
  };

  const result = synthesizeFirstHitWitnesses(spec, { extraInvariantAxioms: [extraAxiom] });
  assert.equal(result.solverErrors.length, 0);
  assert.equal(result.byRuleId.has('R_ACTIVE'), true);
  assert.equal(result.byRuleId.has('R_FALLBACK'), true);
  assert.equal(result.shadowedRules.some((r) => r.ruleId === 'R_SHADOWED'), true);

  const w = result.byRuleId.get('R_ACTIVE').primary;
  assert.equal(w.scalars['vault.active'], false);
  assert.equal(w.scalars['vault.tier'], 'PRO');
  assert.equal(w.externs.checkGate.outcome, 'ok');
  assert.ok(w.externs.checkGate.fields.score >= 50);
  assert.ok(Object.keys(w.mapEntries['vault.slots'] ?? {}).length >= 1);
  assert.ok(Object.keys(w.mapEntries['vault.grid'] ?? {}).length >= 1);
  assert.ok(result.byRuleId.get('R_ACTIVE').boundaries.length >= 1);
});

test('structure-loader: parseTypeExpr, resolveCanonicalEventFields, and YAML validation gates', () => {
  const diags = [];
  const exactMap = new Map();
  const voMap = new Map();

  assert.deepEqual(parseTypeExpr('String', exactMap, voMap), { kind: 'string', typeName: 'String' });
  const nestedMap = parseTypeExpr('Map[String, Seq[Int]]', exactMap, voMap, { diagnostics: diags });
  assert.equal(nestedMap.kind, 'map');
  assert.equal(nestedMap.value.kind, 'sequence');
  assert.equal(diags.length, 0);

  // Malformed Map and lowercase nominal type report V2_UNKNOWN_TYPE
  assert.equal(parseTypeExpr('Map[String]', exactMap, voMap, { diagnostics: diags }).kind, 'unknown');
  assert.equal(parseTypeExpr('badId', exactMap, voMap, { diagnostics: diags }).kind, 'unknown');
  assert.equal(diags.filter((d) => d.code === 'V2_UNKNOWN_TYPE').length, 2);

  // resolveCanonicalEventFields falls back to producing command parameters
  const agg = {
    commands: [{ name: 'Create', produces: ['Created'], parameters: [{ name: 'id', type: 'String' }] }],
  };
  assert.deepEqual(resolveCanonicalEventFields(agg, { name: 'Created', fields: [] }), [{ name: 'id', type: 'String' }]);
  assert.deepEqual(resolveCanonicalEventFields(agg, { name: 'Orphan', fields: [] }), []);

  // Load a compact temp structure directory exercising loader defaults & error checks
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-loader-ratchet-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'core.yaml'),
      [
        'system: demo',
        'context: billing',
        'roles:',
        '  - name: Admin',
        'stateApi:',
        '  authz:',
        '    mode: static-roles',
        '    resource:',
        '      type: Order',
        '      idFrom: param.wrong',
        'aggregates:',
        '  - name: Order',
        '    stateFields:',
        '      - name: enabled',
        '        type: Bool',
        '        default: false',
        '      - name: secret',
        '        type: String',
        '        sensitivity: INVALID_LEVEL',
        '      - status: String = "NEW"',
        '    commands:',
        '      - name: Place',
        '        parameters:',
        '          - id: String',
        '        produces: [Placed]',
        '    events:',
        '      - name: Placed',
        '        fields:',
        '          - name: ghost',
        '            type: String',
        '            source: state.nonexistent',
        '    deadlines:',
        '      - name: Expire',
        '        after: "1h"',
        '        stateField: nonexistent',
        '        triggerCommand: Place',
        '    relations:',
        '      - target: Order',
        '        viaField: missingField',
        'readModels:',
        '  - name: OrderView',
        '    rowScope:',
        '      kind: tenant',
        '      matchField: missingCol',
        '    fields:',
        '      - name: id',
        '        type: Int',
        '        from: Order.Placed.ghost',
        'ports:',
        '  - name: OrderPort',
        '    operations:',
        '      - name: publicOp',
        '        authz:',
        '          mode: public',
        '          allowedRoles: [GhostRole]',
        '          bindPrincipal:',
        '            - { param: "", from: "" }',
        'sagas:',
        '  - name: BrokenSaga',
        '    triggers: [Order.MissingEvent]',
        '    steps: []',
        'useCases:',
        '  - id: UC1',
        '    name: BadUC',
        '    steps:',
        '      - id: S1',
        '        actor: GhostRole',
        '        aggregate: MissingAgg',
        '        readsView: MissingView',
        '        command: Place',
        'journeys:',
        '  - id: J1',
        '    name: Checkout',
        '    stages:',
        '      - name: Pay',
        '        emotionScore: 9',
        'compliance:',
        '  industry: finance',
        '  obligations:',
        '    - id: OB1',
        '      regulation: GDPR',
        '      summary: Retain audit logs',
        'externContracts:',
        '  - name: mqOut',
        '    protocol:',
        '      transport: mq',
        '      mq:',
        '        channel: "amqp://bad@broker"',
        '        direction: consume',
        '        dlq:',
        '          maxRedeliveries: 0',
        '  - name: sftpIn',
        '    protocol:',
        '      transport: sftp',
        '      verification:',
        '        verifiedAt: "2026-12-01"',
        '      sftp:',
        '        remotePath: "/in"',
        '        op: list',
        '  - name: httpApi',
        '    protocol:',
        '      transport: http',
        '      endpoint: { method: GET, path: "/v1/ping" }',
        '      retries: { maxAttempts: 2 }',
        '      outcomeMapping: []',
      ].join('\n'),
      'utf8',
    );

    const loaded = loadV2Structures(tmpDir, { strictExternProtocol: true });
    const codes = new Set(loaded.diagnostics.map((d) => d.code));
    assert.equal(loaded.system, 'demo');
    assert.equal(loaded.structures.aggregates[0].stateFields[0].defaultValue, false);
    assert.equal(loaded.structures.aggregates[0].deadlines.length, 1);
    assert.equal(loaded.structures.ports[0].operations[0].callerKind, 'anonymous');
    assert.equal(loaded.structures.compliance.obligations[0].legalSignoff, 'pending-counsel');
    assert.equal(loaded.structures.externContracts.find((e) => e.name === 'sftpIn')?.protocol?.verification?.verifiedAt, '2026-12-01');
    assert.equal(codes.has('V2_STATE_API'), true);
    assert.equal(loaded.diagnostics.some((d) => /INVALID_LEVEL/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /nonexistent/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /missingField/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /missingCol/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /GhostRole/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /MissingEvent/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /MissingAgg/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /MissingView/u.test(d.message)), true);
    assert.equal(loaded.diagnostics.some((d) => /emotionScore|1\.\.5|1-5/iu.test(d.message)), true);
    assert.equal(
      codes.has('V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ') || codes.has('V2_EXTERN_PROTOCOL_MQ_BROKER_IN_CHANNEL') || loaded.diagnostics.some((d) => /MQ|dlq|channel/iu.test(d.message)),
      true,
      `expected MQ protocol diagnostics, got: ${JSON.stringify(loaded.diagnostics.map((d) => d.code))}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
