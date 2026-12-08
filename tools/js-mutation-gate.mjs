#!/usr/bin/env node
// Zero-new-dependency AST JS Mutation Gate for @madpolaris/truthsrc (#16, OPT-T1).
//
// Third quality gate alongside coverage & complexity (#17):
//   1. Generates syntactically valid AST mutants using espree (bundled with ESLint).
//   2. Injects one mutant per test run in memory via Node 22 module.register ESM hooks
//      (never modifies files on disk; propagates to child node subprocesses via NODE_OPTIONS).
//   3. Builds a persistent cross-commit v2 per-test V8 LCOV coverage index with two-phase
//      fast-first execution: Phase 1 evaluates mutants against direct/near fast tests within
//      a tight fast-test budget; Phase 2 automatically escalates to deferred slow integration
//      tests ONLY for surviving/uncovered mutants if Phase 1 has not yet met the gate.
//   4. Supports Tier 1 core baseline ratcheting (--tier1 / default) and PR incremental
//      diff gating (--diff <baseRef>).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_TIER1_FILES, extractMutantsFromSource } from './js-mutation-ast.mjs';
import {
  DEFAULT_FAST_TEST_THRESHOLD_MS,
  buildIncrementalCoverageIndex,
  discoverTestFiles,
  filterRelevantTestFiles,
  loadKnownTestDurations,
  mergeCoverageIndices,
  parseLcovLineHits,
  partitionTestsByTier,
} from './js-mutation-index.mjs';

export { discoverTestFiles, filterRelevantTestFiles, parseLcovLineHits };

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(THIS_DIR, '..');
const REGISTER_URL = pathToFileURL(path.join(THIS_DIR, 'js-mutation-register.mjs')).href;
const BAIL_REPORTER_PATH = path.join(THIS_DIR, 'js-mutation-bail-reporter.mjs');
const DEFAULT_BASELINE_REL = 'tools/js-mutation-baseline.json';

export const DEFAULT_MUTATION_THRESHOLDS = {
  minDiffKillRatePct: 80,
  baselineTolerancePct: 0,
};

const DEFAULT_MIN_TESTS_PER_MUTANT = 2;
const DEFAULT_MAX_TEST_BUDGET_MS = 12_000;
const DEFAULT_PHASE2_BUDGET_MS = 60_000;
const DEFAULT_TIER1_STRATIFIED_CAP = 60;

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

export async function buildCoverageIndex({ rootDir, targetFiles, testFiles, workers, useCache = true, quiet = false }) {
  return buildIncrementalCoverageIndex({
    rootDir,
    targetFiles,
    testFiles,
    workers,
    useCache,
    quiet,
  });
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
      const avgMs = Math.max(200, stat.totalMs / stat.kills);
      killers.push({ tf, avgMs, kills: stat.kills, efficiency: stat.kills / avgMs });
    } else if (directSet?.has(tf)) {
      directs.push({ tf, dur: testDurations[tf] ?? 1_000 });
    } else {
      transitives.push({ tf, dur: testDurations[tf] ?? 1_000 });
    }
  }
  killers.sort((a, b) => (b.efficiency !== a.efficiency ? b.efficiency - a.efficiency : a.avgMs - b.avgMs));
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

function applyBudgetToOrderedTests(ordered, priorityCount, { testDurations, effectiveMin, maxBudgetMs, maxSingleTransitiveMs }) {
  const selected = [];
  let budgetUsed = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const tf = ordered[i];
    const dur = Math.max(200, testDurations[tf] ?? 1_000);
    const isPriority = i < priorityCount;
    if (!isPriority && selected.length >= 1 && dur > maxSingleTransitiveMs) continue;
    if (!isPriority && selected.length >= effectiveMin && maxBudgetMs > 0 && budgetUsed + dur > maxBudgetMs) break;
    selected.push(tf);
    budgetUsed += dur;
  }
  return selected;
}

export function selectCoveringTests(
  coveringTests,
  testDurations,
  {
    minTests = DEFAULT_MIN_TESTS_PER_MUTANT,
    maxBudgetMs = DEFAULT_MAX_TEST_BUDGET_MS,
    maxSingleTransitiveMs = Infinity,
    directSet = null,
    killerStats = null,
    excludeTests = null,
  } = {},
) {
  if (!coveringTests || coveringTests.length === 0) return [];
  const candidates = excludeTests?.size
    ? coveringTests.filter((tf) => !excludeTests.has(tf))
    : coveringTests;
  if (candidates.length === 0) return [];

  const { ordered, priorityCount } = sortCoveringTestsAdaptive(candidates, {
    testDurations,
    directSet,
    killerStats,
  });
  if (maxBudgetMs <= 0 && !Number.isFinite(maxSingleTransitiveMs)) return ordered;
  const effectiveMin = priorityCount > 0 ? Math.min(minTests, 1) : minTests;
  return applyBudgetToOrderedTests(ordered, priorityCount, {
    testDurations,
    effectiveMin,
    maxBudgetMs,
    maxSingleTransitiveMs,
  });
}

