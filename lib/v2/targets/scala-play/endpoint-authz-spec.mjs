// Authn/authz contract of one Play route as the Endpoint DSL enforces it. Kept apart from the emitters so that the
// business routes, the opt-in GetState API and the tools all build a route's gate from the same two functions.

/**
 * Authn/authz contract of one route as enforced by the Play Endpoint DSL. Single source for the Play shell
 * (which builder a route uses) and for the locked HTTP oracle (which spec it must prove).
 */
export function buildEndpointAuthzSpec(route) {
  const mode = route.authz?.mode ?? 'rbac';
  const isPublic = mode === 'public' || route.callerKind === 'anonymous';
  return {
    // H-04 fail-closed: internal-only operations must never be reachable over HTTP;
    // the spec carries the flag so EndpointAuthz.decide denies external callers outright
    // instead of empty allowedRoles silently meaning "any authenticated caller".
    internalOnly: mode === 'internal-only',
    requireAuth: !isPublic,
    requireTenant: !isPublic && (route.authz?.scope ?? 'global') === 'tenant',
    allowedRoles: isPublic ? [] : (route.authz?.allowedRoles ?? []),
    requireCsrf: !isPublic && route.method !== 'GET',
  };
}

/** Endpoint DSL call (the gate of the Play shell) that enforces `buildEndpointAuthzSpec(route)`. */
export function buildAuthCoreEndpointCall(route) {
  const spec = buildEndpointAuthzSpec(route);
  const roles = spec.allowedRoles.map(r => JSON.stringify(r)).join(', ');
  if (!spec.requireAuth) return route.method === 'GET' ? 'api.anonymous.read' : 'api.anonymous.write[JsObject]';
  const scopeApi = spec.requireTenant ? 'api.tenant' : 'api.global';
  if (route.method === 'GET') {
    return roles ? `${scopeApi}.read(${roles})` : `${scopeApi}.read()`;
  }
  return roles ? `${scopeApi}.write[JsObject](${roles})` : `${scopeApi}.write[JsObject]()`;
}
