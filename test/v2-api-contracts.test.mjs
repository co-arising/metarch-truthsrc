import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildAsyncApiV2,
  buildOpenApiV2,
  checkAsyncApiCompatibility,
  checkOpenApiCompatibility,
} from '../lib/v2/api-contracts-v2.mjs';
import { deriveStoryHttpRoutes } from '../lib/v2/codegen/onion-routes.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO_ROOT, 'bin/truthsrc.js');

function makeSampleCanonical() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'bank',
    context: 'savings-plan',
    version: '1.0.0',
    canonicalSha256: 'abc123def456',
    structures: {
      valueObjects: [
        {
          name: 'PlanResult',
          fields: [
            { name: 'accepted', resolvedType: { kind: 'bool' } },
            { name: 'planId', resolvedType: { kind: 'string' } },
          ],
        },
      ],
      readModels: [
        {
          name: 'PlanView',
          sourceEvents: ['SalaryPlan.PlanConfigured'],
          fields: [
            { name: 'customerId', resolvedType: { kind: 'string' } },
            { name: 'amount', resolvedType: { kind: 'decimal', typeName: 'AmountDecimal', scale: 2 } },
          ],
        },
      ],
      aggregates: [
        {
          name: 'SalaryPlan',
          stateFields: [
            { name: 'status', resolvedType: { kind: 'string' } },
            { name: 'amount', resolvedType: { kind: 'decimal', typeName: 'AmountDecimal', scale: 2 } },
          ],
          events: [
            {
              name: 'PlanConfigured',
              fields: [
                { name: 'customerId', resolvedType: { kind: 'string' } },
                { name: 'amount', resolvedType: { kind: 'decimal', typeName: 'AmountDecimal', scale: 2 } },
                { name: 'note', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
              ],
            },
          ],
        },
      ],
      ports: [
        {
          name: 'Portal',
          operations: [
            {
              name: 'configurePlan',
              callerKind: 'human',
              authz: { mode: 'static-roles', scope: 'tenant', allowedRoles: ['Customer'], action: 'savings:configure' },
              parameters: [
                { name: 'customerId', resolvedType: { kind: 'string' } },
                { name: 'amount', resolvedType: { kind: 'decimal', typeName: 'AmountDecimal', scale: 2 } },
                { name: 'mode', resolvedType: { kind: 'enum', values: ['auto', 'manual'] } },
                { name: 'virtualAccountNo', resolvedType: { kind: 'string' } },
              ],
              returns: 'PlanResult',
              returnsResolvedType: { kind: 'record', typeName: 'PlanResult' },
            },
            {
              name: 'queryPlan',
              callerKind: 'human',
              authz: { mode: 'public', scope: 'global', allowedRoles: [] },
              parameters: [
                { name: 'customerId', resolvedType: { kind: 'string' } },
                { name: 'includeDeleted', resolvedType: { kind: 'optional', element: { kind: 'bool' } } },
              ],
              returns: 'PlanView',
              returnsResolvedType: { kind: 'record', typeName: 'PlanView' },
            },
            {
              name: 'internalTick',
              callerKind: 'scheduler',
              authz: { mode: 'internal-only' },
              parameters: [],
            },
          ],
        },
      ],
      stories: [
        {
          name: 'ConfigurePlan',
          callerContract: { forbiddenUntrustedFields: ['virtualAccountNo'] },
        },
        { name: 'QueryPlan' },
      ],
      externContracts: [
        {
          name: 'auditTrailPublished',
          params: [
            { name: 'eventId', resolvedType: { kind: 'string' } },
            { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
          ],
          protocol: {
            transport: 'mq',
            mq: { channel: 'bank.savings.audit.v1', ordering: 'partition-key', delivery: 'at-least-once', dlq: 'bank.savings.audit.dlq' },
          },
        },
      ],
    },
    behaviors: [
      {
        layer: 'application',
        target: 'ConfigurePlan',
        rules: [
          { id: 'R1', command: 'Portal.configurePlan', actions: [{ kind: 'reject', code: 'VERIFY_ERROR_AMOUNT' }] },
        ],
      },
      {
        layer: 'application',
        target: 'QueryPlan',
        rules: [
          { id: 'R2', command: 'Portal.queryPlan', actions: [] },
        ],
      },
      {
        layer: 'application',
        target: 'OnPlanConfigured',
        rules: [
          { id: 'R3', triggerKind: 'event', when: 'SalaryPlan.PlanConfigured', actions: [] },
        ],
      },
    ],
  };
}

