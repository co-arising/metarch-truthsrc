// Fast pure-JS unit tests for Issue #27: subdomain-isolation config/gate, verify-gate, emit-tests, and scorecard.
// Zero Z3/scalac spawns (~0.3s) so Phase 1 mutation indexing stays sub-second.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { emitV2ExecutableTests } from '../lib/v2/test-emitter/emit.mjs';
import { buildQualityScorecardV2 } from '../lib/v2/scorecard-v2.mjs';
import {
  buildAllowedCrossSubdomainRules,
  buildSubdomainIsolationMetadata,
  checkSubdomainPackageIsolation,
  deriveDeterministicSerializerId,
  deriveSubdomainPackageName,
  resolveSubdomainIsolationConfig,
  slugifySubdomainPackageSegment,
} from '../lib/v2/subdomain-isolation.mjs';
import { runV2VerifyGate } from '../lib/v2/verify-gate.mjs';

function writeFile(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

test('Issue #27 unit: config normalization, serializer IDs, allowed rules, and fail-closed validation', () => {
  const work = mkdtempSync(join(tmpdir(), 'truthsrc-issue27-unit-cfg-'));
  try {
    assert.equal(slugifySubdomainPackageSegment(''), 'core');
    assert.equal(slugifySubdomainPackageSegment('01-billing'), 'sub_01_billing');
    assert.equal(slugifySubdomainPackageSegment('Identity-Core'), 'identity_core');

    assert.equal(deriveSubdomainPackageName('cn.timedbox', 'identity'), 'cn.timedbox.identity');
    assert.equal(deriveSubdomainPackageName('cn.timedbox', 'identity', 'custom.id'), 'custom.id');
    assert.throws(() => deriveSubdomainPackageName('BAD-PKG', 'identity'), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => deriveSubdomainPackageName('cn.timedbox', 'identity', 'BAD-PKG'), /V2_SUBDOMAIN_ISOLATION_INVALID/);

    const id1 = deriveDeterministicSerializerId('cn.timedbox.identity');
    const id2 = deriveDeterministicSerializerId('cn.timedbox.execution');
    assert.ok(Number.isInteger(id1) && id1 > 741000);
    assert.notEqual(id1, id2);
    assert.equal(id1, deriveDeterministicSerializerId('cn.timedbox.identity'));

    assert.equal(resolveSubdomainIsolationConfig(null, work), null);
    assert.equal(resolveSubdomainIsolationConfig({ packageName: 'cn.timedbox' }, work), null);

    const cfg = resolveSubdomainIsolationConfig({
      packageName: 'cn.timedbox',
      rootBuild: true,
      domainMap: 'truth/domain-map.yaml',
      subdomains: [
        'truth/identity',
        { name: 'execution', truth: 'truth/execution', hasHandwrittenTests: false },
        { subdomain: 'billing', package: 'cn.timedbox.billing' },
      ],
    }, work);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.rootBuild, true);
    assert.equal(cfg.buildSbtMode, 'omit');
    assert.equal(cfg.domainMapPath, join(work, 'truth/domain-map.yaml'));
    assert.deepEqual(cfg.subdomains.map(s => s.name), ['identity', 'execution', 'billing']);
    assert.equal(cfg.subdomains[0].packageName, 'cn.timedbox.identity');
    assert.equal(cfg.subdomains[1].hasHandwrittenTests, false);
    assert.equal(cfg.subdomains[2].packageName, 'cn.timedbox.billing');
    assert.equal(cfg.subdomains[2].truthRoot, join(work, 'truth/billing'));

    const boolCfg = resolveSubdomainIsolationConfig({
      packageIsolation: true,
      buildSbtMode: 'shim',
      subdomains: [{ context: 'ops' }],
    }, work);
    assert.equal(boolCfg.enabled, true);
    assert.equal(boolCfg.rootBuild, true);
    assert.equal(boolCfg.basePackage, 'example.v2');
    assert.equal(boolCfg.subdomains[0].name, 'ops');
    assert.equal(boolCfg.subdomains[0].packageName, 'example.v2.ops');

    const stdCfg = resolveSubdomainIsolationConfig({
      packageIsolation: 'subdomain',
      buildSbtMode: 'standard',
      subdomains: [{ name: 'a' }],
    }, work);
    assert.equal(stdCfg.rootBuild, false);

    assert.equal(slugifySubdomainPackageSegment(null), 'core');
    assert.equal(deriveSubdomainPackageName(null, 'a'), 'example.v2.a');

    const rules = buildAllowedCrossSubdomainRules(cfg.subdomains, {
      integrations: [
        { upstreamSubdomain: 'identity', downstreamSubdomain: 'execution' },
        { id: 'self', upstreamSubdomain: 'identity', downstreamSubdomain: 'identity' },
        { id: 'unknown', upstreamSubdomain: 'ghost', downstreamSubdomain: 'execution' },
        { upstreamSubdomain: 'identity' },
      ],
    });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].id, 'identity-to-execution');
    assert.equal(rules[0].fromSubdomain, 'execution');
    assert.equal(rules[0].toSubdomain, 'identity');
    assert.ok(rules[0].allowedPrefixes.includes('cn.timedbox.identity.application.ports'));

    const customRules = buildAllowedCrossSubdomainRules(cfg.subdomains, {
      contextMap: [
        { from: 'identity', to: 'execution', allowedPackages: ['cn.timedbox.identity.contracts'] },
      ],
    });
    assert.equal(customRules.length, 1);
    assert.deepEqual(customRules[0].allowedPrefixes, ['cn.timedbox.identity.contracts']);

    assert.throws(() => resolveSubdomainIsolationConfig({ packageIsolation: 'subdomain', subdomains: [] }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => resolveSubdomainIsolationConfig({ packageIsolation: true, subdomains: [] }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => resolveSubdomainIsolationConfig({ packageName: 'cn.timedbox', subdomains: ['  '] }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => resolveSubdomainIsolationConfig({ packageName: 'cn.timedbox', subdomains: [null] }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => resolveSubdomainIsolationConfig({ packageName: 'cn.timedbox', subdomains: [{}] }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => resolveSubdomainIsolationConfig({ packageName: 'cn.timedbox', subdomains: [{ name: 'dup' }, { name: 'dup' }] }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => resolveSubdomainIsolationConfig({
      packageName: 'cn.timedbox',
      subdomains: [
        { name: 'identity', packageName: 'cn.timedbox.shared' },
        { name: 'execution', packageName: 'cn.timedbox.shared' },
      ],
    }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
    assert.throws(() => resolveSubdomainIsolationConfig({
      packageName: 'cn.timedbox',
      subdomains: [
        { name: 'identity', packageName: 'cn.timedbox.core' },
        { name: 'execution', packageName: 'cn.timedbox.core.sub' },
      ],
    }, work), /V2_SUBDOMAIN_ISOLATION_INVALID/);

    const plain = checkSubdomainPackageIsolation(work);
    assert.equal(plain.enabled, false);
    assert.equal(plain.passed, true);

    writeFile(work, 'truthsrc.v2.json', '{ invalid json');
    assert.throws(() => checkSubdomainPackageIsolation(work), /V2_SUBDOMAIN_ISOLATION_INVALID/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Issue #27 unit: cross-subdomain package isolation gate enforces ports-only across generated & handwritten Scala', () => {
  const work = mkdtempSync(join(tmpdir(), 'truthsrc-issue27-unit-gate-'));
  try {
    const isolation = buildSubdomainIsolationMetadata({
      basePackage: 'cn.timedbox',
      subdomains: [
        { name: 'identity', packageName: 'cn.timedbox.identity' },
        { name: 'planning', packageName: 'cn.timedbox.planning' },
        { name: 'execution', packageName: 'cn.timedbox.execution' },
      ],
      domainMap: {
        integrations: [
          { id: 'identity-to-execution', upstreamSubdomain: 'identity', downstreamSubdomain: 'execution' },
          { id: 'misconfigured-domain', upstreamSubdomain: 'identity', downstreamSubdomain: 'execution', allowedPackages: ['cn.timedbox.identity.domain'] },
          { id: 'other-pair', upstreamSubdomain: 'execution', downstreamSubdomain: 'planning', allowedPackages: ['cn.timedbox.execution.application.ports'] },
        ],
      },
    });

    writeFile(work, 'generated-scaffold/scala/cn/timedbox/modules/BootstrapModule.scala', [
      'package cn.timedbox.modules',
      'import cn.timedbox.identity.modules.SubdomainModule',
      'object BootstrapModule {',
      '  val b = cn.timedbox.execution.modules.SubdomainModule',
      '}',
    ].join('\n'));
    writeFile(work, 'handwritten/scala/cn/timedbox/execution/application/Bridge.scala', [
      'package cn.timedbox.execution.application',
      'import cn.timedbox.identity.application.ports',
      'import cn.timedbox.identity.application.ports.AccountDirectoryPort',
      '// comment mentioning cn.timedbox.identity.domain.UserAccount should be ignored',
      '/* block comment cn.timedbox.identity.infrastructure.Foo */',
      '* doc line cn.timedbox.identity.modules.SubdomainModule',
      'object Bridge',
    ].join('\n'));
    writeFile(work, 'handwritten/scala/cn/timedbox/execution/README.txt', 'import cn.timedbox.identity.domain.NotScala\n');

    const passRes = checkSubdomainPackageIsolation(work, { isolation });
    assert.equal(passRes.enabled, true);
    assert.equal(passRes.passed, true);
    assert.equal(passRes.checkedCount, 1);

    writeFile(work, 'handwritten/scala/cn/timedbox/execution/domain/Leak.scala', [
      'package cn.timedbox.execution.domain',
      'import cn.timedbox.identity.domain.entities.UserAccountEntity',
      'object Leak {',
      '  val dec = cn.timedbox.identity.infrastructure.persistence.DomainEventDecoder',
      '}',
    ].join('\n'));
    writeFile(work, 'generated-scaffold/scala/cn/timedbox/identity/application/ReverseLeak.scala', [
      'package cn.timedbox.identity.application',
      'import cn.timedbox.execution.application.ports.NotDeclaredPort',
      'object ReverseLeak',
    ].join('\n'));

    const failRes = checkSubdomainPackageIsolation(work, { isolation });
    assert.equal(failRes.passed, false);
    assert.equal(failRes.checkedCount, 3);
    assert.equal(failRes.violations.length, 3);
    assert.ok(failRes.violations.every(v => v.rule === 'V2_SUBDOMAIN_PACKAGE_ISOLATION_VIOLATION'));
    const impLeak = failRes.violations.find(v => v.kind === 'import' && v.fromSubdomain === 'execution' && v.toSubdomain === 'identity');
    assert.equal(impLeak.line, 2);
    assert.match(impLeak.message, /:2\)/);
    const fqnLeak = failRes.violations.find(v => v.kind === 'qualified-ref' && v.target.includes('infrastructure.persistence'));
    assert.equal(fqnLeak.line, 4);
    assert.ok(failRes.violations.some(v => v.kind === 'import' && v.fromSubdomain === 'identity' && v.toSubdomain === 'execution'));

    // Single-subdomain isolation metadata -> disabled with subdomain list preserved
    const singleRes = checkSubdomainPackageIsolation(work, {
      isolation: { enabled: true, subdomains: [{ name: 'only', packageName: 'cn.timedbox.only' }] },
    });
    assert.equal(singleRes.enabled, false);
    assert.deepEqual(singleRes.subdomains, ['only']);

    // Multi-subdomain isolation without allowedCrossSubdomain still enforces isolation cleanly
    const noRulesRes = checkSubdomainPackageIsolation(work, {
      isolation: {
        enabled: true,
        subdomains: [
          { name: 'identity', packageName: 'cn.timedbox.identity' },
          { name: 'execution', packageName: 'cn.timedbox.execution' },
        ],
      },
    });
    assert.equal(noRulesRes.enabled, true);
    assert.equal(noRulesRes.passed, false);

    // Also resolves isolation from root truthsrc.v2.json when canonicalV2 is omitted
    writeFile(work, 'truthsrc.v2.json', JSON.stringify({
      packageName: 'cn.timedbox',
      packageIsolation: 'subdomain',
      subdomains: ['truth/identity', 'truth/execution'],
    }));
    const fromCfgRes = checkSubdomainPackageIsolation(work);
    assert.equal(fromCfgRes.enabled, true);
    assert.equal(fromCfgRes.passed, false);

    // Verify gate fails closed without requiring scalac when isolation fails.
    writeFile(work, 'generated-tests/manifest.sha256.json', JSON.stringify({ files: [] }));
    writeFile(work, '.truthsrc/canonical-v2.json', JSON.stringify({ canonicalSha256: 'abc', subdomainIsolation: isolation, behaviors: [] }));
    const verifyRes = runV2VerifyGate({
      rootDir: work,
      targets: ['typescript'],
      canonicalFile: join(work, '.truthsrc/canonical-v2.json'),
      strict: false,
    });
    assert.equal(verifyRes.passed, false);
    assert.equal(verifyRes.subdomainIsolationCheck.passed, false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Issue #27 unit: scorecard root/scaffold JUnit fallback, aggregate subdomain disambiguation, evidencePack & minimal emit', () => {
  const scWork = mkdtempSync(join(tmpdir(), 'truthsrc-issue27-sc-'));
  try {
    writeFile(scWork, 'generated-scaffold/scala/A.scala', 'object A\n'.repeat(20));
    writeFile(scWork, 'generated-scaffold/target/test-reports/TEST-Sub.xml', '<testsuite name="Sub" tests="4" failures="0" errors="0" skipped="0"></testsuite>\n');
    writeFile(scWork, '.truthsrc/canonical-v2.json', JSON.stringify({
      canonicalSha256: 'sha1',
      subdomainIsolation: { enabled: true, subdomains: [{ name: 'a', packageName: 'x.a' }, { name: 'b', packageName: 'x.b' }] },
      structures: {
        aggregates: [
          { name: 'Item', subdomain: 'a', deadlines: [] },
          { name: 'Item', subdomain: 'b', deadlines: [] },
        ],
        stories: [],
        externContracts: [],
      },
      behaviors: [
        { layer: 'domain', subdomain: 'a', target: 'Item.Create', rules: [{ id: 'R1' }], axioms: [{ kind: 'invariant', id: 'AX1', canonicalExpr: 'x > 0' }] },
      ],
      verificationSummary: { behaviorCount: 1, deterministicCount: 1, clozeCount: 0 },
    }));
    writeFile(scWork, '.truthsrc/v2-provenance.json', JSON.stringify({
      manifestCheck: { passed: true, verifiedFiles: 2 },
      onionCheck: { checkedCount: 2, violations: [] },
      subdomainIsolationCheck: { enabled: true, passed: false, checkedCount: 3, violations: [{ rule: 'V2_SUBDOMAIN_PACKAGE_ISOLATION_VIOLATION' }], subdomains: ['a', { name: 'b' }] },
    }));
    const sc = buildQualityScorecardV2({ rootDir: scWork });
    assert.equal(sc.kpis.ciExecution.junit?.tests, 4);
    assert.equal(sc.kpis.aggregateAxiomCoverage.totalAggregates, 2);
    assert.equal(sc.kpis.aggregateAxiomCoverage.coveredAggregates, 1);
    assert.deepEqual(sc.kpis.aggregateAxiomCoverage.zeroAxiomAggregates, ['Item']);
    assert.equal(sc.evidencePack.subdomainIsolation.passed, false);
    assert.equal(sc.evidencePack.subdomainIsolation.checkedFiles, 3);
    assert.equal(sc.evidencePack.subdomainIsolation.violations, 1);
    assert.deepEqual(sc.evidencePack.subdomainIsolation.subdomains, ['a', 'b']);

    // Root target/test-reports takes precedence over generated-scaffold/target/test-reports
    writeFile(scWork, 'target/test-reports/TEST-Root.xml', '<testsuite name="R" tests="7" failures="0" errors="0" skipped="0"></testsuite>\n');
    const scRoot = buildQualityScorecardV2({ rootDir: scWork });
    assert.equal(scRoot.kpis.ciExecution.junit?.tests, 7);

    // Explicit junitDir override + disabled subdomainIsolation in verifyRec
    writeFile(scWork, 'custom-junit/TEST-Custom.xml', '<testsuite name="C" tests="9" failures="0" errors="0" skipped="0"></testsuite>\n');
    writeFile(scWork, '.truthsrc/v2-provenance-off.json', JSON.stringify({
      manifestCheck: { passed: true, verifiedFiles: 1 },
      onionCheck: { checkedCount: 1, violations: [] },
      subdomainIsolationCheck: { enabled: false, passed: true, checkedCount: 0, violations: [], subdomains: [] },
    }));
    const sc2 = buildQualityScorecardV2({
      rootDir: scWork,
      junitDir: join(scWork, 'custom-junit'),
      verifyFile: join(scWork, '.truthsrc/v2-provenance-off.json'),
    });
    assert.equal(sc2.kpis.ciExecution.junit?.tests, 9);
    assert.equal(sc2.evidencePack.subdomainIsolation, undefined);

    // Minimal enabled subdomainIsolationCheck defaults missing fields to 0 / []
    writeFile(scWork, '.truthsrc/v2-provenance-min.json', JSON.stringify({
      manifestCheck: { passed: true, verifiedFiles: 1 },
      onionCheck: { checkedCount: 1, violations: [] },
      subdomainIsolationCheck: { enabled: true, passed: true },
    }));
    const sc3 = buildQualityScorecardV2({
      rootDir: scWork,
      verifyFile: join(scWork, '.truthsrc/v2-provenance-min.json'),
    });
    assert.deepEqual(sc3.evidencePack.subdomainIsolation, { passed: true, checkedFiles: 0, violations: 0, subdomains: [] });

    // Minimal isolated canonical with omitted optional arrays verifies filterList fallback
    const minEmit = emitV2ExecutableTests({
      context: 'min',
      canonicalSha256: 'abc',
      subdomainIsolation: { enabled: true, subdomains: [{ name: 'a', packageName: 'cn.min.a' }] },
      structures: {},
    }, { outDir: join(scWork, 'out-min'), targets: ['typescript'], packageName: 'cn.min' });
    assert.equal(minEmit.manifestCount, 1);
  } finally {
    rmSync(scWork, { recursive: true, force: true });
  }
});
