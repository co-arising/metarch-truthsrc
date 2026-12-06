#!/usr/bin/env node
// Zero-new-dependency AST JS Mutation Gate for @madpolaris/truthsrc (#16).
//
// Third quality gate alongside coverage & complexity (#17):
//   1. Generates syntactically valid AST mutants using espree (bundled with ESLint).
//   2. Injects one mutant per test run in memory via Node 22 module.register ESM hooks
//      (never modifies files on disk; propagates to child node subprocesses via NODE_OPTIONS).
//   3. Builds a per-test-file V8 LCOV line-coverage index so each mutant only runs the
//      fastest test files that actually hit the mutated line, bailing immediately on
//      the first test failure via a native node:test reporter.
//   4. Supports Tier 1 core baseline ratcheting (--tier1 / default) and PR incremental
//      diff gating (--diff <baseRef>).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_TIER1_FILES, extractMutantsFromSource } from './js-mutation-ast.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(THIS_DIR, '..');
const REGISTER_URL = pathToFileURL(path.join(THIS_DIR, 'js-mutation-register.mjs')).href;
const BAIL_REPORTER_PATH = path.join(THIS_DIR, 'js-mutation-bail-reporter.mjs');
const DEFAULT_BASELINE_REL = 'tools/js-mutation-baseline.json';
const CACHE_REL = '.truthsrc/js-mutation-coverage-cache.json';

export const DEFAULT_MUTATION_THRESHOLDS = {
  minDiffKillRatePct: 80,
  baselineTolerancePct: 0,
};

const DEFAULT_MIN_TESTS_PER_MUTANT = 4;
const DEFAULT_MAX_TEST_BUDGET_MS = 25_000;
const DEFAULT_TIER1_STRATIFIED_CAP = 60;
const META_GATE_TESTS = new Set([
  'v2-crap-gate.test.mjs',
  'v2-js-mutation-gate.test.mjs',
]);
// Tests that launch nested scalac + Scala mutation gates (O(M_js * M_scala));
// skipped by default unless --include-heavy is explicitly passed.
const HEAVY_NESTED_JVM_TESTS = new Set([
  'v2-v1-strict-bridge.test.mjs',
  'v2-testing-binding-and-coverage-gate.test.mjs',
]);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function isProductJsFile(relPath) {
  const norm = toPosix(relPath);
  if (norm === 'lib/workshop/client.js') return false;
  if (norm === 'bin/truthsrc.js') return true;
  if (!norm.endsWith('.mjs')) return false;
  return norm.startsWith('lib/') || norm.startsWith('generators/') || norm.startsWith('mcp/');
}

export function parseUnifiedDiffLines(diffText, fileFilter = isProductJsFile) {
  const changed = new Map();
  let currentFile = null;
  for (const line of String(diffText ?? '').split(/\r?\n/u)) {
    if (line.startsWith('+++ b/')) {
      const rel = toPosix(line.slice(6).trim());
      currentFile = fileFilter(rel) ? rel : null;
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      currentFile = null;
      continue;
    }
    if (!currentFile || !line.startsWith('@@ ')) continue;
    const match = line.match(/\+(\d+)(?:,(\d+))?/u);
    if (!match) continue;
    const startLine = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count === 0) continue;
    if (!changed.has(currentFile)) changed.set(currentFile, new Set());
    const set = changed.get(currentFile);
    for (let ln = startLine; ln < startLine + count; ln += 1) {
      set.add(ln);
    }
  }
  return changed;
}

function resolveLcovSourceRel(sfLine, realRoot, targetFileSet) {
  const sfPath = sfLine.slice(3).trim();
  const abs = path.isAbsolute(sfPath) ? sfPath : path.resolve(realRoot, sfPath);
  const realAbs = fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
  const rel = toPosix(path.relative(realRoot, realAbs));
  return targetFileSet.has(rel) ? rel : null;
}

function parseLcovHitLine(daLine) {
  const parts = daLine.slice(3).split(',');
  const lineNo = Number(parts[0]);
  const hits = Number(parts[1]);
  if (!Number.isFinite(lineNo) || !Number.isFinite(hits) || hits <= 0) return null;
  return lineNo;
}

