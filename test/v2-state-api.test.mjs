// GetState API (family #34) is opt-in through truth `stateApi`. These tests lock the whole chain it rides on:
// truth declaration -> canonical -> deriveStateApiRoutes -> generated Play shell + framework-free core -> conf/routes
// -> OpenAPI export -> locked HTTP oracle. Default is OFF: a project that declares nothing gets no GetState route, file
// or path at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { deriveStateApiRoutes, deriveStoryHttpRoutes } from '../lib/v2/codegen/onion-routes.mjs';
import { buildOpenApiV2 } from '../lib/v2/api-contracts-v2.mjs';
import { initV2Project } from '../lib/v2/init-v2.mjs';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { emitExecutableScalaStrictInterfacesSpec } from '../lib/v2/test-emitter/interfaces-http.mjs';

const PKG = 'example.smoke';
const AGG_HEADER = 'aggregates:\n  - name: QuotaBucket\n';
const TOTAL_CAP = '      - totalCap: QtyDecimal = "500.00"\n';
const SHELL = 'scala/controllers/AggregateStatePlayController.scala';
const CORE = `scala/${PKG.split('.').join('/')}/interfaces/http/AggregateStateController.scala`;

const withTextOwnerField = yaml => {
  assert.ok(yaml.includes(TOTAL_CAP), 'starter truth must declare QuotaBucket.totalCap');
  return yaml.replace(TOTAL_CAP, `${TOTAL_CAP}      - ownerId: String = "seed"\n`);
};

/** Declares `stateApi` on the starter's only aggregate. `decl` continues the `stateApi:` line. */
const withAggregateStateApi = (yaml, decl) => {
  assert.ok(yaml.includes(AGG_HEADER), 'starter truth must declare aggregate QuotaBucket');
  return yaml.replace(AGG_HEADER, `${AGG_HEADER}    stateApi: ${decl}\n`);
};

/** A fresh starter project whose structure truth is patched by `patch`, compiled and ready to generate. */
function project(patch) {
  const work = mkdtempSync(join(tmpdir(), 'truthsrc-state-api-'));
  initV2Project({ targetDir: work, system: 'smoke-service', context: 'core', targets: ['scala-cqrs-play-service-v2'], packageName: PKG, force: true, initHooks: false });
  const yamlPath = join(work, 'truth/core/structures/core.yaml');
  writeFileSync(yamlPath, patch(readFileSync(yamlPath, 'utf8')));
  const compiled = compileCanonicalV2({
    truthRoot: join(work, 'truth'),
    outFile: join(work, '.truthsrc/canonical-v2.json'),
    dbFile: join(work, '.truthsrc/knowledge.sqlite'),
  });
  return { work, compiled, canonical: compiled.canonical };
}

