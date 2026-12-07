import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCALA_STATIC_PLUGIN_VERSIONS,
  buildStaticQualityScaffoldEntries,
  renderCheckBannedPatternsScript,
  renderCheckMagicLiteralsScript,
  renderCheckScalaComplexityScript,
  renderChecksSbt,
  renderDefaultMagicLiteralsAllowJson,
  renderGeneratedServiceCiWorkflow,
  renderPluginsSbt,
  renderScalafixConf,
  renderScalafmtConf,
} from '../lib/v2/targets/scala-play/static-quality-suite.mjs';
import { runRegenParityCheck } from '../tools/check-regen-parity.mjs';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(REPO_ROOT, 'bin', 'truthsrc.js');

describe('generated Scala 5-layer static quality suite & regen parity (#14, #15, #25)', () => {
  it('renders deterministic plugins, checks.sbt, scalafix, scalafmt, allowlist, scripts, and CI workflow', () => {
    assert.equal(SCALA_STATIC_PLUGIN_VERSIONS.wartremover, '3.2.5');
    assert.equal(SCALA_STATIC_PLUGIN_VERSIONS.scapegoat, '3.1.2');
    assert.equal(SCALA_STATIC_PLUGIN_VERSIONS.scalafix, '0.13.0');
    assert.equal(SCALA_STATIC_PLUGIN_VERSIONS.scalafmt, '3.8.6');

    const plugins = renderPluginsSbt();
    assert.match(plugins, /sbt-wartremover" % "3\.2\.5"/u);
    assert.match(plugins, /sbt-scapegoat" % "1\.2\.13"/u);
    assert.match(plugins, /sbt-scalafix" % "0\.13\.0"/u);
    assert.match(plugins, /sbt-scalafmt" % "2\.5\.4"/u);

    const checks = renderChecksSbt();
    assert.match(checks, /scapegoatVersion := "3\.1\.2"/u);
    assert.match(checks, /wartremoverErrors \+\+= Seq/u);
    assert.match(checks, /Wart\.OptionPartial/u);
    assert.match(checks, /wartremoverExcluded \+\+=/u);

    assert.match(renderScalafixConf(), /DisableSyntax\.noVars = true/u);
    assert.match(renderScalafmtConf(), /version = 3\.8\.6/u);

    const allow = JSON.parse(renderDefaultMagicLiteralsAllowJson());
    assert.equal(allow.schemaVersion, 'co-arising.magic-literals-allow/v1');
    assert.ok(allow.allowedNumbers.includes('403'));
    assert.ok(allow.allowedStrings.includes('UNAUTHORIZED'));

    assert.match(renderCheckMagicLiteralsScript(), /magic-literals:/u);
    assert.match(renderCheckBannedPatternsScript(), /banned\/no-db-access-in-domain/u);
    assert.match(renderCheckScalaComplexityScript(), /scala-complexity:/u);

    const ciYml = renderGeneratedServiceCiWorkflow('demo-core');
    assert.match(ciYml, /name: demo-core-static-quality-ci/u);
    assert.match(ciYml, /java-version: 17/u);
    assert.match(ciYml, /check-banned-patterns\.mjs/u);
    assert.match(ciYml, /check-magic-literals\.mjs/u);
    assert.match(ciYml, /check-scala-complexity\.mjs/u);
    assert.match(ciYml, /scapegoat/u);

    const entries = buildStaticQualityScaffoldEntries([{ document: 'd', pointer: '/s' }]);
    assert.equal(entries.length, 8);
    assert.ok(entries.every(e => e.kind === 'build' && e.content.length > 0));
  });

  it('emits static quality suite + root CI workflow, eliminates generator Scapegoat/Wart violations, and catches injected defects', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-static-suite-'));
    const proj = join(tmp, 'svc');
    try {
      execFileSync(process.execPath, [
        BIN, 'init-v2', proj,
        '--target', 'scala-cqrs-play-service-v2',
        '--package', 'example.quality',
      ], { stdio: 'pipe' });

      // All managed gate files + root CI workflow exist
      const expectedPaths = [
        '.github/workflows/ci.yml',
        'generated-scaffold/project/plugins.sbt',
        'generated-scaffold/checks.sbt',
        'generated-scaffold/.scalafix.conf',
        'generated-scaffold/.scalafmt.conf',
        'generated-scaffold/scripts/magic-literals-allow.json',
        'generated-scaffold/scripts/check-magic-literals.mjs',
        'generated-scaffold/scripts/check-banned-patterns.mjs',
        'generated-scaffold/scripts/check-scala-complexity.mjs',
      ];
      for (const rel of expectedPaths) {
        assert.equal(existsSync(join(proj, rel)), true, `missing emitted gate file: ${rel}`);
      }

      // Managed root CI workflow uses <system>-<context> and is overwritten deterministically on regen
      const ciPath = join(proj, '.github/workflows/ci.yml');
      assert.match(readFileSync(ciPath, 'utf8'), /^name: svc-core-static-quality-ci$/mu);
      writeFileSync(ciPath, 'tampered: true\n', 'utf8');
      execFileSync(process.execPath, [
        BIN, 'generate-v2',
        '--in', join(proj, '.truthsrc/canonical-v2.json'),
        '--out', proj,
        '--target', 'scala-cqrs-play-service-v2',
        '--package', 'example.quality',
      ], { stdio: 'pipe' });
      assert.match(readFileSync(ciPath, 'utf8'), /^name: svc-core-static-quality-ci$/mu);

      // Default service-core fallback when canonical omits system/context
      const fallbackDir = join(tmp, 'fallback-svc');
      generateScalaCqrsPlayServiceV2({ structures: { aggregates: [], stories: [], ports: [], readModels: [] }, behaviors: [] }, { outDir: fallbackDir });
      assert.match(readFileSync(join(fallbackDir, '.github/workflows/ci.yml'), 'utf8'), /^name: service-core-static-quality-ci$/mu);

      // Verify generator-level Scapegoat & WartRemover fixes (#14)
      const axiomsSrc = readFileSync(join(proj, 'generated-scaffold/scala/example/quality/domain/entities/QuotaBucketAxioms.scala'), 'utf8');
      assert.doesNotMatch(axiomsSrc, /mutable\.ListBuffer/u);
      assert.match(axiomsSrc, /val checks: Seq\[Option\[String\]\] = Seq\(/u);
      assert.match(axiomsSrc, /checks\.flatten/u);
      const dslSrc = readFileSync(join(proj, 'generated-scaffold/scala/example/quality/infrastructure/api/AuthEndpointDsl.scala'), 'utf8');
      assert.doesNotMatch(dslSrc, /caller\.get\b/u);
      const httpContractSrc = readFileSync(join(proj, 'generated-scaffold/scala/controllers/HttpContract.scala'), 'utf8');
      assert.doesNotMatch(httpContractSrc, /v\.head\b/u);
      const bootSrc = readFileSync(join(proj, 'generated-scaffold/scala/example/quality/infrastructure/bootstrap/QuotaBucketBootstrap.scala'), 'utf8');
      assert.doesNotMatch(bootSrc, /tags\.head\b/u);
      const loaderSrc = readFileSync(join(proj, 'generated-scaffold/scala/example/quality/infrastructure/bootstrap/CoreServiceLoader.scala'), 'utf8');
      assert.doesNotMatch(loaderSrc, /findFirstMatchIn\(request\.path\)\.get/u);

      // All 3 standalone scripts pass on clean generated service
      for (const script of ['check-banned-patterns.mjs', 'check-magic-literals.mjs', 'check-scala-complexity.mjs']) {
        const out = execFileSync(process.execPath, [join(proj, 'generated-scaffold/scripts', script)], { encoding: 'utf8' });
        assert.match(out, /passed=true/u);
      }

      // Inject deliberate violations into handwritten/scala and prove each standalone gate blocks
      const badDir = join(proj, 'handwritten/scala/example/quality/domain');
      mkdirSync(badDir, { recursive: true });
      const badFile = join(badDir, 'BadSample.scala');
      writeFileSync(badFile, [
        'package example.quality.domain',
        'object BadSample {',
        '  def tooMany(a: Int, b: Int, c: Int, d: Int, e: Int, f: Int): String = {',
        '    val s1 = "MAGIC_DUP_STATUS"',
        '    val s2 = "MAGIC_DUP_STATUS"',
        '    val s3 = "MAGIC_DUP_STATUS"',
        '    if (a > 0 && b > 0 && c > 0 && d > 0 && e > 0 && f > 0 && a < 99 && b < 99 && c < 99 && d < 99 && e < 99 && f < 99 && a != 42 && b != 42 && c != 42) {',
        '      throw new RuntimeException(s1 + s2 + s3)',
        '    } else ???',
        '  }',
        '}',
      ].join('\n'), 'utf8');

      for (const script of ['check-banned-patterns.mjs', 'check-magic-literals.mjs', 'check-scala-complexity.mjs']) {
        assert.throws(() => execFileSync(process.execPath, [join(proj, 'generated-scaffold/scripts', script)], { stdio: 'pipe' }), `expected ${script} to fail on BadSample.scala`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('passes deterministic regeneration parity check (tools/check-regen-parity.mjs)', () => {
    const res = runRegenParityCheck({ withSbt: false });
    assert.equal(res.schemaVersion, 'co-arising.regen-parity/v1');
    assert.equal(res.passed, true, `unexpected regen drift: ${JSON.stringify(res.drift)}`);
    assert.deepEqual(res.drift, []);
    assert.ok(res.managedFileCount >= 60);
    assert.match(res.scriptOutputs['generated-scaffold/scripts/check-banned-patterns.mjs'], /passed=true/u);
    assert.match(res.scriptOutputs['generated-scaffold/scripts/check-magic-literals.mjs'], /passed=true/u);
    assert.match(res.scriptOutputs['generated-scaffold/scripts/check-scala-complexity.mjs'], /passed=true/u);
  });
});
