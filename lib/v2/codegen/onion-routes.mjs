// Deterministic HTTP route derivation from Canonical Model v2 application stories & ports.
// Shared across TypeScript interfaces, Scala interfaces, Play conf/routes, and HTTP oracle tests.

export function toSlug(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^A-Za-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '')
    .toLowerCase();
}

export function toCamel(name) {
  if (!name) return '';
  return name[0].toLowerCase() + name.slice(1);
}

export function toPascal(name) {
  return String(name ?? '')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(p => p[0].toUpperCase() + p.slice(1))
    .join('');
}

export function inferHttpMethod(portName, opName) {
  const lowerOp = String(opName ?? '').toLowerCase();
  const lowerPort = String(portName ?? '').toLowerCase();
  if (/^(?:get|list|find|query|read|fetch|describe|lookup|check)/u.test(lowerOp) || lowerPort.endsWith('query')) {
    return 'GET';
  }
  return 'POST';
}

const NON_HTTP_CALLER_KINDS = new Set(['system', 'scheduler']);

function collectBehaviorOperations(beh, storyPascal) {
  const ops = [];
  let hasEventTrigger = false;
  for (const rule of beh.rules ?? []) {
    if (rule.triggerKind === 'event') {
      hasEventTrigger = true;
      continue;
    }
    const op = rule.command || rule.when;
    if (op && !ops.includes(op)) ops.push(op);
  }
  if (ops.length === 0) {
    if (hasEventTrigger) return [];
    ops.push(`${storyPascal}Port.execute`);
  }
  return ops;
}

function extractQueryParamTypes(opDef) {
  const queryParamTypes = {};
  for (const p of opDef?.parameters ?? []) {
    const base = p?.resolvedType?.kind === 'optional' ? p.resolvedType.element : p?.resolvedType;
    if (base?.kind === 'int' || base?.kind === 'bool' || base?.kind === 'decimal') {
      queryParamTypes[p.name] = base.kind;
    }
  }
  return queryParamTypes;
}

function formatRouteAuthz(authz) {
  if (!authz) return null;
  return {
    mode: authz.mode,
    action: authz.action,
    scope: authz.scope ?? null,
    allowedRoles: authz.allowedRoles ?? [],
    policyRef: authz.policyRef ?? null,
    contextParams: authz.contextParams ?? [],
    ...(authz.resource ? { resource: authz.resource } : {}),
    ...(authz.bindPrincipal?.length ? { bindPrincipal: authz.bindPrincipal } : {}),
    ...(authz.requiresEntitlement?.length ? { requiresEntitlement: authz.requiresEntitlement } : {}),
  };
}

function allocateUniqueRoutePath(method, basePath, operation, seen) {
  let path = basePath;
  let key = `${method} ${path}`;
  if (seen.has(key)) {
    if (seen.get(key) === operation) return null;
    let suffix = 2;
    while (seen.has(`${method} ${path}-${suffix}`)) suffix += 1;
    path = `${path}-${suffix}`;
    key = `${method} ${path}`;
  }
  seen.set(key, operation);
  return path;
}

function parseOperationName(operation, storyPascal) {
  const dotIdx = operation.indexOf('.');
  return dotIdx >= 0
    ? { portName: operation.slice(0, dotIdx), opName: operation.slice(dotIdx + 1) }
    : { portName: `${storyPascal}Port`, opName: operation };
}

function isNonHttpRoute(authz, callerKind) {
  return authz?.mode === 'internal-only' || Boolean(callerKind && NON_HTTP_CALLER_KINDS.has(callerKind));
}

function resolveRouteCallerKind(callerKind, authz) {
  if (callerKind) return callerKind;
  return authz?.mode === 'public' ? 'anonymous' : 'human';
}

function buildStoryOperationRoute({ operation, storyName, storySlug, storyPascal, ctxSlug, portOpMap, readModelMap, seen }) {
  const opDef = portOpMap.get(operation) ?? null;
  const callerKind = opDef?.callerKind ?? null;
  const authz = opDef?.authz ?? null;
  if (isNonHttpRoute(authz, callerKind)) return null;
  const { portName, opName } = parseOperationName(operation, storyPascal);
  const method = inferHttpMethod(portName, opName);
  const path = allocateUniqueRoutePath(method, `/api/v1/${ctxSlug}/${toSlug(portName)}/${toSlug(opName)}`, operation, seen);
  if (!path) return null;

  const returnedRm = opDef?.returns ? (readModelMap.get(opDef.returns) ?? null) : null;
  const rowScope = returnedRm?.rowScopeSpec ?? null;
  const queryParamTypes = extractQueryParamTypes(opDef);
  const route = {
    storyName,
    storySlug,
    storyPascal,
    operation,
    portName,
    opName,
    method,
    path,
    callerKind: resolveRouteCallerKind(callerKind, authz),
    authz: formatRouteAuthz(authz),
  };
  if (Object.keys(queryParamTypes).length > 0) route.queryParamTypes = queryParamTypes;
  if (rowScope) route.rowScope = rowScope;
  return route;
}

/**
 * H-04: single predicate for external-PDP conditional emission. The
 * AuthorizationPortImpl stub, its Guice binding in GeneratedBindingsModule,
 * and every pdp injection must agree: no external-pdp route (story or
 * GetState) declared in truth => no stub, no binding, no dangling import.
 */