export function parseLcovLineHits(lcovText, rootDir, targetFileSet) {
  const realRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const hitsByFile = new Map();
  let currentRel = null;
  for (const rawLine of String(lcovText ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith('SF:')) {
      currentRel = resolveLcovSourceRel(line, realRoot, targetFileSet);
    } else if (line === 'end_of_record') {
      currentRel = null;
    } else if (currentRel && line.startsWith('DA:')) {
      const lineNo = parseLcovHitLine(line);
      if (lineNo === null) continue;
      if (!hitsByFile.has(currentRel)) hitsByFile.set(currentRel, new Set());
      hitsByFile.get(currentRel).add(lineNo);
    }
  }
  return hitsByFile;
}

export function discoverTestFiles(rootDir, { includeHeavy = false } = {}) {
  const testDir = path.join(rootDir, 'test');
  if (!fs.existsSync(testDir)) return [];
  return fs.readdirSync(testDir)
    .filter((name) => (name.startsWith('ears-') || name.startsWith('v2-')) && name.endsWith('.test.mjs'))
    .filter((name) => !META_GATE_TESTS.has(name))
    .filter((name) => includeHeavy || !HEAVY_NESTED_JVM_TESTS.has(name))
    .sort()
    .map((name) => toPosix(path.join('test', name)));
}

const IMPORT_SPEC_RE = /(?:from|import)\s*\(?['"]([^'"]+)['"]\)?/gu;

function readStaticLocalImports(rootDir, relPath, cache) {
  if (cache.has(relPath)) return cache.get(relPath);
  const abs = path.join(rootDir, relPath);
  if (!fs.existsSync(abs)) {
    cache.set(relPath, []);
    return [];
  }
  const src = fs.readFileSync(abs, 'utf8');
  const deps = new Set();
  for (const match of src.matchAll(IMPORT_SPEC_RE)) {
    const spec = match[1];
    if (!spec.startsWith('.')) continue;
    const resolvedAbs = path.resolve(path.dirname(abs), spec);
    if (!fs.existsSync(resolvedAbs) || !fs.statSync(resolvedAbs).isFile()) continue;
    deps.add(toPosix(path.relative(rootDir, resolvedAbs)));
  }
  if (src.includes('bin/truthsrc.js')) {
    deps.add('bin/truthsrc.js');
  }
  const result = [...deps];
  cache.set(relPath, result);
  return result;
}

function collectImportClosure(rootDir, entryRel, importCache, visited = new Set()) {
  if (visited.has(entryRel)) return visited;
  visited.add(entryRel);
  for (const dep of readStaticLocalImports(rootDir, entryRel, importCache)) {
    collectImportClosure(rootDir, dep, importCache, visited);
  }
  return visited;
}

export function filterRelevantTestFiles(rootDir, testFiles, targetFiles) {
  const targetSet = new Set(targetFiles);
  const importCache = new Map();
  const relevant = [];
  const directImporters = {};
  for (const rel of targetFiles) directImporters[rel] = [];

  for (const tf of testFiles) {
    const directDeps = new Set(readStaticLocalImports(rootDir, tf, importCache));
    for (const rel of targetFiles) {
      if (directDeps.has(rel)) directImporters[rel].push(tf);
    }
    const closure = collectImportClosure(rootDir, tf, importCache);
    for (const dep of closure) {
      if (targetSet.has(dep)) {
        relevant.push(tf);
        break;
      }
    }
  }
  return {
    relevantTests: relevant.length > 0 ? relevant : testFiles,
    directImporters,
  };
}

function hashCoverageCacheKey(rootDir, targetFiles, testFiles) {
  const hash = crypto.createHash('sha256');
  hash.update('v1\n');
  for (const rel of [...targetFiles].sort()) {
    const abs = path.join(rootDir, rel);
    hash.update(`T:${rel}:${fs.readFileSync(abs, 'utf8')}\n`);
  }
  for (const rel of [...testFiles].sort()) {
    const stat = fs.statSync(path.join(rootDir, rel));
    hash.update(`S:${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}\n`);
  }
  return hash.digest('hex');
}

