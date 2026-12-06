// Unit & anti-fake-green verification tests for tools/js-mutation-gate.mjs (#16).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as espree from 'espree';
import { applyMutantPatch, DEFAULT_TIER1_FILES, extractMutantsFromSource } from '../tools/js-mutation-ast.mjs';
import {
  evaluateMutationGate,
  isProductJsFile,
  parseCliArgs,
  parseLcovLineHits,
  parseUnifiedDiffLines,
  runJsMutationGate,
  selectCoveringTests,
  selectStratifiedMutants,
  summarizeMutationResults,
} from '../tools/js-mutation-gate.mjs';

test('extractMutantsFromSource emits syntactically valid mutants and filters string concat + redundant negations', () => {
  const source = [
    'export function check(a, b, flag, name) {',
    '  const label = "hi " + name;',
    '  const sum = a + b;',
    '  const fallback = name ?? "anon";',
    '  const noNull = name ?? null;',
    '  if (a === b) return true;',
    '  if (a <= b && !flag) return sum > 0 ? fallback : label;',
    '  return !!flag;',
    '}',
  ].join('\n');

  const mutants = extractMutantsFromSource(source, 'lib/sample.mjs');
  assert.ok(mutants.length >= 10, `expected >= 10 mutants, got ${mutants.length}`);

  // String concat `"hi " + name` must NOT be mutated to `"hi " - name`
  assert.equal(
    mutants.some((m) => m.line === 2 && m.kind === 'arithmetic'),
    false,
    'string concatenation should not generate arithmetic mutant',
  );
  // Numeric `a + b` MUST generate arithmetic mutant
  assert.equal(
    mutants.some((m) => m.line === 3 && m.kind === 'arithmetic' && m.operator === '+ -> -'),
    true,
  );
  // `name ?? "anon"` generates nullish mutant; `name ?? null` is skipped
  assert.equal(mutants.some((m) => m.line === 4 && m.kind === 'nullish'), true);
  assert.equal(mutants.some((m) => m.line === 5 && m.kind === 'nullish'), false);
  // `if (a === b)` skips redundant conditional negation because equality already flips === -> !==
  assert.equal(mutants.some((m) => m.line === 6 && m.kind === 'equality'), true);
  assert.equal(mutants.some((m) => m.line === 6 && m.kind === 'conditional'), false);
  // `!!flag` only mutates outer `!`, not inner `!`
  const doubleBangMutants = mutants.filter((m) => m.line === 8 && m.kind === 'unary');
  assert.equal(doubleBangMutants.length, 1);

  // Every generated mutant must remain syntactically valid ES module code
  for (const m of mutants) {
    const patched = applyMutantPatch(source, m);
    assert.doesNotThrow(
      () => espree.parse(patched, { ecmaVersion: 'latest', sourceType: 'module' }),
      `invalid syntax for ${m.id} (${m.operator})`,
    );
  }

  // allowedLines restricts emission strictly to diff lines
  const onlyLine3 = extractMutantsFromSource(source, 'lib/sample.mjs', { allowedLines: new Set([3]) });
  assert.ok(onlyLine3.length > 0);
  assert.ok(onlyLine3.every((m) => m.line === 3));
});

test('parseUnifiedDiffLines extracts changed product JS lines and skips non-product files & pure deletions', () => {
  const diff = [
    'diff --git a/lib/v2/sample.mjs b/lib/v2/sample.mjs',
    '--- a/lib/v2/sample.mjs',
    '+++ b/lib/v2/sample.mjs',
    '@@ -10,0 +11,3 @@ export function foo() {',
    '+  if (x > 1) return true;',
    '+  return false;',
    '+}',
    '@@ -30,2 +33,0 @@',
    '-  // pure deletion',
    'diff --git a/test/v2-sample.test.mjs b/test/v2-sample.test.mjs',
    '--- a/test/v2-sample.test.mjs',
    '+++ b/test/v2-sample.test.mjs',
    '@@ -1 +1 @@',
    '+assert.ok(true);',
    'diff --git a/lib/workshop/client.js b/lib/workshop/client.js',
    '--- a/lib/workshop/client.js',
    '+++ b/lib/workshop/client.js',
    '@@ -1 +1 @@',
    '+window.x = 1;',
  ].join('\n');

  const changed = parseUnifiedDiffLines(diff);
  assert.deepEqual([...changed.keys()], ['lib/v2/sample.mjs']);
  assert.deepEqual([...changed.get('lib/v2/sample.mjs')], [11, 12, 13]);
  assert.equal(isProductJsFile('bin/truthsrc.js'), true);
  assert.equal(isProductJsFile('lib/workshop/client.js'), false);
  assert.equal(isProductJsFile('test/v2-foo.test.mjs'), false);
});

test('parseLcovLineHits extracts hit lines only for target files', () => {
  const lcov = [
    'SF:/repo/lib/v2/a.mjs',
    'DA:1,0',
    'DA:2,5',
    'DA:9,1',
    'end_of_record',
    'SF:/repo/lib/v2/other.mjs',
    'DA:4,3',
    'end_of_record',
  ].join('\n');

  const hits = parseLcovLineHits(lcov, '/repo', new Set(['lib/v2/a.mjs']));
  assert.deepEqual([...hits.keys()], ['lib/v2/a.mjs']);
  assert.deepEqual([...hits.get('lib/v2/a.mjs')], [2, 9]);
});

