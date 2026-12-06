// Locked executable interfaces/ HTTP oracle emitter for Canonical Model v2.
// - TypeScript (node:http + fetch) and the `scala` onion target (BootstrapModule + HttpRouter) keep their own kernel.
// - scala-cqrs-play-service-v2 has ONE HTTP adapter (the Play controller family): its oracle drives the exact seams
//   production uses (EndpointAuthz.decide, per-story interfaces/http cores, PrincipalBinding, ServiceHealth).
import { createHash } from 'node:crypto';
import { materializeApplicationWitness } from './witness-materialize.mjs';
import { deriveStateApiRoutes, deriveStoryHttpRoutes, toCamel, toPascal, toSlug } from '../codegen/onion-routes.mjs';
import {
  renderScalaExternOutcomeLiteral,
  renderStrictExternParamSig,
  renderStrictExternReturnSig,
} from '../targets/scala-play/scala-domain.mjs';
import { buildEndpointAuthzSpec } from '../targets/scala-play/api-auth.mjs';

function mapRejectionStatus(code) {
  const upper = String(code ?? '').toUpperCase();
  if (upper.includes('UNAUTHORIZED') || upper.includes('CSRF') || upper.includes('AUTH')) return 401;
  if (upper.includes('FORBIDDEN')) return 403;
  if (upper.includes('CONFLICT') || upper.includes('ALREADY')) return 409;
  if (upper.includes('NOT_FOUND') || upper.includes('UNKNOWN')) return 404;
  return 400;
}

function scalaAnyLiteral(v) {
  if (v === null || v === undefined) return '""';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    return Number.isInteger(v) ? `${v}L` : `BigDecimal(${JSON.stringify(String(v))})`;
  }
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return 'Seq.empty[Any]';
    return `Seq[Any](${v.map(scalaAnyLiteral).join(', ')})`;
  }
  if (typeof v === 'object') {
    const entries = Object.entries(v).map(([k, val]) => `${JSON.stringify(k)} -> ${scalaAnyLiteral(val)}`);
    if (entries.length === 0) return 'Map.empty[String, Any]';
    return `Map[String, Any](${entries.join(', ')})`;
  }
  return JSON.stringify(String(v));
}

function pickRepresentativeCases(behavior, routes) {
  const storyRoutes = routes.filter(r => r.storyName === behavior.target);
  const routeByOp = new Map(storyRoutes.map(r => [r.operation, r]));
  const picked = [];
  let hasAccept = false;
  let hasReject = false;

  for (const sc of behavior.testIr?.scenarios ?? []) {
    if (sc.kind === 'bmc') continue;
    const route = routeByOp.get(sc.command);
    if (!route) continue;
    for (const ex of sc.examples ?? []) {
      const rejectAct = (ex.actions ?? []).find(a => a.kind === 'reject' && a.modality === 'SHALL');
      if (rejectAct && !hasReject) {
        picked.push({ route, ex, rejectAct });
        hasReject = true;
      } else if (!rejectAct && !hasAccept) {
        picked.push({ route, ex, rejectAct: null });
        hasAccept = true;
      }
      if (hasAccept && hasReject) break;
    }
    if (hasAccept && hasReject) break;
  }
  return picked;
}

function toUpperSnake(name) {
  return toSlug(name).replaceAll('-', '_').toUpperCase();
}

function buildAuthzSampleBody(route, ownerValue) {
  const body = {};
  const res = route.authz?.resource;
  if (res?.idFrom?.startsWith('param.')) {
    body[res.idFrom.slice(6)] = 'res-1';
  }
  for (const ent of route.authz?.requiresEntitlement ?? []) {
    if (ent.matchParam) body[ent.matchParam] = 'sample-scope';
  }
  if (res?.ownerField && ownerValue !== undefined) {
    body.stateSnapshot = { [res.ownerField]: ownerValue };
  }
  return body;
}

function buildAuthzSampleEntitlements(route, payload = null) {
  const grants = [];
  for (const ent of route.authz?.requiresEntitlement ?? []) {
    if (ent.matchParam) {
      const val = payload && payload[ent.matchParam] !== undefined && payload[ent.matchParam] !== null && String(payload[ent.matchParam]) !== ''
        ? String(payload[ent.matchParam])
        : 'sample-scope';
      grants.push(`${ent.code}:${val}`);
    } else {
      grants.push(ent.code);
    }
  }
  return grants;
}

function buildTsPrincipalLiteral(id, role, route, { includeEntitlements = true, payload = null } = {}) {
  const res = route.authz?.resource;
  const key = res?.ownerPrincipalKey ?? 'id';
  const tenantPart = key === 'tenantId' ? `, tenantId: ${JSON.stringify(id)}` : ', tenantId: "t-1"';
  const attrPart = (key !== 'id' && key !== 'tenantId')
    ? `, attributes: { ${JSON.stringify(key)}: ${JSON.stringify(id)} }`
    : '';
  const ents = includeEntitlements ? buildAuthzSampleEntitlements(route, payload) : [];
  const entPart = ents.length > 0 ? `, entitlements: ${JSON.stringify(ents)}` : '';
  return `({ id: ${JSON.stringify(id)}, roles: [${JSON.stringify(role)}]${tenantPart}${attrPart}${entPart} })`;
}

function buildScalaPrincipalExpr(id, role, route, { includeEntitlements = true, payload = null } = {}) {
  const res = route.authz?.resource;
  const key = res?.ownerPrincipalKey ?? 'id';
  const tenantExpr = key === 'tenantId' ? `Some(${JSON.stringify(id)})` : 'Some("t-1")';
  const attrExpr = (key !== 'id' && key !== 'tenantId')
    ? `Map[String, Any](${JSON.stringify(key)} -> ${JSON.stringify(id)})`
    : 'Map.empty';
  const ents = includeEntitlements ? buildAuthzSampleEntitlements(route, payload) : [];
  const entExpr = ents.length > 0 ? `Set(${ents.map(e => JSON.stringify(e)).join(', ')})` : 'Set.empty';
  return `Principal(${JSON.stringify(id)}, Set(${JSON.stringify(role)}), tenantId = ${tenantExpr}, attributes = ${attrExpr}, entitlements = ${entExpr})`;
}

function routeNeedsPdp(route) {
  const mode = route?.authz?.mode;
  if (mode === 'external-pdp') return true;
  if (mode === 'resource-policy') {
    return Boolean(route.authz?.policyRef) || !route.authz?.resource?.ownerField;
  }
  return false;
}

