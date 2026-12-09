// Unit & anti-fake-green verification tests for tools/js-mutation-gate.mjs (#16).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as espree from 'espree';
import { applyMutantPatch, DEFAULT_TIER1_FILES, extractMutantsFromSource } from '../tools/js-mutation-ast.mjs';
import {
  buildIncrementalCoverageIndex,
  filterRelevantTestFiles,
  loadKnownTestDurations,
  mergeCoverageIndices,
  partitionTestsByTier,
  spawnManagedAsync,
} from '../tools/js-mutation-index.mjs';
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

test('OPT-T1: partitionTestsByTier, killer efficiency ranking, maxSingleTransitiveMs, and excludeTests', () => {
  // Cold cache partitioning: hop<=2 non-CLI fast, hop>=3 & CLI deferred
  const cold = partitionTestsByTier({
    relevantTests: [
      'test/v2-direct.test.mjs',
      'test/v2-twohop.test.mjs',
      'test/v2-deep.test.mjs',
      'test/v2-cli.test.mjs',
    ],
    directImporters: { 'lib/a.mjs': ['test/v2-direct.test.mjs', 'test/v2-cli.test.mjs'] },
    minHopByTest: {
      'test/v2-direct.test.mjs': 1,
      'test/v2-twohop.test.mjs': 2,
      'test/v2-deep.test.mjs': 4,
      'test/v2-cli.test.mjs': 1,
    },
    usesCliBinary: new Set(['test/v2-cli.test.mjs']),
    knownDurations: {},
    fastTestThresholdMs: 5_000,
  });
  assert.deepEqual(cold.fastTests, ['test/v2-direct.test.mjs', 'test/v2-twohop.test.mjs']);
  assert.deepEqual(cold.deferredTests, ['test/v2-cli.test.mjs', 'test/v2-deep.test.mjs']);

  // Warm cache partitioning: known durations override hop heuristic
  const warm = partitionTestsByTier({
    relevantTests: ['test/v2-fast-deep.test.mjs', 'test/v2-slow-deep.test.mjs'],
    directImporters: {},
    minHopByTest: { 'test/v2-fast-deep.test.mjs': 5, 'test/v2-slow-deep.test.mjs': 5 },
    knownDurations: { 'test/v2-fast-deep.test.mjs': 600, 'test/v2-slow-deep.test.mjs': 35_000 },
    fastTestThresholdMs: 5_000,
  });
  assert.deepEqual(warm.fastTests, ['test/v2-fast-deep.test.mjs']);
  assert.deepEqual(warm.deferredTests, ['test/v2-slow-deep.test.mjs']);

  // Fallback: if all tests would be deferred, promote them so Phase 1 never runs empty
  const fallback = partitionTestsByTier({
    relevantTests: ['test/v2-only-slow.test.mjs'],
    directImporters: {},
    minHopByTest: { 'test/v2-only-slow.test.mjs': 5 },
    knownDurations: { 'test/v2-only-slow.test.mjs': 40_000 },
    fastTestThresholdMs: 5_000,
  });
  assert.deepEqual(fallback.fastTests, ['test/v2-only-slow.test.mjs']);
  assert.deepEqual(fallback.deferredTests, []);

  // Killer efficiency: fast prolific killer ranks ahead of slow killer with more total kills
  const durations = {
    'test/slow-killer.test.mjs': 30_000,
    'test/fast-killer.test.mjs': 400,
    'test/fast-trans.test.mjs': 500,
    'test/huge-trans.test.mjs': 45_000,
  };
  const selected = selectCoveringTests(Object.keys(durations), durations, {
    minTests: 2,
    maxBudgetMs: 100_000,
    maxSingleTransitiveMs: 5_000,
    killerStats: new Map([
      ['test/slow-killer.test.mjs', { kills: 3, totalMs: 90_000 }],
      ['test/fast-killer.test.mjs', { kills: 1, totalMs: 400 }],
    ]),
  });
  assert.deepEqual(selected, ['test/fast-killer.test.mjs', 'test/slow-killer.test.mjs', 'test/fast-trans.test.mjs']);

  // excludeTests filters already-executed Phase 1 tests
  const phase2Only = selectCoveringTests(Object.keys(durations), durations, {
    maxBudgetMs: 100_000,
    excludeTests: new Set(['test/fast-killer.test.mjs', 'test/slow-killer.test.mjs', 'test/fast-trans.test.mjs']),
  });
  assert.deepEqual(phase2Only, ['test/huge-trans.test.mjs']);

  // mergeCoverageIndices deduplicates and sorts by duration
  const merged = mergeCoverageIndices(
    { testDurations: { 'test/a.test.mjs': 500 }, coverageByFile: { 'lib/x.mjs': { '10': ['test/a.test.mjs'] } } },
    { testDurations: { 'test/b.test.mjs': 100 }, coverageByFile: { 'lib/x.mjs': { '10': ['test/b.test.mjs', 'test/a.test.mjs'] } } },
  );
  assert.deepEqual(merged.coverageByFile['lib/x.mjs']['10'], ['test/b.test.mjs', 'test/a.test.mjs']);

  // CLI flags for OPT-T1
  const parsedOpts = parseCliArgs(['--diff', 'HEAD', '--no-lazy-index', '--fast-test-threshold-ms', '3000']);
  assert.equal(parsedOpts.lazyIndex, false);
  assert.equal(parsedOpts.fastTestThresholdMs, 3000);
});