test('selectCoveringTests prioritizes killers > direct importers > fast transitives and never drops priority tests', () => {
  const durations = {
    'test/fast-transitive.test.mjs': 400,
    'test/slow-direct.test.mjs': 30_000,
    'test/killer.test.mjs': 12_000,
    'test/slow-transitive.test.mjs': 40_000,
  };
  const selected = selectCoveringTests(Object.keys(durations), durations, {
    minTests: 1,
    maxBudgetMs: 10_000,
    directSet: new Set(['test/slow-direct.test.mjs']),
    killerStats: new Map([['test/killer.test.mjs', { kills: 3, totalMs: 3_000 }]]),
  });
  assert.deepEqual(selected, ['test/killer.test.mjs', 'test/slow-direct.test.mjs']);
});

test('selectStratifiedMutants spreads evenly and evaluateMutationGate enforces diff & baseline ratchets', () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: i }));
  const sampled = selectStratifiedMutants(items, 10);
  assert.equal(sampled.length, 10);
  assert.equal(sampled[0].id, 0);
  assert.equal(sampled[9].id, 90);

  const summary = summarizeMutationResults(
    [
      { file: 'lib/a.mjs', status: 'killed' },
      { file: 'lib/a.mjs', status: 'timeout' },
      { file: 'lib/a.mjs', status: 'survived' },
      { file: 'lib/b.mjs', status: 'no-coverage' },
    ],
    ['lib/a.mjs', 'lib/b.mjs'],
  );
  assert.equal(summary.overall.killRatePct, 50);

  const diffFail = evaluateMutationGate({
    mode: 'diff',
    summary,
    baseline: null,
    thresholds: { minDiffKillRatePct: 80, baselineTolerancePct: 0 },
  });
  assert.equal(diffFail.passed, false);
  assert.equal(diffFail.failures.length, 1);

  const baseline = {
    summary: { killRatePct: 50 },
    files: {
      'lib/a.mjs': { killRatePct: 70 },
      'lib/b.mjs': { killRatePct: 0 },
    },
  };
  const ratchetFail = evaluateMutationGate({
    mode: 'tier1',
    summary,
    baseline,
    thresholds: { minDiffKillRatePct: 80, baselineTolerancePct: 0 },
  });
  assert.equal(ratchetFail.passed, false);
  assert.match(ratchetFail.failures[0], /lib\/a\.mjs/u);

  const parsed = parseCliArgs(['--tier1', '--full', '--workers', '4', '--json']);
  assert.equal(parsed.mode, 'tier1');
  assert.equal(parsed.maxMutantsPerFile, 0);
  assert.equal(parsed.workers, 4);
  assert.equal(parsed.json, true);
  assert.equal(DEFAULT_TIER1_FILES.length, 5);
});

test('end-to-end anti-fake-green proof: weak test fails mutation gate, strong boundary test kills 100% without modifying disk', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-js-mut-e2e-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });

    const targetCode = [
      'export function isAdult(age) {',
      '  return age >= 18;',
      '}',
      '',
    ].join('\n');
    const targetPath = path.join(tmpDir, 'lib/adult.mjs');
    fs.writeFileSync(targetPath, targetCode, 'utf8');

    // 1. Weak fake-green test: hits line 2 (100% line coverage!) but never asserts boundary 18
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-adult.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isAdult } from "../lib/adult.mjs";',
        'test("weak check", () => {',
        '  assert.equal(typeof isAdult(25), "boolean");',
        '});',
      ].join('\n'),
      'utf8',
    );

    const weakOutcome = await runJsMutationGate(
      {
        mode: 'files',
        files: ['lib/adult.mjs'],
        baselinePath: 'nonexistent.json',
        updateBaseline: false,
        minDiffKillRatePct: 80,
        workers: 2,
        maxMutantsPerFile: 0,
        maxTestBudgetMs: 10_000,
        includeHeavy: false,
        useCache: false,
        quiet: true,
      },
      { rootDir: tmpDir },
    );
    assert.equal(weakOutcome.summary.overall.total, 1);
    assert.equal(weakOutcome.summary.overall.survived, 1);
    assert.equal(weakOutcome.summary.overall.killRatePct, 0);

    // 2. Strong boundary test: kills `>= -> >` mutant
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-adult.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isAdult } from "../lib/adult.mjs";',
        'test("strong boundary check", () => {',
        '  assert.equal(isAdult(18), true);',
        '  assert.equal(isAdult(17), false);',
        '});',
      ].join('\n'),
      'utf8',
    );

    const strongOutcome = await runJsMutationGate(
      {
        mode: 'files',
        files: ['lib/adult.mjs'],
        baselinePath: 'nonexistent.json',
        updateBaseline: false,
        minDiffKillRatePct: 80,
        workers: 2,
        maxMutantsPerFile: 0,
        maxTestBudgetMs: 10_000,
        includeHeavy: false,
        useCache: false,
        quiet: true,
      },
      { rootDir: tmpDir },
    );
    assert.equal(strongOutcome.summary.overall.total, 1);
    assert.equal(strongOutcome.summary.overall.killed, 1);
    assert.equal(strongOutcome.summary.overall.killRatePct, 100);

    // Disk file must remain byte-for-byte untouched
    assert.equal(fs.readFileSync(targetPath, 'utf8'), targetCode);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
