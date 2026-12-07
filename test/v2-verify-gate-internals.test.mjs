import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  candidateMavenRoots,
  checkBehavioralTestability,
  checkOnionDipBoundaries,
  extractFailedTsSpecIds,
  extractNodeCoverageMetrics,
  findScalaTestJarsInRoot,
  parseScoverageXml,
  partitionStandaloneScalaFiles,
  readExpectedScalaVersion,
  reconcileV2Provenance,
  resolveScalaTestClasspath,
  runSbtScoverage,
  verifyLockedTestsManifest,
} from '../lib/v2/verify-gate.mjs';

describe('verify-gate internal deep modules (#19 Stage 2B)', () => {
  it('verifies locked manifest missing/missing-file/tampered/ok and extracts TS spec failures & coverage metrics', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-vg-cov-'));
    try {
      const missing = verifyLockedTestsManifest(join(tmp, 'nope.json'));
      assert.equal(missing.passed, false);
      assert.equal(missing.verifiedFiles, 0);

      const testFile = join(tmp, 'a.spec.ts');
      writeFileSync(testFile, 'console.log(1);\n', 'utf8');
      const goodSha = createHash('sha256').update('console.log(1);\n').digest('hex');
      const manifestPath = join(tmp, 'manifest.json');
      writeFileSync(manifestPath, JSON.stringify({ files: [{ path: 'a.spec.ts', sha256: goodSha }] }), 'utf8');
      const ok = verifyLockedTestsManifest(manifestPath);
      assert.equal(ok.passed, true);
      assert.equal(ok.verifiedFiles, 1);
      assert.ok(ok.manifestSha256);

      writeFileSync(manifestPath, JSON.stringify({
        files: [
          { path: 'missing.spec.ts', sha256: goodSha },
          { path: 'a.spec.ts', sha256: 'deadbeef0000' },
        ],
      }), 'utf8');
      const bad = verifyLockedTestsManifest(manifestPath);
      assert.equal(bad.passed, false);
      assert.equal(bad.errors.length, 2);
      assert.match(bad.errors[0], /missing/u);
      assert.match(bad.errors[1], /tamper/u);

      assert.deepEqual(extractFailedTsSpecIds('\u001b[31mnot ok 1 - [RULE_1] boom\n✖ [RULE_2] fail\n✖ [RULE_1] dup\u001b[0m'), ['RULE_1', 'RULE_2']);
      assert.deepEqual(extractFailedTsSpecIds(null), []);

      const covOut = [
        '# file | line % | branch % | funcs % | uncovered',
        '# all files | 90.00 | 80.00 | 100.00 |',
        '# foo.behavior.ts | 100.00 | 80.00 | 100.00 |',
        'ℹ  handwritten/bar.cloze.ts | 80.00 | 60.00 | 90.00 |',
        '# helper.ts | 10.00 | 10.00 | 10.00 |',
      ].join('\n');
      const cov = extractNodeCoverageMetrics(covOut);
      assert.equal(cov.files.length, 3);
      assert.equal(cov.behaviorFiles.length, 2);
      assert.equal(cov.avgLinePct, 90);
      assert.equal(cov.avgBranchPct, 70);

      const fallbackCov = extractNodeCoverageMetrics('# plain.ts | 50.00 | 25.00 | 100.00 |');
      assert.equal(fallbackCov.behaviorFiles.length, 0);
      assert.equal(fallbackCov.avgLinePct, 50);
      assert.equal(fallbackCov.avgBranchPct, 25);

      const emptyCov = extractNodeCoverageMetrics('');
      assert.equal(emptyCov.avgLinePct, null);
      assert.equal(emptyCov.avgBranchPct, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses Scoverage XML (statement + class fallback), runs sbt scoverage mock, and checks behavioral testability', () => {
    assert.equal(parseScoverageXml('<xml/>'), null);
    const stmtXml = `
      <scoverage statement-rate="92.5" branch-rate="81.0">
        <statement source="handwritten/scala/Foo.scala" invocation-count="2" branch="true"/>
        <statement source="handwritten/scala/Foo.scala" invocation-count="0" branch="true"/>
        <statement source="handwritten/scala/Foo.scala" invocation-count="1" ignored="true"/>
        <statement source="generated-scaffold/scala/Bar.scala" invocation-count="0"/>
      </scoverage>`;
    const parsedStmt = parseScoverageXml(stmtXml);
    assert.equal(parsedStmt.statementPct, 92.5);
    assert.equal(parsedStmt.branchPct, 81);
    assert.equal(parsedStmt.handwritten.fileCount, 1);
    assert.equal(parsedStmt.handwritten.statementCount, 2);
    assert.equal(parsedStmt.handwritten.statementsInvoked, 1);
    assert.equal(parsedStmt.handwritten.statementPct, 50);
    assert.equal(parsedStmt.handwritten.branchCount, 2);
    assert.equal(parsedStmt.handwritten.branchesInvoked, 1);
    assert.equal(parsedStmt.handwritten.branchPct, 50);

    const classXml = `
      <scoverage statement-rate="80.0" branch-rate="70.0">
        <class filename="handwritten/scala/Impl.scala" statement-count="4" statements-invoked="3" branch-count="2" branches-invoked="1"/>
      </scoverage>`;
    const parsedClass = parseScoverageXml(classXml);
    assert.equal(parsedClass.handwritten.statementPct, 75);
    assert.equal(parsedClass.handwritten.branchPct, 50);

    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-vg-testable-'));
    try {
      const noSbt = runSbtScoverage(tmp);
      assert.equal(noSbt.ran, false);
      assert.equal(noSbt.passed, false);

      mkdirSync(join(tmp, 'generated-scaffold'), { recursive: true });
      writeFileSync(join(tmp, 'generated-scaffold/build.sbt'), 'scalaVersion := "2.13.14"\n', 'utf8');
      const sbtOk = runSbtScoverage(tmp, { spawnFn: () => ({ status: 0, stdout: 'ok', stderr: '' }) });
      assert.equal(sbtOk.ran, true);
      assert.equal(sbtOk.passed, true);
      const sbtFail = runSbtScoverage(tmp, { spawnFn: () => ({ status: 1, stderr: 'boom' }) });
      assert.equal(sbtFail.passed, false);
      assert.equal(sbtFail.error, 'boom');

      mkdirSync(join(tmp, 'handwritten/scala'), { recursive: true });
      mkdirSync(join(tmp, 'handwritten/ts'), { recursive: true });
      writeFileSync(join(tmp, 'handwritten/scala/Bad.scala'), '// System.currentTimeMillis()\nval t = System.currentTimeMillis()\nval id = UUID.randomUUID()\nAwait.result(f, d)\n', 'utf8');
      writeFileSync(join(tmp, 'handwritten/ts/bad.ts'), 'const t = Date.now(); const r = Math.random();\n', 'utf8');
      const testability = checkBehavioralTestability(tmp);
      assert.equal(testability.passed, false);
      assert.equal(testability.checkedCount, 2);
      assert.equal(testability.violations.length, 5);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reconciles provenance/@cloze markers, checks Onion DIP boundaries, and resolves Scala classpath & version', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-vg-prov-'));
    try {
      mkdirSync(join(tmp, 'generated-scaffold/ts/domain'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/ts/application'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/ts/interfaces'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/ts/infrastructure'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/scala/app/domain'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/scala/app/application'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/scala/app/interfaces'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/scala/app/infrastructure'), { recursive: true });
      mkdirSync(join(tmp, 'handwritten/ts'), { recursive: true });
      mkdirSync(join(tmp, 'generated-tests/ts'), { recursive: true });

      writeFileSync(join(tmp, 'generated-scaffold/ts/domain/a.ts'), '// @ProvenanceId(p1)\nimport x from "../application/b.ts";\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/ts/application/b.ts'), '/* import z from "../interfaces/c.ts" */\n* import w from "../interfaces/c.ts"\nimport y from "../interfaces/c.ts";\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/ts/interfaces/c.ts'), 'import z from "../infrastructure/d.ts";\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/ts/infrastructure/d.ts'), 'import w from "../interfaces/c.ts";\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/scala/app/domain/A.scala'), 'import play.api.mvc._\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/scala/app/application/B.scala'), 'import app.infrastructure.X\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/scala/app/interfaces/C.scala'), 'import app.modules.M\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/scala/app/infrastructure/D.scala'), 'import app.interfaces.C\n', 'utf8');

      const onion = checkOnionDipBoundaries(tmp);
      assert.equal(onion.passed, false);
      assert.equal(onion.checkedCount, 8);
      assert.equal(onion.violations.length, 8);
      const aViolation = onion.violations.find(v => v.file.endsWith('domain/a.ts'));
      assert.equal(aViolation.line, 2);
      assert.match(aViolation.message, /domain\/a\.ts:2"/u);

      writeFileSync(join(tmp, 'generated-tests/ts/a.ears.spec.ts'), '// @CoArisingSpec(id="R1")\n', 'utf8');
      writeFileSync(join(tmp, 'handwritten/ts/s.cloze.ts'), '// @cloze:start(slot-1)\nCLOZE_NOT_IMPLEMENTED\n// @cloze:end(slot-1)\n// @cloze:start(slot-2)\n// @cloze:end(slot-wrong)\n', 'utf8');
      const prov = reconcileV2Provenance(tmp, { behaviors: [{ target: 'Agg.Cmd', rules: [{ id: 'R1' }, { id: 'R2' }] }] });
      assert.equal(prov.passed, false);
      assert.equal(prov.provenanceIdCount, 1);
      assert.equal(prov.specAnchorCount, 1);
      assert.equal(prov.clozeSlots.length, 1);
      assert.equal(prov.clozeSlots[0].unimplemented, true);
      assert.ok(prov.errors.some(e => e.includes('mismatched')));
      assert.ok(prov.errors.some(e => e.includes('[R2]')));

      // Classpath & Scala version helpers
      assert.equal(readExpectedScalaVersion(tmp), null);
      writeFileSync(join(tmp, 'build.sbt'), 'scalaVersion := "2.13.14"\n', 'utf8');
      const expectedVer = readExpectedScalaVersion(tmp);
      assert.equal(expectedVer.fullVersion, '2.13.14');
      assert.equal(expectedVer.binaryVersion, '2.13');
      assert.equal(expectedVer.sourceFile, 'build.sbt');
      mkdirSync(join(tmp, 'generated-scaffold'), { recursive: true });
      writeFileSync(join(tmp, 'generated-scaffold/build.sbt'), 'scalaVersion := "2.12.19"\n', 'utf8');
      assert.equal(readExpectedScalaVersion(tmp).fullVersion, '2.12.19');

      const roots = candidateMavenRoots({ COURSIER_CACHE: '/c', LOCALAPPDATA: '/win', XDG_CACHE_HOME: '/xdg' }, '/home/u');
      assert.ok(roots.some(r => r.includes('/c')));
      assert.ok(roots.some(r => r.includes('/win')));
      assert.ok(roots.some(r => r.includes('/xdg')));
      assert.ok(candidateMavenRoots({ HOME: '/env-home' }, '').some(r => r.includes('/env-home')));
      assert.ok(candidateMavenRoots({ USERPROFILE: '/win-home' }, '').some(r => r.includes('/win-home')));
      assert.deepEqual(candidateMavenRoots({}, ''), []);

      assert.deepEqual(findScalaTestJarsInRoot(join(tmp, 'no-such-dir'), '2.13'), []);

      const fakeCache = join(tmp, 'cache');
      const m1 = join(fakeCache, 'org/scalatest/scalatest-funsuite_2.13/3.2.9');
      const m2 = join(fakeCache, 'org/scalatest/scalatest-funsuite_2.13/3.2.19');
      const m3 = join(fakeCache, 'org/scalatest/scalatest-core_2.13/3.2.19');
      const m4 = join(fakeCache, 'org/scalactic/scalactic_2.13/3.2.19');
      const ivyDir = join(fakeCache, 'org.scalatest/scalatest-compatible/jars');
      for (const d of [m1, m2, m3, m4, ivyDir]) mkdirSync(d, { recursive: true });
      writeFileSync(join(m1, 'a.jar'), '1');
      writeFileSync(join(m2, 'b-sources.jar'), '2');
      writeFileSync(join(m2, 'b-javadoc.jar'), '2b');
      writeFileSync(join(m2, 'b.jar'), '3');
      writeFileSync(join(m3, 'c.jar'), '4');
      writeFileSync(join(m4, 'd.jar'), '5');
      writeFileSync(join(ivyDir, 'e-sources.jar'), '6s');
      writeFileSync(join(ivyDir, 'e-javadoc.jar'), '6j');
      writeFileSync(join(ivyDir, 'e.jar'), '6');

      const jars = findScalaTestJarsInRoot(fakeCache, '2.13');
      assert.equal(jars.length, 4);
      assert.ok(jars[0].endsWith('3.2.19/b.jar'));
      assert.ok(jars[1].endsWith('c.jar'));
      assert.ok(jars[2].endsWith('e.jar'));
      assert.ok(jars[3].endsWith('d.jar'));

      const cpExplicit = resolveScalaTestClasspath({ scalaClasspath: `${join(m2, 'b.jar')}${delimiter}${join(tmp, 'missing.jar')}` });
      assert.equal(cpExplicit.source, 'flag');
      assert.equal(cpExplicit.jars.length, 1);

      const cpEnv = resolveScalaTestClasspath({ env: { COARISING_SCALA_CP: join(m2, 'b.jar') }, homeDir: '' });
      assert.equal(cpEnv.source, 'env');
      assert.equal(cpEnv.jars.length, 1);

      const cpMissing = resolveScalaTestClasspath({ scalaClasspath: join(tmp, 'missing.jar') });
      assert.equal(cpMissing.source, 'explicit-missing');
      assert.equal(cpMissing.jars.length, 0);

      const cpCache = resolveScalaTestClasspath({ scalaBinaryVersion: '2.13', env: { COURSIER_CACHE: fakeCache }, homeDir: '' });
      assert.equal(cpCache.binaryVersion, '2.13');
      assert.equal(cpCache.jars.length, 4);

      const cpDefaultVer = resolveScalaTestClasspath({ env: { COURSIER_CACHE: fakeCache }, homeDir: '' });
      assert.equal(cpDefaultVer.binaryVersion, '2.13');

      const cpFallback212 = resolveScalaTestClasspath({ scalaBinaryVersion: '2.12', env: { COURSIER_CACHE: fakeCache }, homeDir: '' });
      assert.equal(cpFallback212.binaryVersion, '2.13');
      assert.equal(cpFallback212.jars.length, 4);

      const cpNotFound = resolveScalaTestClasspath({ env: {}, homeDir: '' });
      assert.equal(cpNotFound.source, 'not-found');
      assert.equal(cpNotFound.jars.length, 0);

      const f1 = join(tmp, 'Pure.scala');
      const f2 = join(tmp, 'Play.scala');
      const f3 = join(tmp, 'Dispatcher.scala');
      const f4 = join(tmp, 'Injected.scala');
      writeFileSync(f1, 'object Pure {}\n', 'utf8');
      writeFileSync(f2, 'import play.api.mvc._\nobject Play {}\n', 'utf8');
      writeFileSync(f3, 'object D { val x: AggregateCommandDispatcher = null }\n', 'utf8');
      writeFileSync(f4, 'import javax.inject.Inject\nclass S @Inject()()\n', 'utf8');
      const part = partitionStandaloneScalaFiles([f1, f2, f3, f4]);
      assert.deepEqual(part.standalone, [f1]);
      assert.deepEqual(part.sbtFramework, [f2, f3, f4]);
      const partWithInject = partitionStandaloneScalaFiles([f1, f4], { allowJavaxInject: true });
      assert.deepEqual(partWithInject.standalone, [f1, f4]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