function buildQuerySuffix(params) {
  const qs = Object.entries(params ?? {})
    .filter(([k, v]) => k !== 'stateSnapshot' && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return qs ? `?${qs}` : '';
}

function emitTsAuthzMatrixTests(canonicalV2, routes, lines) {
  if (canonicalV2.testing?.layers?.interfaces?.verifyAuthzMatrix === false) return;
  const authzRoutes = routes.filter(r => r.authz);
  if (authzRoutes.length === 0) return;

  for (const r of authzRoutes) {
    const prefix = `AUTHZ_${toUpperSnake(r.portName)}_${toUpperSnake(r.opName)}`;
    const mode = r.authz.mode;
    const sampleOkBody = buildAuthzSampleBody(r, 'ok-user');
    const urlPath = r.method === 'GET' ? `${r.path}${buildQuerySuffix(sampleOkBody)}` : r.path;
    const reqInit = r.method === 'POST'
      ? `{ method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(sampleOkBody))} }`
      : `{ method: ${JSON.stringify(r.method)} }`;
    const allowPdpArg = routeNeedsPdp(r) ? ', { decide: () => true }' : '';

    if (mode === 'public') {
      lines.push(`// @CoArisingSpec(id="${prefix}_PUBLIC", witness="http-authz-public")`);
      lines.push(`test(${JSON.stringify(`[${prefix}_PUBLIC] ${r.method} ${r.path} public route bypasses auth`)}, async () => {`);
      lines.push('  const auth = createRoleBasedAuthority(() => null);');
      lines.push('  await withBareRouter(async baseUrl => {');
      lines.push(`    const res = await fetch(\`\${baseUrl}${r.path}\`, ${reqInit});`);
      lines.push('    assert.notEqual(res.status, 401);');
      lines.push('    assert.notEqual(res.status, 403);');
      lines.push('  }, auth);');
      lines.push('});');
      lines.push('');
      continue;
    }

    // 401 Unauthenticated
    lines.push(`// @CoArisingSpec(id="${prefix}_401", witness="http-authz-401")`);
    lines.push(`test(${JSON.stringify(`[${prefix}_401] ${r.method} ${r.path} unauthenticated -> 401`)}, async () => {`);
    lines.push('  const auth = createRoleBasedAuthority(() => null);');
    lines.push('  await withBareRouter(async baseUrl => {');
    lines.push(`    const res = await fetch(\`\${baseUrl}${r.path}\`, ${reqInit});`);
    lines.push('    assert.equal(res.status, 401);');
    lines.push('    const json = await res.json() as Record<string, unknown>;');
    lines.push('    assert.equal(json.code, "NOT_AUTHENTICATED");');
    lines.push('  }, auth);');
    lines.push('});');
    lines.push('');

    if (mode === 'external-pdp') {
      const expectedAction = r.authz.action ?? r.operation;
      const expectedPolicy = r.authz.policyRef ?? null;
      const expectedResType = r.authz.resource?.type ?? null;
      lines.push(`// @CoArisingSpec(id="${prefix}_403_PDP_DENY", witness="http-authz-pdp-deny")`);
      lines.push(`test(${JSON.stringify(`[${prefix}_403_PDP_DENY] ${r.method} ${r.path} external PDP deny -> 403`)}, async () => {`);
      lines.push('  const auth = createRoleBasedAuthority(() => ({ id: "pdp-user", roles: ["member"], tenantId: "t-1" }), { decide: () => false });');
      lines.push('  await withBareRouter(async baseUrl => {');
      lines.push(`    const res = await fetch(\`\${baseUrl}${r.path}\`, ${reqInit});`);
      lines.push('    assert.equal(res.status, 403);');
      lines.push('    const json = await res.json() as Record<string, unknown>;');
      lines.push('    assert.equal(json.code, "NOT_AUTHORIZED");');
      lines.push('  }, auth);');
      lines.push('});');
      lines.push('');

      lines.push(`// @CoArisingSpec(id="${prefix}_ALLOW_PDP", witness="http-authz-pdp-allow")`);
      lines.push(`test(${JSON.stringify(`[${prefix}_ALLOW_PDP] ${r.method} ${r.path} external PDP allow passes PEP`)}, async () => {`);
      lines.push('  let seenAction = "";');
      lines.push('  let seenPolicy: string | undefined;');
      if (expectedResType) {
        lines.push('  let seenResourceType: string | undefined;');
      }
      lines.push('  const auth = createRoleBasedAuthority(');
      lines.push('    () => ({ id: "pdp-user", roles: ["member"], tenantId: "t-1" }),');
      lines.push(expectedResType
        ? '    { decide: q => { seenAction = q.action; seenPolicy = q.policyRef; seenResourceType = q.resource?.type; return true; } },'
        : '    { decide: q => { seenAction = q.action; seenPolicy = q.policyRef; return true; } },');
      lines.push('  );');
      lines.push('  await withBareRouter(async baseUrl => {');
      lines.push(`    const res = await fetch(\`\${baseUrl}${r.path}\`, ${reqInit});`);
      lines.push('    assert.notEqual(res.status, 401);');
      lines.push('    assert.notEqual(res.status, 403);');
      lines.push(`    assert.equal(seenAction, ${JSON.stringify(expectedAction)});`);
      if (expectedPolicy) {
        lines.push(`    assert.equal(seenPolicy, ${JSON.stringify(expectedPolicy)});`);
      }
      if (expectedResType) {
        lines.push(`    assert.equal(seenResourceType, ${JSON.stringify(expectedResType)});`);
      }
      lines.push('  }, auth);');
      lines.push('});');
      lines.push('');
    } else {
      const allowedRole = (r.authz.allowedRoles ?? [])[0] ?? 'member';
      if ((r.authz.allowedRoles ?? []).length > 0) {
        lines.push(`// @CoArisingSpec(id="${prefix}_403_ROLE", witness="http-authz-403-role")`);
        lines.push(`test(${JSON.stringify(`[${prefix}_403_ROLE] ${r.method} ${r.path} forbidden role -> 403`)}, async () => {`);
        lines.push(`  const auth = createRoleBasedAuthority(() => ${buildTsPrincipalLiteral('ok-user', '__forbidden_role__', r)});`);
        lines.push('  await withBareRouter(async baseUrl => {');
        lines.push(`    const res = await fetch(\`\${baseUrl}${r.path}\`, ${reqInit});`);
        lines.push('    assert.equal(res.status, 403);');
        lines.push('    const json = await res.json() as Record<string, unknown>;');
        lines.push('    assert.equal(json.code, "NOT_AUTHORIZED");');
        lines.push('  }, auth);');
        lines.push('});');
        lines.push('');

        lines.push(`// @CoArisingSpec(id="${prefix}_ALLOW_ROLE", witness="http-authz-allow-role")`);
        lines.push(`test(${JSON.stringify(`[${prefix}_ALLOW_ROLE] ${r.method} ${r.path} allowed role ${allowedRole} passes PEP`)}, async () => {`);
        lines.push(`  const auth = createRoleBasedAuthority(() => ${buildTsPrincipalLiteral('ok-user', allowedRole, r)}${allowPdpArg});`);
        lines.push('  await withBareRouter(async baseUrl => {');
        lines.push(`    const res = await fetch(\`\${baseUrl}${urlPath}\`, ${reqInit});`);
        lines.push('    assert.notEqual(res.status, 401);');
        lines.push('    assert.notEqual(res.status, 403);');
        lines.push('  }, auth);');
        lines.push('});');
        lines.push('');
      }

      if (r.authz.resource?.ownerField && r.method === 'POST') {
        const idorBody = buildAuthzSampleBody(r, 'other-user-victim');
        const idorInit = `{ method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(idorBody))} }`;
        lines.push(`// @CoArisingSpec(id="${prefix}_403_IDOR", witness="http-authz-403-idor")`);
        lines.push(`test(${JSON.stringify(`[${prefix}_403_IDOR] ${r.method} ${r.path} cross-owner resource access -> 403 FORBIDDEN_RESOURCE`)}, async () => {`);
        lines.push(`  const auth = createRoleBasedAuthority(() => ${buildTsPrincipalLiteral('ok-user', allowedRole, r)}${allowPdpArg});`);
        lines.push('  await withBareRouter(async baseUrl => {');
        lines.push(`    const res = await fetch(\`\${baseUrl}${urlPath}\`, ${idorInit});`);
        lines.push('    assert.equal(res.status, 403);');
        lines.push('    const json = await res.json() as Record<string, unknown>;');
        lines.push('    assert.equal(json.code, "FORBIDDEN_RESOURCE");');
        lines.push('  }, auth);');
        lines.push('});');
        lines.push('');
      }

      if ((r.authz.requiresEntitlement ?? []).length > 0) {
        lines.push(`// @CoArisingSpec(id="${prefix}_403_ENTITLEMENT", witness="http-authz-403-entitlement")`);
        lines.push(`test(${JSON.stringify(`[${prefix}_403_ENTITLEMENT] ${r.method} ${r.path} missing entitlement -> 403 ENTITLEMENT_REQUIRED`)}, async () => {`);
        lines.push(`  const auth = createRoleBasedAuthority(() => ${buildTsPrincipalLiteral('ok-user', allowedRole, r, { includeEntitlements: false })}${allowPdpArg});`);
        lines.push('  await withBareRouter(async baseUrl => {');
        lines.push(`    const res = await fetch(\`\${baseUrl}${urlPath}\`, ${reqInit});`);
        lines.push('    assert.equal(res.status, 403);');
        lines.push('    const json = await res.json() as Record<string, unknown>;');
        lines.push('    assert.equal(json.code, "ENTITLEMENT_REQUIRED");');
        lines.push('  }, auth);');
        lines.push('});');
        lines.push('');
      }
    }

    if (r.method === 'POST') {
      const csrfRole = (r.authz.allowedRoles ?? [])[0] ?? '*';
      const pdpArg = routeNeedsPdp(r) ? '{ decide: () => true }' : 'undefined';
      lines.push(`// @CoArisingSpec(id="${prefix}_403_CSRF", witness="http-authz-csrf")`);
      lines.push(`test(${JSON.stringify(`[${prefix}_403_CSRF] POST ${r.path} invalid CSRF -> 403 CSRF_INVALID`)}, async () => {`);
      lines.push(`  const auth = createRoleBasedAuthority(() => ${buildTsPrincipalLiteral('ok-user', csrfRole, r)}, ${pdpArg}, () => false);`);
      lines.push('  await withBareRouter(async baseUrl => {');
      lines.push(`    const res = await fetch(\`\${baseUrl}${urlPath}\`, ${reqInit});`);
      lines.push('    assert.equal(res.status, 403);');
      lines.push('    const json = await res.json() as Record<string, unknown>;');
      lines.push('    assert.equal(json.code, "CSRF_INVALID");');
      lines.push('  }, auth);');
      lines.push('});');
      lines.push('');
    }
  }
}

function emitScalaAuthzMatrixTests(canonicalV2, routes, packageName, lines, bootstrapObject = 'BootstrapModule') {
  if (canonicalV2.testing?.layers?.interfaces?.verifyAuthzMatrix === false) return;
  const authzRoutes = routes.filter(r => r.authz);
  if (authzRoutes.length === 0) return;

  for (const r of authzRoutes) {
    const prefix = `AUTHZ_${toUpperSnake(r.portName)}_${toUpperSnake(r.opName)}`;
    const mode = r.authz.mode;
    const sampleOkBody = buildAuthzSampleBody(r, 'ok-user');
    const sampleSnap = sampleOkBody.stateSnapshot ?? {};
    const { stateSnapshot: _snap, ...plainBody } = sampleOkBody;
    const reqExpr = `HttpRequest(${JSON.stringify(r.method)}, ${JSON.stringify(r.path)}, body = ${scalaAnyLiteral(plainBody)}, stateSnapshot = ${scalaAnyLiteral(sampleSnap)})`;

    if (mode === 'public') {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_PUBLIC", witness="http-authz-public")`,
        `  test(${JSON.stringify(`[${prefix}_PUBLIC] ${r.method} ${r.path} public route bypasses auth`)}) {`,
        '    val auth = new RoleBasedAuthority(_ => None)',
        `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
        `    val res = rt.router.route(${reqExpr})`,
        '    assert(res.status != 401 && res.status != 403)',
        '  }',
        '',
      );
      continue;
    }

    lines.push(
      `  // @CoArisingSpec(id="${prefix}_401", witness="http-authz-401")`,
      `  test(${JSON.stringify(`[${prefix}_401] ${r.method} ${r.path} unauthenticated -> 401`)}) {`,
      '    val auth = new RoleBasedAuthority(_ => None)',
      `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
      `    val res = rt.router.route(${reqExpr})`,
      '    assert(res.status == 401)',
      '    assert(res.body.get("code").contains("NOT_AUTHENTICATED"))',
      '  }',
      '',
    );

    if (mode === 'external-pdp') {
      const expectedAction = r.authz.action ?? r.operation;
      const expectedPolicy = r.authz.policyRef ?? null;
      const expectedResType = r.authz.resource?.type ?? null;
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_PDP_DENY", witness="http-authz-pdp-deny")`,
        `  test(${JSON.stringify(`[${prefix}_403_PDP_DENY] ${r.method} ${r.path} external PDP deny -> 403`)}) {`,
        '    val denyPdp = new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = false }',
        '    val auth = new RoleBasedAuthority(_ => Some(Principal("pdp-user", Set("member"), Some("t-1"))), pdp = Some(denyPdp))',
        `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
        `    val res = rt.router.route(${reqExpr})`,
        '    assert(res.status == 403)',
        '    assert(res.body.get("code").contains("NOT_AUTHORIZED"))',
        '  }',
        '',
        `  // @CoArisingSpec(id="${prefix}_ALLOW_PDP", witness="http-authz-pdp-allow")`,
        `  test(${JSON.stringify(`[${prefix}_ALLOW_PDP] ${r.method} ${r.path} external PDP allow passes PEP`)}) {`,
        '    var seenAction = ""',
        '    var seenPolicy: Option[String] = None',
      );
      if (expectedResType) {
        lines.push('    var seenResourceType: Option[String] = None');
      }
      lines.push(
        '    val allowPdp = new AuthorizationPort {',
        expectedResType
          ? '      override def decide(q: AuthzDecisionQuery): Boolean = { seenAction = q.action; seenPolicy = q.policyRef; seenResourceType = q.resource.map(_.resourceType); true }'
          : '      override def decide(q: AuthzDecisionQuery): Boolean = { seenAction = q.action; seenPolicy = q.policyRef; true }',
        '    }',
        '    val auth = new RoleBasedAuthority(_ => Some(Principal("pdp-user", Set("member"), Some("t-1"))), pdp = Some(allowPdp))',
        `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
        `    val res = rt.router.route(${reqExpr})`,
        '    assert(res.status != 401 && res.status != 403)',
        `    assert(seenAction == ${JSON.stringify(expectedAction)})`,
      );
      if (expectedPolicy) {
        lines.push(`    assert(seenPolicy.contains(${JSON.stringify(expectedPolicy)}))`);
      }
      if (expectedResType) {
        lines.push(`    assert(seenResourceType.contains(${JSON.stringify(expectedResType)}))`);
      }
      lines.push('  }', '');
    } else {
      const allowedRole = (r.authz.allowedRoles ?? [])[0] ?? 'member';
      const scalaAllowPdp = routeNeedsPdp(r)
        ? ', pdp = Some(new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = true })'
        : '';
      if ((r.authz.allowedRoles ?? []).length > 0) {
        lines.push(
          `  // @CoArisingSpec(id="${prefix}_403_ROLE", witness="http-authz-403-role")`,
          `  test(${JSON.stringify(`[${prefix}_403_ROLE] ${r.method} ${r.path} forbidden role -> 403`)}) {`,
          `    val auth = new RoleBasedAuthority(_ => Some(${buildScalaPrincipalExpr('ok-user', '__forbidden_role__', r)})${scalaAllowPdp})`,
          `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
          `    val res = rt.router.route(${reqExpr})`,
          '    assert(res.status == 403)',
          '    assert(res.body.get("code").contains("NOT_AUTHORIZED"))',
          '  }',
          '',
          `  // @CoArisingSpec(id="${prefix}_ALLOW_ROLE", witness="http-authz-allow-role")`,
          `  test(${JSON.stringify(`[${prefix}_ALLOW_ROLE] ${r.method} ${r.path} allowed role ${allowedRole} passes PEP`)}) {`,
          `    val auth = new RoleBasedAuthority(_ => Some(${buildScalaPrincipalExpr('ok-user', allowedRole, r)})${scalaAllowPdp})`,
          `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
          `    val res = rt.router.route(${reqExpr})`,
          '    assert(res.status != 401 && res.status != 403)',
          '  }',
          '',
        );
      }

      if (r.authz.resource?.ownerField) {
        const idorSnap = { [r.authz.resource.ownerField]: 'other-user-victim' };
        const idorReqExpr = `HttpRequest(${JSON.stringify(r.method)}, ${JSON.stringify(r.path)}, body = ${scalaAnyLiteral(plainBody)}, stateSnapshot = ${scalaAnyLiteral(idorSnap)})`;
        lines.push(
          `  // @CoArisingSpec(id="${prefix}_403_IDOR", witness="http-authz-403-idor")`,
          `  test(${JSON.stringify(`[${prefix}_403_IDOR] ${r.method} ${r.path} cross-owner resource access -> 403 FORBIDDEN_RESOURCE`)}) {`,
          `    val auth = new RoleBasedAuthority(_ => Some(${buildScalaPrincipalExpr('ok-user', allowedRole, r)})${scalaAllowPdp})`,
          `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
          `    val res = rt.router.route(${idorReqExpr})`,
          '    assert(res.status == 403)',
          '    assert(res.body.get("code").contains("FORBIDDEN_RESOURCE"))',
          '  }',
          '',
        );
      }

      if ((r.authz.requiresEntitlement ?? []).length > 0) {
        lines.push(
          `  // @CoArisingSpec(id="${prefix}_403_ENTITLEMENT", witness="http-authz-403-entitlement")`,
          `  test(${JSON.stringify(`[${prefix}_403_ENTITLEMENT] ${r.method} ${r.path} missing entitlement -> 403 ENTITLEMENT_REQUIRED`)}) {`,
          `    val auth = new RoleBasedAuthority(_ => Some(${buildScalaPrincipalExpr('ok-user', allowedRole, r, { includeEntitlements: false })})${scalaAllowPdp})`,
          `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
          `    val res = rt.router.route(${reqExpr})`,
          '    assert(res.status == 403)',
          '    assert(res.body.get("code").contains("ENTITLEMENT_REQUIRED"))',
          '  }',
          '',
        );
      }
    }

    if (r.method === 'POST') {
      const csrfRole = (r.authz.allowedRoles ?? [])[0] ?? '*';
      const pdpPart = routeNeedsPdp(r)
        ? ', pdp = Some(new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = true })'
        : '';
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_CSRF", witness="http-authz-csrf")`,
        `  test(${JSON.stringify(`[${prefix}_403_CSRF] POST ${r.path} invalid CSRF -> 403 CSRF_INVALID`)}) {`,
        `    val auth = new RoleBasedAuthority(_ => Some(${buildScalaPrincipalExpr('ok-user', csrfRole, r)})${pdpPart}, csrfFn = _ => false)`,
        `    val rt = ${bootstrapObject}.createRuntime(authority = auth)`,
        `    val res = rt.router.route(${reqExpr})`,
        '    assert(res.status == 403)',
        '    assert(res.body.get("code").contains("CSRF_INVALID"))',
        '  }',
        '',
      );
    }
  }
}

