// Ultra-fast BC packaging & CLI tests for Issue #27 (~1.5s, zero Z3 spawns -> stays in Phase 1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateScalaCqrsPlayServiceV2ForBc } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { mergeSubdomainRoutes } from '../generators/scala-cqrs-play-service-v2/subdomain-isolated.mjs';
import { generateV2Cli } from '../lib/v2/cli.mjs';
import { emitV2ExecutableTests } from '../lib/v2/test-emitter/emit.mjs';

function writeFile(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

function makeSubdomainCanonical({ sub, agg, cmd, ev, field, withVo = false, writeAuthority = null, externUrlKey = null }) {
  const ruleEmpty = `${sub.toUpperCase()}_EMPTY`;
  const ruleOk = `${sub.toUpperCase()}_OK`;
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'timedbox',
    subdomain: sub,
    context: sub,
    canonicalSha256: `sha-${sub}`,
    structures: {
      ...(writeAuthority ? { writeAuthority } : {}),
      roles: [],
      exactTypes: [],
      valueObjects: withVo
        ? [{ name: 'AccountLabel', fields: [{ name: 'text', type: 'String', resolvedType: { kind: 'string' } }] }]
        : [],
      readModels: [],
      ports: [],
      externContracts: externUrlKey
        ? [
            { name: 'NotifyExt', ownerPort: 'NotifyPort', protocol: { transport: 'http', endpoint: { urlKey: externUrlKey } } },
            { name: 'NoPortExt', protocol: { transport: 'http', endpoint: { urlKey: `${externUrlKey}.alt` } } },
          ]
        : [],
      aggregates: [{
        name: agg,
        aliases: ['state'],
        stateFields: [{ name: field, type: 'String', default: '', resolvedType: { kind: 'string' } }],
        commands: [{
          name: cmd,
          produces: [ev],
          parameters: [{ name: field, type: 'String', resolvedType: { kind: 'string' } }],
        }],
        events: [{
          name: ev,
          fields: [{ name: field, type: 'String', resolvedType: { kind: 'string' } }],
        }],
      }],
      stories: [],
      useCases: [],
      journeys: [],
      compliance: [],
      pipelines: [],
      sagas: [],
      effects: [],
    },
    behaviors: [{
      kind: 'slice',
      layer: 'domain',
      target: `${agg}.${cmd}`,
      sourceFile: `${sub}.ears`,
      verification: { canonicalSha256: `beh-${sub}` },
      theory: { codegenChannel: 'deterministic' },
      axioms: [],
      rules: [
        { id: ruleEmpty, kind: 'reject', errorCode: ruleEmpty, actions: [{ kind: 'reject', code: ruleEmpty }], guard: { op: '==', left: { kind: 'var', name: field }, right: { kind: 'lit', value: '' } } },
        { id: ruleOk, kind: 'emit', event: ev, actions: [{ kind: 'emit', event: ev }], guard: { op: '!=', left: { kind: 'var', name: field }, right: { kind: 'lit', value: '' } }, post: [{ target: `state.${field}`, expr: { kind: 'var', name: field } }] },
      ],
      testIr: {
        meta: { sourceSha256: `src-${sub}`, target: `${agg}.${cmd}` },
        scenarios: [],
      },
    }],
    eventFolds: [],
    clozeSlots: withVo ? [{ slotId: `${sub}-slot`, target: `${agg}.${cmd}`, kind: 'domain-service', layer: 'domain', tier: 'L2', ruleIds: [ruleOk] }] : [],
    verificationSummary: { solver: 'z3', passed: true, behaviorCount: 1, deterministicCount: 1, clozeCount: 0 },
  };
}

