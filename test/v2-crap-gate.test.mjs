import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  computeCrapScore,
  mergeV8FileCoverage,
  orderTestsLpt,
  parseCliArgs,
  parseLcov,
  selectUnitOnlyTests,
} from '../tools/crap-gate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CRAP_GATE_BIN = path.join(REPO_ROOT, 'tools', 'crap-gate.mjs');

function makeComplexFunctionSource(name, branches) {
  const lines = [`export function ${name}(x) {`, '  let acc = 0;'];
  for (let i = 1; i <= branches; i += 1) {
    lines.push(`  if (x === ${i}) acc += ${i};`);
  }
  lines.push('  return acc;');
  lines.push('}');
  return lines.join('\n');
}

function buildLcovForLines(relFile, lineHits, branchHits = [[1, 0, 0, 1]]) {
  const out = ['TN:', `SF:${relFile}`];
  for (const [ln, hits] of lineHits) {
    out.push(`DA:${ln},${hits}`);
  }
  for (const [ln, blk, br, hits] of branchHits) {
    out.push(`BRDA:${ln},${blk},${br},${hits}`);
  }
  out.push('end_of_record');
  return `${out.join('\n')}\n`;
}

function runGateCli(args) {
  return spawnSync(process.execPath, [CRAP_GATE_BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function createFixtureWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-crap-test-'));
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });

  const sampleSrc = [
    'export function healthy(n) {',
    '  if (n > 0) return n + 1;',
    '  return 0;',
    '}',
    '',
    makeComplexFunctionSource('legacyComplex', 21),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), sampleSrc, 'utf8');

  const toolSrc = [
    'export function helper(a) {',
    '  return a ? 1 : 0;',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'tools', 'helper.mjs'), toolSrc, 'utf8');

  const lineCount = sampleSrc.split('\n').length;
  const lineHits = [];
  for (let ln = 1; ln <= lineCount; ln += 1) {
    // Cover healthy fully (lines 1-4) and cover half of legacyComplex so it has CRAP > 30
    const hits = ln <= 16 ? 1 : 0;
    lineHits.push([ln, hits]);
  }
  const lcovPath = path.join(dir, 'fixture.lcov');
  fs.writeFileSync(
    lcovPath,
    buildLcovForLines('lib/sample.mjs', lineHits, [
      [2, 0, 0, 1],
      [2, 0, 1, 1],
      [7, 1, 0, 1],
      [7, 1, 1, 0],
    ]),
    'utf8',
  );
  return { dir, lcovPath, sampleSrc };
}

test('computeCrapScore matches canonical CRAP formula', () => {
  assert.equal(computeCrapScore(10, 0), 110);
  assert.equal(computeCrapScore(10, 1), 10);
  assert.equal(computeCrapScore(6, 0), 42);
  assert.equal(computeCrapScore(5, 0), 30);
  assert.equal(computeCrapScore(20, 0.5), 70);
});

test('parseLcov merges multiple subprocess SF records for the same file', () => {
  const lcov = [
    buildLcovForLines('lib/a.mjs', [[1, 1], [2, 0]], [[1, 0, 0, 1], [1, 0, 1, 0]]),
    buildLcovForLines('lib/a.mjs', [[1, 2], [2, 3]], [[1, 0, 0, 0], [1, 0, 1, 4]]),
  ].join('');
  const map = parseLcov(lcov, '/tmp/repo');
  const rec = map.get('lib/a.mjs');
  assert.ok(rec);
  assert.equal(rec.lines.get(1), 3);
  assert.equal(rec.lines.get(2), 3);
  assert.equal(rec.branches.get('1:0:0'), 1);
  assert.equal(rec.branches.get('1:0:1'), 4);
});