export function emitExecutableTsInterfacesSpec(canonicalV2) {
  const routes = deriveStoryHttpRoutes(canonicalV2);
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');

  const lines = [
    '// LOCKED EXECUTABLE INTERFACES HTTP ORACLE — GENERATED BY co-arising 2.0 (DO NOT MODIFY)',
    `// canonicalSha256: ${canonicalV2.canonicalSha256}`,
    '// layer: interfaces | tests live HTTP router, controllers, Authz PEP/PDP matrix, and DI bootstrap',
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { createHttpServer } from "../../generated-scaffold/ts/modules/bootstrap.ts";',
    'import { createRoleBasedAuthority } from "../../generated-scaffold/ts/interfaces/api/dto.ts";',
  ];

  for (const beh of appBehaviors) {
    const slug = toSlug(beh.target);
    const handlerVar = `${toCamel(toPascal(beh.target))}Handler`;
    lines.push(`import { ${handlerVar} } from "../../handwritten/${slug}.cloze.ts";`);
  }

  lines.push('');
  lines.push('async function withServer<T>(externOverrides: Record<string, Record<string, () => boolean>>, fn: (baseUrl: string) => Promise<T>, authority?: unknown, loadStateSnapshot?: () => Readonly<Record<string, unknown>>): Promise<T> {');
  lines.push('  const handlers = {');
  for (const beh of appBehaviors) {
    lines.push(`    ${JSON.stringify(beh.target)}: ${toCamel(toPascal(beh.target))}Handler,`);
  }
  lines.push('  };');
  lines.push('  const { server } = createHttpServer({ handlers, externOverrides: externOverrides as never, authority: authority as never, ...(loadStateSnapshot ? { loadStateSnapshot } : {}) });');
  lines.push('  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));');
  lines.push('  const addr = server.address();');
  lines.push('  const port = typeof addr === "object" && addr ? addr.port : 0;');
  lines.push('  try {');
  lines.push('    return await fn(`http://127.0.0.1:${port}`);');
  lines.push('  } finally {');
  lines.push('    server.closeAllConnections?.();');
  lines.push('    await new Promise<void>(resolve => server.close(() => resolve()));');
  lines.push('  }');
  lines.push('}');
  lines.push('');

  lines.push('async function withBareRouter<T>(fn: (baseUrl: string) => Promise<T>, authority?: unknown): Promise<T> {');
  lines.push('  const { server } = createHttpServer({ handlers: {}, authority: authority as never, allowRequestStateSnapshot: true });');
  lines.push('  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));');
  lines.push('  const addr = server.address();');
  lines.push('  const port = typeof addr === "object" && addr ? addr.port : 0;');
  lines.push('  try {');
  lines.push('    return await fn(`http://127.0.0.1:${port}`);');
  lines.push('  } finally {');
  lines.push('    server.closeAllConnections?.();');
  lines.push('    await new Promise<void>(resolve => server.close(() => resolve()));');
  lines.push('  }');
  lines.push('}');
  lines.push('');

  lines.push('// @CoArisingSpec(id="INTERFACES_HEALTH", witness="http-health")');
  lines.push('test("[INTERFACES_HEALTH] GET /health -> 200 ok", async () => {');
  lines.push('  await withServer({}, async baseUrl => {');
  lines.push('    const res = await fetch(`${baseUrl}/health`);');
  lines.push('    assert.equal(res.status, 200);');
  lines.push('    const json = await res.json() as Record<string, unknown>;');
  lines.push('    assert.equal(json.status, "ok");');
  lines.push(`    assert.equal(json.system, ${JSON.stringify(canonicalV2.system)});`);
  lines.push(`    assert.equal(json.context, ${JSON.stringify(canonicalV2.context)});`);
  lines.push('  });');
  lines.push('});');
  lines.push('');

  lines.push('// @CoArisingSpec(id="INTERFACES_NOT_FOUND", witness="http-404")');
  lines.push('test("[INTERFACES_NOT_FOUND] GET /api/v1/__unknown__ -> 404 ROUTE_NOT_FOUND", async () => {');
  lines.push('  await withServer({}, async baseUrl => {');
  lines.push('    const res = await fetch(`${baseUrl}/api/v1/__unknown__`);');
  lines.push('    assert.equal(res.status, 404);');
  lines.push('    const json = await res.json() as Record<string, unknown>;');
  lines.push('    assert.equal(json.code, "ROUTE_NOT_FOUND");');
  lines.push('  });');
  lines.push('});');
  lines.push('');

  const firstAuthedRoute = routes.find(r => r.authz?.mode !== 'public');
  if (firstAuthedRoute) {
    const first = firstAuthedRoute;
    lines.push('// @CoArisingSpec(id="INTERFACES_AUTH_401", witness="http-authority-401")');
    lines.push(`test(${JSON.stringify(`[INTERFACES_AUTH_401] ${first.method} ${first.path} without auth -> 401 NOT_AUTHENTICATED`)}, async () => {`);
    lines.push('  await withServer({}, async baseUrl => {');
    lines.push(`    const res = await fetch(\`\${baseUrl}${first.path}\`, { method: ${JSON.stringify(first.method)} });`);
    lines.push('    assert.equal(res.status, 401);');
    lines.push('    const json = await res.json() as Record<string, unknown>;');
    lines.push('    assert.equal(json.code, "NOT_AUTHENTICATED");');
    lines.push('  }, { authenticate: () => null, authorize: () => false });');
    lines.push('});');
    lines.push('');

    lines.push('// @CoArisingSpec(id="INTERFACES_AUTH_403", witness="http-authority-403")');
    lines.push(`test(${JSON.stringify(`[INTERFACES_AUTH_403] ${first.method} ${first.path} forbidden role -> 403 NOT_AUTHORIZED`)}, async () => {`);
    lines.push('  await withServer({}, async baseUrl => {');
    lines.push(`    const res = await fetch(\`\${baseUrl}${first.path}\`, { method: ${JSON.stringify(first.method)} });`);
    lines.push('    assert.equal(res.status, 403);');
    lines.push('    const json = await res.json() as Record<string, unknown>;');
    lines.push('    assert.equal(json.code, "NOT_AUTHORIZED");');
    lines.push('  }, { authenticate: () => ({ id: "guest", roles: ["viewer"] }), authorize: () => false });');
    lines.push('});');
    lines.push('');
  }

  emitTsAuthzMatrixTests(canonicalV2, routes, lines);

  for (const beh of appBehaviors) {
    const camel = toCamel(toPascal(beh.target));
    const cases = pickRepresentativeCases(beh, routes);
    for (const { route, ex, rejectAct } of cases) {
      const mat = materializeApplicationWitness(ex.witness, {
        canonicalV2,
        behavior: beh,
        command: route.operation,
        example: ex,
        route,
      });
      const externMap = {};
      for (const ext of beh.externs ?? []) {
        externMap[ext.name] = Object.hasOwn(mat.externs, ext.name) ? Boolean(mat.externs[ext.name]) : true;
      }
      const expectedStatus = rejectAct ? mapRejectionStatus(rejectAct.code) : 200;
      const specId = `HTTP_${ex.ruleId}`;
      const httpBody = { ...(mat.clientPayload ?? {}) };
      for (const ent of route.authz?.requiresEntitlement ?? []) {
        if (ent.matchParam && (httpBody[ent.matchParam] === undefined || httpBody[ent.matchParam] === null || String(httpBody[ent.matchParam]) === '')) {
          httpBody[ent.matchParam] = 'sample-scope';
        }
      }
      const httpSnap = { ...(mat.stateSnapshot ?? {}) };
      if (route.authz?.resource?.ownerField && mat.principal && !Object.hasOwn(httpSnap, route.authz.resource.ownerField)) {
        const ownerKey = route.authz.resource.ownerPrincipalKey ?? 'id';
        httpSnap[route.authz.resource.ownerField] = ownerKey === 'tenantId' ? (mat.principal.tenantId ?? mat.principal.id) : mat.principal.id;
      }
      const httpEnts = buildAuthzSampleEntitlements(route, httpBody);
      const httpPrincipal = mat.principal
        ? { ...mat.principal, ...(httpEnts.length > 0 ? { entitlements: httpEnts } : {}) }
        : null;
      const authExpr = (route.authz && route.authz.mode !== 'public' && httpPrincipal)
        ? `createRoleBasedAuthority(() => (${JSON.stringify(httpPrincipal)})${routeNeedsPdp(route) ? ', { decide: () => true }' : ''})`
        : 'undefined';
      const snapArg = Object.keys(httpSnap).length > 0
        ? `, () => (${JSON.stringify(httpSnap)})`
        : '';

      lines.push(`// @CoArisingSpec(id="${specId}", witness="interfaces-http-${ex.ruleId.toLowerCase()}")`);
      lines.push(`test(${JSON.stringify(`[${specId}] ${route.method} ${route.path} -> HTTP ${expectedStatus}`)}, async () => {`);
      lines.push(`  const externValues = ${JSON.stringify(externMap)};`);
      lines.push('  const externOverrides = {');
      lines.push(`    ${JSON.stringify(camel)}: Object.fromEntries(Object.entries(externValues).map(([k, v]) => [k, () => v])),`);
      lines.push('  };');
      lines.push('  await withServer(externOverrides, async baseUrl => {');
      if (route.method === 'GET') {
        const qs = Object.entries(httpBody)
          .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&');
        const suffix = qs ? `?${qs}` : '';
        lines.push(`    const res = await fetch(\`\${baseUrl}${route.path}${suffix}\`);`);
      } else {
        lines.push(`    const res = await fetch(\`\${baseUrl}${route.path}\`, {`);
        lines.push('      method: "POST",');
        lines.push('      headers: { "content-type": "application/json" },');
        lines.push(`      body: JSON.stringify(${JSON.stringify(httpBody)}),`);
        lines.push('    });');
      }
      lines.push(`    assert.equal(res.status, ${expectedStatus});`);
      lines.push('    const json = await res.json() as Record<string, unknown>;');
      if (rejectAct) {
        lines.push('    assert.equal(json.ok, false);');
        lines.push(`    assert.equal(json.code, ${JSON.stringify(rejectAct.code)});`);
      } else {
        lines.push('    assert.equal(json.ok, true);');
      }
      lines.push(`  }, ${authExpr}${snapArg});`);
      lines.push('});');
      lines.push('');
    }
  }

  const content = lines.join('\n');
  return {
    path: 'ts/interfaces-http.ears.spec.ts',
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}
export function emitExecutableScalaInterfacesSpec(canonicalV2, { packageName = 'example.v2' } = {}) {
  const routes = deriveStoryHttpRoutes(canonicalV2);
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  const pkgDir = packageName.split('.').join('/');
  const className = 'InterfacesHttpSpec';
  const bootstrapObject = 'BootstrapModule';

  const lines = [
    '// LOCKED EXECUTABLE INTERFACES HTTP ORACLE — GENERATED BY co-arising 2.0 (DO NOT MODIFY)',
    `// canonicalSha256: ${canonicalV2.canonicalSha256}`,
    `// layer: interfaces | tests HttpRouter, Controllers, and ${bootstrapObject} DI composition`,
    `package ${packageName}`,
    '',
    'import org.scalatest.funsuite.AnyFunSuite',
    `import ${packageName}.interfaces.api.{AuthorizationPort, AuthzDecisionQuery, HttpRequest, Principal, RoleBasedAuthority}`,
    `import ${packageName}.modules.${bootstrapObject}`,
    '',
    `final class ${className} extends AnyFunSuite {`,
    '  // @CoArisingSpec(id="INTERFACES_HEALTH", witness="http-health")',
    '  test("[INTERFACES_HEALTH] GET /health -> 200 ok") {',
    `    val rt = ${bootstrapObject}.createRuntime()`,
    '    val res = rt.router.route(HttpRequest("GET", "/health"))',
    '    assert(res.status == 200)',
    '    assert(res.body.get("status").contains("ok"))',
    `    assert(res.body.get("system").contains(${JSON.stringify(canonicalV2.system)}))`,
    `    assert(res.body.get("context").contains(${JSON.stringify(canonicalV2.context)}))`,
    '  }',
    '',
    '  // @CoArisingSpec(id="INTERFACES_NOT_FOUND", witness="http-404")',
    '  test("[INTERFACES_NOT_FOUND] GET /api/v1/__unknown__ -> 404 ROUTE_NOT_FOUND") {',
    `    val rt = ${bootstrapObject}.createRuntime()`,
    '    val res = rt.router.route(HttpRequest("GET", "/api/v1/__unknown__"))',
    '    assert(res.status == 404)',
    '    assert(res.body.get("code").contains("ROUTE_NOT_FOUND"))',
    '  }',
    '',
  ];

  const firstAuthedScalaRoute = routes.find(r => r.authz?.mode !== 'public');
  if (firstAuthedScalaRoute) {
    const first = firstAuthedScalaRoute;
    lines.push(
      '  // @CoArisingSpec(id="INTERFACES_AUTH_401", witness="http-authority-401")',
      `  test(${JSON.stringify(`[INTERFACES_AUTH_401] ${first.method} ${first.path} without auth -> 401 NOT_AUTHENTICATED`)}) {`,
      `    val denyAuth = new ${packageName}.interfaces.api.HttpAuthority {`,
      '      override def authenticate(req: HttpRequest) = None',
      `      override def authorize(principal: ${packageName}.interfaces.api.Principal, route: ${packageName}.interfaces.api.RouteDescriptor) = false`,
      '    }',
      `    val rt = ${bootstrapObject}.createRuntime(authority = denyAuth)`,
      `    val res = rt.router.route(HttpRequest(${JSON.stringify(first.method)}, ${JSON.stringify(first.path)}))`,
      '    assert(res.status == 401)',
      '    assert(res.body.get("code").contains("NOT_AUTHENTICATED"))',
      '  }',
      '',
      '  // @CoArisingSpec(id="INTERFACES_AUTH_403", witness="http-authority-403")',
      `  test(${JSON.stringify(`[INTERFACES_AUTH_403] ${first.method} ${first.path} forbidden role -> 403 NOT_AUTHORIZED`)}) {`,
      `    val forbidAuth = new ${packageName}.interfaces.api.HttpAuthority {`,
      `      override def authenticate(req: HttpRequest) = Some(${packageName}.interfaces.api.Principal("guest", Set("viewer")))`,
      `      override def authorize(principal: ${packageName}.interfaces.api.Principal, route: ${packageName}.interfaces.api.RouteDescriptor) = false`,
      '    }',
      `    val rt = ${bootstrapObject}.createRuntime(authority = forbidAuth)`,
      `    val res = rt.router.route(HttpRequest(${JSON.stringify(first.method)}, ${JSON.stringify(first.path)}))`,
      '    assert(res.status == 403)',
      '    assert(res.body.get("code").contains("NOT_AUTHORIZED"))',
      '  }',
      '',
    );
  }

  emitScalaAuthzMatrixTests(canonicalV2, routes, packageName, lines, bootstrapObject);

  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    const camel = toCamel(pascal);
    const cases = pickRepresentativeCases(beh, routes);
    for (const { route, ex, rejectAct } of cases) {
      const mat = materializeApplicationWitness(ex.witness, {
        canonicalV2,
        behavior: beh,
        command: route.operation,
        example: ex,
        route,
      });
      const expectedStatus = rejectAct ? mapRejectionStatus(rejectAct.code) : 200;
      const specId = `HTTP_${ex.ruleId}`;

      lines.push(`  // @CoArisingSpec(id="${specId}", witness="interfaces-http-${ex.ruleId.toLowerCase()}")`);
      lines.push(`  test(${JSON.stringify(`[${specId}] ${route.method} ${route.path} -> HTTP ${expectedStatus}`)}) {`);
      lines.push(`    val externs = new ${pascal}ExternPorts {`);
      for (const ext of beh.externs ?? []) {
        const sig = (ext.params ?? []).map(p => `${p}: Any`).join(', ');
        // The stub answers with the locked witness value: a reject witness whose extern is false must really be refused.
        const val = Object.hasOwn(mat.externs, ext.name) ? Boolean(mat.externs[ext.name]) : true;
        lines.push(`      override def ${ext.name}(${sig}): Boolean = ${val ? 'true' : 'false'}`);
      }
      lines.push('    }');
      const handlerObj = `${pascal}Cloze`;
      const httpBody = { ...(mat.clientPayload ?? {}) };
      for (const ent of route.authz?.requiresEntitlement ?? []) {
        if (ent.matchParam && (httpBody[ent.matchParam] === undefined || httpBody[ent.matchParam] === null || String(httpBody[ent.matchParam]) === '')) {
          httpBody[ent.matchParam] = 'sample-scope';
        }
      }
      const httpSnap = { ...(mat.stateSnapshot ?? {}) };
      if (route.authz?.resource?.ownerField && mat.principal && !Object.hasOwn(httpSnap, route.authz.resource.ownerField)) {
        const ownerKey = route.authz.resource.ownerPrincipalKey ?? 'id';
        httpSnap[route.authz.resource.ownerField] = ownerKey === 'tenantId' ? (mat.principal.tenantId ?? mat.principal.id) : mat.principal.id;
      }
      if (route.authz && route.authz.mode !== 'public' && mat.principal) {
        const allowedRole = mat.principal.roles?.[0] ?? 'member';
        const pdpPart = routeNeedsPdp(route)
          ? ', pdp = Some(new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = true })'
          : '';
        lines.push(`    val auth = new RoleBasedAuthority(_ => Some(${buildScalaPrincipalExpr(mat.principal.id, allowedRole, route, { payload: httpBody })})${pdpPart})`);
        lines.push(`    val rt = ${bootstrapObject}.createRuntime(${camel}Handler = Some(${handlerObj}), ${camel}Externs = Some(externs), authority = auth)`);
      } else {
        lines.push(`    val rt = ${bootstrapObject}.createRuntime(${camel}Handler = Some(${handlerObj}), ${camel}Externs = Some(externs))`);
      }
      if (route.method === 'GET') {
        const queryEntries = Object.entries(httpBody)
          .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
          .map(([k, v]) => `${JSON.stringify(k)} -> ${JSON.stringify(String(v))}`);
        const queryExpr = queryEntries.length > 0 ? `Map[String, String](${queryEntries.join(', ')})` : 'Map.empty[String, String]';
        lines.push(`    val req = HttpRequest(method = "GET", path = ${JSON.stringify(route.path)}, query = ${queryExpr}, stateSnapshot = ${scalaAnyLiteral(httpSnap)})`);
      } else {
        lines.push(`    val req = HttpRequest(method = ${JSON.stringify(route.method)}, path = ${JSON.stringify(route.path)}, body = ${scalaAnyLiteral(httpBody)}, stateSnapshot = ${scalaAnyLiteral(httpSnap)})`);
      }
      lines.push('    val res = rt.router.route(req)');
      lines.push(`    assert(res.status == ${expectedStatus})`);
      if (rejectAct) {
        lines.push('    assert(res.body.get("ok").contains(false))');
        lines.push(`    assert(res.body.get("code").contains(${JSON.stringify(rejectAct.code)}))`);
      } else {
        lines.push('    assert(res.body.get("ok").contains(true))');
      }
      lines.push('  }');
      lines.push('');
    }
  }

  lines.push('}');
  lines.push('');

  const content = lines.join('\n');
  return {
    path: `scala/${pkgDir}/${className}.scala`,
    className,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

/** Caller identity that satisfies a route's ownerPrincipalKey binding and entitlement grants (strict adapter). */
function buildAuthContextExpr(id, role, route, { includeEntitlements = true, payload = null, tenantId = 't-1' } = {}) {
  const res = route.authz?.resource;
  const key = res?.ownerPrincipalKey ?? 'id';
  const tenantExpr = tenantId === null ? 'None' : `Some(${JSON.stringify(key === 'tenantId' ? id : tenantId)})`;
  const attrExpr = (key !== 'id' && key !== 'tenantId')
    ? `Map(${JSON.stringify(key)} -> ${JSON.stringify(id)})`
    : 'Map.empty';
  const ents = includeEntitlements ? buildAuthzSampleEntitlements(route, payload) : [];
  const entExpr = ents.length > 0 ? `Set(${ents.map(e => JSON.stringify(e)).join(', ')})` : 'Set.empty';
  return `AuthContext(userId = ${JSON.stringify(id)}, roles = Seq(${JSON.stringify(role)}), tenantId = ${tenantExpr}, entitlements = ${entExpr}, attributes = ${attrExpr})`;
}

function endpointAuthzSpecExpr(route) {
  const spec = buildEndpointAuthzSpec(route);
  const roles = spec.allowedRoles.map(r => JSON.stringify(r)).join(', ');
  return `EndpointAuthzSpec(requireAuth = ${spec.requireAuth}, requireTenant = ${spec.requireTenant}, allowedRoles = Seq(${roles}), requireCsrf = ${spec.requireCsrf})`;
}

/** Per-story HTTP core wired to a spy handler, so a test can prove whether dispatch was reached. */
function spyCoreLines(behavior, canonicalV2, packageName, usesPdp, pdpExpr) {
  const pascal = toPascal(behavior.target);
  return [
    `    val core = new ${pascal}Controller(`,
    `      handler = new ${pascal}Handler { override def handle(req: ${pascal}Request, externs: ${pascal}ExternPorts, effects: ${pascal}EffectsPort) = { handlerReached = true; throw new IllegalStateException("LOCKED_HTTP_SPY_HANDLER") } },`,
    `      externs = new ${pascal}ExternPorts {`,
    ...(behavior.externs ?? []).map(ext => {
      const { signature } = renderStrictExternParamSig(ext, canonicalV2, packageName);
      const retSig = renderStrictExternReturnSig(ext, canonicalV2, packageName);
      const body = retSig.isTyped
        ? renderScalaExternOutcomeLiteral(undefined, retSig.resolvedType, canonicalV2, packageName)
        : 'true';
      return `        override def ${ext.name}(${signature}): ${retSig.returnScalaType} = ${body}`;
    }),
    '      },',
    `      effects = new ${pascal}EffectsPort {`,
    '        override def pin(artifact: String, inputs: Map[String, Any]): Unit = ()',
    '        override def dispatch(target: String, payload: Map[String, Any]): Unit = ()',
    '      }',
    ...(usesPdp ? [`      pdp = ${pdpExpr}`] : []),
    '    )',
  ];
}

/** Invoke the core on a request that must be denied; a throw here means the denial never happened. */
const spyDenyCall = (op, body, snap, ctx) =>
  `Try(core.handle(${op}, ${body}, ${snap}, Some(${ctx}))).getOrElse(fail("a denied request must return, not throw"))`;

/** Snapshot for a caller built by buildAuthContextExpr: the owner field matches that caller unless a victim is given. */
function ownedSnapLiteral(route, sampleSnap, ownerValue = 'ok-user') {
  const ownerField = route.authz?.resource?.ownerField;
  return scalaAnyLiteral(ownerField ? { ...sampleSnap, [ownerField]: ownerValue } : sampleSnap);
}

/**
 * Per-route authz matrix of the single HTTP adapter (strict layout). The authn/authz gate is proven on
 * EndpointAuthz.decide — the very decision the Play Endpoint DSL applies. Everything after the snapshot is proven on
 * the per-story HTTP core with a spy handler, so every denial also proves the handler was never reached.
 * A route without a declared policy is gated too (the DSL applies the default authenticated spec), so it gets the
 * same 401 / CSRF / allowed-caller proofs; only the role, PDP, ownership and entitlement cases need a policy.
 */
function emitStrictAuthzMatrixTests(canonicalV2, routes, packageName, lines) {
  if (canonicalV2.testing?.layers?.interfaces?.verifyAuthzMatrix === false) return;
  const behByStory = new Map((canonicalV2.behaviors ?? []).filter(b => b.layer === 'application').map(b => [b.target, b]));
  for (const r of routes) {
    const beh = behByStory.get(r.storyName);
    if (!beh) continue;
    const policy = r.authz;
    const prefix = `AUTHZ_${toUpperSnake(r.portName)}_${toUpperSnake(r.opName)}`;
    const spec = buildEndpointAuthzSpec(r);
    const specExpr = endpointAuthzSpecExpr(r);
    const roles = policy?.allowedRoles ?? [];
    const anyRole = roles[0] ?? 'member';

    if (policy?.mode === 'public') {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_PUBLIC", witness="http-authz-public")`,
        `  test(${JSON.stringify(`[${prefix}_PUBLIC] ${r.method} ${r.path} public route bypasses auth`)}) {`,
        `    val spec = ${specExpr}`,
        '    assert(EndpointAuthz.decide(spec, None, csrfPresent = false).isEmpty)',
        '    assert(EndpointAuthz.decide(spec, None, csrfPresent = true).isEmpty)',
        '  }',
        '',
      );
      continue;
    }

    lines.push(
      `  // @CoArisingSpec(id="${prefix}_401", witness="http-authz-401")`,
      `  test(${JSON.stringify(`[${prefix}_401] ${r.method} ${r.path} unauthenticated -> 401`)}) {`,
      `    val spec = ${specExpr}`,
      '    val denied = EndpointAuthz.decide(spec, None, csrfPresent = true)',
      '    assert(denied.exists(_.status == 401))',
      '    assert(denied.exists(_.code == "NOT_AUTHENTICATED"))',
      '  }',
      '',
    );

    if (spec.requireTenant) {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_TENANT", witness="http-authz-403-tenant")`,
        `  test(${JSON.stringify(`[${prefix}_403_TENANT] ${r.method} ${r.path} caller without tenant -> 403`)}) {`,
        `    val spec = ${specExpr}`,
        `    val denied = EndpointAuthz.decide(spec, Some(AuthContext(userId = "ok-user", roles = Seq(${JSON.stringify(anyRole)}), tenantId = None)), csrfPresent = true)`,
        '    assert(denied.exists(_.status == 403))',
        '    assert(denied.exists(_.code == "NOT_AUTHORIZED"))',
        '  }',
        '',
      );
    }

    // No role restriction declared: any authenticated caller passes the gate, which must be proven rather than assumed.
    if (roles.length === 0) {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_ALLOW", witness="http-authz-allow")`,
        `  test(${JSON.stringify(`[${prefix}_ALLOW] ${r.method} ${r.path} authenticated caller without role restriction passes PEP`)}) {`,
        `    val spec = ${specExpr}`,
        `    val allowed = ${buildAuthContextExpr('ok-user', anyRole, r)}`,
        '    assert(EndpointAuthz.decide(spec, Some(allowed), csrfPresent = true).isEmpty)',
        '  }',
        '',
      );
    }

    if (policy) {
      const sampleOkBody = buildAuthzSampleBody(r, 'ok-user');
      const sampleSnap = sampleOkBody.stateSnapshot ?? {};
      const { stateSnapshot: _snap, ...plainBody } = sampleOkBody;
      const opLit = JSON.stringify(r.operation);
      const bodyLit = scalaAnyLiteral(plainBody);
      const snapLit = scalaAnyLiteral(sampleSnap);
      const allowedRole = roles[0] ?? 'member';
      const storyUsesPdp = routes.some(x => x.storyName === r.storyName && x.authz?.mode === 'external-pdp');
      const allowPdpExpr = 'new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = true }';
      // Caller that satisfies the ownership and entitlement checks, so each denial below has exactly one cause.
      const pdpCaller = buildAuthContextExpr('ok-user', 'member', r);

      if (policy.mode === 'external-pdp') {
        const expectedAction = policy.action ?? r.operation;
        const expectedPolicy = policy.policyRef ?? null;
        const expectedResType = policy.resource?.type ?? null;
        lines.push(
          `  // @CoArisingSpec(id="${prefix}_403_PDP_DENY", witness="http-authz-pdp-deny")`,
          `  test(${JSON.stringify(`[${prefix}_403_PDP_DENY] ${r.method} ${r.path} external PDP deny -> 403`)}) {`,
          '    var handlerReached = false',
          ...spyCoreLines(beh, canonicalV2, packageName, true, 'new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = false }'),
          `    val res = ${spyDenyCall(opLit, bodyLit, snapLit, pdpCaller)}`,
          '    assert(res.status == 403)',
          '    assert(res.body.get("code").contains("FORBIDDEN_PDP"))',
          '    assert(handlerReached == false, "a PDP-denied request must not reach the application handler")',
          '  }',
          '',
          `  // @CoArisingSpec(id="${prefix}_ALLOW_PDP", witness="http-authz-pdp-allow")`,
          `  test(${JSON.stringify(`[${prefix}_ALLOW_PDP] ${r.method} ${r.path} external PDP allow passes PEP`)}) {`,
          '    var handlerReached = false',
          '    var seenAction = ""',
          '    var seenPolicy: Option[String] = None',
          ...(expectedResType ? ['    var seenResourceType: Option[String] = None'] : []),
          '    val allowPdp = new AuthorizationPort {',
          expectedResType
            ? '      override def decide(q: AuthzDecisionQuery): Boolean = { seenAction = q.action; seenPolicy = q.policyRef; seenResourceType = q.resource.map(_.resourceType); true }'
            : '      override def decide(q: AuthzDecisionQuery): Boolean = { seenAction = q.action; seenPolicy = q.policyRef; true }',
          '    }',
          ...spyCoreLines(beh, canonicalV2, packageName, true, 'allowPdp'),
          `    val outcome = Try(core.handle(${opLit}, ${bodyLit}, ${snapLit}, Some(${pdpCaller})))`,
          `    assert(outcome.failed.toOption.exists(_.getMessage == "LOCKED_HTTP_SPY_HANDLER"), "a PDP-allowed request must reach the application handler")`,
          `    assert(seenAction == ${JSON.stringify(expectedAction)})`,
          ...(expectedPolicy ? [`    assert(seenPolicy.contains(${JSON.stringify(expectedPolicy)}))`] : []),
          ...(expectedResType ? [`    assert(seenResourceType.contains(${JSON.stringify(expectedResType)}))`] : []),
          '  }',
          '',
        );
      } else {
        const allowedCtx = buildAuthContextExpr('ok-user', allowedRole, r);
        if (roles.length > 0) {
          lines.push(
            `  // @CoArisingSpec(id="${prefix}_403_ROLE", witness="http-authz-403-role")`,
            `  test(${JSON.stringify(`[${prefix}_403_ROLE] ${r.method} ${r.path} forbidden role -> 403`)}) {`,
            `    val spec = ${specExpr}`,
            `    val denied = EndpointAuthz.decide(spec, Some(${buildAuthContextExpr('ok-user', '__forbidden_role__', r)}), csrfPresent = true)`,
            '    assert(denied.exists(_.status == 403))',
            '    assert(denied.exists(_.code == "NOT_AUTHORIZED"))',
            '  }',
            '',
            `  // @CoArisingSpec(id="${prefix}_ALLOW_ROLE", witness="http-authz-allow-role")`,
            `  test(${JSON.stringify(`[${prefix}_ALLOW_ROLE] ${r.method} ${r.path} allowed role ${allowedRole} passes PEP`)}) {`,
            `    val spec = ${specExpr}`,
            `    assert(EndpointAuthz.decide(spec, Some(${allowedCtx}), csrfPresent = true).isEmpty)`,
            '    var handlerReached = false',
            ...spyCoreLines(beh, canonicalV2, packageName, storyUsesPdp, allowPdpExpr),
            `    val outcome = Try(core.handle(${opLit}, ${bodyLit}, ${snapLit}, Some(${allowedCtx})))`,
            `    assert(outcome.failed.toOption.exists(_.getMessage == "LOCKED_HTTP_SPY_HANDLER"), "a request with an allowed role must reach the application handler")`,
            '  }',
            '',
          );
        }

        // The core reads the owner from the server snapshot, so the victim owner belongs there, not in the payload.
        if (policy.resource?.ownerField) {
          lines.push(
            `  // @CoArisingSpec(id="${prefix}_403_IDOR", witness="http-authz-403-idor")`,
            `  test(${JSON.stringify(`[${prefix}_403_IDOR] ${r.method} ${r.path} cross-owner resource access -> 403 FORBIDDEN_RESOURCE`)}) {`,
            '    var handlerReached = false',
            ...spyCoreLines(beh, canonicalV2, packageName, storyUsesPdp, allowPdpExpr),
            `    val res = ${spyDenyCall(opLit, bodyLit, ownedSnapLiteral(r, sampleSnap, 'other-user-victim'), allowedCtx)}`,
            '    assert(res.status == 403)',
            '    assert(res.body.get("code").contains("FORBIDDEN_RESOURCE"))',
            '    assert(handlerReached == false, "a cross-owner request must not reach the application handler")',
            '  }',
            '',
          );
        }

        if ((policy.requiresEntitlement ?? []).length > 0) {
          lines.push(
            `  // @CoArisingSpec(id="${prefix}_403_ENTITLEMENT", witness="http-authz-403-entitlement")`,
            `  test(${JSON.stringify(`[${prefix}_403_ENTITLEMENT] ${r.method} ${r.path} missing entitlement -> 403 ENTITLEMENT_REQUIRED`)}) {`,
            '    var handlerReached = false',
            ...spyCoreLines(beh, canonicalV2, packageName, storyUsesPdp, allowPdpExpr),
            `    val res = ${spyDenyCall(opLit, bodyLit, snapLit, buildAuthContextExpr('ok-user', allowedRole, r, { includeEntitlements: false }))}`,
            '    assert(res.status == 403)',
            '    assert(res.body.get("code").contains("ENTITLEMENT_REQUIRED"))',
            '    assert(handlerReached == false, "a request without a required entitlement must not reach the application handler")',
            '  }',
            '',
          );
        }
      }
    }

    if (spec.requireCsrf) {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_CSRF", witness="http-authz-csrf")`,
        `  test(${JSON.stringify(`[${prefix}_403_CSRF] ${r.method} ${r.path} without Csrf-Token -> 403 CSRF_MISSING`)}) {`,
        `    val spec = ${specExpr}`,
        `    val denied = EndpointAuthz.decide(spec, Some(${buildAuthContextExpr('ok-user', anyRole, r)}), csrfPresent = false)`,
        '    assert(denied.exists(_.status == 403))',
        '    assert(denied.exists(_.code == "CSRF_MISSING"))',
        '  }',
        '',
      );
    }
  }
}