export async function runSingleMutant({
  rootDir,
  mutant,
  coveringTests,
  testDurations,
  maxTestBudgetMs = DEFAULT_MAX_TEST_BUDGET_MS,
  maxSingleTransitiveMs = Infinity,
  directSet = null,
  killerStats = null,
  excludeTests = null,
}) {
  const chosenTests = selectCoveringTests(coveringTests, testDurations, {
    maxBudgetMs: maxTestBudgetMs,
    maxSingleTransitiveMs,
    directSet,
    killerStats,
    excludeTests,
  });
  if (chosenTests.length === 0) {
    return { ...mutant, status: 'no-coverage', killedBy: null, durationMs: 0, ranTests: [] };
  }
  const env = buildMutantEnv(rootDir, mutant);
  const chunks = buildMutantChunks(chosenTests, testDurations);
  let totalDurationMs = 0;
  const ranTests = [];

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
    ranTests.push(...chunk.files);

    if (res.timedOut) {
      return { ...mutant, status: 'timeout', killedBy: chunk.files[0], durationMs: totalDurationMs, ranTests };
    }
    if (res.code !== 0) {
      const killer = extractKillerFromOutput(res.stdout, chunk.files[0]);
      const relKiller = path.isAbsolute(killer) ? toPosix(path.relative(rootDir, killer)) : killer;
      return { ...mutant, status: 'killed', killedBy: relKiller, durationMs: totalDurationMs, ranTests };
    }
  }

  return { ...mutant, status: 'survived', killedBy: null, durationMs: totalDurationMs, ranTests };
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
  if (mode === 'diff' || (mode === 'files' && !baseline)) {
    const minRate = thresholds.minDiffKillRatePct;
    if (summary.overall.total > 0 && summary.overall.killRatePct < minRate) {
      failures.push(
        `${mode === 'diff' ? 'Diff' : 'File'} mutation kill rate ${summary.overall.killRatePct}% is below minimum ${minRate}% (${summary.overall.killed + summary.overall.timeout}/${summary.overall.total} killed).`,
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
      state.baselineExplicit = true;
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
    case '--fast-test-threshold-ms':
      state.fastTestThresholdMs = Math.max(500, Number(next));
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
    baselineExplicit: false,
    updateBaseline: false,
    minDiffKillRatePct: DEFAULT_MUTATION_THRESHOLDS.minDiffKillRatePct,
    workers: defaultWorkers,
    maxMutantsPerFile: null,
    full: false,
    lazyIndex: true,
    maxTestBudgetMs: DEFAULT_MAX_TEST_BUDGET_MS,
    fastTestThresholdMs: DEFAULT_FAST_TEST_THRESHOLD_MS,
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
      state.lazyIndex = false;
    } else if (arg === '--no-lazy-index') {
      state.lazyIndex = false;
    } else if (arg === '--update-baseline') {
      state.updateBaseline = true;
      state.lazyIndex = false;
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

function loadBaselineIfExists(rootDir, opts) {
  if (opts.mode === 'files' && !opts.baselineExplicit && opts.baselinePath === DEFAULT_BASELINE_REL) {
    return null;
  }
  const baselineRel = opts.baselinePath;
  if (!baselineRel) return null;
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

function recordKillerStat(killerStats, res) {
  if ((res.status !== 'killed' && res.status !== 'timeout') || !res.killedBy || !killerStats) return;
  const prev = killerStats.get(res.killedBy) ?? { kills: 0, totalMs: 0 };
  prev.kills += 1;
  prev.totalMs += res.durationMs;
  killerStats.set(res.killedBy, prev);
}

async function evaluateMutantBatch({
  rootDir,
  mutants,
  coverage,
  directImporters,
  killerStatsByFile,
  workers,
  maxTestBudgetMs,
  maxSingleTransitiveMs,
  ranTestsByMutant,
  quiet,
  phaseLabel,
}) {
  if (!quiet) {
    process.stderr.write(`[js-mutation] ${phaseLabel}: evaluating ${mutants.length} mutant(s) with ${workers} workers...\n`);
  }
  let completed = 0;
  return runPool(mutants, workers, async (mutant) => {
    const coveringTests = coverage.coverageByFile[mutant.file]?.[String(mutant.line)] ?? [];
    const directSet = new Set(directImporters[mutant.file] ?? []);
    const killerStats = killerStatsByFile.get(mutant.file);
    const prevRan = ranTestsByMutant.get(mutant.id) ?? null;

    // On Phase 2 re-evaluation, skip if all covering tests already ran in Phase 1.
    if (prevRan && coveringTests.every((tf) => prevRan.has(tf))) {
      completed += 1;
      return null;
    }

    const res = await runSingleMutant({
      rootDir,
      mutant,
      coveringTests,
      testDurations: coverage.testDurations,
      maxTestBudgetMs,
      maxSingleTransitiveMs,
      directSet,
      killerStats,
      excludeTests: prevRan,
    });
    if (res.ranTests?.length) {
      const set = prevRan ?? new Set();
      for (const tf of res.ranTests) set.add(tf);
      ranTestsByMutant.set(mutant.id, set);
    }
    recordKillerStat(killerStats, res);
    completed += 1;
    if (!quiet && (completed % 25 === 0 || completed === mutants.length)) {
      process.stderr.write(`[js-mutation] ${phaseLabel} progress: ${completed}/${mutants.length}\n`);
    }
    return res;
  });
}

function shouldEscalateToPhase2({ opts, phase1Gate, results, coverage, deferredTests, ranTestsByMutant }) {
  const unresolved = results.filter((r) => r.status === 'survived' || r.status === 'no-coverage');
  if (unresolved.length === 0) return false;
  const mustResolveAll = Boolean(opts.updateBaseline || opts.full || !phase1Gate.passed);
  if (!mustResolveAll) return false;
  if (deferredTests.length > 0) return true;
  return unresolved.some((r) => {
    const allCovering = coverage.coverageByFile[r.file]?.[String(r.line)] ?? [];
    const alreadyRan = ranTestsByMutant.get(r.id);
    return allCovering.some((tf) => !alreadyRan?.has(tf));
  });
}

async function runPhase2Escalation({
  rootDir,
  opts,
  targetFiles,
  results,
  coverage,
  deferredTests,
  directImporters,
  testTargetClosures,
  killerStatsByFile,
  ranTestsByMutant,
}) {
  let mergedCoverage = coverage;
  if (deferredTests.length > 0) {
    if (!opts.quiet) {
      process.stderr.write(`[js-mutation] Escalating to Phase 2: indexing ${deferredTests.length} deferred test(s)...\n`);
    }
    const extraCoverage = await buildIncrementalCoverageIndex({
      rootDir,
      targetFiles,
      testFiles: deferredTests,
      testTargetClosures,
      workers: opts.workers,
      useCache: opts.useCache,
      quiet: opts.quiet,
      label: 'phase-2 coverage',
    });
    mergedCoverage = mergeCoverageIndices(coverage, extraCoverage);
  }

  const unresolvedIndices = [];
  const unresolvedMutants = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r.status === 'survived' || r.status === 'no-coverage') {
      unresolvedIndices.push(i);
      unresolvedMutants.push(r);
    }
  }

  const phase2Results = await evaluateMutantBatch({
    rootDir,
    mutants: unresolvedMutants,
    coverage: mergedCoverage,
    directImporters,
    killerStatsByFile,
    workers: opts.workers,
    maxTestBudgetMs: Math.max(opts.maxTestBudgetMs, DEFAULT_PHASE2_BUDGET_MS),
    maxSingleTransitiveMs: Infinity,
    ranTestsByMutant,
    quiet: opts.quiet,
    phaseLabel: 'Phase 2',
  });

  const mergedResults = [...results];
  for (let j = 0; j < unresolvedIndices.length; j += 1) {
    const idx = unresolvedIndices[j];
    const updated = phase2Results[j];
    if (!updated) continue;
    // Preserve 'survived' if Phase 1 ran tests and Phase 2 had no additional covering tests.
    if (updated.status === 'no-coverage' && mergedResults[idx].status === 'survived') continue;
    mergedResults[idx] = {
      ...updated,
      durationMs: (mergedResults[idx].durationMs ?? 0) + (updated.durationMs ?? 0),
    };
  }
  return mergedResults;
}

function resolveTestTiers({ rootDir, opts, targetFiles }) {
  const allTestFiles = discoverTestFiles(rootDir, { includeHeavy: opts.includeHeavy });
  const relevantInfo = filterRelevantTestFiles(rootDir, allTestFiles, targetFiles);
  const lazyEnabled = opts.lazyIndex !== false && !opts.full && !opts.updateBaseline;
  const fastThresholdMs = opts.fastTestThresholdMs ?? DEFAULT_FAST_TEST_THRESHOLD_MS;
  const knownDurations = opts.useCache ? loadKnownTestDurations(rootDir) : {};
  const tiers = lazyEnabled
    ? partitionTestsByTier({
        ...relevantInfo,
        knownDurations,
        fastTestThresholdMs: fastThresholdMs,
      })
    : { fastTests: relevantInfo.relevantTests, deferredTests: [] };
  return { ...relevantInfo, ...tiers, lazyEnabled, fastThresholdMs };
}

function resolveGateVerdict({ opts, summary, baseline, thresholds }) {
  return opts.updateBaseline
    ? { passed: true, failures: [] }
    : evaluateMutationGate({ mode: opts.mode, summary, baseline, thresholds });
}

function persistBaselineIfRequested({ rootDir, opts, summary, targetFiles, thresholds }) {
  if (!opts.updateBaseline) return;
  const absBaseline = path.isAbsolute(opts.baselinePath) ? opts.baselinePath : path.join(rootDir, opts.baselinePath);
  const payload = buildBaselinePayload({ summary, targetFiles, thresholds });
  fs.writeFileSync(absBaseline, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function runJsMutationGate(opts, { rootDir = DEFAULT_ROOT } = {}) {
  const resolvedRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const startedAt = Date.now();
  const baseline = loadBaselineIfExists(resolvedRoot, opts);
  const thresholds = {
    minDiffKillRatePct: opts.minDiffKillRatePct ?? baseline?.thresholds?.minDiffKillRatePct ?? DEFAULT_MUTATION_THRESHOLDS.minDiffKillRatePct,
    baselineTolerancePct: baseline?.thresholds?.baselineTolerancePct ?? DEFAULT_MUTATION_THRESHOLDS.baselineTolerancePct,
  };

  const { targetFiles, allowedLinesByFile } = resolveTargetSelection(opts, resolvedRoot);
  if (targetFiles.length === 0) {
    return { mode: opts.mode, summary: summarizeMutationResults([], []), gate: { passed: true, failures: [] }, baseline, durationSec: 0 };
  }

  const mutants = collectTargetMutants({ rootDir: resolvedRoot, targetFiles, allowedLinesByFile, maxMutantsPerFile: opts.maxMutantsPerFile });
  if (mutants.length === 0) {
    return {
      mode: opts.mode,
      summary: summarizeMutationResults([], targetFiles),
      gate: { passed: true, failures: [] },
      baseline,
      durationSec: round2((Date.now() - startedAt) / 1000),
    };
  }

  const tierInfo = resolveTestTiers({ rootDir: resolvedRoot, opts, targetFiles });
  const phase1Coverage = await buildIncrementalCoverageIndex({
    rootDir: resolvedRoot,
    targetFiles,
    testFiles: tierInfo.fastTests,
    testTargetClosures: tierInfo.testTargetClosures,
    workers: opts.workers,
    useCache: opts.useCache,
    quiet: opts.quiet,
    label: tierInfo.deferredTests.length > 0 ? 'phase-1 fast coverage' : 'coverage',
  });

  const killerStatsByFile = new Map(targetFiles.map((f) => [f, new Map()]));
  const ranTestsByMutant = new Map();
  let results = await evaluateMutantBatch({
    rootDir: resolvedRoot,
    mutants,
    coverage: phase1Coverage,
    directImporters: tierInfo.directImporters,
    killerStatsByFile,
    workers: opts.workers,
    maxTestBudgetMs: opts.maxTestBudgetMs,
    maxSingleTransitiveMs: tierInfo.lazyEnabled ? tierInfo.fastThresholdMs : Infinity,
    ranTestsByMutant,
    quiet: opts.quiet,
    phaseLabel: tierInfo.deferredTests.length > 0 ? 'Phase 1' : 'Evaluating',
  });

  let summary = summarizeMutationResults(results, targetFiles);
  let gate = resolveGateVerdict({ opts, summary, baseline, thresholds });
  const escalated = shouldEscalateToPhase2({
    opts,
    phase1Gate: gate,
    results,
    coverage: phase1Coverage,
    deferredTests: tierInfo.deferredTests,
    ranTestsByMutant,
  });

  if (escalated) {
    results = await runPhase2Escalation({
      rootDir: resolvedRoot,
      opts,
      targetFiles,
      results,
      coverage: phase1Coverage,
      deferredTests: tierInfo.deferredTests,
      directImporters: tierInfo.directImporters,
      testTargetClosures: tierInfo.testTargetClosures,
      killerStatsByFile,
      ranTestsByMutant,
    });
    summary = summarizeMutationResults(results, targetFiles);
    gate = resolveGateVerdict({ opts, summary, baseline, thresholds });
  } else if (!opts.quiet && tierInfo.deferredTests.length > 0) {
    process.stderr.write(
      `[js-mutation] Phase 1 met gate (${summary.overall.killRatePct}%); skipped ${tierInfo.deferredTests.length} deferred slow test(s).\n`,
    );
  }

  const durationSec = round2((Date.now() - startedAt) / 1000);
  persistBaselineIfRequested({ rootDir: resolvedRoot, opts, summary, targetFiles, thresholds });
  return { mode: opts.mode, summary, gate, baseline, durationSec, escalated, deferredTestCount: tierInfo.deferredTests.length };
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
      escalated: outcome.escalated ?? false,
      deferredTestCount: outcome.deferredTestCount ?? 0,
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