describe('G3 OpenAPI 3.1 & AsyncAPI 3.0 deterministic export and compatibility gate', () => {
  test('exports deterministic OpenAPI 3.1.0 with Play route parity, authz, CSRF, and forbiddenUntrustedFields stripped', () => {
    const canonical = makeSampleCanonical();
    const spec1 = buildOpenApiV2(canonical);
    const spec2 = buildOpenApiV2(canonical);
    assert.deepEqual(spec1, spec2, 'OpenAPI export must be byte-deterministic');
    assert.equal(spec1.openapi, '3.1.0');

    // Public/human routes + /health, excluding internal-only scheduler op
    assert.ok(spec1.paths['/health']?.get);
    const cfgOp = spec1.paths['/api/v1/savings-plan/portal/configure-plan']?.post;
    assert.ok(cfgOp, 'expected POST configure-plan route');
    assert.equal(cfgOp.operationId, 'Portal.configurePlan');
    assert.deepEqual(cfgOp.security, [{ AuthUserId: [], AuthRoles: [], AuthTenantId: [], CsrfToken: [] }]);
    assert.deepEqual(cfgOp.responses['400']['x-truthsrc-rejection-codes'], ['VERIFY_ERROR_AMOUNT']);

    const reqProps = cfgOp.requestBody.content['application/json'].schema.properties;
    assert.ok(reqProps.customerId && reqProps.amount && reqProps.mode);
    assert.equal(reqProps.virtualAccountNo, undefined, 'forbiddenUntrustedFields must be excluded from HTTP request schema');

    const queryOp = spec1.paths['/api/v1/savings-plan/portal/query-plan']?.get;
    assert.ok(queryOp, 'expected GET query-plan route');
    assert.deepEqual(queryOp.security, []);
    assert.equal(queryOp.parameters.find(p => p.name === 'customerId')?.required, true);
    assert.equal(queryOp.parameters.find(p => p.name === 'includeDeleted')?.required, false);

    assert.equal(spec1.paths['/api/v1/savings-plan/portal/internal-tick'], undefined, 'internal-only ops must not be exported');
    // The GetState API is opt-in (truth stateApi): this canonical declares none, so business routes are the whole surface
    // and the exported paths stay in 1:1 parity with the single Play route table.
    assert.equal(Object.keys(spec1.paths).some(p => p.includes('/aggregates/')), false, 'no GetState path may be exported unless truth opts in (stateApi)');
    assert.deepEqual(
      Object.keys(spec1.paths).filter(p => p !== '/health').sort(),
      deriveStoryHttpRoutes(canonical).map(r => r.path).sort(),
      'exported paths must be exactly the story routes plus /health',
    );
  });

  test('exports deterministic AsyncAPI 3.0.0 covering domain events with subscribers and MQ extern channels', () => {
    const canonical = makeSampleCanonical();
    const async1 = buildAsyncApiV2(canonical);
    const async2 = buildAsyncApiV2(canonical);
    assert.deepEqual(async1, async2, 'AsyncAPI export must be byte-deterministic');
    assert.equal(async1.asyncapi, '3.0.0');

    const evCh = async1.channels['bank.savings-plan.salary-plan.plan-configured'];
    assert.ok(evCh, 'expected domain event channel');
    const msg = evCh.messages['SalaryPlan.PlanConfigured'];
    assert.deepEqual(msg['x-truthsrc-subscribers'], ['readModel:PlanView', 'story:OnPlanConfigured']);
    assert.deepEqual(async1.components.schemas.SalaryPlanPlanConfiguredEvent.required, ['amount', 'customerId']);

    const mqCh = async1.channels['bank.savings.audit.v1'];
    assert.ok(mqCh, 'expected MQ extern channel');
    assert.equal(mqCh['x-truthsrc-mq'].dlq, 'bank.savings.audit.dlq');
    assert.ok(mqCh.messages.auditTrailPublished);
  });

  test('allows safe additive evolution in both OpenAPI and AsyncAPI', () => {
    const prev = makeSampleCanonical();
    const next = structuredClone(prev);
    // Additive OpenAPI: new optional request param, new response field, extra allowed role, new endpoint
    next.structures.ports[0].operations[0].parameters.push({
      name: 'promoCode',
      resolvedType: { kind: 'optional', element: { kind: 'string' } },
    });
    next.structures.ports[0].operations[0].authz.allowedRoles.push('Admin');
    next.structures.valueObjects[0].fields.push({ name: 'traceId', resolvedType: { kind: 'string' } });
    // Additive AsyncAPI: new event field + new event
    next.structures.aggregates[0].events[0].fields.push({
      name: 'channel',
      resolvedType: { kind: 'optional', element: { kind: 'string' } },
    });
    next.structures.aggregates[0].events.push({
      name: 'PlanDeleted',
      fields: [{ name: 'customerId', resolvedType: { kind: 'string' } }],
    });

    const oa = checkOpenApiCompatibility(buildOpenApiV2(prev), buildOpenApiV2(next));
    const aa = checkAsyncApiCompatibility(buildAsyncApiV2(prev), buildAsyncApiV2(next));
    assert.equal(oa.compatible, true, JSON.stringify(oa.violations));
    assert.equal(aa.compatible, true, JSON.stringify(aa.violations));
  });

  test('catches all OpenAPI and AsyncAPI breaking changes with exact V2_* codes', () => {
    const prev = makeSampleCanonical();
    const prevOa = buildOpenApiV2(prev);
    const prevAa = buildAsyncApiV2(prev);

    const next = structuredClone(prev);
    // OpenAPI breakages:
    // 1) new required request field, 2) request type change, 3) removed enum value,
    // 4) authz tightened (Customer removed & public->static-roles), 5) response field removed
    const cfg = next.structures.ports[0].operations[0];
    cfg.parameters.push({ name: 'mandatoryPin', resolvedType: { kind: 'string' } });
    cfg.parameters[1].resolvedType = { kind: 'string' };
    cfg.parameters[2].resolvedType = { kind: 'enum', values: ['auto'] };
    cfg.authz.allowedRoles = ['VipOnly'];
    next.structures.ports[0].operations[1].authz = { mode: 'static-roles', scope: 'global', allowedRoles: ['Customer'] };
    next.structures.valueObjects[0].fields = [{ name: 'accepted', resolvedType: { kind: 'string' } }];

    const oa = checkOpenApiCompatibility(prevOa, buildOpenApiV2(next));
    assert.equal(oa.compatible, false);
    const oaCodes = new Set(oa.violations.map(v => v.code));
    assert.ok(oaCodes.has('V2_OPENAPI_REQUIRED_PARAM_ADDED'));
    assert.ok(oaCodes.has('V2_OPENAPI_PARAM_TYPE_CHANGED'));
    assert.ok(oaCodes.has('V2_OPENAPI_RESPONSE_FIELD_REMOVED'));
    assert.ok(oaCodes.has('V2_OPENAPI_RESPONSE_FIELD_TYPE_CHANGED'));
    assert.ok(oaCodes.has('V2_OPENAPI_AUTHZ_TIGHTENED'));

    // Removed path
    const nextOaMissingPath = buildOpenApiV2(prev);
    delete nextOaMissingPath.paths['/api/v1/savings-plan/portal/query-plan'];
    const oaPath = checkOpenApiCompatibility(prevOa, nextOaMissingPath);
    assert.equal(oaPath.compatible, false);
    assert.equal(oaPath.violations[0].code, 'V2_OPENAPI_PATH_REMOVED');

    // AsyncAPI breakages: field removed, field type changed, required -> optional, MQ channel removed
    const nextAsync = structuredClone(prev);
    nextAsync.structures.aggregates[0].events[0].fields = [
      { name: 'customerId', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
    ];
    nextAsync.structures.externContracts = [];
    const aa = checkAsyncApiCompatibility(prevAa, buildAsyncApiV2(nextAsync));
    assert.equal(aa.compatible, false);
    const aaCodes = new Set(aa.violations.map(v => v.code));
    assert.ok(aaCodes.has('V2_ASYNCAPI_FIELD_REMOVED'));
    assert.ok(aaCodes.has('V2_ASYNCAPI_FIELD_TYPE_CHANGED'));
    assert.ok(aaCodes.has('V2_ASYNCAPI_FIELD_MADE_OPTIONAL'));
    assert.ok(aaCodes.has('V2_ASYNCAPI_CHANNEL_REMOVED'));
  });

  test('CLI api-contracts-v2 exports specs and exits 2 on breaking baseline drift', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-api-contracts-'));
    try {
      const canonPath = path.join(tmp, 'canonical-v2.json');
      const oaPath = path.join(tmp, 'openapi.json');
      const aaPath = path.join(tmp, 'asyncapi.json');
      const canon = makeSampleCanonical();
      fs.writeFileSync(canonPath, JSON.stringify(canon, null, 2), 'utf8');

      const exp = spawnSync(process.execPath, [
        BIN, 'api-contracts-v2',
        '--canonical', canonPath,
        '--out-openapi', oaPath,
        '--out-asyncapi', aaPath,
        '--format', 'human',
      ], { encoding: 'utf8' });
      assert.equal(exp.status, 0, exp.stderr || exp.stdout);
      assert.match(exp.stdout, /\[PASS\] co-arising 2\.0 api-contracts-v2/u);
      assert.ok(fs.existsSync(oaPath) && fs.existsSync(aaPath));

      // Introduce breaking removal of PlanConfigured.amount and verify exit code 2
      const brokenCanon = structuredClone(canon);
      brokenCanon.structures.aggregates[0].events[0].fields = brokenCanon.structures.aggregates[0].events[0].fields.filter(f => f.name !== 'amount');
      const brokenCanonPath = path.join(tmp, 'canonical-broken.json');
      fs.writeFileSync(brokenCanonPath, JSON.stringify(brokenCanon, null, 2), 'utf8');

      const gate = spawnSync(process.execPath, [
        BIN, 'api-contracts-v2',
        '--canonical', brokenCanonPath,
        '--baseline-openapi', oaPath,
        '--baseline-asyncapi', aaPath,
        '--format', 'json',
      ], { encoding: 'utf8' });
      assert.equal(gate.status, 2, `expected exit 2 on breaking AsyncAPI change, got ${gate.status}`);
      const parsed = JSON.parse(gate.stdout);
      assert.equal(parsed.passed, false);
      assert.equal(parsed.compatibility.openapi.compatible, true);
      assert.equal(parsed.compatibility.asyncapi.compatible, false);
      assert.equal(parsed.compatibility.asyncapi.violations[0].code, 'V2_ASYNCAPI_FIELD_REMOVED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