test('OPT-T1: v2 per-test incremental cache re-indexes only changed test or target files across runs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-js-mut-cache-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });

    fs.writeFileSync(path.join(tmpDir, 'lib/a.mjs'), 'export function add(x, y) {\n  return x + y;\n}\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'lib/b.mjs'), 'export function sub(x, y) {\n  return x - y;\n}\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-a.test.mjs'),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../lib/a.mjs";\ntest("a", () => assert.equal(add(2, 3), 5));\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-b.test.mjs'),
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "../lib/b.mjs";\ntest("b", () => assert.equal(sub(5, 3), 2));\n',
      'utf8',
    );

    const testFiles = ['test/v2-a.test.mjs', 'test/v2-b.test.mjs'];
    const targetFiles = ['lib/a.mjs', 'lib/b.mjs'];
    const { testTargetClosures } = filterRelevantTestFiles(tmpDir, testFiles, targetFiles);

    // Run 1: cold cache -> measures both tests
    const r1 = await buildIncrementalCoverageIndex({
      rootDir: tmpDir, targetFiles, testFiles, testTargetClosures, workers: 2, useCache: true, quiet: true,
    });
    assert.equal(r1.stats.cacheHits, 0);
    assert.equal(r1.stats.cacheMisses, 2);

    // Run 2: edit ONLY test/v2-a.test.mjs -> v2-b hits cache, only v2-a re-indexed
    fs.appendFileSync(path.join(tmpDir, 'test/v2-a.test.mjs'), '// comment edit\n', 'utf8');
    const r2 = await buildIncrementalCoverageIndex({
      rootDir: tmpDir, targetFiles, testFiles, testTargetClosures, workers: 2, useCache: true, quiet: true,
    });
    assert.equal(r2.stats.cacheHits, 1);
    assert.equal(r2.stats.cacheMisses, 1);

    // Run 3: edit ONLY lib/b.mjs -> v2-a hits cache, only v2-b re-indexed
    fs.writeFileSync(path.join(tmpDir, 'lib/b.mjs'), 'export function sub(x, y) {\n  return x - y + 0;\n}\n', 'utf8');
    const r3 = await buildIncrementalCoverageIndex({
      rootDir: tmpDir, targetFiles, testFiles, testTargetClosures, workers: 2, useCache: true, quiet: true,
    });
    assert.equal(r3.stats.cacheHits, 1);
    assert.equal(r3.stats.cacheMisses, 1);

    const known = loadKnownTestDurations(tmpDir);
    assert.ok(Number.isFinite(known['test/v2-a.test.mjs']));
    assert.ok(Number.isFinite(known['test/v2-b.test.mjs']));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OPT-T1: two-phase execution skips deferred deep tests on fast-path pass and auto-escalates when Phase 1 misses gate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-js-mut-twophase-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });

    // Chain: test/v2-deep -> lib/top -> lib/mid -> lib/core (hop=3 -> deferred on cold cache!)
    fs.writeFileSync(path.join(tmpDir, 'lib/core.mjs'), 'export function isPositive(n) {\n  return n > 0;\n}\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'lib/mid.mjs'), 'export { isPositive } from "./core.mjs";\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'lib/top.mjs'), 'export { isPositive } from "./mid.mjs";\n', 'utf8');

    // Deep test kills all mutants cleanly
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-deep.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isPositive } from "../lib/top.mjs";',
        'test("deep boundary", () => {',
        '  assert.equal(isPositive(1), true);',
        '  assert.equal(isPositive(0), false);',
        '  assert.equal(isPositive(-1), false);',
        '});',
      ].join('\n'),
      'utf8',
    );

    // Scenario A: strong direct test kills 100% in Phase 1 -> deep test is deferred & never needed
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-direct.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isPositive } from "../lib/core.mjs";',
        'test("direct boundary", () => {',
        '  assert.equal(isPositive(1), true);',
        '  assert.equal(isPositive(0), false);',
        '});',
      ].join('\n'),
      'utf8',
    );

    const fastPass = await runJsMutationGate(
      {
        mode: 'files',
        files: ['lib/core.mjs'],
        baselinePath: 'nonexistent.json',
        updateBaseline: false,
        minDiffKillRatePct: 80,
        workers: 2,
        maxMutantsPerFile: 0,
        maxTestBudgetMs: 12_000,
        fastTestThresholdMs: 5_000,
        lazyIndex: true,
        includeHeavy: false,
        useCache: false,
        quiet: true,
      },
      { rootDir: tmpDir },
    );
    assert.equal(fastPass.deferredTestCount, 1);
    assert.equal(fastPass.escalated, false);
    assert.equal(fastPass.summary.overall.killRatePct, 100);

    // Scenario B: weak direct test (0% killed) -> Phase 1 fails baseline -> auto-escalates to Phase 2 deep test -> 100% killed!
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-direct.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isPositive } from "../lib/core.mjs";',
        'test("weak direct", () => {',
        '  assert.equal(typeof isPositive(5), "boolean");',
        '});',
      ].join('\n'),
      'utf8',
    );
    const baselinePath = path.join(tmpDir, 'baseline.json');
    fs.writeFileSync(baselinePath, JSON.stringify({ summary: { killRatePct: 80 }, files: {} }), 'utf8');

    const escalatedPass = await runJsMutationGate(
      {
        mode: 'files',
        files: ['lib/core.mjs'],
        baselinePath,
        updateBaseline: false,
        minDiffKillRatePct: 80,
        workers: 2,
        maxMutantsPerFile: 0,
        maxTestBudgetMs: 12_000,
        fastTestThresholdMs: 5_000,
        lazyIndex: true,
        includeHeavy: false,
        useCache: false,
        quiet: true,
      },
      { rootDir: tmpDir },
    );
    assert.equal(escalatedPass.deferredTestCount, 1);
    assert.equal(escalatedPass.escalated, true);
    assert.equal(escalatedPass.gate.passed, true);
    assert.equal(escalatedPass.summary.overall.killRatePct, 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Ring 5: spawnManagedAsync kills entire child process group (including grandchildren) on timeout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-js-mut-pgid-'));
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  try {
    const parentScript = path.join(tmpDir, 'parent.mjs');
    fs.writeFileSync(
      parentScript,
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        `const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    const res = await spawnManagedAsync(process.execPath, [parentScript], {
      cwd: tmpDir,
      env: process.env,
      timeoutMs: 600,
    });
    assert.equal(res.timedOut, true);
    assert.equal(fs.existsSync(pidFile), true, 'grandchild must have spawned before timeout');
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);
    // Allow OS a brief moment to reap SIGKILL'd process group
    await new Promise((r) => setTimeout(r, 150));
    let alive = true;
    try {
      process.kill(gcPid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') alive = false;
    }
    assert.equal(alive, false, `grandchild PID ${gcPid} must not survive parent timeout`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