test('mergeV8FileCoverage is mathematically order-independent across process coverage shards', () => {
  const src = [
    'export function decide(x) {',
    '  if (x === 1) {',
    '    return "one";',
    '  }',
    '  if (x === 2) {',
    '    return "two";',
    '  }',
    '  return "other";',
    '}',
  ].join('\n');
  const fullProc = [
    {
      functionName: 'decide',
      isBlockCoverage: true,
      ranges: [{ startOffset: 0, endOffset: src.length, count: 5 }],
    },
  ];
  const branchTwoStart = src.indexOf('return "two";');
  const branchTwoEnd = branchTwoStart + 'return "two";'.length;
  const partialProc = [
    {
      functionName: 'decide',
      isBlockCoverage: true,
      ranges: [
        { startOffset: 0, endOffset: src.length, count: 2 },
        { startOffset: branchTwoStart, endOffset: branchTwoEnd, count: 0 },
      ],
    },
  ];

  const ab = mergeV8FileCoverage('lib/decide.mjs', src, [fullProc, partialProc]);
  const ba = mergeV8FileCoverage('lib/decide.mjs', src, [partialProc, fullProc]);

  assert.deepEqual([...ab.lines.entries()], [...ba.lines.entries()]);
  assert.deepEqual([...ab.branches.entries()], [...ba.branches.entries()]);
  // Line 6 (`return "two";`) was covered in fullProc (count=5) even though partialProc had count=0
  assert.equal(ab.lines.get(6), 5);
  assert.equal(ab.branches.get(`${branchTwoStart}:${branchTwoEnd}`), 5);
});