const generate = (canonical, work) => {
  const res = generateScalaCqrsPlayServiceV2(canonical, { outDir: join(work, 'gen'), packageName: PKG });
  const scaffold = join(work, 'gen/generated-scaffold');
  const read = rel => readFileSync(join(scaffold, rel), 'utf8');
  return { ...res, scaffold, read };
};
const stateProofsOf = canonical => [
  ...emitExecutableScalaStrictInterfacesSpec(canonical, { packageName: PKG }).content.matchAll(/@CoArisingSpec\(id="(STATE_[A-Z_0-9]+)"/gu),
].map(m => m[1]);
const errorCodes = compiled => compiled.diagnostics.filter(d => d.severity === 'error').map(d => d.code);

test('default is OFF: a truth that declares no stateApi gets no GetState route, file, family, path or proof', () => {
  const { work, compiled, canonical } = project(yaml => yaml);
  try {
    assert.equal(compiled.passed, true);
    assert.equal(Object.hasOwn(canonical.structures, 'stateApi'), false, 'no context-level stateApi may appear in the canonical');
    assert.equal(canonical.structures.aggregates.some(a => Object.hasOwn(a, 'stateApi')), false, 'no aggregate stateApi may appear in the canonical');
    assert.deepEqual(deriveStateApiRoutes(canonical), []);

    const gen = generate(canonical, work);
    assert.equal(existsSync(join(gen.scaffold, SHELL)), false);
    assert.equal(existsSync(join(gen.scaffold, CORE)), false);
    assert.equal(gen.familiesUsed.includes('aggregate-state-controller'), false);
    assert.doesNotMatch(gen.read('conf/routes'), /\/aggregates\//u);
    const openApiPaths = Object.keys(buildOpenApiV2(canonical).paths);
    assert.equal(openApiPaths.some(p => p.includes('/aggregates/')), false);
    assert.deepEqual(openApiPaths.filter(p => p !== '/health').sort(), deriveStoryHttpRoutes(canonical).map(r => r.path).sort());
    assert.deepEqual(stateProofsOf(canonical), []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('stateApi.enabled serves every aggregate under the legacy rule: authenticated caller with tenant, any role, no ownership', () => {
  const { work, compiled, canonical } = project(yaml => `${yaml}\nstateApi:\n  enabled: true\n`);
  try {
    assert.deepEqual(errorCodes(compiled), []);
    assert.deepEqual(canonical.structures.stateApi, { enabled: true });

    const routes = deriveStateApiRoutes(canonical);
    assert.equal(routes.length, 1);
    assert.deepEqual(
      (({ method, path, pathParam, operation, methodName, aggregate, callerKind, authzSource, authz }) => ({ method, path, pathParam, operation, methodName, aggregate, callerKind, authzSource, authz }))(routes[0]),
      {
        method: 'GET',
        path: '/api/v1/core/aggregates/quota-bucket/:id',
        pathParam: 'id',
        operation: 'QuotaBucket.getState',
        methodName: 'quotaBucket',
        aggregate: 'QuotaBucket',
        callerKind: 'human',
        authzSource: 'switch',
        authz: { mode: 'auth-core', scope: 'tenant', allowedRoles: [], policyRef: null, action: 'core:stateApi:QuotaBucket' },
      },
    );

    const gen = generate(canonical, work);
    assert.equal(gen.familiesUsed.includes('aggregate-state-controller'), true);
    assert.match(gen.read('conf/routes'), /^GET\s+\/api\/v1\/core\/aggregates\/quota-bucket\/:id\s+controllers\.AggregateStatePlayController\.quotaBucket\(id: String\)$/mu);
    const shell = gen.read(SHELL);
    // The gate is the very Endpoint DSL call the legacy rule always had; the identity parameter is `id` all the way down.
    assert.match(shell, /def quotaBucket\(id: String\): Action\[AnyContent\] = api\.tenant\.read\(\) \{ \(ctx, _\) =>\s*serve\(core\.quotaBucket\(id, Some\(ctx\)\)\)/u);
    assert.match(shell, /quotaBucketRepository\.entityRefFor\(id\)\.ask\[QuotaBucketEntity\.State\]\(replyTo => QuotaBucketProtocol\.GetState\(replyTo\)\)/u);
    assert.doesNotMatch(shell, /X-User-Id|\.roles\b/u, 'the shell must not re-implement authn/authz');
    const core = gen.read(CORE);
    assert.doesNotMatch(core, /^import (akka|play)\./mu, 'the core must stay framework-free so the locked oracle can drive it');
    assert.match(core, /def quotaBucket\(id: String, ctx: Option\[AuthContext\]\): Future\[HttpResponse\]/u);
    assert.match(core, /HttpResponse\.error\(400, "BAD_REQUEST", "id must not be blank"\)/u);
    assert.match(core, /HttpResponse\.error\(503, "STATE_UNAVAILABLE"/u);
    // /health counts the GetState route like any other route of the single adapter.
    const servedRoutes = deriveStoryHttpRoutes(canonical).length + routes.length;
    assert.ok(gen.read('scala/controllers/HealthController.scala').includes(`ServiceHealth.report("smoke-service", "core", ${servedRoutes})`));

    const openApi = buildOpenApiV2(canonical).paths;
    const op = openApi['/api/v1/core/aggregates/quota-bucket/{id}']?.get;
    assert.ok(op, 'OpenAPI must spell the identity parameter {id}');
    assert.deepEqual(op.parameters, [{ name: 'id', in: 'path', required: true, description: 'Identity of the QuotaBucket', schema: { type: 'string' } }]);
    assert.deepEqual(op.security, [{ AuthUserId: [], AuthRoles: [], AuthTenantId: [] }]);
    assert.equal(op.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/QuotaBucketState');
    assert.deepEqual(op['x-truthsrc-authz'], { mode: 'auth-core', scope: 'tenant', allowedRoles: [], action: 'core:stateApi:QuotaBucket', rule: 'switch' });
    assert.deepEqual(
      Object.keys(openApi).filter(p => p !== '/health').sort(),
      [...deriveStoryHttpRoutes(canonical).map(r => r.path), '/api/v1/core/aggregates/quota-bucket/{id}'].sort(),
      'exported paths stay 1:1 with the Play route table',
    );

    const spec = emitExecutableScalaStrictInterfacesSpec(canonical, { packageName: PKG }).content;
    assert.deepEqual(stateProofsOf(canonical), [
      'STATE_QUOTA_BUCKET_401',
      'STATE_QUOTA_BUCKET_403_TENANT',
      'STATE_QUOTA_BUCKET_ALLOW',
      'STATE_QUOTA_BUCKET_READ',
      'STATE_QUOTA_BUCKET_400_BLANK_ID',
      'STATE_QUOTA_BUCKET_503_UNAVAILABLE',
    ]);
    assert.match(spec, /assert\(seenId == "quotaBucket-1", "the id is trimmed before it addresses the aggregate"\)/u);
    assert.match(spec, /assert\(loaderReached == false, "a blank id must never reach the aggregate"\)/u);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('a declared authz rule always generates and wins over the switch; an aggregate may opt out or override', () => {
  const teller = 'authz:\n    mode: static-roles\n    scope: tenant\n    allowedRoles: [Teller]\n';
  const cases = [
    { name: 'context rule without enabled', context: `\nstateApi:\n  ${teller}`, expect: { source: 'truth', mode: 'static-roles', roles: ['Teller'] } },
    { name: 'context rule with enabled:false', context: `\nstateApi:\n  enabled: false\n  ${teller}`, expect: { source: 'truth', mode: 'static-roles', roles: ['Teller'] } },
    { name: 'aggregate opts out of the context switch', context: '\nstateApi:\n  enabled: true\n', agg: '{ enabled: false }', expect: null },
    { name: 'aggregate rule wins over the context switch', context: '\nstateApi:\n  enabled: true\n', agg: '\n      authz:\n        mode: auth-core\n        scope: global\n', expect: { source: 'truth', mode: 'auth-core', roles: [], scope: 'global' } },
    { name: 'aggregate rule while the context is off', agg: '\n      authz:\n        mode: static-roles\n        scope: tenant\n        allowedRoles: [Auditor]\n', expect: { source: 'truth', mode: 'static-roles', roles: ['Auditor'] } },
    { name: 'aggregate switch while the context is off', context: '\nstateApi:\n  enabled: false\n', agg: '{ enabled: true }', expect: { source: 'switch', mode: 'auth-core', roles: [] } },
  ];
  for (const c of cases) {
    const { work, compiled, canonical } = project(yaml => `${c.agg === undefined ? yaml : withAggregateStateApi(yaml, c.agg)}${c.context ?? ''}`);
    try {
      assert.deepEqual(errorCodes(compiled), [], c.name);
      const routes = deriveStateApiRoutes(canonical);
      assert.equal(routes.length, c.expect ? 1 : 0, c.name);
      const gen = generate(canonical, work);
      assert.equal(existsSync(join(gen.scaffold, SHELL)), Boolean(c.expect), c.name);
      assert.equal(/\/aggregates\//u.test(gen.read('conf/routes')), Boolean(c.expect), c.name);
      if (c.expect) {
        const [route] = routes;
        assert.equal(route.authzSource, c.expect.source, c.name);
        assert.equal(route.authz.mode, c.expect.mode, c.name);
        assert.deepEqual(route.authz.allowedRoles, c.expect.roles, c.name);
        assert.equal(route.authz.scope, c.expect.scope ?? 'tenant', c.name);
        assert.ok(route.authz.action.startsWith('core:stateApi:QuotaBucket'), `${c.name}: the PDP action defaults to the aggregate`);
        // The Play shell gates with the effective rule: a role restriction narrows the Endpoint DSL call.
        assert.equal(/api\.tenant\.read\("([A-Za-z]+)"\)/u.test(gen.read(SHELL)), c.expect.roles.length > 0, c.name);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
});

test('ownership, external PDP and entitlement rules reach the Play shell, the core and the locked proofs', () => {
  const rules = [
    {
      name: 'ownership',
      decl: '\n      authz:\n        mode: resource-policy\n        scope: tenant\n        resource: { type: QuotaBucket, idFrom: param.id, ownerField: ownerId }\n',
      proofs: ['STATE_QUOTA_BUCKET_READ', 'STATE_QUOTA_BUCKET_403_IDOR'],
      coreTokens: ['PrincipalBinding.resolve(c, rule.ownerPrincipalKey)', 'rule.ownerField.flatMap(body.get)', 'FORBIDDEN_RESOURCE'],
      shellInjectsPdp: false,
    },
    {
      name: 'external PDP',
      decl: '\n      authz:\n        mode: external-pdp\n        scope: tenant\n        policyRef: policy/quota-state\n        resource: { type: QuotaBucket, idFrom: param.id, ownerField: ownerId }\n',
      proofs: ['STATE_QUOTA_BUCKET_403_PDP_DENY', 'STATE_QUOTA_BUCKET_ALLOW_PDP', 'STATE_QUOTA_BUCKET_403_IDOR'],
      coreTokens: ['pdp.decide(', 'resourceType = aggregate, ownerField = rule.ownerField', 'policyRef = rule.policyRef', 'FORBIDDEN_PDP'],
      shellInjectsPdp: true,
    },
    {
      name: 'entitlements',
      decl: '\n      authz:\n        mode: static-roles\n        scope: tenant\n        requiresEntitlement:\n          - { code: "quota.read" }\n',
      proofs: ['STATE_QUOTA_BUCKET_READ', 'STATE_QUOTA_BUCKET_403_ENTITLEMENT'],
      // An entitlement needs nothing but the caller: its denial must come before the aggregate is asked.
      coreTokens: ['} else if (entitlementMissing) {', 'ENTITLEMENT_REQUIRED'],
      shellInjectsPdp: false,
    },
  ];
  for (const r of rules) {
    const { work, compiled, canonical } = project(yaml => withAggregateStateApi(withTextOwnerField(yaml), r.decl));
    try {
      assert.deepEqual(errorCodes(compiled), [], r.name);
      const [route] = deriveStateApiRoutes(canonical);
      assert.equal(route.authzSource, 'truth', r.name);
      const gen = generate(canonical, work);
      const shell = gen.read(SHELL);
      assert.match(shell, /api\.tenant\.read\(\) \{ \(ctx, _\) =>/, `${r.name}: the gate is still the Endpoint DSL`);
      assert.match(shell, /serve\(core\.quotaBucket\(id, Some\(ctx\)\)\)/u);
      assert.equal(/pdp: AuthorizationPort/u.test(shell), r.shellInjectsPdp, `${r.name}: the shell injects the PDP port exactly when the core needs it`);
      const core = gen.read(CORE);
      for (const token of r.coreTokens) assert.ok(core.includes(token), `${r.name}: the core must carry ${token}`);
      const spec = emitExecutableScalaStrictInterfacesSpec(canonical, { packageName: PKG }).content;
      for (const proof of r.proofs) assert.ok(spec.includes(`id="${proof}"`), `${r.name}: the locked oracle must prove ${proof}`);
      if (r.name === 'entitlements') {
        assert.match(spec, /assert\(loaderReached == false, "a caller without the entitlement must never reach the aggregate"\)/u);
      }
      if (r.name === 'external PDP') {
        assert.match(spec, /assert\(loaderReached == true, "the PDP judges the loaded state, so the aggregate is asked first"\)/u);
        assert.match(spec, /assert\(seenAction == "core:stateApi:QuotaBucket"\)/u);
        assert.match(spec, /assert\(seenPolicy\.contains\("policy\/quota-state"\)\)/u);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
});

test('invalid stateApi declarations fail the compile with V2_STATE_API and leave no GetState route behind', () => {
  const cases = [
    { name: 'public rule', patch: yaml => `${yaml}\nstateApi:\n  authz: { mode: public }\n` },
    { name: 'internal-only rule', patch: yaml => `${yaml}\nstateApi:\n  authz: { mode: internal-only }\n` },
    { name: 'rule naming another aggregate', patch: yaml => `${yaml}\nstateApi:\n  authz:\n    mode: resource-policy\n    resource: { type: OtherBucket }\n` },
    { name: 'switch is not an object', patch: yaml => `${yaml}\nstateApi: true\n` },
    { name: 'unknown key', patch: yaml => `${yaml}\nstateApi:\n  enable: true\n` },
    { name: 'bindPrincipal does not apply', patch: yaml => `${yaml}\nstateApi:\n  authz:\n    mode: static-roles\n    bindPrincipal: [{ actor: principal.id }]\n` },
    { name: 'aggregate rule naming another aggregate', patch: yaml => withAggregateStateApi(yaml, '\n      authz:\n        mode: resource-policy\n        resource: { type: OtherBucket, ownerField: ownerId }\n') },
    { name: 'not available under postgres-outbox', patch: yaml => `${yaml}\nstateApi:\n  enabled: true\nwriteAuthority: postgres-outbox\n` },
  ];
  for (const c of cases) {
    const { work, compiled, canonical } = project(c.patch);
    try {
      assert.equal(compiled.passed, false, `${c.name} must fail the compile`);
      assert.ok(errorCodes(compiled).includes('V2_STATE_API'), `${c.name}: expected V2_STATE_API, got ${JSON.stringify(errorCodes(compiled))}`);
      assert.deepEqual(deriveStateApiRoutes(canonical ?? {}), [], `${c.name}: an invalid declaration must not become a route`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
});

test('multi-aggregate stateApi supplies every aggregate loader to AggregateStateController in locked proofs (Ring 5)', () => {
  const secondAgg = [
    '  - name: AuditLedger',
    '    stateFields:',
    '      - entries: Int = 0',
    '    commands: []',
    '    events: []',
    '',
  ].join('\n');
  const { work, compiled, canonical } = project(yaml => {
    assert.ok(yaml.includes(AGG_HEADER), 'starter truth must declare aggregate QuotaBucket');
    return `${yaml.replace('aggregates:\n', `aggregates:\n${secondAgg}`)}\nstateApi:\n  enabled: true\n`;
  });
  try {
    assert.deepEqual(errorCodes(compiled), []);
    const routes = deriveStateApiRoutes(canonical);
    assert.deepEqual(routes.map(r => r.aggregate), ['AuditLedger', 'QuotaBucket']);

    const gen = generate(canonical, work);
    const core = gen.read(CORE);
    assert.match(core, /quotaBucketLoader: String => Future\[QuotaBucketEntity\.State\]/u);
    assert.match(core, /auditLedgerLoader: String => Future\[AuditLedgerEntity\.State\]/u);

    const spec = emitExecutableScalaStrictInterfacesSpec(canonical, { packageName: PKG }).content;
    const ctorCalls = [...spec.matchAll(/new AggregateStateController\(([^\n]+)\)/gu)].map(m => m[1]);
    assert.ok(ctorCalls.length >= 6, `expected locked GetState constructor calls for both aggregates, got ${ctorCalls.length}`);
    for (const args of ctorCalls) {
      assert.ok(args.includes('quotaBucketLoader ='), `missing quotaBucketLoader in: ${args}`);
      assert.ok(args.includes('auditLedgerLoader ='), `missing auditLedgerLoader in: ${args}`);
      assert.ok(args.includes('unexpected GetState loader invoked'), `inactive loader must fail loudly: ${args}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