/**
 * Locked proofs of the opt-in GetState API (truth `stateApi`). The authn/authz gate is proven on EndpointAuthz.decide
 * with the route's own spec; everything after the gate is proven on the framework-free AggregateStateController with
 * spy loaders, so every case also proves whether the aggregate was asked, and with which id.
 */
function emitStateApiTests(canonicalV2, packageName, lines) {
  const stateRoutes = deriveStateApiRoutes(canonicalV2);
  if (stateRoutes.length === 0) return;
  const aggs = new Map((canonicalV2.structures?.aggregates ?? []).map(a => [a.name, a]));
  // The core class takes the PDP port as soon as one route uses it, so every construction below supplies one.
  const coreTakesPdp = stateRoutes.some(x => x.authz?.mode === 'external-pdp');
  const allowPdp = 'new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = true }';
  const coreLoaderArgs = (activeRoute, activeLoaderExpr) => stateRoutes
    .map(x => `${x.methodName}Loader = ${x.methodName === activeRoute.methodName ? activeLoaderExpr : `_ => Future.failed(new AssertionError(${JSON.stringify(`unexpected GetState loader invoked: ${x.aggregate}`)}))`}`)
    .join(', ');
  for (const r of stateRoutes) {
    const agg = aggs.get(r.aggregate);
    const prefix = `STATE_${toUpperSnake(r.aggregate)}`;
    const specExpr = endpointAuthzSpecExpr(r);
    const spec = buildEndpointAuthzSpec(r);
    const roles = r.authz.allowedRoles ?? [];
    const anyRole = roles[0] ?? 'member';
    const ownerField = r.authz.resource?.ownerField ?? null;
    const ownerKey = r.authz.resource?.ownerPrincipalKey ?? 'id';
    const stateFields = (agg?.stateFields ?? []).map(f => f.name);
    // Ownership is proved with a state the caller owns. Only a text owner field can carry a principal id, so a state
    // owned by the caller cannot be built for any other owner type (the cross-owner denial still is).
    const ownerIsText = (agg?.stateFields ?? []).find(f => f.name === ownerField)?.resolvedType?.kind === 'string';
    const canBuildOwned = !ownerField || ownerIsText;
    const ownedValue = ownerKey === 'tenantId' ? 't-1' : 'ok-user';
    const ownedState = ownerField && ownerIsText
      ? `${r.aggregate}Entity.empty.copy(${ownerField} = ${JSON.stringify(ownedValue)})`
      : `${r.aggregate}Entity.empty`;
    const victimState = ownerField && ownerIsText
      ? `${r.aggregate}Entity.empty.copy(${ownerField} = "other-user-victim")`
      : `${r.aggregate}Entity.empty`;
    const bodyOf = `Map(${stateFields.map(f => `${JSON.stringify(f)} -> st.${f}`).join(', ')})`;
    const sampleId = `${toCamel(r.aggregate)}-1`;
    const allowedCtx = buildAuthContextExpr('ok-user', anyRole, r, { payload: { id: sampleId } });
    const label = `${r.method} ${r.path}`;
    // The core wired to a spy loader: `result` is what loading returns once the aggregate was reached.
    const spyCore = result => [
      `    val allowedCtx: AuthContext = ${allowedCtx}`,
      '    var loaderReached = false',
      '    var seenId = ""',
      `    val core = new AggregateStateController(${coreLoaderArgs(r, `id => { loaderReached = true; seenId = id; ${result} }`)})${coreTakesPdp ? `(${allowPdp})` : ''}`,
    ];
    const call = (id, ctx) => `Await.result(core.${r.methodName}(${JSON.stringify(id)}, ${ctx}), 5.seconds)`;
    const isPdp = r.authz.mode === 'external-pdp';

    lines.push(
      `  // @CoArisingSpec(id="${prefix}_401", witness="state-api-401")`,
      `  test("[${prefix}_401] ${label} unauthenticated -> 401") {`,
      `    val spec = ${specExpr}`,
      '    val denied = EndpointAuthz.decide(spec, None, csrfPresent = true)',
      '    assert(denied.exists(_.status == 401))',
      '    assert(denied.exists(_.code == "NOT_AUTHENTICATED"))',
      '  }',
      '',
    );

    if (spec.requireTenant) {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_TENANT", witness="state-api-403-tenant")`,
        `  test("[${prefix}_403_TENANT] ${label} caller without tenant -> 403") {`,
        `    val spec = ${specExpr}`,
        `    val denied = EndpointAuthz.decide(spec, Some(AuthContext(userId = "ok-user", roles = Seq(${JSON.stringify(anyRole)}), tenantId = None)), csrfPresent = true)`,
        '    assert(denied.exists(_.status == 403))',
        '    assert(denied.exists(_.code == "NOT_AUTHORIZED"))',
        '  }',
        '',
      );
    }

    // No role restriction declared: any authenticated caller passes the gate, which must be proven rather than assumed.
    if (roles.length === 0) {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_ALLOW", witness="state-api-allow")`,
        `  test("[${prefix}_ALLOW] ${label} authenticated caller without role restriction passes PEP") {`,
        `    val spec = ${specExpr}`,
        `    assert(EndpointAuthz.decide(spec, Some(${allowedCtx}), csrfPresent = true).isEmpty)`,
        '  }',
        '',
      );
    } else {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_ROLE", witness="state-api-403-role")`,
        `  test("[${prefix}_403_ROLE] ${label} forbidden role -> 403") {`,
        `    val spec = ${specExpr}`,
        `    val denied = EndpointAuthz.decide(spec, Some(${buildAuthContextExpr('ok-user', '__forbidden_role__', r)}), csrfPresent = true)`,
        '    assert(denied.exists(_.status == 403))',
        '    assert(denied.exists(_.code == "NOT_AUTHORIZED"))',
        '  }',
        '',
        `  // @CoArisingSpec(id="${prefix}_ALLOW_ROLE", witness="state-api-allow-role")`,
        `  test("[${prefix}_ALLOW_ROLE] ${label} allowed role ${anyRole} passes PEP") {`,
        `    val spec = ${specExpr}`,
        `    assert(EndpointAuthz.decide(spec, Some(${allowedCtx}), csrfPresent = true).isEmpty)`,
        '  }',
        '',
      );
    }

    if (!isPdp && canBuildOwned) {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_READ", witness="state-api-read")`,
        `  test("[${prefix}_READ] ${label} asks the aggregate by the trimmed id and answers its consistent state") {`,
        `    val st = ${ownedState}`,
        ...spyCore('Future.successful(st)'),
        `    val res = ${call(`  ${sampleId}  `, 'Some(allowedCtx)')}`,
        '    assert(loaderReached == true, "an allowed caller must reach the aggregate")',
        `    assert(seenId == ${JSON.stringify(sampleId)}, "the id is trimmed before it addresses the aggregate")`,
        '    assert(res.status == 200)',
        `    assert(res.body == ${bodyOf})`,
        '  }',
        '',
      );
    }

    lines.push(
      `  // @CoArisingSpec(id="${prefix}_400_BLANK_ID", witness="state-api-400-blank-id")`,
      `  test("[${prefix}_400_BLANK_ID] ${label} blank id -> 400 without asking the aggregate") {`,
      ...spyCore(`Future.successful(${ownedState})`),
      `    val res = ${call('   ', 'Some(allowedCtx)')}`,
      '    assert(res.status == 400)',
      '    assert(res.body.get("code").contains("BAD_REQUEST"))',
      '    assert(loaderReached == false, "a blank id must never reach the aggregate")',
      '  }',
      '',
      `  // @CoArisingSpec(id="${prefix}_503_UNAVAILABLE", witness="state-api-503-unavailable")`,
      `  test("[${prefix}_503_UNAVAILABLE] ${label} failing state load -> 503 STATE_UNAVAILABLE") {`,
      ...spyCore('Future.failed(new IllegalStateException("LOCKED_STATE_SPY_FAILURE"))'),
      `    val res = ${call(sampleId, 'Some(allowedCtx)')}`,
      '    assert(res.status == 503)',
      '    assert(res.body.get("code").contains("STATE_UNAVAILABLE"))',
      '    assert(res.body.get("message").exists(_.toString.contains("LOCKED_STATE_SPY_FAILURE")))',
      '  }',
      '',
    );

    if (isPdp) {
      const expectedAction = r.authz.action ?? r.operation;
      const expectedPolicy = r.authz.policyRef ?? null;
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_PDP_DENY", witness="state-api-403-pdp-deny")`,
        `  test("[${prefix}_403_PDP_DENY] ${label} external PDP deny -> 403 FORBIDDEN_PDP") {`,
        '    var loaderReached = false',
        '    var seenAction = ""',
        '    var seenPolicy: Option[String] = None',
        '    var seenResourceType: Option[String] = None',
        '    var seenOwnerId: Option[String] = None',
        '    val denyPdp = new AuthorizationPort {',
        '      override def decide(q: AuthzDecisionQuery): Boolean = {',
        '        seenAction = q.action; seenPolicy = q.policyRef; seenResourceType = q.resource.map(_.resourceType); seenOwnerId = q.resource.flatMap(_.ownerId)',
        '        false',
        '      }',
        '    }',
        `    val st = ${ownedState}`,
        `    val allowedCtx: AuthContext = ${allowedCtx}`,
        `    val core = new AggregateStateController(${coreLoaderArgs(r, 'id => { loaderReached = true; Future.successful(st) }')})(denyPdp)`,
        `    val res = ${call(sampleId, 'Some(allowedCtx)')}`,
        '    assert(res.status == 403)',
        '    assert(res.body.get("code").contains("FORBIDDEN_PDP"))',
        '    assert(loaderReached == true, "the PDP judges the loaded state, so the aggregate is asked first")',
        `    assert(seenAction == ${JSON.stringify(expectedAction)})`,
        ...(expectedPolicy ? [`    assert(seenPolicy.contains(${JSON.stringify(expectedPolicy)}))`] : []),
        `    assert(seenResourceType.contains(${JSON.stringify(r.aggregate)}))`,
        ...(ownerField && ownerIsText ? [`    assert(seenOwnerId.contains(${JSON.stringify(ownedValue)}))`] : []),
        '  }',
        '',
      );
      if (canBuildOwned) {
        lines.push(
          `  // @CoArisingSpec(id="${prefix}_ALLOW_PDP", witness="state-api-allow-pdp")`,
          `  test("[${prefix}_ALLOW_PDP] ${label} external PDP allow -> 200 with the consistent state") {`,
          `    val st = ${ownedState}`,
          ...spyCore('Future.successful(st)'),
          `    val res = ${call(sampleId, 'Some(allowedCtx)')}`,
          `    assert(seenId == ${JSON.stringify(sampleId)})`,
          '    assert(res.status == 200)',
          `    assert(res.body == ${bodyOf})`,
          '  }',
          '',
        );
      }
    }

    // Ownership is judged on the loaded state, whoever else allowed the request.
    if (ownerField) {
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_IDOR", witness="state-api-403-idor")`,
        `  test("[${prefix}_403_IDOR] ${label} cross-owner state -> 403 FORBIDDEN_RESOURCE") {`,
        ...spyCore(`Future.successful(${victimState})`),
        `    val res = ${call(sampleId, 'Some(allowedCtx)')}`,
        '    assert(res.status == 403)',
        '    assert(res.body.get("code").contains("FORBIDDEN_RESOURCE"))',
        '    assert(loaderReached == true, "ownership is judged on the loaded state")',
        '  }',
        '',
      );
    }

    // An entitlement needs nothing but the caller, so its denial comes before the aggregate is asked.
    if ((r.authz.requiresEntitlement ?? []).length > 0) {
      const noEntitlement = buildAuthContextExpr('ok-user', anyRole, r, { includeEntitlements: false, payload: { id: sampleId } });
      lines.push(
        `  // @CoArisingSpec(id="${prefix}_403_ENTITLEMENT", witness="state-api-403-entitlement")`,
        `  test("[${prefix}_403_ENTITLEMENT] ${label} missing entitlement -> 403 ENTITLEMENT_REQUIRED without asking the aggregate") {`,
        ...spyCore(`Future.successful(${ownedState})`),
        `    val res = ${call(sampleId, `Some(${noEntitlement})`)}`,
        '    assert(res.status == 403)',
        '    assert(res.body.get("code").contains("ENTITLEMENT_REQUIRED"))',
        '    assert(loaderReached == false, "a caller without the entitlement must never reach the aggregate")',
        '  }',
        '',
      );
    }
  }
}