test('Issue #27 BC unit: subdomain-isolated codegen, rootBuild omit/shim, postgres-outbox, CLI flags & emit-tests', () => {
  const work = mkdtempSync(join(tmpdir(), 'truthsrc-issue27-bc-'));
  try {
    const cIdentity = makeSubdomainCanonical({ sub: 'identity', agg: 'UserAccount', cmd: 'Register', ev: 'AccountRegistered', field: 'accountId', withVo: true, externUrlKey: 'timedbox.identity.url' });
    const cPlanning = makeSubdomainCanonical({ sub: 'planning', agg: 'TimeBlock', cmd: 'Schedule', ev: 'TimeBlockScheduled', field: 'blockId' });
    const cExecution = makeSubdomainCanonical({ sub: 'execution', agg: 'FocusSession', cmd: 'Start', ev: 'FocusSessionStarted', field: 'sessionId' });

    const dmPath = writeFile(work, 'truth/domain-map.yaml', `
system: timedbox
boundedContexts:
  - name: timedbox-monolith
    subdomains: [identity, planning, execution]
    package: cn.timedbox
integrations:
  - id: identity-to-execution
    upstreamSubdomain: identity
    upstreamEvent: UserAccount.AccountRegistered
    downstreamSubdomain: execution
    downstreamTarget: FocusSession.Start
    pattern: ACL
`);
    const idJson = writeFile(work, 'tmp-canon/identity.json', JSON.stringify(cIdentity));
    const exJson = writeFile(work, 'tmp-canon/execution.json', JSON.stringify(cExecution));

    // 1. Subdomain-isolated BC generation with rootBuild: true + handwritten bindings drift detection
    const isoOut = join(work, 'out-iso');
    writeFile(isoOut, 'handwritten/scala/cn/timedbox/identity/modules/HandwrittenBindingsModule.scala', 'package cn.timedbox.identity.modules\nclass HandwrittenBindingsModule\n');
    const genRes = generateScalaCqrsPlayServiceV2ForBc({
      bcName: 'timedbox-monolith',
      packaging: 'subdomain-isolated',
      canonicals: [cIdentity, cPlanning, cExecution],
      outDir: isoOut,
      packageName: 'cn.timedbox',
      rootBuild: true,
      subdomainConfigs: [
        { name: 'identity', packageName: 'cn.timedbox.identity', hasHandwrittenTests: true },
        { name: 'planning', packageName: 'cn.timedbox.planning', hasHandwrittenTests: false },
        { name: 'execution', packageName: 'cn.timedbox.execution', hasHandwrittenTests: true },
      ],
    });
    assert.equal(genRes.packaging, 'subdomain-isolated');
    assert.deepEqual(genRes.packagedSubdomains.sort(), ['execution', 'identity', 'planning']);
    assert.equal(genRes.handwrittenDrift.length, 1);
    assert.equal(genRes.handwrittenDrift[0].code, 'HANDWRITTEN_BINDINGS_MISSING_GENERATED_MODULE');
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/identity/domain/entities/UserAccountEntity.scala')), true);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/planning/domain/entities/TimeBlockEntity.scala')), true);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/execution/domain/entities/FocusSessionEntity.scala')), true);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/protobuf/identity/shared_value_objects.proto')), true);
    assert.match(readFileSync(join(isoOut, 'generated-scaffold/protobuf/identity/user_account.proto'), 'utf8'), /import "identity\/shared_value_objects\.proto";/);

    const rootBoot = readFileSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/modules/BootstrapModule.scala'), 'utf8');
    assert.match(rootBoot, /install\(new cn\.timedbox\.identity\.modules\.SubdomainModule\(\)\)/);
    assert.match(rootBoot, /install\(new cn\.timedbox\.planning\.modules\.SubdomainModule\(\)\)/);
    assert.match(rootBoot, /install\(new cn\.timedbox\.execution\.modules\.SubdomainModule\(\)\)/);
    assert.match(rootBoot, /def provideClusterSharding/);
    const subMod = readFileSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/identity/modules/SubdomainModule.scala'), 'utf8');
    assert.doesNotMatch(subMod, /provideClusterSharding|provideExtendedSystem/);

    const svcConf = readFileSync(join(isoOut, 'generated-scaffold/conf/service.conf'), 'utf8');
    assert.match(svcConf, /play\.modules\.enabled \+= "cn\.timedbox\.modules\.BootstrapModule"/);
    assert.match(svcConf, /timedbox\.identity\.url = \$\{TIMEDBOX_IDENTITY_URL\}/);

    const serConf = readFileSync(join(isoOut, 'generated-scaffold/conf/serialization.conf'), 'utf8');
    assert.match(serConf, /domainProto_identity = "cn\.timedbox\.identity\.infrastructure\.persistence\.DomainProtoSerializer"/);
    assert.match(serConf, /domainProto_planning = "cn\.timedbox\.planning\.infrastructure\.persistence\.DomainProtoSerializer"/);
    assert.match(serConf, /domainProto_execution = "cn\.timedbox\.execution\.infrastructure\.persistence\.DomainProtoSerializer"/);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/build.sbt')), false);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/project/build.properties')), false);
    assert.equal(existsSync(join(isoOut, 'handwritten/test/cn/timedbox/identity/.gitkeep')), true);
    assert.equal(existsSync(join(isoOut, 'handwritten/test/cn/timedbox/planning/.gitkeep')), false);
    assert.equal(existsSync(join(isoOut, 'handwritten/test/cn/timedbox/execution/.gitkeep')), true);
    // Conditional emission (H-28 first slice): fixture declares no HTTP
    // surface, so no HealthController/HttpContract/api suite is emitted.
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/controllers/HealthController.scala')), false);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/controllers/identity/HttpContract.scala')), false);
    assert.match(readFileSync(join(isoOut, 'generated-scaffold/conf/application.conf'), 'utf8'), /cn\.timedbox\.modules\.BootstrapModule/);
    // H-08: dev.conf moved out of production conf to handwritten/local.
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/conf/dev.conf')), false);
    assert.match(readFileSync(join(isoOut, 'handwritten/local/dev.conf'), 'utf8'), /cn\.timedbox\.modules\.BootstrapModule/);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/conf/persistence.conf')), true);
    assert.match(readFileSync(join(isoOut, '.github/workflows/ci.yml'), 'utf8'), /timedbox-timedbox-monolith/);

    // 1a. Route merger scopes subdomain controllers, deduplicates /health, omits empty comment-only blocks, and rejects duplicate HTTP routes
    const mergedRoutes = mergeSubdomainRoutes('timedbox-monolith', [
      { subdomain: 'identity', slug: 'identity', packageName: 'cn.timedbox.identity', content: '# comment\n\nGET /health controllers.HealthController.health()\nGET /api/v1/status controllers.StatusController.status()\nPOST /api/v1/users controllers.RegisterUserPlayController.register()\n' },
      { subdomain: 'empty', slug: 'empty', packageName: 'cn.timedbox.empty', content: '# only comment\n\nGET /health controllers.HealthController.health()\n' },
      { subdomain: 'execution', slug: 'execution', packageName: 'cn.timedbox.execution', content: 'GET /health controllers.HealthController.health()\nPOST /api/v1/sessions controllers.StartFocusPlayController.start()\n' },
    ]);
    assert.equal((mergedRoutes.match(/controllers\.HealthController\.health/gu) ?? []).length, 1);
    assert.doesNotMatch(mergedRoutes, /subdomain: empty/);
    assert.match(mergedRoutes, /GET \/api\/v1\/status controllers\.identity\.StatusController\.status\(\)/);
    assert.match(mergedRoutes, /POST \/api\/v1\/users controllers\.identity\.RegisterUserPlayController\.register\(\)/);
    assert.match(mergedRoutes, /POST \/api\/v1\/sessions controllers\.execution\.StartFocusPlayController\.start\(\)/);
    assert.throws(
      () => mergeSubdomainRoutes('timedbox', [
        { subdomain: 'identity', slug: 'identity', packageName: 'cn.timedbox.identity', content: 'POST /api/v1/dup controllers.A.run()\n' },
        { subdomain: 'execution', slug: 'execution', packageName: 'cn.timedbox.execution', content: 'POST /api/v1/dup controllers.B.run()\n' },
      ]),
      /V2_SUBDOMAIN_ROUTE_COLLISION/,
    );

    // 1a2. Re-generation overwrites stale generated scaffold (with @generated + @canonical-v2 header), handles external BC integration filtering & includeFrameworkLayers=false
    const uaEntityText = readFileSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/identity/domain/entities/UserAccountEntity.scala'), 'utf8');
    assert.match(uaEntityText, /^\/\/ @generated/);
    assert.match(uaEntityText, /@canonical-v2 [0-9a-f]{64}/);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/net/imadz/common/CommonTypes.scala')), false);
    assert.doesNotMatch(readFileSync(join(isoOut, 'handwritten/scala/cn/timedbox/identity/modules/HandwrittenBindingsModule.scala'), 'utf8'), /@generated/);
    writeFile(isoOut, 'generated-scaffold/scala/cn/timedbox/modules/BootstrapModule.scala', '// stale-edit\n');
    const cIdentityContextOnly = { ...cIdentity, subdomain: undefined };
    const extDm = {
      system: 'timedbox',
      boundedContexts: [
        { name: 'timedbox-monolith', subdomains: ['identity', 'planning', 'execution'], package: 'cn.timedbox' },
        { name: 'billing-bc', subdomains: ['billing'], package: 'cn.billing' },
      ],
      integrations: [
        { id: 'bill-to-exec', upstreamSubdomain: 'billing', upstreamEvent: 'Invoice.Paid', downstreamSubdomain: 'execution', downstreamTarget: 'FocusSession.Start', pattern: 'ACL' },
      ],
    };
    const regenRes = generateScalaCqrsPlayServiceV2ForBc({
      bcName: 'timedbox-monolith',
      packaging: 'subdomain-isolated',
      domainMap: extDm,
      canonicals: [cIdentityContextOnly, cPlanning, cExecution],
      outDir: isoOut,
      packageName: 'cn.timedbox',
      rootBuild: true,
    });
    assert.equal(regenRes.externalIntegrationsCount, 1);
    assert.match(readFileSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/modules/BootstrapModule.scala'), 'utf8'), /final class BootstrapModule/);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/execution/application/aggregates/behaviors/FocusSessionExternalEvents.scala')), true);
    assert.equal(existsSync(join(isoOut, 'generated-scaffold/scala/cn/timedbox/identity/application/aggregates/behaviors/UserAccountExternalEvents.scala')), false);

    const noFwOut = join(work, 'out-nofw');
    generateScalaCqrsPlayServiceV2ForBc({
      bcName: 'timedbox-nofw',
      packaging: 'subdomain-isolated',
      canonicals: [cIdentity, cExecution],
      outDir: noFwOut,
      packageName: 'cn.timedbox',
      includeFrameworkLayers: false,
    });
    assert.equal(existsSync(join(noFwOut, 'generated-scaffold/scala/cn/timedbox/modules/BootstrapModule.scala')), false);
    assert.equal(existsSync(join(noFwOut, 'generated-scaffold/scala/cn/timedbox/identity/domain/entities/UserAccountEntity.scala')), true);
    assert.equal(existsSync(join(noFwOut, 'generated-scaffold/scala/net/imadz/common/CommonTypes.scala')), true);

    // Verify annotated canonical tags subdomains on behaviors, aggregates, externContracts, and clozeSlots
    const annotatedCan = JSON.parse(readFileSync(genRes.canonicalPath, 'utf8'));
    assert.equal(annotatedCan.behaviors.find(b => b.target === 'UserAccount.Register')?.subdomain, 'identity');
    assert.equal(annotatedCan.structures.aggregates.find(a => a.name === 'FocusSession')?.subdomain, 'execution');
    assert.equal(annotatedCan.structures.externContracts.find(e => e.name === 'NotifyExt')?.subdomain, 'identity');
    assert.equal(annotatedCan.structures.externContracts.find(e => e.name === 'NoPortExt')?.subdomain, 'identity');
    assert.equal(annotatedCan.clozeSlots.find(s => s.slotId === 'identity-slot')?.subdomain, 'identity');

    // 1b. postgres-outbox mode emits lean root BootstrapModule without Akka ClusterSharding
    const pgOut = join(work, 'out-pg');
    const cPgId = makeSubdomainCanonical({ sub: 'identity', agg: 'UserAccount', cmd: 'Register', ev: 'AccountRegistered', field: 'accountId', writeAuthority: 'postgres-outbox' });
    const cPgEx = makeSubdomainCanonical({ sub: 'execution', agg: 'FocusSession', cmd: 'Start', ev: 'FocusSessionStarted', field: 'sessionId', writeAuthority: 'postgres-outbox' });
    generateScalaCqrsPlayServiceV2ForBc({
      bcName: 'timedbox-pg',
      packaging: 'subdomain-isolated',
      canonicals: [cPgId, cPgEx],
      outDir: pgOut,
      packageName: 'cn.timedbox',
    });
    const pgBoot = readFileSync(join(pgOut, 'generated-scaffold/scala/cn/timedbox/modules/BootstrapModule.scala'), 'utf8');
    assert.doesNotMatch(pgBoot, /provideClusterSharding/);
    assert.match(pgBoot, /install\(new cn\.timedbox\.identity\.modules\.SubdomainModule\(\)\)/);

    // 2. Classic monolith & context-map modes preserved
    const monoOut = join(work, 'out-mono');
    writeFile(monoOut, 'handwritten/scala/cn/mono/modules/HandwrittenBindingsModule.scala', '// custom-keep\n');
    const monoRes = generateScalaCqrsPlayServiceV2ForBc({
      bcName: 'mono',
      packaging: 'monolith',
      canonicals: [cIdentity, cExecution],
      outDir: monoOut,
      packageName: 'cn.mono',
    });
    assert.equal(monoRes.packaging, 'monolith');
    assert.equal(existsSync(join(monoOut, 'generated-scaffold/build.sbt')), true);
    assert.equal(readFileSync(join(monoOut, 'handwritten/scala/cn/mono/modules/HandwrittenBindingsModule.scala'), 'utf8'), '// custom-keep\n');

    const cmOut = join(work, 'out-cm');
    const cmRes = generateScalaCqrsPlayServiceV2ForBc({
      bcName: 'ex-bc',
      domainMap: {
        system: 'timedbox',
        boundedContexts: [
          { name: 'id-bc', subdomains: ['identity'], package: 'cn.cm.id' },
          { name: 'ex-bc', subdomains: ['execution'], package: 'cn.cm.ex' },
        ],
        integrations: [
          { id: 'id-ex', upstreamSubdomain: 'identity', upstreamEvent: 'UserAccount.AccountRegistered', downstreamSubdomain: 'execution', downstreamTarget: 'FocusSession.Start', pattern: 'ACL' },
        ],
      },
      canonicals: [cIdentity, cExecution],
      outDir: cmOut,
    });
    assert.equal(cmRes.packaging, 'context-map');
    assert.deepEqual(cmRes.packagedSubdomains, ['execution']);
    assert.equal(cmRes.externalIntegrationsCount, 1);

    // 3. CLI flags & defaults
    const cliIsoOut = join(work, 'out-cli-iso');
    assert.equal(generateV2Cli(['--canonicals', `${idJson},${exJson}`, '--bc', 'timedbox-monolith', '--domain-map', dmPath, '--out', cliIsoOut, '--package', 'cn.timedbox', '--package-isolation', '--root-build']).packaging, 'subdomain-isolated');
    assert.equal(existsSync(join(cliIsoOut, 'generated-scaffold/build.sbt')), false);

    const cliShimOut = join(work, 'out-cli-shim');
    assert.equal(generateV2Cli(['--canonicals', `${idJson},${exJson}`, '--bc', 'timedbox-monolith', '--out', cliShimOut, '--package', 'cn.timedbox', '--packaging', 'subdomain-isolated', '--build-sbt-mode', 'shim']).packaging, 'subdomain-isolated');
    assert.match(readFileSync(join(cliShimOut, 'generated-scaffold/build.sbt'), 'utf8'), /Compatibility shim/);

    assert.equal(generateV2Cli(['--canonicals', `${idJson},${exJson}`, '--bc', 'timedbox-monolith', '--domain-map', dmPath, '--out', join(work, 'out-cli-cm')]).packaging, 'context-map');
    assert.equal(generateV2Cli(['--canonicals', `${idJson},${exJson}`, '--bc', 'auto-mono', '--out', join(work, 'out-cli-auto-mono')]).packaging, 'monolith');
    const cliFlagOnlyOut = join(work, 'out-cli-flag-only');
    assert.equal(generateV2Cli(['--canonicals', `${idJson},${exJson}`, '--out', cliFlagOnlyOut, '--package', 'cn.timedbox', '--package-isolation']).packaging, 'subdomain-isolated');
    assert.equal(existsSync(join(cliFlagOnlyOut, 'generated-scaffold/build.sbt')), true);
    assert.equal(existsSync(join(cliFlagOnlyOut, 'generated-scaffold/project/build.properties')), true);

    assert.throws(() => generateV2Cli(['--out', cliFlagOnlyOut, '--bc', 'x']), /requires --canonicals/);
    assert.throws(() => generateV2Cli(['--out', cliFlagOnlyOut, '--packaging', 'monolith']), /requires --canonicals/);
    assert.throws(() => generateV2Cli(['--out', cliFlagOnlyOut, '--packaging', 'subdomain-isolated']), /requires --canonicals/);
    assert.throws(() => generateV2Cli(['--out', cliFlagOnlyOut, '--package-isolation']), /requires --canonicals/);

    // 4. emit-tests dual mode (classic vs isolated)
    const classicEmit = emitV2ExecutableTests(cIdentity, { outDir: join(work, 'out-t-classic'), targets: ['typescript', 'scala'], packageName: 'cn.classic' });
    assert.ok(classicEmit.emitted.some(e => e.kind === 'gherkin' && !e.relativePath.startsWith('features/identity/')));
    assert.ok(classicEmit.emitted.some(e => e.kind === 'typescript-node-test'));
    assert.ok(classicEmit.emitted.some(e => e.kind === 'scala-scalatest'));

    const isoCan = JSON.parse(readFileSync(genRes.canonicalPath, 'utf8'));
    const isoEmit = emitV2ExecutableTests(isoCan, { outDir: isoOut, targets: ['typescript', 'scala', 'scala-cqrs-play-service-v2'], packageName: 'cn.timedbox' });
    assert.equal(existsSync(join(isoOut, 'generated-tests/manifest.sha256.json')), true);
    assert.equal(existsSync(join(isoOut, 'generated-tests/scala/cn/timedbox/identity/domain/invariants/UserAccountRegisterEarsSpec.scala')), true);
    assert.equal(existsSync(join(isoOut, 'generated-tests/scala/cn/timedbox/planning/domain/invariants/TimeBlockScheduleEarsSpec.scala')), true);
    assert.equal(existsSync(join(isoOut, 'generated-tests/scala/cn/timedbox/execution/domain/invariants/FocusSessionStartEarsSpec.scala')), true);
    assert.equal(isoEmit.emitted.filter(e => e.kind === 'typescript-interfaces-http').length, 1);
    // Conditional emission: no HTTP declaration in fixture => no locked HTTP oracle.
    assert.equal(isoEmit.emitted.filter(e => e.kind === 'scala-strict-interfaces-http').length, 0);
    assert.equal(isoEmit.emitted.filter(e => e.kind === 'scala-interfaces-http').length, 3);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