test('crap-gate anti-fake-green: blocks new CCN>20, new CRAP>30, coverage drop, unloaded file, and legacy regression', () => {
  const { dir, lcovPath, sampleSrc } = createFixtureWorkspace();
  try {
    // 1. Capture Stage 0 baseline and confirm immediate PASS
    const update = runGateCli(['--root', dir, '--lcov', lcovPath, '--update-baseline']);
    assert.equal(update.status, 0, update.stderr);

    const passFull = runGateCli(['--root', dir, '--lcov', lcovPath, '--format', 'json']);
    assert.equal(passFull.status, 0, passFull.stderr || passFull.stdout);
    const passReport = JSON.parse(passFull.stdout);
    assert.equal(passReport.ok, true);
    assert.equal(passReport.summary.functionsOverMaxCcn, 1);

    // 2. Line-number shifts (comments added at top) must NOT invalidate baseline keys
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), `// header comment 1\n// header comment 2\n${sampleSrc}`, 'utf8');
    const shiftedPass = runGateCli(['--root', dir, '--complexity-only', '--format', 'json']);
    assert.equal(shiftedPass.status, 0, shiftedPass.stderr || shiftedPass.stdout);

    // Restore original sample.mjs
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), sampleSrc, 'utf8');

    // 3. Injecting a NEW function with CCN=22 (> 20) MUST FAIL both --complexity-only and full mode
    const withNewComplex = `${sampleSrc}\n${makeComplexFunctionSource('injectedComplex', 21)}\n`;
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), withNewComplex, 'utf8');
    const failComplex = runGateCli(['--root', dir, '--complexity-only', '--format', 'json']);
    assert.equal(failComplex.status, 1, 'expected CCN>20 new function to fail gate');
    const failComplexJson = JSON.parse(failComplex.stdout);
    assert.ok(failComplexJson.violations.some((v) => v.code === 'CRAP_NEW_COMPLEX_FUNCTION' && v.function === 'injectedComplex'));

    // 4. Injecting a NEW function with CCN=8 (<= 20) but 0% coverage (CRAP=72 > 30) MUST FAIL full mode
    const withUncovered = `${sampleSrc}\n${makeComplexFunctionSource('uncoveredMedium', 7)}\n`;
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), withUncovered, 'utf8');
    const failCrap = runGateCli(['--root', dir, '--lcov', lcovPath, '--format', 'json']);
    assert.equal(failCrap.status, 1, 'expected uncovered CCN=8 (CRAP=72) new function to fail gate');
    const failCrapJson = JSON.parse(failCrap.stdout);
    assert.ok(failCrapJson.violations.some((v) => v.code === 'CRAP_NEW_HIGH_CRAP_FUNCTION' && v.function === 'uncoveredMedium'));

    // Restore sample.mjs
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), sampleSrc, 'utf8');

    // 5. Injecting a NEW function with CCN>20 inside tools/ MUST FAIL complexity-only scope
    fs.writeFileSync(path.join(dir, 'tools', 'helper.mjs'), `${makeComplexFunctionSource('toolMonster', 21)}\n`, 'utf8');
    const failTool = runGateCli(['--root', dir, '--complexity-only', '--format', 'json']);
    assert.equal(failTool.status, 1, 'expected tools/ CCN>20 function to fail gate');
    const failToolJson = JSON.parse(failTool.stdout);
    assert.ok(failToolJson.violations.some((v) => v.code === 'CRAP_NEW_COMPLEX_FUNCTION' && v.file === 'tools/helper.mjs'));
    fs.writeFileSync(path.join(dir, 'tools', 'helper.mjs'), 'export function helper(a) {\n  return a ? 1 : 0;\n}\n', 'utf8');

    // 6. Legacy exempted function getting MORE complex (22 -> 23) MUST FAIL
    const regressedLegacy = sampleSrc.replace('  return acc;\n}', '  if (x === 999) acc += 999;\n  return acc;\n}');
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), regressedLegacy, 'utf8');
    const failRegress = runGateCli(['--root', dir, '--complexity-only', '--format', 'json']);
    assert.equal(failRegress.status, 1, 'expected legacy CCN regression to fail gate');
    const failRegressJson = JSON.parse(failRegress.stdout);
    assert.ok(failRegressJson.violations.some((v) => v.code === 'CRAP_COMPLEXITY_REGRESSION' && v.function === 'legacyComplex'));
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), sampleSrc, 'utf8');

    // 7. Repo coverage drop MUST FAIL
    const worseLcovPath = path.join(dir, 'worse.lcov');
    fs.writeFileSync(
      worseLcovPath,
      buildLcovForLines('lib/sample.mjs', [[1, 1], [2, 0], [3, 0], [4, 0]], [[2, 0, 0, 0], [2, 0, 1, 0]]),
      'utf8',
    );
    const failCov = runGateCli(['--root', dir, '--lcov', worseLcovPath, '--format', 'json']);
    assert.equal(failCov.status, 1, 'expected coverage regression to fail gate');
    const failCovJson = JSON.parse(failCov.stdout);
    assert.ok(failCovJson.violations.some((v) => v.code === 'CRAP_COVERAGE_LINE_REGRESSION'));
    assert.ok(failCovJson.violations.some((v) => v.code === 'CRAP_COVERAGE_BRANCH_REGRESSION'));

    // 8. Adding an unloaded product file (never present in lcov) MUST drop repo coverage & FAIL
    fs.writeFileSync(path.join(dir, 'lib', 'unloaded.mjs'), 'export function deadCode(a) {\n  const x = a + 1;\n  return x * 2;\n}\n', 'utf8');
    const failUnloaded = runGateCli(['--root', dir, '--lcov', lcovPath, '--format', 'json']);
    assert.equal(failUnloaded.status, 1, 'expected unloaded product file to trigger line coverage regression');
    const failUnloadedJson = JSON.parse(failUnloaded.stdout);
    assert.ok(failUnloadedJson.violations.some((v) => v.code === 'CRAP_COVERAGE_LINE_REGRESSION'));
    assert.deepEqual(failUnloadedJson.summary.unloadedProductFiles, ['lib/unloaded.mjs']);
    fs.rmSync(path.join(dir, 'lib', 'unloaded.mjs'));

    // 9. Improving legacyComplex below CCN 20 PASSES and surfaces ratchet opportunity
    const improvedSrc = 'export function healthy(n) {\n  if (n > 0) return n + 1;\n  return 0;\n}\nexport function legacyComplex(x) {\n  return x;\n}\n';
    fs.writeFileSync(path.join(dir, 'lib', 'sample.mjs'), improvedSrc, 'utf8');
    const passImproved = runGateCli(['--root', dir, '--complexity-only', '--format', 'json']);
    assert.equal(passImproved.status, 0, passImproved.stderr || passImproved.stdout);
    const passImprovedJson = JSON.parse(passImproved.stdout);
    assert.ok(passImprovedJson.improvements.some((s) => s.includes('CCN exemption retired')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OPT-T2: LPT ordering, unit-only filtering, CLI flags, and --files / --unit-only fast modes', () => {
  const ordered = orderTestsLpt(
    ['test/v2-fast.test.mjs', 'test/v2-state-api.test.mjs', 'test/v2-mid.test.mjs'],
    { 'test/v2-fast.test.mjs': 300, 'test/v2-mid.test.mjs': 4_000 },
  );
  // Heavy integration fallback (60_000) schedules first, then mid (4_000), then fast (300)
  assert.deepEqual(ordered, ['test/v2-state-api.test.mjs', 'test/v2-mid.test.mjs', 'test/v2-fast.test.mjs']);

  const unit = selectUnitOnlyTests(
    ['test/v2-fast.test.mjs', 'test/v2-state-api.test.mjs', 'test/v2-slow-cached.test.mjs'],
    { 'test/v2-fast.test.mjs': 400, 'test/v2-slow-cached.test.mjs': 12_000 },
    5_000,
  );
  assert.deepEqual(unit, ['test/v2-fast.test.mjs']);

  const parsed = parseCliArgs(['--unit-only', '--concurrency', '4', '--diff', 'origin/main', '--files', 'lib/a.mjs,lib/b.mjs', '--include-slow']);
  assert.equal(parsed.unitOnly, true);
  assert.equal(parsed.changedOnly, true);
  assert.equal(parsed.diffBase, 'origin/main');
  assert.equal(parsed.concurrency, 4);
  assert.deepEqual(parsed.files, ['lib/a.mjs', 'lib/b.mjs']);
  assert.equal(parsed.includeSlow, true);

  // Fixture end-to-end: --files checks only target file CRAP & CCN without failing on global repo baseline
  const { dir, lcovPath, sampleSrc } = createFixtureWorkspace();
  try {
    const update = runGateCli(['--root', dir, '--lcov', lcovPath, '--update-baseline']);
    assert.equal(update.status, 0, update.stderr);

    // Add a second well-tested file + real unit test
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'lib', 'math.mjs'),
      'export function clamp(v, lo, hi) {\n  if (v < lo) return lo;\n  if (v > hi) return hi;\n  return v;\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'test', 'v2-math.test.mjs'),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../lib/math.mjs";\ntest("clamp", () => { assert.equal(clamp(-1, 0, 5), 0); assert.equal(clamp(9, 0, 5), 5); assert.equal(clamp(3, 0, 5), 3); });\n',
      'utf8',
    );

    const filesPass = runGateCli(['--root', dir, '--files', 'lib/math.mjs', '--format', 'json']);
    assert.equal(filesPass.status, 0, filesPass.stderr || filesPass.stdout);
    const filesJson = JSON.parse(filesPass.stdout);
    assert.equal(filesJson.mode, 'files');
    assert.equal(filesJson.ok, true);
    assert.equal(filesJson.summary.productFiles, 1);

    // --unit-only runs fast unit test and passes without global coverage false-fail
    const unitPass = runGateCli(['--root', dir, '--unit-only', '--format', 'json']);
    assert.equal(unitPass.status, 0, unitPass.stderr || unitPass.stdout);
    const unitJson = JSON.parse(unitPass.stdout);
    assert.equal(unitJson.mode, 'unit-only');
    assert.equal(unitJson.ok, true);

    // --update-baseline rejects partial modes
    const badUpdate = runGateCli(['--root', dir, '--unit-only', '--update-baseline']);
    assert.notEqual(badUpdate.status, 0);
    assert.ok(sampleSrc.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
