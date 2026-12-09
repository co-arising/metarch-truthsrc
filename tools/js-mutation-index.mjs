// Per-test incremental V8 coverage indexer & import-graph tiering for JS Mutation Gate (#16, OPT-T1).
//
// Responsibilities:
//   1. Static ESM import graph analysis (direct 1-hop importers, shortest hop distance,
//      and per-test target closures) so fast direct/near tests run before deep transitive suites.
//   2. Cross-commit persistent v2 per-test coverage cache (.truthsrc/js-mutation-coverage-cache.v2.json)
//      keyed by (testFile content hash + targetFile content hash) so editing a test or one module
//      never invalidates unrelated tests' coverage or historical runtimes.
//   3. Two-phase fast/deferred test partitioning and incremental coverage index merging.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const CACHE_V2_REL = '.truthsrc/js-mutation-coverage-cache.v2.json';
export const DEFAULT_FAST_TEST_THRESHOLD_MS = 5_000;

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

const IMPORT_SPEC_RE = /(?:from|import)\s*\(?['"]([^'"]+)['"]\)?/gu;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function hashFile(rootDir, relPath, memo) {
  if (memo.has(relPath)) return memo.get(relPath);
  const abs = path.join(rootDir, relPath);
  const digest = fs.existsSync(abs) ? sha256Text(fs.readFileSync(abs, 'utf8')) : null;
  memo.set(relPath, digest);
  return digest;
}

function cleanTestEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

const ACTIVE_CHILD_PIDS = new Set();
let cleanupHooksInstalled = false;

export function killProcessGroup(pid, signal = 'SIGKILL') {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fallback to direct pid kill if process group already exited.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

function killAllActiveChildren() {
  for (const pid of [...ACTIVE_CHILD_PIDS]) {
    killProcessGroup(pid, 'SIGKILL');
    ACTIVE_CHILD_PIDS.delete(pid);
  }
}

function ensureChildCleanupHooks() {
  if (cleanupHooksInstalled) return;
  cleanupHooksInstalled = true;
  process.on('exit', killAllActiveChildren);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(sig, () => {
      killAllActiveChildren();
      process.exit(code);
    });
  }
}