function loadCoverageCache(rootDir, expectedKey) {
  const cachePath = path.join(rootDir, CACHE_REL);
  if (!fs.existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (parsed.cacheKey !== expectedKey) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveCoverageCache(rootDir, payload) {
  const cachePath = path.join(rootDir, CACHE_REL);
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
  } catch {
    // Non-fatal cache write failure (e.g., read-only workspace)
  }
}

function cleanTestEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function spawnAsync(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const child = spawn(cmd, args, { cwd, env: cleanTestEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolvePromise({
        code: -1,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({
        code: code ?? -1,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

async function runPool(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;

  async function nextWorker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: workerCount }, () => nextWorker()));
  return results;
}

async function measureOneTestCoverage({ rootDir, testFile, targetFiles, targetFileSet }) {
  const includeFlags = targetFiles.length <= 12
    ? targetFiles.map((f) => `--test-coverage-include=${f}`)
    : [
        '--test-coverage-include=bin/truthsrc.js',
        '--test-coverage-include=lib/**/*.mjs',
        '--test-coverage-include=generators/**/*.mjs',
        '--test-coverage-include=mcp/**/*.mjs',
      ];
  const args = [
    '--test',
    '--test-concurrency=1',
    '--experimental-test-coverage',
    '--test-reporter=lcov',
    ...includeFlags,
    testFile,
  ];
  const res = await spawnAsync(process.execPath, args, {
    cwd: rootDir,
    env: process.env,
    timeoutMs: 180_000,
  });
  const hitsByFile = parseLcovLineHits(res.stdout, rootDir, targetFileSet);
  return {
    testFile,
    durationMs: res.durationMs,
    passed: res.code === 0 && !res.timedOut,
    hitsByFile,
  };
}

function assembleCoverageMap(measurements) {
  const testDurations = {};
  const rawLines = {};
  for (const m of measurements) {
    testDurations[m.testFile] = m.durationMs;
    for (const [relFile, lineSet] of m.hitsByFile.entries()) {
      if (!rawLines[relFile]) rawLines[relFile] = {};
      for (const lineNo of lineSet) {
        const key = String(lineNo);
        if (!rawLines[relFile][key]) rawLines[relFile][key] = [];
        rawLines[relFile][key].push(m.testFile);
      }
    }
  }
  for (const fileMap of Object.values(rawLines)) {
    for (const testList of Object.values(fileMap)) {
      testList.sort((a, b) => (testDurations[a] ?? 0) - (testDurations[b] ?? 0));
    }
  }
  return { testDurations, coverageByFile: rawLines };
}

export async function buildCoverageIndex({ rootDir, targetFiles, testFiles, workers, useCache = true, quiet = false }) {
  const cacheKey = hashCoverageCacheKey(rootDir, targetFiles, testFiles);
  if (useCache) {
    const cached = loadCoverageCache(rootDir, cacheKey);
    if (cached) {
      if (!quiet) process.stderr.write(`[js-mutation] Reused coverage index cache (${testFiles.length} test files).\n`);
      return cached;
    }
  }

  if (!quiet) {
    process.stderr.write(`[js-mutation] Indexing per-test coverage across ${testFiles.length} test files (${workers} workers)...\n`);
  }
  const targetFileSet = new Set(targetFiles);
  const startedAt = Date.now();
  const indexWorkers = Math.max(1, Math.min(workers, 4));
  let indexedCount = 0;
  const measurements = await runPool(
    testFiles,
    indexWorkers,
    async (testFile) => {
      const m = await measureOneTestCoverage({ rootDir, testFile, targetFiles, targetFileSet });
      indexedCount += 1;
      if (!quiet) {
        const slowTag = m.durationMs >= 5_000 ? ` (${round2(m.durationMs / 1000)}s: ${testFile})` : '';
        if (slowTag || indexedCount % 10 === 0 || indexedCount === testFiles.length) {
          process.stderr.write(`[js-mutation] Indexed ${indexedCount}/${testFiles.length}${slowTag}\n`);
        }
      }
      return m;
    },
  );
  const failedBaseline = measurements.filter((m) => !m.passed);
  if (failedBaseline.length > 0) {
    const names = failedBaseline.map((m) => m.testFile).join(', ');
    throw new Error(
      `Baseline test suite failed before mutation run: ${names} (ensure Z3, Scala 2.13, and COARISING_SCALA_CP are configured).`,
    );
  }
  const index = {
    cacheKey,
    indexedAt: new Date().toISOString(),
    ...assembleCoverageMap(measurements),
  };
  if (useCache) saveCoverageCache(rootDir, index);
  if (!quiet) {
    process.stderr.write(`[js-mutation] Coverage index ready in ${round2((Date.now() - startedAt) / 1000)}s.\n`);
  }
  return index;
}

function buildMutantChunks(coveringTests, testDurations) {
  const chunks = [];
  let current = [];
  let currentMs = 0;
  let maxChunkMs = 4_000;
  for (const tf of coveringTests) {
    const dur = Math.max(200, testDurations[tf] ?? 1_000);
    if (current.length > 0 && currentMs + dur > maxChunkMs) {
      chunks.push({ files: current, baselineMs: currentMs });
      current = [];
      currentMs = 0;
      maxChunkMs = 15_000;
    }
    current.push(tf);
    currentMs += dur;
  }
  if (current.length > 0) {
    chunks.push({ files: current, baselineMs: currentMs });
  }
  return chunks;
}

function buildMutantEnv(rootDir, mutant) {
  const absFile = path.join(rootDir, mutant.file);
  const realFile = fs.existsSync(absFile) ? fs.realpathSync(absFile) : absFile;
  const targetUrl = pathToFileURL(realFile).href;
  const patch = JSON.stringify({
    targetUrl,
    start: mutant.start,
    end: mutant.end,
    replacement: mutant.replacement,
  });
  const importFlag = `--import ${REGISTER_URL}`;
  const prevNodeOptions = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
  return {
    ...process.env,
    TRUTHSRC_MUTANT_PATCH: patch,
    NODE_OPTIONS: `${prevNodeOptions}${importFlag}`,
  };
}

function extractKillerFromOutput(stdout, fallbackFile) {
  const line = stdout.split(/\r?\n/u).find((l) => l.startsWith('MUTANT_KILLED\t'));
  if (!line) return fallbackFile;
  const parts = line.split('\t');
  return parts[1] || fallbackFile;
}

function sortCoveringTestsAdaptive(coveringTests, { testDurations, directSet, killerStats }) {
  const killers = [];
  const directs = [];
  const transitives = [];
  for (const tf of coveringTests) {
    const stat = killerStats?.get(tf);
    if (stat && stat.kills > 0) {
      killers.push({ tf, avgMs: stat.totalMs / stat.kills, kills: stat.kills });
    } else if (directSet?.has(tf)) {
      directs.push({ tf, dur: testDurations[tf] ?? 1_000 });
    } else {
      transitives.push({ tf, dur: testDurations[tf] ?? 1_000 });
    }
  }
  killers.sort((a, b) => (b.kills !== a.kills ? b.kills - a.kills : a.avgMs - b.avgMs));
  directs.sort((a, b) => a.dur - b.dur);
  transitives.sort((a, b) => a.dur - b.dur);
  return {
    ordered: [
      ...killers.map((k) => k.tf),
      ...directs.map((d) => d.tf),
      ...transitives.map((t) => t.tf),
    ],
    priorityCount: killers.length + directs.length,
  };
}

export function selectCoveringTests(
  coveringTests,
  testDurations,
  { minTests = DEFAULT_MIN_TESTS_PER_MUTANT, maxBudgetMs = DEFAULT_MAX_TEST_BUDGET_MS, directSet = null, killerStats = null } = {},
) {
  if (!coveringTests || coveringTests.length === 0) return [];
  const { ordered, priorityCount } = sortCoveringTestsAdaptive(coveringTests, {
    testDurations,
    directSet,
    killerStats,
  });
  if (maxBudgetMs <= 0 || ordered.length <= minTests) return ordered;
  const selected = [];
  let budgetUsed = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const tf = ordered[i];
    const dur = Math.max(200, testDurations[tf] ?? 1_000);
    const isPriority = i < priorityCount;
    if (!isPriority && selected.length >= minTests && budgetUsed + dur > maxBudgetMs) break;
    selected.push(tf);
    budgetUsed += dur;
  }
  return selected;
}

export async function runSingleMutant({
  rootDir,
  mutant,
  coveringTests,
  testDurations,
  maxTestBudgetMs = DEFAULT_MAX_TEST_BUDGET_MS,
  directSet = null,
  killerStats = null,
}) {
  const chosenTests = selectCoveringTests(coveringTests, testDurations, {
    maxBudgetMs: maxTestBudgetMs,
    directSet,
    killerStats,
  });
  if (chosenTests.length === 0) {
    return { ...mutant, status: 'no-coverage', killedBy: null, durationMs: 0 };
  }
  const env = buildMutantEnv(rootDir, mutant);
  const chunks = buildMutantChunks(chosenTests, testDurations);
  let totalDurationMs = 0;

  for (const chunk of chunks) {
    const args = [
      '--test',
      '--test-concurrency=1',
      `--test-reporter=${BAIL_REPORTER_PATH}`,
      ...chunk.files,
    ];
    const timeoutMs = Math.max(12_000, Math.ceil(chunk.baselineMs * 4 + 5_000));
    const res = await spawnAsync(process.execPath, args, { cwd: rootDir, env, timeoutMs });
    totalDurationMs += res.durationMs;

    if (res.timedOut) {
      return { ...mutant, status: 'timeout', killedBy: chunk.files[0], durationMs: totalDurationMs };
    }
    if (res.code !== 0) {
      const killer = extractKillerFromOutput(res.stdout, chunk.files[0]);
      const relKiller = path.isAbsolute(killer) ? toPosix(path.relative(rootDir, killer)) : killer;
      return { ...mutant, status: 'killed', killedBy: relKiller, durationMs: totalDurationMs };
    }
  }

  return { ...mutant, status: 'survived', killedBy: null, durationMs: totalDurationMs };
}

function aggregateCounts(items) {
  let killed = 0;
  let timeout = 0;
  let survived = 0;
  let noCoverage = 0;
  for (const item of items) {
    if (item.status === 'killed') killed += 1;
    else if (item.status === 'timeout') timeout += 1;
    else if (item.status === 'no-coverage') noCoverage += 1;
    else survived += 1;
  }
  const total = items.length;
  const detected = killed + timeout;
  const killRatePct = total === 0 ? 100 : round2((detected / total) * 100);
  return { total, killed, timeout, survived, noCoverage, killRatePct };
}

export function summarizeMutationResults(results, targetFiles) {
  const byFile = {};
  for (const rel of targetFiles) {
    const fileItems = results.filter((r) => r.file === rel);
    byFile[rel] = aggregateCounts(fileItems);
  }
  const overall = aggregateCounts(results);
  const survivors = results.filter((r) => r.status === 'survived' || r.status === 'no-coverage');
  return { overall, files: byFile, survivors };
}

export function evaluateMutationGate({ mode, summary, baseline, thresholds }) {
  const failures = [];
  if (mode === 'diff') {
    const minRate = thresholds.minDiffKillRatePct;
    if (summary.overall.total > 0 && summary.overall.killRatePct < minRate) {
      failures.push(
        `Diff mutation kill rate ${summary.overall.killRatePct}% is below minimum ${minRate}% (${summary.overall.killed + summary.overall.timeout}/${summary.overall.total} killed).`,
      );
    }
    return { passed: failures.length === 0, failures };
  }

  if (!baseline) {
    return { passed: true, failures: [] };
  }

  const tol = thresholds.baselineTolerancePct ?? 0;
  const baseOverall = baseline.summary?.killRatePct ?? 0;
  if (summary.overall.killRatePct + tol < baseOverall) {
    failures.push(
      `Overall mutation kill rate regressed: ${summary.overall.killRatePct}% < baseline ${baseOverall}% (tolerance ${tol}%).`,
    );
  }
  for (const [rel, baseFile] of Object.entries(baseline.files ?? {})) {
    const cur = summary.files[rel];
    if (!cur) continue;
    if (cur.killRatePct + tol < baseFile.killRatePct) {
      failures.push(
        `File mutation kill rate regressed for ${rel}: ${cur.killRatePct}% < baseline ${baseFile.killRatePct}%.`,
      );
    }
  }
  return { passed: failures.length === 0, failures };
}

function getGitDiffText(rootDir, baseRef) {
  const res = spawnSync('git', ['diff', '-U0', '--no-color', baseRef], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.error?.message || 'git diff failed').trim();
    throw new Error(`Failed to compute git diff against ${baseRef}: ${detail}`);
  }
  return res.stdout;
}

export function selectStratifiedMutants(mutants, maxCount) {
  if (maxCount <= 0 || mutants.length <= maxCount) return mutants;
  const selected = [];
  for (let i = 0; i < maxCount; i += 1) {
    const idx = Math.floor((i * mutants.length) / maxCount);
    selected.push(mutants[idx]);
  }
  return selected;
}

function collectTargetMutants({ rootDir, targetFiles, allowedLinesByFile, maxMutantsPerFile }) {
  const all = [];
  for (const rel of targetFiles) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    const source = fs.readFileSync(abs, 'utf8');
    const allowedLines = allowedLinesByFile ? (allowedLinesByFile.get(rel) ?? null) : null;
    const rawMutants = extractMutantsFromSource(source, rel, { allowedLines });
    all.push(...selectStratifiedMutants(rawMutants, maxMutantsPerFile));
  }
  return all;
}

function buildBaselinePayload({ summary, targetFiles, thresholds }) {
  const files = {};
  for (const rel of targetFiles) {
    const entry = summary.files[rel];
    if (!entry) continue;
    files[rel] = {
      total: entry.total,
      killed: entry.killed + entry.timeout,
      survived: entry.survived,
      noCoverage: entry.noCoverage,
      killRatePct: entry.killRatePct,
    };
  }
  return {
    schemaVersion: 1,
    scope: 'tier1-core',
    capturedAt: new Date().toISOString().slice(0, 10),
    thresholds: {
      minDiffKillRatePct: thresholds.minDiffKillRatePct,
      baselineTolerancePct: thresholds.baselineTolerancePct,
    },
    summary: {
      files: targetFiles.length,
      total: summary.overall.total,
      killed: summary.overall.killed + summary.overall.timeout,
      survived: summary.overall.survived,
      noCoverage: summary.overall.noCoverage,
      killRatePct: summary.overall.killRatePct,
    },
    files,
  };
}

function formatHumanReport({ mode, summary, gate, baseline, durationSec, reportSurvivors }) {
  const lines = [];
  const o = summary.overall;
  lines.push(`=== JS Mutation Gate (${mode}) ===`);
  lines.push(
    `Overall: ${o.killRatePct}% killed (${o.killed} killed + ${o.timeout} timeout / ${o.total} total; ${o.survived} survived, ${o.noCoverage} no-coverage) in ${durationSec}s`,
  );
  lines.push('');
  lines.push('Per-file breakdown:');
  for (const [rel, stats] of Object.entries(summary.files)) {
    const basePct = baseline?.files?.[rel]?.killRatePct;
    const delta = basePct !== undefined ? ` (baseline ${basePct}%)` : '';
    lines.push(
      `  ${rel}: ${stats.killRatePct}% [${stats.killed + stats.timeout}/${stats.total}, survived=${stats.survived}, no-cov=${stats.noCoverage}]${delta}`,
    );
  }

  if (summary.survivors.length > 0 && reportSurvivors > 0) {
    const shown = summary.survivors.slice(0, reportSurvivors);
    lines.push('');
    lines.push(`Surviving / uncovered mutants (showing ${shown.length} of ${summary.survivors.length}):`);
    for (const s of shown) {
      lines.push(`  [${s.status}] ${s.file}:${s.line} (${s.kind}: ${s.operator}) :: ${s.snippet}`);
    }
  }

  lines.push('');
  if (gate.passed) {
    lines.push('RESULT: PASS');
  } else {
    lines.push('RESULT: FAIL');
    for (const f of gate.failures) {
      lines.push(`  - ${f}`);
    }
  }
  return lines.join('\n');
}

function parseFlagWithValue(argv, index, state) {
  const arg = argv[index];
  const next = argv[index + 1];
  switch (arg) {
    case '--diff':
      state.mode = 'diff';
      state.diffBase = next ?? 'HEAD';
      return 1;
    case '--files':
      state.mode = 'files';
      state.files = String(next ?? '').split(',').map((s) => toPosix(s.trim())).filter(Boolean);
      return 1;
    case '--baseline':
      state.baselinePath = next;
      return 1;
    case '--min-diff-kill-rate':
      state.minDiffKillRatePct = Number(next);
      return 1;
    case '--workers':
      state.workers = Math.max(1, Number(next));
      return 1;
    case '--max-mutants-per-file':
      state.maxMutantsPerFile = Math.max(0, Number(next));
      return 1;
    case '--max-test-budget-ms':
      state.maxTestBudgetMs = Math.max(0, Number(next));
      return 1;
    case '--report-survivors':
      state.reportSurvivors = Math.max(0, Number(next));
      return 1;
    default:
      return 0;
  }
}

export function parseCliArgs(argv) {
  const defaultWorkers = Math.max(2, Math.min(os.cpus().length, 8));
  const state = {
    mode: 'tier1',
    diffBase: null,
    files: null,
    baselinePath: DEFAULT_BASELINE_REL,
    updateBaseline: false,
    minDiffKillRatePct: DEFAULT_MUTATION_THRESHOLDS.minDiffKillRatePct,
    workers: defaultWorkers,
    maxMutantsPerFile: null,
    full: false,
    maxTestBudgetMs: DEFAULT_MAX_TEST_BUDGET_MS,
    includeHeavy: false,
    reportSurvivors: 25,
    useCache: true,
    json: false,
    quiet: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tier1') {
      state.mode = 'tier1';
    } else if (arg === '--full') {
      state.full = true;
    } else if (arg === '--update-baseline') {
      state.updateBaseline = true;
    } else if (arg === '--include-heavy') {
      state.includeHeavy = true;
    } else if (arg === '--no-cache') {
      state.useCache = false;
    } else if (arg === '--all-survivors') {
      state.reportSurvivors = Number.MAX_SAFE_INTEGER;
    } else if (arg === '--json') {
      state.json = true;
    } else if (arg === '--quiet') {
      state.quiet = true;
    } else {
      const consumed = parseFlagWithValue(argv, i, state);
      if (consumed > 0) i += consumed;
    }
  }
  if (state.maxMutantsPerFile === null) {
    state.maxMutantsPerFile = state.mode === 'tier1' && !state.full ? DEFAULT_TIER1_STRATIFIED_CAP : 0;
  }
  return state;
}

function loadBaselineIfExists(rootDir, baselineRel) {
  const abs = path.isAbsolute(baselineRel) ? baselineRel : path.join(rootDir, baselineRel);
  if (!fs.existsSync(abs)) return null;
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

function resolveTargetSelection(opts, rootDir) {
  if (opts.mode === 'diff') {
    const diffText = getGitDiffText(rootDir, opts.diffBase);
    const allowedLinesByFile = parseUnifiedDiffLines(diffText);
    const targetFiles = [...allowedLinesByFile.keys()].sort();
    return { targetFiles, allowedLinesByFile };
  }
  if (opts.mode === 'files') {
    return { targetFiles: opts.files ?? [], allowedLinesByFile: null };
  }
  return { targetFiles: [...DEFAULT_TIER1_FILES], allowedLinesByFile: null };
}

export async function runJsMutationGate(opts, { rootDir = DEFAULT_ROOT } = {}) {
  const realRootDir = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  rootDir = realRootDir;
  const startedAt = Date.now();
  const baseline = loadBaselineIfExists(rootDir, opts.baselinePath);
  const thresholds = {
    minDiffKillRatePct: opts.minDiffKillRatePct ?? baseline?.thresholds?.minDiffKillRatePct ?? DEFAULT_MUTATION_THRESHOLDS.minDiffKillRatePct,
    baselineTolerancePct: baseline?.thresholds?.baselineTolerancePct ?? DEFAULT_MUTATION_THRESHOLDS.baselineTolerancePct,
  };

  const { targetFiles, allowedLinesByFile } = resolveTargetSelection(opts, rootDir);
  if (targetFiles.length === 0) {
    const emptySummary = summarizeMutationResults([], []);
    return {
      mode: opts.mode,
      summary: emptySummary,
      gate: { passed: true, failures: [] },
      baseline,
      durationSec: 0,
    };
  }

  const mutants = collectTargetMutants({
    rootDir,
    targetFiles,
    allowedLinesByFile,
    maxMutantsPerFile: opts.maxMutantsPerFile,
  });
  if (mutants.length === 0) {
    const emptySummary = summarizeMutationResults([], targetFiles);
    return {
      mode: opts.mode,
      summary: emptySummary,
      gate: { passed: true, failures: [] },
      baseline,
      durationSec: round2((Date.now() - startedAt) / 1000),
    };
  }

  const allTestFiles = discoverTestFiles(rootDir, { includeHeavy: opts.includeHeavy });
  const { relevantTests, directImporters } = filterRelevantTestFiles(rootDir, allTestFiles, targetFiles);
  const coverage = await buildCoverageIndex({
    rootDir,
    targetFiles,
    testFiles: relevantTests,
    workers: opts.workers,
    useCache: opts.useCache,
    quiet: opts.quiet,
  });

  if (!opts.quiet) {
    process.stderr.write(`[js-mutation] Evaluating ${mutants.length} mutants across ${targetFiles.length} file(s) with ${opts.workers} workers...\n`);
  }

  const killerStatsByFile = new Map(targetFiles.map((f) => [f, new Map()]));
  let completed = 0;
  const results = await runPool(mutants, opts.workers, async (mutant) => {
    const coveringTests = coverage.coverageByFile[mutant.file]?.[String(mutant.line)] ?? [];
    const directSet = new Set(directImporters[mutant.file] ?? []);
    const killerStats = killerStatsByFile.get(mutant.file);
    const res = await runSingleMutant({
      rootDir,
      mutant,
      coveringTests,
      testDurations: coverage.testDurations,
      maxTestBudgetMs: opts.maxTestBudgetMs,
      directSet,
      killerStats,
    });
    if ((res.status === 'killed' || res.status === 'timeout') && res.killedBy && killerStats) {
      const prev = killerStats.get(res.killedBy) ?? { kills: 0, totalMs: 0 };
      prev.kills += 1;
      prev.totalMs += res.durationMs;
      killerStats.set(res.killedBy, prev);
    }
    completed += 1;
    if (!opts.quiet && (completed % 25 === 0 || completed === mutants.length)) {
      process.stderr.write(`[js-mutation] Progress: ${completed}/${mutants.length}\n`);
    }
    return res;
  });

  const summary = summarizeMutationResults(results, targetFiles);
  const gate = opts.updateBaseline
    ? { passed: true, failures: [] }
    : evaluateMutationGate({ mode: opts.mode, summary, baseline, thresholds });
  const durationSec = round2((Date.now() - startedAt) / 1000);

  if (opts.updateBaseline) {
    const absBaseline = path.isAbsolute(opts.baselinePath) ? opts.baselinePath : path.join(rootDir, opts.baselinePath);
    const payload = buildBaselinePayload({ summary, targetFiles, thresholds });
    fs.writeFileSync(absBaseline, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  return { mode: opts.mode, summary, gate, baseline, durationSec };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const outcome = await runJsMutationGate(opts, { rootDir: DEFAULT_ROOT });
  if (opts.json) {
    console.log(JSON.stringify({
      mode: outcome.mode,
      passed: outcome.gate.passed,
      failures: outcome.gate.failures,
      durationSec: outcome.durationSec,
      summary: outcome.summary.overall,
      files: outcome.summary.files,
      survivors: outcome.summary.survivors.slice(0, opts.reportSurvivors),
    }, null, 2));
  } else {
    console.log(formatHumanReport({ ...outcome, reportSurvivors: opts.reportSurvivors }));
  }
  process.exit(outcome.gate.passed ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[js-mutation] Fatal error: ${err.message}`);
    process.exit(2);
  });
}