/**
 * Locked HTTP oracle of the single HTTP adapter (scala-cqrs-play-service-v2). There is no second router any more:
 * the suite proves the exact seams production uses — the pure EndpointAuthz.decide applied by the Play Endpoint DSL,
 * the per-story interfaces/http cores driven by every Play controller, PrincipalBinding and ServiceHealth.
 */
export function emitExecutableScalaStrictInterfacesSpec(canonicalV2, { packageName = 'example.v2' } = {}) {
  const routes = deriveStoryHttpRoutes(canonicalV2);
  const stateRoutes = deriveStateApiRoutes(canonicalV2);
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  const pkgDir = packageName.split('.').join('/');
  const className = 'InterfacesHttpSpec';
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';

  const storyUsesPdp = new Map(appBehaviors.map(b => [b.target, routes.some(r => r.storyName === b.target && r.authz?.mode === 'external-pdp')]));
  const representativeCases = appBehaviors.map(b => ({ beh: b, cases: pickRepresentativeCases(b, routes) }));
  const anyPdp = routes.some(r => r.authz?.mode === 'external-pdp') || stateRoutes.some(r => r.authz?.mode === 'external-pdp');
  const anyCoercer = representativeCases.some(({ cases }) => cases.some(c => c.route.method === 'GET'));
  const anyBinding = representativeCases.some(({ cases }) => cases.some(c => c.route.authz?.mode !== 'public' && (c.route.authz?.bindPrincipal ?? []).length > 0));
  const verifyMatrix = canonicalV2.testing?.layers?.interfaces?.verifyAuthzMatrix !== false;
  const matrixRoutes = verifyMatrix ? routes : [];
  const stateVerified = verifyMatrix && stateRoutes.length > 0;
  // A spy handler proves whether dispatch was reached; it is used by the unknown-operation test and by policy denials.
  const anySpy = appBehaviors.length > 0 || matrixRoutes.some(r => r.authz && r.authz.mode !== 'public');

  const authzImports = [
    ...(appBehaviors.length > 0 || matrixRoutes.length > 0 || stateVerified ? ['AuthContext'] : []),
    ...(matrixRoutes.length > 0 || stateVerified ? ['EndpointAuthz', 'EndpointAuthzSpec'] : []),
    ...(anyBinding ? ['PrincipalBinding'] : []),
  ];
  const apiImports = [
    ...(anyPdp ? ['AuthorizationPort', 'AuthzDecisionQuery'] : []),
    ...(anyCoercer ? ['QueryParamCoercer'] : []),
    'ServiceHealth',
  ];
  const lines = [
    '// LOCKED EXECUTABLE INTERFACES HTTP ORACLE — 1.0 STRICT-GOVERNANCE ARCHITECTURE (DO NOT MODIFY)',
    `// canonicalSha256: ${canonicalV2.canonicalSha256}`,
    '// layer: interfaces | proves the single HTTP adapter: EndpointAuthz.decide (the authn/authz gate of the Play',
    '//         Endpoint DSL), the per-story HTTP cores behind every Play controller, PrincipalBinding and ServiceHealth',
    ...(stateVerified ? ['//         and, when truth opts in (stateApi), the GetState API: the same gate and the AggregateStateController core'] : []),
    `package ${packageName}.interfaces.http`,
    '',
    'import org.scalatest.funsuite.AnyFunSuite',
    ...(anySpy ? ['import scala.util.Try'] : []),
    ...(stateVerified ? ['import scala.concurrent.{Await, ExecutionContext, Future}', 'import scala.concurrent.ExecutionContext.Implicits.global', 'import scala.concurrent.duration._'] : []),
    ...(appBehaviors.length > 0 ? [`import ${packageName}.application.services._`] : []),
    ...(authzImports.length > 0 ? [`import ${packageName}.application.authz.{${authzImports.join(', ')}}`] : []),
    ...stateRoutes.map(r => `import ${packageName}.domain.entities.${r.aggregate}Entity`),
    `import ${packageName}.interfaces.api.{${apiImports.join(', ')}}`,
    '',
    `final class ${className} extends AnyFunSuite {`,
    '  // @CoArisingSpec(id="INTERFACES_HEALTH", witness="http-health")',
    '  test("[INTERFACES_HEALTH] GET /health -> 200 ok") {',
    `    val res = ServiceHealth.report(${JSON.stringify(canonicalV2.system)}, ${JSON.stringify(context)}, ${routes.length + stateRoutes.length})`,
    '    assert(res.status == 200)',
    '    assert(res.body.get("status").contains("ok"))',
    ...(stateVerified ? [`    assert(res.body.get("routes").contains(${routes.length + stateRoutes.length}), "health counts the GetState routes too")`] : []),
    `    assert(res.body.get("system").contains(${JSON.stringify(canonicalV2.system)}))`,
    `    assert(res.body.get("context").contains(${JSON.stringify(context)}))`,
    '  }',
    '',
  ];

  // Unknown paths are rejected by the Play router; behind it, a story core must still refuse any operation outside its route table.
  if (appBehaviors.length > 0) {
    const first = appBehaviors[0];
    lines.push(
      '  // @CoArisingSpec(id="INTERFACES_NOT_FOUND", witness="http-404")',
      '  test("[INTERFACES_NOT_FOUND] unknown operation on a story core -> 404 ROUTE_NOT_FOUND") {',
      '    var handlerReached = false',
      ...spyCoreLines(first, canonicalV2, packageName, storyUsesPdp.get(first.target) ?? false, 'new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = true }'),
      '    val res = core.handle("Port.__unknown__", Map.empty[String, Any], Map.empty[String, Any], None)',
      '    assert(res.status == 404)',
      '    assert(res.body.get("code").contains("ROUTE_NOT_FOUND"))',
      '    assert(handlerReached == false, "an unknown operation must never be dispatched")',
      '  }',
      '',
    );
  }

  emitStrictAuthzMatrixTests(canonicalV2, routes, packageName, lines);
  if (stateVerified) emitStateApiTests(canonicalV2, packageName, lines);

  for (const { beh, cases } of representativeCases) {
    const pascal = toPascal(beh.target);
    const usesPdp = storyUsesPdp.get(beh.target) ?? false;
    for (const { route, ex, rejectAct } of cases) {
      const mat = materializeApplicationWitness(ex.witness, {
        canonicalV2,
        behavior: beh,
        command: route.operation,
        example: ex,
        route,
      });
      const expectedStatus = rejectAct ? mapRejectionStatus(rejectAct.code) : 200;
      const specId = `HTTP_${ex.ruleId}`;
      const isPublic = route.authz?.mode === 'public';

      lines.push(`  // @CoArisingSpec(id="${specId}", witness="interfaces-http-${ex.ruleId.toLowerCase()}")`);
      lines.push(`  test(${JSON.stringify(`[${specId}] ${route.method} ${route.path} -> HTTP ${expectedStatus}`)}) {`);
      lines.push(`    val externs = new ${pascal}ExternPorts {`);
      for (const ext of beh.externs ?? []) {
        const sig = renderStrictExternParamSig(ext, canonicalV2, packageName).signature;
        const retSig = renderStrictExternReturnSig(ext, canonicalV2, packageName);
        if (retSig.isTyped) {
          const lit = renderScalaExternOutcomeLiteral(mat.externs[ext.name], retSig.resolvedType, canonicalV2, packageName);
          lines.push(`      override def ${ext.name}(${sig}): ${retSig.returnScalaType} = ${lit}`);
        } else {
          const val = Object.hasOwn(mat.externs, ext.name) ? Boolean(mat.externs[ext.name]) : true;
          lines.push(`      override def ${ext.name}(${sig}): Boolean = ${val ? 'true' : 'false'}`);
        }
      }
      lines.push('    }');
      lines.push(`    val effects = new ${pascal}EffectsPort {`);
      lines.push('      override def pin(artifact: String, inputs: Map[String, Any]): Unit = ()');
      lines.push('      override def dispatch(target: String, payload: Map[String, Any]): Unit = ()');
      lines.push('    }');
      lines.push(`    val core = new ${pascal}Controller(handler = ${pascal}Impl, externs = externs, effects = effects${usesPdp ? ', pdp = new AuthorizationPort { override def decide(q: AuthzDecisionQuery): Boolean = true }' : ''})`);
      const httpBody = { ...(mat.clientPayload ?? {}) };
      for (const ent of route.authz?.requiresEntitlement ?? []) {
        if (ent.matchParam && (httpBody[ent.matchParam] === undefined || httpBody[ent.matchParam] === null || String(httpBody[ent.matchParam]) === '')) {
          httpBody[ent.matchParam] = 'sample-scope';
        }
      }
      const httpSnap = { ...(mat.stateSnapshot ?? {}) };
      if (route.authz?.resource?.ownerField && mat.principal && !Object.hasOwn(httpSnap, route.authz.resource.ownerField)) {
        const ownerKey = route.authz.resource.ownerPrincipalKey ?? 'id';
        httpSnap[route.authz.resource.ownerField] = ownerKey === 'tenantId' ? (mat.principal.tenantId ?? mat.principal.id) : mat.principal.id;
      }
      const payloadExpr = route.method === 'GET'
        ? `QueryParamCoercer.coerce(${queryMapLiteral(httpBody)}, ${queryMapLiteral(route.queryParamTypes ?? {})})`
        : scalaAnyLiteral(httpBody);
      if (isPublic || !mat.principal) {
        lines.push(`    val rawPayload: Map[String, Any] = ${payloadExpr}`);
        lines.push('    val ctx: Option[AuthContext] = None');
      } else {
        const allowedRole = mat.principal.roles?.[0] ?? 'member';
        lines.push(`    val ctx: Option[AuthContext] = Some(${buildAuthContextExpr(mat.principal.id, allowedRole, route, { payload: httpBody })})`);
        const bindBindings = route.authz?.bindPrincipal ?? [];
        if (bindBindings.length > 0) {
          const pairsExpr = bindBindings.map(b => `(${JSON.stringify(b.param)}, ${JSON.stringify(b.from)})`).join(', ');
          lines.push(`    val sanitized: Map[String, Any] = ${payloadExpr}`);
          lines.push(`    val rawPayload: Map[String, Any] = ctx match { case Some(c) => PrincipalBinding.bind(c, Seq(${pairsExpr}), sanitized).getOrElse(fail("principal binding must resolve for the locked witness")); case None => sanitized }`);
        } else {
          lines.push(`    val rawPayload: Map[String, Any] = ${payloadExpr}`);
        }
      }
      lines.push(`    val res = core.handle(${JSON.stringify(route.operation)}, rawPayload, ${scalaAnyLiteral(httpSnap)}, ctx)`);
      lines.push(`    assert(res.status == ${expectedStatus})`);
      if (rejectAct) {
        lines.push('    assert(res.body.get("ok").contains(false))');
        lines.push(`    assert(res.body.get("code").contains(${JSON.stringify(rejectAct.code)}))`);
      } else {
        lines.push('    assert(res.body.get("ok").contains(true))');
      }
      lines.push('  }');
      lines.push('');
    }
  }

  lines.push('}');
  lines.push('');

  const content = lines.join('\n');
  return {
    path: `scala/${pkgDir}/interfaces/http/${className}.scala`,
    className,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

/** Scala Map[String, String] literal; body values keep the string form real query strings carry. */
function queryMapLiteral(obj) {
  const entries = Object.entries(obj)
    .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    .map(([k, v]) => `${JSON.stringify(k)} -> ${JSON.stringify(String(v))}`);
  return entries.length > 0 ? `Map[String, String](${entries.join(', ')})` : 'Map.empty[String, String]';
}