export function hasExternalPdpRoute(canonicalV2) {
  return deriveStoryHttpRoutes(canonicalV2).some(r => r.authz?.mode === 'external-pdp')
    || deriveStateApiRoutes(canonicalV2).some(r => r.authz?.mode === 'external-pdp');
}

export function deriveStoryHttpRoutes(canonicalV2) {
  const ctxSlug = toSlug(canonicalV2.context || 'core');
  const routes = [];
  const seen = new Map();

  const portOpMap = new Map();
  for (const port of canonicalV2.structures?.ports ?? []) {
    for (const op of port.operations ?? []) {
      portOpMap.set(`${port.name}.${op.name}`, op);
    }
  }
  const readModelMap = new Map((canonicalV2.structures?.readModels ?? []).map(rm => [rm.name, rm]));

  for (const beh of canonicalV2.behaviors ?? []) {
    if (beh.layer !== 'application') continue;
    const storyName = beh.target;
    const storySlug = toSlug(storyName);
    const storyPascal = toPascal(storyName);
    for (const operation of collectBehaviorOperations(beh, storyPascal)) {
      const route = buildStoryOperationRoute({
        operation, storyName, storySlug, storyPascal, ctxSlug, portOpMap, readModelMap, seen,
      });
      if (route) routes.push(route);
    }
  }
  return routes;
}

/** Rule the GetState API falls back to when truth only switches it on: the one the per-aggregate state read always
 *  had — an authenticated caller carrying the tenant header, any role, no ownership check. */
export const LEGACY_STATE_API_AUTHZ = Object.freeze({ mode: 'auth-core', scope: 'tenant' });

function allocateStateApiMethodAndSegment(aggName, usedMethods, usedSegments) {
  const base = String(aggName ?? '').replace(/Aggregate$/u, '');
  let methodName = toCamel(base);
  let routeSegment = toSlug(base);
  if (usedMethods.has(methodName) || usedSegments.has(routeSegment)) {
    methodName = toCamel(aggName);
    routeSegment = toSlug(aggName);
  }
  let suffix = 2;
  while (usedMethods.has(methodName) || usedSegments.has(routeSegment)) {
    methodName = `${toCamel(aggName)}${suffix}`;
    routeSegment = `${toSlug(aggName)}-${suffix}`;
    suffix += 1;
  }
  usedMethods.add(methodName);
  usedSegments.add(routeSegment);
  return { methodName, routeSegment };
}

function buildStateApiAuthz(rule, action) {
  if (!rule) {
    return {
      mode: LEGACY_STATE_API_AUTHZ.mode,
      action,
      scope: LEGACY_STATE_API_AUTHZ.scope,
      allowedRoles: [],
      policyRef: null,
    };
  }
  return {
    mode: rule.mode,
    action,
    scope: rule.scope ?? null,
    allowedRoles: rule.allowedRoles ?? [],
    policyRef: rule.policyRef ?? null,
    ...(rule.resource ? { resource: rule.resource } : {}),
    ...(rule.requiresEntitlement?.length ? { requiresEntitlement: rule.requiresEntitlement } : {}),
  };
}

function resolveAggregateStateApiRule(agg, ctxAuthz, ctxOn) {
  const own = agg.stateApi ?? null;
  const rule = own?.authz ?? (own?.enabled === false ? null : ctxAuthz);
  const enabled = rule !== null || own?.enabled === true || (own?.enabled === undefined && ctxOn);
  return { enabled, rule };
}

/**
 * Routes of the GetState API (one per aggregate: GET /api/v1/<ctx>/aggregates/<agg>/:id). Nothing is derived unless
 * truth opts in: a context-level or per-aggregate `stateApi.enabled: true` serves the legacy rule, a declared
 * `stateApi.authz` rule always generates and wins over the switch. An aggregate's explicit `enabled: false` opts it
 * out unless it declares a rule of its own. Shared by conf/routes, the OpenAPI export and the locked HTTP oracle.
 */
export function deriveStateApiRoutes(canonicalV2) {
  const ctxName = canonicalV2.context || 'core';
  const ctxSlug = toSlug(ctxName);
  const structures = canonicalV2.structures ?? {};
  const ctxDecl = structures.stateApi ?? null;
  const ctxAuthz = ctxDecl?.authz ?? null;
  const ctxOn = ctxDecl?.enabled === true;
  const routes = [];
  const usedMethods = new Set();
  const usedSegments = new Set();
  for (const agg of structures.aggregates ?? []) {
    const { enabled, rule } = resolveAggregateStateApiRule(agg, ctxAuthz, ctxOn);
    if (!enabled) continue;

    const { methodName, routeSegment } = allocateStateApiMethodAndSegment(agg.name, usedMethods, usedSegments);
    const action = rule?.action ?? `${ctxName}:stateApi:${agg.name}`;
    routes.push({
      aggregate: agg.name,
      idField: agg.idField || 'id',
      operation: `${agg.name}.getState`,
      method: 'GET',
      path: `/api/v1/${ctxSlug}/aggregates/${routeSegment}/:id`,
      pathParam: 'id',
      methodName,
      routeSegment,
      callerKind: 'human',
      authzSource: rule ? 'truth' : 'switch',
      authz: buildStateApiAuthz(rule, action),
    });
  }
  return routes;
}