export function spawnManagedAsync(cmd, args, { cwd, env, timeoutMs }) {
  ensureChildCleanupHooks();
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env: cleanTestEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const pid = child.pid;
    if (pid) ACTIVE_CHILD_PIDS.add(pid);
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (pid) {
        killProcessGroup(pid, 'SIGKILL');
        ACTIVE_CHILD_PIDS.delete(pid);
      }
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (pid) killProcessGroup(pid, 'SIGKILL');
        }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      cleanup();
      resolvePromise({
        code: -1,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${err.message}`,
      });
    });

    child.on('close', (code) => {
      cleanup();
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

function computeImportDistances(rootDir, entryRel, importCache) {
  const dist = new Map([[entryRel, 0]]);
  const queue = [entryRel];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head];
    head += 1;
    const curDist = dist.get(cur);
    for (const dep of readStaticLocalImports(rootDir, cur, importCache)) {
      if (!dist.has(dep)) {
        dist.set(dep, curDist + 1);
        queue.push(dep);
      }
    }
  }
  return dist;
}

export function filterRelevantTestFiles(rootDir, testFiles, targetFiles) {
  const targetSet = new Set(targetFiles);
  const importCache = new Map();
  const relevant = [];
  const directImporters = {};
  const minHopByTest = {};
  const testTargetClosures = {};
  const usesCliBinary = new Set();
  for (const rel of targetFiles) directImporters[rel] = [];

  for (const tf of testFiles) {
    const directDeps = readStaticLocalImports(rootDir, tf, importCache);
    if (directDeps.includes('bin/truthsrc.js')) usesCliBinary.add(tf);
    const distances = computeImportDistances(rootDir, tf, importCache);
    const matchedTargets = [];
    let minHop = Infinity;

    for (const [dep, hop] of distances.entries()) {
      if (!targetSet.has(dep)) continue;
      matchedTargets.push(dep);
      if (hop === 1) directImporters[dep].push(tf);
      if (hop < minHop) minHop = hop;
    }

    if (matchedTargets.length > 0) {
      relevant.push(tf);
      minHopByTest[tf] = minHop;
      testTargetClosures[tf] = matchedTargets.sort();
    }
  }

  const finalRelevant = relevant.length > 0 ? relevant : testFiles;
  if (relevant.length === 0) {
    for (const tf of finalRelevant) {
      minHopByTest[tf] = 1;
      testTargetClosures[tf] = [...targetFiles];
    }
  }
  return {
    relevantTests: finalRelevant,
    directImporters,
    minHopByTest,
    testTargetClosures,
    usesCliBinary,
  };
}

function emptyV2Cache() {
  return { schemaVersion: 2, updatedAt: null, tests: {} };
}

function loadV2Cache(rootDir) {
  const cachePath = path.join(rootDir, CACHE_V2_REL);
  if (!fs.existsSync(cachePath)) return emptyV2Cache();
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (parsed?.schemaVersion !== 2 || typeof parsed.tests !== 'object' || parsed.tests === null) {
      return emptyV2Cache();
    }
    return parsed;
  } catch {
    return emptyV2Cache();
  }
}

function saveV2Cache(rootDir, cache) {
  const cachePath = path.join(rootDir, CACHE_V2_REL);
  const prunedTests = {};
  for (const [tf, entry] of Object.entries(cache.tests ?? {})) {
    if (!fs.existsSync(path.join(rootDir, tf))) continue;
    const targets = {};
    for (const [rel, rec] of Object.entries(entry.targets ?? {})) {
      if (fs.existsSync(path.join(rootDir, rel))) targets[rel] = rec;
    }
    prunedTests[tf] = {
      testHash: entry.testHash,
      durationMs: entry.durationMs,
      targets,
    };
  }
  const payload = {
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
    tests: prunedTests,
  };
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
  } catch {
    // Non-fatal cache write failure (e.g., read-only workspace)
  }
}

export function loadKnownTestDurations(rootDir) {
  const cache = loadV2Cache(rootDir);
  const durations = {};
  for (const [tf, entry] of Object.entries(cache.tests ?? {})) {
    if (Number.isFinite(entry?.durationMs)) {
      durations[tf] = entry.durationMs;
    }
  }
  return durations;
}

function isFastPhaseCandidate(tf, { directSet, knownDurations, minHopByTest, usesCliBinary, fastTestThresholdMs, hasNonCliDirect }) {
  const knownDur = knownDurations?.[tf];
  if (Number.isFinite(knownDur)) {
    if (knownDur <= fastTestThresholdMs) return true;
    // Direct importers up to 2x threshold stay in Phase 1 unless clearly a heavy suite.
    return directSet.has(tf) && knownDur <= fastTestThresholdMs * 2;
  }
  // Cold cache (unknown duration): prioritize hop <= 2 unit tests; defer CLI-binary E2E tests when unit tests exist.
  const hop = minHopByTest?.[tf] ?? Infinity;
  if (hop === 1) {
    return !usesCliBinary?.has(tf) || !hasNonCliDirect;
  }
  return hop === 2 && !usesCliBinary?.has(tf);
}

export function partitionTestsByTier({
  relevantTests,
  directImporters = {},
  minHopByTest = {},
  usesCliBinary = new Set(),
  knownDurations = {},
  fastTestThresholdMs = DEFAULT_FAST_TEST_THRESHOLD_MS,
}) {
  const directSet = new Set();
  for (const list of Object.values(directImporters)) {
    for (const tf of list) directSet.add(tf);
  }
  const hasNonCliDirect = [...directSet].some((tf) => !usesCliBinary?.has(tf));

  const fastTests = [];
  const deferredTests = [];
  for (const tf of relevantTests) {
    if (isFastPhaseCandidate(tf, { directSet, knownDurations, minHopByTest, usesCliBinary, fastTestThresholdMs, hasNonCliDirect })) {
      fastTests.push(tf);
    } else {
      deferredTests.push(tf);
    }
  }

  const sortByCost = (a, b) => {
    const da = knownDurations?.[a] ?? ((minHopByTest?.[a] ?? 9) * 1_000);
    const db = knownDurations?.[b] ?? ((minHopByTest?.[b] ?? 9) * 1_000);
    return da !== db ? da - db : a.localeCompare(b);
  };
  fastTests.sort(sortByCost);
  deferredTests.sort(sortByCost);

  if (fastTests.length === 0 && deferredTests.length > 0) {
    return { fastTests: deferredTests, deferredTests: [] };
  }
  return { fastTests, deferredTests };
}

async function measureOneTestCoverage({ rootDir, testFile, neededTargets }) {
  const targetFileSet = new Set(neededTargets);
  const includeFlags = neededTargets.length <= 12
    ? neededTargets.map((f) => `--test-coverage-include=${f}`)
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
  const res = await spawnManagedAsync(process.execPath, args, {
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

function readCachedMeasurement({ cacheEntry, testHash, neededTargets, targetHashes }) {
  if (!cacheEntry || cacheEntry.testHash !== testHash) return null;
  const hitsByFile = new Map();
  for (const rel of neededTargets) {
    const rec = cacheEntry.targets?.[rel];
    if (!rec || rec.fileHash !== targetHashes.get(rel)) return null;
    if (Array.isArray(rec.lines) && rec.lines.length > 0) {
      hitsByFile.set(rel, new Set(rec.lines));
    }
  }
  return {
    durationMs: cacheEntry.durationMs,
    passed: true,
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

export function mergeCoverageIndices(baseIndex, extraIndex) {
  const testDurations = {
    ...(baseIndex?.testDurations ?? {}),
    ...(extraIndex?.testDurations ?? {}),
  };
  const merged = {};
  for (const src of [baseIndex?.coverageByFile ?? {}, extraIndex?.coverageByFile ?? {}]) {
    for (const [relFile, lineMap] of Object.entries(src)) {
      if (!merged[relFile]) merged[relFile] = {};
      for (const [lineKey, testList] of Object.entries(lineMap)) {
        const set = new Set(merged[relFile][lineKey] ?? []);
        for (const tf of testList) set.add(tf);
        merged[relFile][lineKey] = [...set].sort((a, b) => (testDurations[a] ?? 0) - (testDurations[b] ?? 0));
      }
    }
  }
  return { testDurations, coverageByFile: merged };
}

function splitCachedAndUncachedTests({ rootDir, testFiles, targetFiles, testTargetClosures, cache, useCache }) {
  const hashMemo = new Map();
  const targetHashes = new Map();
  for (const rel of targetFiles) {
    targetHashes.set(rel, hashFile(rootDir, rel, hashMemo));
  }
  const cachedMeasurements = [];
  const pending = [];

  for (const testFile of testFiles) {
    const neededTargets = testTargetClosures?.[testFile]?.length ? testTargetClosures[testFile] : targetFiles;
    const testHash = hashFile(rootDir, testFile, hashMemo);
    const hit = useCache
      ? readCachedMeasurement({ cacheEntry: cache.tests[testFile], testHash, neededTargets, targetHashes })
      : null;
    if (hit) {
      cachedMeasurements.push({ testFile, ...hit });
    } else {
      pending.push({ testFile, testHash, neededTargets });
    }
  }
  return { cachedMeasurements, pending, targetHashes };
}

function updateCacheEntryFromMeasurement(cache, { item, measurement, targetHashes }) {
  const prevEntry = cache.tests[item.testFile];
  const targets = prevEntry && prevEntry.testHash === item.testHash
    ? { ...(prevEntry.targets ?? {}) }
    : {};
  for (const rel of item.neededTargets) {
    const lineSet = measurement.hitsByFile.get(rel);
    targets[rel] = {
      fileHash: targetHashes.get(rel),
      lines: lineSet ? [...lineSet].sort((a, b) => a - b) : [],
    };
  }
  cache.tests[item.testFile] = {
    testHash: item.testHash,
    durationMs: measurement.durationMs,
    targets,
  };
}

export async function buildIncrementalCoverageIndex({
  rootDir,
  targetFiles,
  testFiles,
  testTargetClosures = null,
  workers = 4,
  useCache = true,
  quiet = false,
  label = 'coverage',
}) {
  const cache = useCache ? loadV2Cache(rootDir) : emptyV2Cache();
  const { cachedMeasurements, pending, targetHashes } = splitCachedAndUncachedTests({
    rootDir,
    testFiles,
    targetFiles,
    testTargetClosures,
    cache,
    useCache,
  });

  if (pending.length === 0) {
    if (!quiet) {
      process.stderr.write(`[js-mutation] Reused v2 ${label} cache (${cachedMeasurements.length}/${testFiles.length} test files hit, 0 re-indexed).\n`);
    }
    return {
      ...assembleCoverageMap(cachedMeasurements),
      stats: { cacheHits: cachedMeasurements.length, cacheMisses: 0, indexedTests: testFiles.length },
    };
  }

  if (!quiet) {
    const hitNote = cachedMeasurements.length > 0 ? `, ${cachedMeasurements.length} cached` : '';
    process.stderr.write(`[js-mutation] Indexing ${label}: ${pending.length} test file(s) to measure${hitNote} (${workers} workers)...\n`);
  }

  const startedAt = Date.now();
  const indexWorkers = Math.max(1, Math.min(workers, 4));
  let measuredCount = 0;
  const freshMeasurements = await runPool(pending, indexWorkers, async (item) => {
    const m = await measureOneTestCoverage({ rootDir, testFile: item.testFile, neededTargets: item.neededTargets });
    measuredCount += 1;
    if (!quiet) {
      const slowTag = m.durationMs >= 5_000 ? ` (${round2(m.durationMs / 1000)}s: ${item.testFile})` : '';
      if (slowTag || measuredCount % 10 === 0 || measuredCount === pending.length) {
        process.stderr.write(`[js-mutation] Indexed ${measuredCount}/${pending.length}${slowTag}\n`);
      }
    }
    return { item, measurement: m };
  });

  const failedBaseline = freshMeasurements.filter((x) => !x.measurement.passed);
  if (failedBaseline.length > 0) {
    const names = failedBaseline.map((x) => x.item.testFile).join(', ');
    throw new Error(
      `Baseline test suite failed before mutation run: ${names} (ensure Z3, Scala 2.13, and COARISING_SCALA_CP are configured).`,
    );
  }

  for (const { item, measurement } of freshMeasurements) {
    updateCacheEntryFromMeasurement(cache, { item, measurement, targetHashes });
  }
  if (useCache) saveV2Cache(rootDir, cache);

  if (!quiet) {
    process.stderr.write(`[js-mutation] ${label} index ready in ${round2((Date.now() - startedAt) / 1000)}s (${cachedMeasurements.length} hits, ${freshMeasurements.length} measured).\n`);
  }

  return {
    ...assembleCoverageMap([...cachedMeasurements, ...freshMeasurements.map((x) => x.measurement)]),
    stats: {
      cacheHits: cachedMeasurements.length,
      cacheMisses: freshMeasurements.length,
      indexedTests: testFiles.length,
    },
  };
}
