// Regression: upgrading an existing strict project must not strand it on the governance coverage gate.
//
// generate-v2 prunes retired generated files itself, but governance/coverage-manifest.json is a governed artifact.
// So the generator reports drift of the compiler-owned generated entries with the audit's own codes and re-aligns
// exactly those entries only when --sync-coverage-manifest is passed. Handwritten entries are never touched: they stay
// a human classification decision (zero gray-zone).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCodegenPlugin } from '../lib/v2/codegen/interface.mjs';
import '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { initV2Project } from '../lib/v2/init-v2.mjs';
import { auditFullCoverageV2 } from '../lib/v2/coverage-audit.mjs';
import {
  diffStrictScalaCoverage,
  isGeneratedStrictScalaFile,
  syncStrictScalaCoverage,
} from '../lib/v2/codegen/strict-scala-coverage.mjs';

const DRIFT_CODES = new Set(['V2_UNCOVERED_FILE', 'V2_STALE_MANIFEST_ENTRY']);

test('generate-v2 reports coverage-manifest drift of generated files and syncs them only on request', () => {
  const work = mkdtempSync(join(tmpdir(), 'truthsrc-coverage-sync-'));
  try {
    const packageName = 'example.covsync';
    initV2Project({
      targetDir: work,
      system: 'coverage-sync',
      context: 'core',
      targets: ['scala-cqrs-play-service-v2'],
      packageName,
      force: true,
      initHooks: false,
    });
    const canonical = JSON.parse(readFileSync(join(work, '.truthsrc/canonical-v2.json'), 'utf8'));
    const manifestPath = join(work, 'governance/coverage-manifest.json');
    const originalText = readFileSync(manifestPath, 'utf8');
    const original = JSON.parse(originalText);
    const plugin = getCodegenPlugin('scala-cqrs-play-service-v2');
    const generate = extra => plugin.generate(canonical, { outDir: work, packageName, ...extra });
    const driftDiagnostics = manifestFile =>
      auditFullCoverageV2({ rootDir: work, manifestFile }).diagnostics.filter(d => DRIFT_CODES.has(d.code));

    // A consistent project has nothing to report and nothing to write.
    const clean = generate();
    assert.deepEqual(clean.coverageManifestDrift, []);
    assert.equal(clean.coverageManifestSync, null);
    assert.equal(readFileSync(manifestPath, 'utf8'), originalText);

    // Simulate an upgrade: a retired generated file left in the manifest and a new generated file not yet registered.
    const retiredPath = original.files.find(f => f.path.endsWith('/infrastructure/api/AuthEndpointDsl.scala')).path;
    const freshPath = original.files.find(f => f.path.endsWith('/application/authz/EndpointAuthz.scala')).path;
    const gonePath = retiredPath.replace('AuthEndpointDsl', 'RetiredDsl');
    const drifted = {
      ...original,
      files: [...original.files.filter(f => f.path !== freshPath), { ...original.files[0], path: gonePath }],
    };
    const driftedText = `${JSON.stringify(drifted, null, 2)}\n`;
    writeFileSync(manifestPath, driftedText, 'utf8');
    assert.deepEqual(driftDiagnostics(manifestPath).map(d => [d.code, d.file]).sort(), [
      ['V2_STALE_MANIFEST_ENTRY', gonePath],
      ['V2_UNCOVERED_FILE', freshPath],
    ], 'the audit must be red on the drifted manifest');

    // Default: report with the audit's own codes and leave the governed file alone.
    const reported = generate();
    assert.deepEqual(reported.coverageManifestDrift.map(d => [d.code, d.path]).sort(), [
      ['V2_STALE_MANIFEST_ENTRY', gonePath],
      ['V2_UNCOVERED_FILE', freshPath],
    ]);
    for (const d of reported.coverageManifestDrift) {
      assert.match(d.message, /--sync-coverage-manifest/u, 'a drift report must name the way to resolve it');
    }
    assert.equal(reported.coverageManifestSync, null);
    assert.equal(readFileSync(manifestPath, 'utf8'), driftedText, 'the governed manifest must not be rewritten without opting in');

    // Opt-in: exactly the generated entries move; the re-registered entry equals the init-v2 classification.
    const synced = generate({ syncCoverageManifest: true });
    assert.deepEqual(synced.coverageManifestDrift, []);
    assert.deepEqual(synced.coverageManifestSync, { file: 'governance/coverage-manifest.json', added: [freshPath], removed: [gonePath] });
    const after = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(after.files.find(f => f.path === freshPath), original.files.find(f => f.path === freshPath));
    assert.deepEqual(
      { ...after, files: after.files.filter(f => f.path !== freshPath) },
      { ...drifted, files: drifted.files.filter(f => f.path !== gonePath) },
      'handwritten entries and every other field must be untouched',
    );
    assert.deepEqual(driftDiagnostics(manifestPath), [], 'the audit must be green again on the drifted codes');
    // Handwritten files on disk are never the generator's to touch.
    assert.equal(synced.staleHandwrittenFiles.length, 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('syncStrictScalaCoverage only moves compiler-owned generated Scala entries', () => {
  const kept = { path: 'generated-scaffold/scala/a/A.scala', tier: 'ANNOTATED-BY-A-HUMAN' };
  const handwritten = { path: 'handwritten/scala/x/XImpl.scala', tier: 'HUMAN' };
  const notScala = { path: 'generated-scaffold/scala/a/Note.txt', tier: 'NOT-SCALA' };
  const otherRoot = { path: 'generated-scaffold/scala-deploy/Other.scala', tier: 'OTHER-ROOT' };
  const stale = { path: 'generated-scaffold/scala/a/Old.scala', tier: 'OLD' };
  const manifest = { schemaVersion: 'co-arising.coverage-manifest/v2', files: [kept, handwritten, notScala, otherRoot, stale] };
  const scaffold = new Set([kept.path, 'generated-scaffold/conf/routes', handwritten.path]);

  assert.deepEqual(diffStrictScalaCoverage(manifest, scaffold), { uncovered: [], stale: [stale.path] });
  const next = syncStrictScalaCoverage(manifest, scaffold, 'core');
  assert.deepEqual([next.added, next.removed], [[], [stale.path]]);
  assert.deepEqual(next.manifest, { schemaVersion: manifest.schemaVersion, files: [kept, handwritten, notScala, otherRoot] });

  const addedPath = 'generated-scaffold/scala/a/domain/D.scala';
  const grown = syncStrictScalaCoverage(manifest, new Set([...scaffold, addedPath]), 'core');
  assert.deepEqual([grown.added, grown.removed], [[addedPath], [stale.path]]);
  assert.deepEqual(grown.manifest.files.find(f => f.path === kept.path), kept, 'an existing generated entry is never rewritten');
  assert.deepEqual(grown.manifest.files.at(-1), {
    path: addedPath,
    branch: 'problem',
    tier: 'D1',
    stage: 'stage-3-generated',
    evidenceTier: 'E1',
    contractRef: 'core.domain',
    shadowMode: 'none',
    rationale: 'Generated Scala domain layer artifact',
  });

  // Nothing to do returns the very same manifest object, so an idempotent re-run never rewrites the file.
  const again = syncStrictScalaCoverage(grown.manifest, new Set([...scaffold, addedPath]), 'core');
  assert.equal(again.manifest, grown.manifest);
  assert.deepEqual([again.added, again.removed], [[], []]);

  // A handwritten file sharing the strict layout is out of scope, even when it is gone from disk.
  const lostHandwritten = { path: 'handwritten/scala/x/GoneImpl.scala', tier: 'HUMAN' };
  assert.deepEqual(diffStrictScalaCoverage({ files: [lostHandwritten] }, new Set()), { uncovered: [], stale: [] });
  assert.equal(isGeneratedStrictScalaFile(lostHandwritten.path), false);
  assert.equal(isGeneratedStrictScalaFile('generated-scaffold/conf/routes'), false);
});
