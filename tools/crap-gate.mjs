#!/usr/bin/env node
// Zero-dependency CRAP & complexity ratchet gate for @madpolaris/truthsrc.
//
// Combines:
//   1. Official ESLint Cyclomatic Complexity (`complexity`) + AST function span
//      extraction across product code (`bin/truthsrc.js`, `lib/**/*.mjs`,
//      `generators/**/*.mjs`, `mcp/**/*.mjs`) and tooling (`tools/**/*.mjs`).
//   2. Node 22 built-in V8 test coverage (`--experimental-test-coverage` +
//      `--test-reporter=lcov`) across `test/ears-*.test.mjs` and `test/v2-*.test.mjs`.
//   3. Function-level CRAP score: CRAP(m) = CCN^2 * (1 - cov)^3 + CCN.
//
// Enforces Stage 0 baseline freeze & monotonic ratchet:
//   - No repo-level line or branch coverage regression below baseline.
//   - No new function with CCN > 20 (across fullScope + tools/**).
//   - No new function with CRAP > 30 (across fullScope).
//   - No legacy exempted function may increase its CCN or CRAP score.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import {
  DEFAULT_FAST_TEST_THRESHOLD_MS,
  filterRelevantTestFiles,
  loadKnownTestDurations,
  partitionTestsByTier,
} from './js-mutation-index.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IGNORE_DIRS = new Set(['node_modules', '.git', 'target', 'cache', '_deprecated']);
const EXCLUDED_PRODUCT_FILES = new Set(['lib/workshop/client.js']);
const DEFAULT_TEST_CONCURRENCY = Math.max(2, Math.min(os.cpus().length, 6));

// Heavy JVM/scalac/HTTP integration test suites excluded in --unit-only dev mode
// and scheduled first (LPT) in full parallel runs to eliminate tail latency.
const HEAVY_INTEGRATION_TESTS = new Set([
  'test/v2-v1-strict-bridge.test.mjs',
  'test/v2-testing-binding-and-coverage-gate.test.mjs',
  'test/v2-state-api.test.mjs',
  'test/v2-p0-readiness.test.mjs',
  'test/v2-ledger-authz-readside-narrative.test.mjs',
  'test/v2-p0-codegen-and-gates.test.mjs',
  'test/v2-pipeline.test.mjs',
  'test/v2-resource-authz-and-entitlement.test.mjs',
  'test/v2-onion-interfaces-view.test.mjs',
  'test/v2-last-mile.test.mjs',
  'test/v2-brownfield-baseline.test.mjs',
  'test/v2-wave9-regressions.test.mjs',
  'test/v2-lineage-and-types.test.mjs',
  'test/v2-p1-expressiveness.test.mjs',
  'test/v2-policy-projection.test.mjs',
]);

export const DEFAULT_THRESHOLDS = {
  maxNewCcn: 20,
  maxNewCrap: 30,
  coverageTolerancePct: 0.0,
};

export const STAGE1_RAMP_PLAN = {
  cadenceWeeks: 2,
  coverageStepPct: 5,
  description: 'Ratchet line & branch coverage upward by +5pt every 2 weeks while retiring legacy CCN>20 and CRAP>30 exemptions.',
};

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function computeCrapScore(ccn, coverageRatio) {
  const clamped = Math.max(0, Math.min(1, coverageRatio));
  const uncovered = 1 - clamped;
  return round2(ccn * ccn * uncovered * uncovered * uncovered + ccn);
}

function walkJsFiles(rootDir, subDir, out = []) {
  const full = path.join(rootDir, subDir);
  if (!fs.existsSync(full)) return out;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const rel = toPosix(path.join(subDir, entry.name));
    if (entry.isDirectory()) {
      walkJsFiles(rootDir, rel, out);
    } else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) {
      out.push(rel);
    }
  }
  return out;
}

export function discoverScopeFiles(rootDir) {
  const rawProduct = [
    ...walkJsFiles(rootDir, 'bin'),
    ...walkJsFiles(rootDir, 'lib'),
    ...walkJsFiles(rootDir, 'generators'),
    ...walkJsFiles(rootDir, 'mcp'),
  ];
  const fullFiles = rawProduct
    .filter((rel) => !EXCLUDED_PRODUCT_FILES.has(rel))
    .filter((rel) => rel === 'bin/truthsrc.js' || rel.endsWith('.mjs'))
    .sort();
  const complexityOnlyFiles = walkJsFiles(rootDir, 'tools')
    .filter((rel) => rel.endsWith('.mjs'))
    .sort();
  return { fullFiles, complexityOnlyFiles };
}

function getPropertyKeyName(key) {
  if (!key) return '<computed>';
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal') return String(key.value);
  return '<computed>';
}

function inferAssignmentName(left) {
  if (!left) return '<anon>';
  if (left.type === 'Identifier') return left.name;
  if (left.type === 'MemberExpression') return getPropertyKeyName(left.property);
  return '<anon>';
}

function inferLocalFunctionName(node, enclosingClass) {
  if (node.id && node.id.name) return node.id.name;
  const parent = node.parent;
  if (!parent) return '<anon>';
  if (parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') {
    const cls = enclosingClass || '<class>';
    return `${cls}.${getPropertyKeyName(parent.key)}`;
  }
  if (parent.type === 'Property' && parent.value === node) {
    return getPropertyKeyName(parent.key);
  }
  if (parent.type === 'VariableDeclarator' && parent.init === node && parent.id?.type === 'Identifier') {
    return parent.id.name;
  }
  if (parent.type === 'AssignmentExpression' && parent.right === node) {
    return inferAssignmentName(parent.left);
  }
  return '<anon>';
}

function getFunctionHeadLoc(node, sourceCode) {
  const parent = node.parent;
  const isMemberOrProp = parent && (
    parent.type === 'MethodDefinition' ||
    parent.type === 'PropertyDefinition' ||
    (parent.type === 'Property' && parent.value === node)
  );
  if (isMemberOrProp) {
    return { start: parent.loc.start, end: parent.key.loc.end };
  }
  if (node.type === 'ArrowFunctionExpression') {
    const arrow = sourceCode.getTokenBefore(node.body, (t) => t.value === '=>');
    return arrow.loc;
  }
  return node.loc;
}

function buildSpanPluginRule() {
  return {
    meta: { type: 'problem', schema: [] },
    create(context) {
      const sourceCode = context.sourceCode;
      const fnStack = [];
      const classStack = [];

      const enterClass = (node) => {
        classStack.push(node.id?.name || '<class>');
      };
      const exitClass = () => {
        classStack.pop();
      };
      const enterFn = (node) => {
        const cls = classStack[classStack.length - 1] || null;
        const localName = inferLocalFunctionName(node, cls);
        const qualified = fnStack.length > 0 ? `${fnStack.join(' > ')} > ${localName}` : localName;
        fnStack.push(localName);
        context.report({
          loc: getFunctionHeadLoc(node, sourceCode),
          message: JSON.stringify({
            name: qualified,
            startLine: node.loc.start.line,
            endLine: node.loc.end.line,
          }),
        });
      };
      const exitFn = () => {
        fnStack.pop();
      };

      return {
        ClassDeclaration: enterClass,
        'ClassDeclaration:exit': exitClass,
        ClassExpression: enterClass,
        'ClassExpression:exit': exitClass,
        FunctionDeclaration: enterFn,
        'FunctionDeclaration:exit': exitFn,
        FunctionExpression: enterFn,
        'FunctionExpression:exit': exitFn,
        ArrowFunctionExpression: enterFn,
        'ArrowFunctionExpression:exit': exitFn,
      };
    },
  };
}

function parseComplexityFromMessage(message) {
  const match = /has a complexity of (\d+)\./u.exec(message);
  if (!match) {
    throw new Error(`Unable to parse ESLint complexity message: ${message}`);
  }
  return Number(match[1]);
}

function mergeFileComplexityAndSpans(relFile, messages, scopeKind) {
  const spanMap = new Map();
  const complexityMsgs = [];
  for (const msg of messages) {
    if (msg.ruleId === 'crap/spans') {
      spanMap.set(`${msg.line}:${msg.column}`, JSON.parse(msg.message));
    } else if (msg.ruleId === 'complexity') {
      complexityMsgs.push(msg);
    }
  }

  const nameCounts = new Map();
  const functions = [];
  for (const msg of complexityMsgs) {
    const locKey = `${msg.line}:${msg.column}`;
    const span = spanMap.get(locKey);
    if (!span) {
      throw new Error(`Unmatched ESLint complexity location at ${relFile}:${locKey} (${msg.message})`);
    }
    const seen = (nameCounts.get(span.name) || 0) + 1;
    nameCounts.set(span.name, seen);
    const uniqueName = seen === 1 ? span.name : `${span.name}#${seen}`;
    functions.push({
      key: `${relFile}::${uniqueName}`,
      file: relFile,
      name: uniqueName,
      scope: scopeKind,
      startLine: span.startLine,
      endLine: span.endLine,
      ccn: parseComplexityFromMessage(msg.message),
    });
  }
  return functions;
}

export async function extractFunctionComplexity(rootDir, fullFiles, complexityOnlyFiles) {
  const allTargets = [...fullFiles, ...complexityOnlyFiles];
  const fullSet = new Set(fullFiles);
  if (allTargets.length === 0) return [];

  const eslint = new ESLint({
    cwd: rootDir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ['**/*.mjs', '**/*.js'],
        languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
        plugins: { crap: { rules: { spans: buildSpanPluginRule() } } },
        rules: {
          complexity: ['warn', 0],
          'crap/spans': 'warn',
        },
      },
    ],
  });

  const absPaths = allTargets.map((rel) => path.join(rootDir, rel));
  const results = await eslint.lintFiles(absPaths);
  const functions = [];
  for (const res of results) {
    const rel = toPosix(path.relative(rootDir, res.filePath));
    const scopeKind = fullSet.has(rel) ? 'full' : 'complexity-only';
    functions.push(...mergeFileComplexityAndSpans(rel, res.messages, scopeKind));
  }
  return functions;
}

function normalizeLcovFilePath(sfPath, rootDir) {
  const trimmed = sfPath.trim();
  const abs = path.isAbsolute(trimmed) ? trimmed : path.resolve(rootDir, trimmed);
  return toPosix(path.relative(rootDir, abs));
}

function getOrCreateFileCov(map, relFile) {
  let rec = map.get(relFile);
  if (!rec) {
    rec = {
      file: relFile,
      lines: new Map(),
      branches: new Map(),
      fnLines: new Map(),
      fnHits: new Map(),
    };
    map.set(relFile, rec);
  }
  return rec;
}

function applyLcovLine(rec, line) {
  if (line.startsWith('DA:')) {
    const [lnStr, hitsStr] = line.slice(3).split(',');
    const ln = Number(lnStr);
    const hits = Number(hitsStr) || 0;
    rec.lines.set(ln, (rec.lines.get(ln) || 0) + hits);
    return;
  }
  if (line.startsWith('BRDA:')) {
    const parts = line.slice(5).split(',');
    const key = `${parts[0]}:${parts[1]}:${parts[2]}`;
    const hits = parts[3] === '-' ? 0 : Number(parts[3]) || 0;
    rec.branches.set(key, (rec.branches.get(key) || 0) + hits);
    return;
  }
  if (line.startsWith('FN:')) {
    const commaIdx = line.indexOf(',');
    const ln = Number(line.slice(3, commaIdx));
    const fnName = line.slice(commaIdx + 1);
    rec.fnLines.set(fnName, ln);
    return;
  }
  if (line.startsWith('FNDA:')) {
    const commaIdx = line.indexOf(',');
    const hits = Number(line.slice(5, commaIdx)) || 0;
    const fnName = line.slice(commaIdx + 1);
    rec.fnHits.set(fnName, (rec.fnHits.get(fnName) || 0) + hits);
  }
}

export function parseLcov(lcovText, rootDir) {
  const files = new Map();
  let current = null;
  for (const rawLine of lcovText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line === 'end_of_record') {
      if (line === 'end_of_record') current = null;
      continue;
    }
    if (line.startsWith('SF:')) {
      const rel = normalizeLcovFilePath(line.slice(3), rootDir);
      current = getOrCreateFileCov(files, rel);
      continue;
    }
    if (current) applyLcovLine(current, line);
  }
  return files;
}

function countUnloadedSourceLines(absPath) {
  const src = fs.readFileSync(absPath, 'utf8');
  let count = 0;
  for (const raw of src.split(/\r?\n/u)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    count += 1;
  }
  return count;
}

function listCoverageTests(rootDir) {
  const testDir = path.join(rootDir, 'test');
  if (!fs.existsSync(testDir)) {
    throw new Error(`Test directory not found: ${testDir}`);
  }
  const entries = fs.readdirSync(testDir).sort();
  return entries
    .filter((name) => /^(?:ears|v2)-.*\.test\.mjs$/u.test(name))
    .map((name) => path.join('test', name));
}

function parseTapSummary(tapOutput) {
  const readMetric = (name) => {
    const m = new RegExp(`^# ${name}\\s+(\\d+)\\s*$`, 'mu').exec(tapOutput);
    return m ? Number(m[1]) : null;
  };
  return {
    tests: readMetric('tests'),
    pass: readMetric('pass'),
    fail: readMetric('fail'),
    skipped: readMetric('skipped'),
  };
}

function summarizeTapFailures(stdout, stderr) {
  const beforeCov = (stdout || '').split('# start of coverage report')[0];
  const lines = beforeCov.split(/\r?\n/u);
  const failedLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*not ok\b/u.test(lines[i])) {
      failedLines.push(...lines.slice(i, Math.min(lines.length, i + 15)));
    }
  }
  const summaryTail = lines.slice(-15).join('\n');
  const errTail = (stderr || '').trim().slice(-2000);
  const body = failedLines.length > 0 ? failedLines.join('\n') : summaryTail;
  return `${body}\n${errTail}`.trim().slice(-4000);
}

function computeLineCodeSpans(src) {
  const spans = [];
  let offset = 0;
  const rawLines = src.split('\n');
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const lineNo = i + 1;
    const trimmed = raw.trim();
    const isCommentOrBlank = !trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
    if (!isCommentOrBlank) {
      const leadWs = raw.length - raw.trimStart().length;
      spans.push({ lineNo, probeOffset: offset + leadWs });
    }
    offset += raw.length + 1;
  }
  return spans;
}

function collectBoundaryOffsets(srcLen, processScripts) {
  const pointSet = new Set([0, srcLen]);
  for (const functions of processScripts) {
    for (const fn of functions) {
      for (const r of fn.ranges || []) {
        const s = Math.max(0, Math.min(srcLen, r.startOffset));
        const e = Math.max(0, Math.min(srcLen, r.endOffset));
        pointSet.add(s);
        pointSet.add(e);
      }
    }
  }
  return [...pointSet].sort((a, b) => a - b);
}

function findSegmentIndex(points, offset) {
  let lo = 0;
  let hi = points.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid] <= offset && offset < points[mid + 1]) return mid;
    if (points[mid] > offset) hi = mid - 1;
    else lo = mid + 1;
  }
  return -1;
}

function collectProcessRanges(functions, srcLen) {
  const ranges = [];
  for (const fn of functions) {
    for (const r of fn.ranges || []) {
      const s = Math.max(0, Math.min(srcLen, r.startOffset));
      const e = Math.max(0, Math.min(srcLen, r.endOffset));
      if (e > s) ranges.push({ startOffset: s, endOffset: e, count: r.count });
    }
  }
  // Outermost ranges first so nested inner ranges overwrite outer counts within one process.
  ranges.sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset) || a.startOffset - b.startOffset);
  return ranges;
}

function accumulateProcessCoverage(functions, srcLen, grid) {
  const procHits = new Int32Array(grid.points.length - 1).fill(-1);
  for (const r of collectProcessRanges(functions, srcLen)) {
    const startIdx = grid.idxByPoint.get(r.startOffset);
    const endIdx = grid.idxByPoint.get(r.endOffset);
    for (let i = startIdx; i < endIdx; i += 1) {
      procHits[i] = r.count;
    }
  }
  for (let i = 0; i < procHits.length; i += 1) {
    if (procHits[i] >= 0) {
      grid.segSeen[i] = 1;
      if (procHits[i] > 0) grid.segHits[i] += procHits[i];
    }
  }
}

function collectBranchOffsets(processScripts, srcLen) {
  const branchSet = new Set();
  for (const functions of processScripts) {
    for (const fn of functions) {
      if (!fn.isBlockCoverage) continue;
      const ranges = fn.ranges || [];
      for (let i = 1; i < ranges.length; i += 1) {
        const s = Math.max(0, Math.min(srcLen, ranges[i].startOffset));
        const e = Math.max(0, Math.min(srcLen, ranges[i].endOffset));
        if (e > s) branchSet.add(`${s}:${e}`);
      }
    }
  }
  return [...branchSet].sort();
}

export function mergeV8FileCoverage(relFile, src, processScripts) {
  const points = collectBoundaryOffsets(src.length, processScripts);
  const idxByPoint = new Map(points.map((pt, i) => [pt, i]));
  const segSeen = new Uint8Array(Math.max(0, points.length - 1));
  const segHits = new Float64Array(Math.max(0, points.length - 1));
  const grid = { points, idxByPoint, segSeen, segHits };

  for (const functions of processScripts) {
    accumulateProcessCoverage(functions, src.length, grid);
  }

  const lines = new Map();
  for (const span of computeLineCodeSpans(src)) {
    const idx = findSegmentIndex(points, span.probeOffset);
    if (idx >= 0 && segSeen[idx]) {
      lines.set(span.lineNo, segHits[idx]);
    }
  }

  const branches = new Map();
  for (const key of collectBranchOffsets(processScripts, src.length)) {
    const startOffset = Number(key.split(':')[0]);
    const idx = idxByPoint.get(startOffset);
    const hits = idx !== undefined && idx < segHits.length ? segHits[idx] : 0;
    branches.set(key, hits);
  }

  return { file: relFile, lines, branches, fnLines: new Map(), fnHits: new Map() };
}

function serializeCoverageMapToLcov(lcovMap) {
  const out = [];
  for (const rel of [...lcovMap.keys()].sort()) {
    const rec = lcovMap.get(rel);
    out.push('TN:', `SF:${rel}`);
    let brIdx = 0;
    for (const [, hits] of rec.branches.entries()) {
      out.push(`BRDA:1,0,${brIdx},${hits}`);
      brIdx += 1;
    }
    for (const [ln, hits] of [...rec.lines.entries()].sort((a, b) => a[0] - b[0])) {
      out.push(`DA:${ln},${hits}`);
    }
    out.push('end_of_record');
  }
  return `${out.join('\n')}\n`;
}

function readV8CoverageDirectory(covDir, rootDir, fullFiles) {
  const fullSet = new Set(fullFiles);
  const scriptsByFile = new Map();
  const entries = fs.readdirSync(covDir).filter((f) => f.endsWith('.json')).sort();

  for (const entry of entries) {
    const raw = JSON.parse(fs.readFileSync(path.join(covDir, entry), 'utf8'));
    for (const script of raw.result || []) {
      if (!script.url || !script.url.startsWith('file://')) continue;
      let absPath;
      try {
        absPath = fileURLToPath(script.url);
      } catch {
        continue;
      }
      const rel = toPosix(path.relative(rootDir, absPath));
      if (!fullSet.has(rel)) continue;
      if (!scriptsByFile.has(rel)) scriptsByFile.set(rel, []);
      scriptsByFile.get(rel).push(script.functions || []);
    }
  }

  const merged = new Map();
  for (const [rel, processScripts] of scriptsByFile.entries()) {
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    merged.set(rel, mergeV8FileCoverage(rel, src, processScripts));
  }
  return merged;
}

export function orderTestsLpt(testFiles, knownDurations = {}) {
  const rankCost = (tf) => {
    const known = knownDurations?.[tf];
    if (Number.isFinite(known)) return known;
    return HEAVY_INTEGRATION_TESTS.has(tf) ? 60_000 : 1_000;
  };
  return [...testFiles].sort((a, b) => {
    const diff = rankCost(b) - rankCost(a);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

export function selectUnitOnlyTests(testFiles, knownDurations = {}, fastThresholdMs = DEFAULT_FAST_TEST_THRESHOLD_MS) {
  const unit = testFiles.filter((tf) => {
    if (HEAVY_INTEGRATION_TESTS.has(tf)) return false;
    const known = knownDurations?.[tf];
    return !Number.isFinite(known) || known <= fastThresholdMs;
  });
  return unit.length > 0 ? unit : testFiles;
}

function listChangedScopeFiles(rootDir, diffBase, { fullFiles, complexityOnlyFiles }) {
  const allowedFull = new Set(fullFiles);
  const allowedTools = new Set(complexityOnlyFiles);
  const changedSet = new Set();

  const diffProc = spawnSync('git', ['diff', '--name-only', diffBase], { cwd: rootDir, encoding: 'utf8' });
  if (diffProc.status === 0) {
    for (const line of String(diffProc.stdout || '').split(/\r?\n/u)) {
      const rel = toPosix(line.trim());
      if (rel) changedSet.add(rel);
    }
  }
  const untrackedProc = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: rootDir, encoding: 'utf8' });
  if (untrackedProc.status === 0) {
    for (const line of String(untrackedProc.stdout || '').split(/\r?\n/u)) {
      const rel = toPosix(line.trim());
      if (rel) changedSet.add(rel);
    }
  }

  return {
    fullFiles: [...changedSet].filter((f) => allowedFull.has(f)).sort(),
    complexityOnlyFiles: [...changedSet].filter((f) => allowedTools.has(f)).sort(),
  };
}

function selectScopedCoverageTests(rootDir, allTests, scopedFullFiles, opts) {
  const knownDurations = loadKnownTestDurations(rootDir);
  if (opts.unitOnly) {
    return orderTestsLpt(selectUnitOnlyTests(allTests, knownDurations), knownDurations);
  }
  if (opts.changedOnly || opts.files) {
    if (scopedFullFiles.length === 0) return [];
    const relInfo = filterRelevantTestFiles(rootDir, allTests, scopedFullFiles);
    const chosen = opts.includeSlow
      ? relInfo.relevantTests
      : partitionTestsByTier({ ...relInfo, knownDurations }).fastTests;
    return orderTestsLpt(chosen, knownDurations);
  }
  return orderTestsLpt(allTests, knownDurations);
}

export function runCoverageTests(rootDir, fullFiles, outLcovPath, options = {}) {
  const allTests = listCoverageTests(rootDir);
  if (allTests.length === 0) {
    throw new Error(`No test/ears-*.test.mjs or test/v2-*.test.mjs files found in ${rootDir}`);
  }
  const testFiles = options.testFiles ?? orderTestsLpt(allTests, loadKnownTestDurations(rootDir));
  if (testFiles.length === 0) {
    return {
      lcovMap: new Map(),
      testFileCount: 0,
      testSummary: { tests: 0, pass: 0, fail: 0, skipped: 0 },
    };
  }
  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_TEST_CONCURRENCY, testFiles.length));
  const covDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-v8cov-'));

  const args = [
    '--test',
    `--test-concurrency=${concurrency}`,
    '--test-reporter=tap',
    ...testFiles,
  ];

  const proc = spawnSync(process.execPath, args, {
    cwd: rootDir,
    env: { ...process.env, NODE_V8_COVERAGE: covDir },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });

  if (proc.status !== 0) {
    fs.rmSync(covDir, { recursive: true, force: true });
    const details = summarizeTapFailures(proc.stdout, proc.stderr);
    throw new Error(`Coverage test suite failed (exit ${proc.status}):\n${details}`);
  }

  const lcovMap = readV8CoverageDirectory(covDir, rootDir, fullFiles);
  fs.rmSync(covDir, { recursive: true, force: true });

  if (outLcovPath) {
    const outPath = path.resolve(rootDir, outLcovPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serializeCoverageMapToLcov(lcovMap), 'utf8');
  }

  return {
    lcovMap,
    testFileCount: testFiles.length,
    concurrency,
    testSummary: parseTapSummary(proc.stdout || ''),
  };
}

function isInsideNestedChild(lineNo, fn, siblings) {
  for (const other of siblings) {
    if (other === fn) continue;
    const isProperChild =
      other.startLine >= fn.startLine &&
      other.endLine <= fn.endLine &&
      (other.startLine > fn.startLine || other.endLine < fn.endLine);
    if (isProperChild && lineNo >= other.startLine && lineNo <= other.endLine) {
      return true;
    }
  }
  return false;
}

function computeFunctionCoverage(fn, fileCov, fileFunctions) {
  if (!fileCov) return { coverage: 0, linesTotal: 0, linesHit: 0, unloaded: true };

  let ownTotal = 0;
  let ownHit = 0;
  let allTotal = 0;
  let allHit = 0;

  for (const [lineNo, hits] of fileCov.lines.entries()) {
    if (lineNo < fn.startLine || lineNo > fn.endLine) continue;
    allTotal += 1;
    if (hits > 0) allHit += 1;
    if (!isInsideNestedChild(lineNo, fn, fileFunctions)) {
      ownTotal += 1;
      if (hits > 0) ownHit += 1;
    }
  }

  if (ownTotal > 0) {
    return { coverage: ownHit / ownTotal, linesTotal: ownTotal, linesHit: ownHit, unloaded: false };
  }
  if (allTotal > 0) {
    return { coverage: allHit / allTotal, linesTotal: allTotal, linesHit: allHit, unloaded: false };
  }
  for (const [fnName, startLn] of fileCov.fnLines.entries()) {
    if (startLn >= fn.startLine && startLn <= fn.endLine) {
      const hit = (fileCov.fnHits.get(fnName) || 0) > 0 ? 1 : 0;
      return { coverage: hit, linesTotal: 0, linesHit: 0, unloaded: false };
    }
  }
  return { coverage: 0, linesTotal: 0, linesHit: 0, unloaded: false };
}

function tallyHits(map) {
  let found = 0;
  let hit = 0;
  for (const count of map.values()) {
    found += 1;
    if (count > 0) hit += 1;
  }
  return { found, hit };
}

function aggregateRepoCoverage(rootDir, fullFiles, lcovMap) {
  let linesFound = 0;
  let linesHit = 0;
  let branchesFound = 0;
  let branchesHit = 0;
  const unloadedFiles = [];

  for (const rel of fullFiles) {
    const cov = lcovMap.get(rel);
    if (!cov) {
      unloadedFiles.push(rel);
      linesFound += countUnloadedSourceLines(path.join(rootDir, rel));
      continue;
    }
    const lineStats = tallyHits(cov.lines);
    const branchStats = tallyHits(cov.branches);
    linesFound += lineStats.found;
    linesHit += lineStats.hit;
    branchesFound += branchStats.found;
    branchesHit += branchStats.hit;
  }

  return {
    loadedProductFiles: fullFiles.length - unloadedFiles.length,
    unloadedProductFiles: unloadedFiles,
    linesFound,
    linesHit,
    lineCoveragePct: linesFound > 0 ? round2((linesHit * 100) / linesFound) : 100,
    branchesFound,
    branchesHit,
    branchCoveragePct: branchesFound > 0 ? round2((branchesHit * 100) / branchesFound) : 100,
  };
}

function enrichFunctionsWithCrap(functions, lcovMap) {
  const byFile = new Map();
  for (const fn of functions) {
    if (!byFile.has(fn.file)) byFile.set(fn.file, []);
    byFile.get(fn.file).push(fn);
  }
  return functions.map((fn) => {
    if (!lcovMap || fn.scope !== 'full') {
      return { ...fn, coveragePct: null, crap: null };
    }
    const covInfo = computeFunctionCoverage(fn, lcovMap.get(fn.file), byFile.get(fn.file) || []);
    return {
      ...fn,
      coveragePct: round2(covInfo.coverage * 100),
      crap: computeCrapScore(fn.ccn, covInfo.coverage),
    };
  });
}

export function computeMetrics(rootDir, fullFiles, complexityOnlyFiles, functions, lcovMap) {
  const enriched = enrichFunctionsWithCrap(functions, lcovMap);
  const covSummary = lcovMap
    ? aggregateRepoCoverage(rootDir, fullFiles, lcovMap)
    : {
      loadedProductFiles: null,
      unloadedProductFiles: null,
      linesFound: null,
      linesHit: null,
      lineCoveragePct: null,
      branchesFound: null,
      branchesHit: null,
      branchCoveragePct: null,
    };

  return {
    summary: {
      productFiles: fullFiles.length,
      toolingFiles: complexityOnlyFiles.length,
      totalFunctions: enriched.length,
      ...covSummary,
      functionsOverMaxCcn: enriched.filter((f) => f.ccn > DEFAULT_THRESHOLDS.maxNewCcn).length,
      functionsOverMaxCrap: lcovMap
        ? enriched.filter((f) => f.crap !== null && f.crap > DEFAULT_THRESHOLDS.maxNewCrap).length
        : null,
    },
    functions: enriched,
  };
}

export function buildBaselineObject(metrics, thresholds = DEFAULT_THRESHOLDS) {
  const complexityExemptions = {};
  const crapExemptions = {};

  const sorted = [...metrics.functions].sort((a, b) => a.key.localeCompare(b.key));
  for (const fn of sorted) {
    if (fn.ccn > thresholds.maxNewCcn) {
      complexityExemptions[fn.key] = { ccn: fn.ccn, file: fn.file, scope: fn.scope };
    }
    if (fn.crap !== null && fn.crap > thresholds.maxNewCrap) {
      crapExemptions[fn.key] = {
        crap: fn.crap,
        ccn: fn.ccn,
        coveragePct: fn.coveragePct,
        file: fn.file,
      };
    }
  }

  return {
    schemaVersion: 1,
    stage: 'stage-0-baseline-freeze',
    capturedAt: new Date().toISOString().slice(0, 10),
    thresholds: { ...thresholds },
    stage1Plan: { ...STAGE1_RAMP_PLAN },
    summary: metrics.summary,
    exemptions: {
      complexity: complexityExemptions,
      crap: crapExemptions,
    },
  };
}

function checkCoverageRegressions(metrics, baseline, tolerancePct, violations) {
  const cur = metrics.summary;
  const base = baseline.summary;
  if (cur.lineCoveragePct === null || base.lineCoveragePct === null) return;

  if (cur.lineCoveragePct + tolerancePct < base.lineCoveragePct) {
    violations.push({
      code: 'CRAP_COVERAGE_LINE_REGRESSION',
      message: `Line coverage dropped from ${base.lineCoveragePct}% to ${cur.lineCoveragePct}% (tolerance ${tolerancePct}pt)`,
    });
  }
  if (cur.branchCoveragePct + tolerancePct < base.branchCoveragePct) {
    violations.push({
      code: 'CRAP_COVERAGE_BRANCH_REGRESSION',
      message: `Branch coverage dropped from ${base.branchCoveragePct}% to ${cur.branchCoveragePct}% (tolerance ${tolerancePct}pt)`,
    });
  }
}

function checkComplexityViolations(functions, baseline, maxNewCcn, violations, improvements) {
  const exempt = baseline.exemptions?.complexity || {};
  const seenKeys = new Set();

  for (const fn of functions) {
    seenKeys.add(fn.key);
    const entry = exempt[fn.key];
    if (fn.ccn > maxNewCcn) {
      if (!entry) {
        violations.push({
          code: 'CRAP_NEW_COMPLEX_FUNCTION',
          file: fn.file,
          function: fn.name,
          ccn: fn.ccn,
          limit: maxNewCcn,
          message: `New function "${fn.key}" has CCN=${fn.ccn} (max allowed ${maxNewCcn})`,
        });
      } else if (fn.ccn > entry.ccn) {
        violations.push({
          code: 'CRAP_COMPLEXITY_REGRESSION',
          file: fn.file,
          function: fn.name,
          ccn: fn.ccn,
          baselineCcn: entry.ccn,
          message: `Exempted function "${fn.key}" CCN regressed from ${entry.ccn} to ${fn.ccn}`,
        });
      } else if (fn.ccn < entry.ccn) {
        improvements.push(`CCN improved: ${fn.key} (${entry.ccn} -> ${fn.ccn})`);
      }
    } else if (entry) {
      improvements.push(`CCN exemption retired: ${fn.key} (${entry.ccn} -> ${fn.ccn})`);
    }
  }

  for (const key of Object.keys(exempt)) {
    if (!seenKeys.has(key)) {
      improvements.push(`CCN exemption removed/renamed: ${key}`);
    }
  }
}

function checkCrapViolations(functions, baseline, maxNewCrap, violations, improvements) {
  const exempt = baseline.exemptions?.crap || {};
  const seenKeys = new Set();

  for (const fn of functions) {
    if (fn.crap === null) continue;
    seenKeys.add(fn.key);
    const entry = exempt[fn.key];
    if (fn.crap > maxNewCrap) {
      if (!entry) {
        violations.push({
          code: 'CRAP_NEW_HIGH_CRAP_FUNCTION',
          file: fn.file,
          function: fn.name,
          ccn: fn.ccn,
          coveragePct: fn.coveragePct,
          crap: fn.crap,
          limit: maxNewCrap,
          message: `New function "${fn.key}" has CRAP=${fn.crap} (CCN=${fn.ccn}, cov=${fn.coveragePct}%, max allowed ${maxNewCrap})`,
        });
      } else if (fn.crap > entry.crap + 0.01) {
        violations.push({
          code: 'CRAP_SCORE_REGRESSION',
          file: fn.file,
          function: fn.name,
          crap: fn.crap,
          baselineCrap: entry.crap,
          message: `Exempted function "${fn.key}" CRAP regressed from ${entry.crap} to ${fn.crap} (CCN=${fn.ccn}, cov=${fn.coveragePct}%)`,
        });
      } else if (fn.crap + 0.5 < entry.crap) {
        improvements.push(`CRAP improved: ${fn.key} (${entry.crap} -> ${fn.crap})`);
      }
    } else if (entry) {
      improvements.push(`CRAP exemption retired: ${fn.key} (${entry.crap} -> ${fn.crap})`);
    }
  }

  for (const key of Object.keys(exempt)) {
    if (!seenKeys.has(key)) {
      improvements.push(`CRAP exemption removed/renamed: ${key}`);
    }
  }
}

export function evaluateCrapGate(metrics, baseline, options = {}) {
  const maxNewCcn = options.maxNewCcn ?? baseline.thresholds?.maxNewCcn ?? DEFAULT_THRESHOLDS.maxNewCcn;
  const maxNewCrap = options.maxNewCrap ?? baseline.thresholds?.maxNewCrap ?? DEFAULT_THRESHOLDS.maxNewCrap;
  const tolerancePct = options.coverageTolerancePct ?? baseline.thresholds?.coverageTolerancePct ?? DEFAULT_THRESHOLDS.coverageTolerancePct;
  const mode = options.mode ?? (options.complexityOnly ? 'complexity-only' : 'full');
  const isPartialCoverage = mode === 'unit-only' || mode === 'changed-only' || mode === 'files';

  const violations = [];
  const improvements = [];

  if (!options.complexityOnly) {
    if (!isPartialCoverage) {
      checkCoverageRegressions(metrics, baseline, tolerancePct, violations);
    }
    if (mode !== 'unit-only') {
      checkCrapViolations(metrics.functions, baseline, maxNewCrap, violations, improvements);
    }
  }
  checkComplexityViolations(metrics.functions, baseline, maxNewCcn, violations, improvements);

  return {
    ok: violations.length === 0,
    mode,
    thresholds: { maxNewCcn, maxNewCrap, coverageTolerancePct: tolerancePct },
    summary: metrics.summary,
    baselineSummary: baseline.summary,
    violations,
    improvements,
  };
}

function parseFlagOption(argv, idx, opts) {
  const arg = argv[idx];
  const handlers = {
    '--root': () => { opts.root = path.resolve(argv[idx + 1]); return 1; },
    '--baseline': () => { opts.baseline = argv[idx + 1]; return 1; },
    '--lcov': () => { opts.lcov = argv[idx + 1]; return 1; },
    '--out-lcov': () => { opts.outLcov = argv[idx + 1]; return 1; },
    '--format': () => { opts.format = argv[idx + 1]; return 1; },
    '--coverage-tolerance': () => { opts.coverageTolerancePct = Number(argv[idx + 1]); return 1; },
    '--concurrency': () => { opts.concurrency = Math.max(1, Number(argv[idx + 1])); return 1; },
    '--diff': () => { opts.changedOnly = true; opts.diffBase = argv[idx + 1]; return 1; },
    '--files': () => {
      opts.files = String(argv[idx + 1] ?? '').split(',').map((s) => toPosix(s.trim())).filter(Boolean);
      return 1;
    },
    '--complexity-only': () => { opts.complexityOnly = true; return 0; },
    '--unit-only': () => { opts.unitOnly = true; return 0; },
    '--changed-only': () => { opts.changedOnly = true; return 0; },
    '--include-slow': () => { opts.includeSlow = true; return 0; },
    '--update-baseline': () => { opts.updateBaseline = true; return 0; },
  };
  const fn = handlers[arg];
  if (!fn) throw new Error(`Unknown argument: ${arg}`);
  return fn();
}

export function parseCliArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    baseline: null,
    lcov: null,
    outLcov: null,
    complexityOnly: false,
    unitOnly: false,
    changedOnly: false,
    diffBase: 'HEAD',
    files: null,
    includeSlow: false,
    concurrency: DEFAULT_TEST_CONCURRENCY,
    updateBaseline: false,
    format: 'human',
    coverageTolerancePct: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    i += parseFlagOption(argv, i, opts);
  }
  opts.baseline = opts.baseline
    ? path.resolve(opts.root, opts.baseline)
    : path.join(opts.root, 'tools', 'crap-baseline.json');
  return opts;
}

function resolveGateMode(opts) {
  if (opts.complexityOnly) return 'complexity-only';
  if (opts.changedOnly) return 'changed-only';
  if (opts.files) return 'files';
  if (opts.unitOnly) return 'unit-only';
  return 'full';
}

function resolveTargetScope(opts) {
  const discovered = discoverScopeFiles(opts.root);
  if (opts.changedOnly) {
    return listChangedScopeFiles(opts.root, opts.diffBase, discovered);
  }
  if (opts.files) {
    const fullSet = new Set(discovered.fullFiles);
    const toolSet = new Set(discovered.complexityOnlyFiles);
    return {
      fullFiles: opts.files.filter((f) => fullSet.has(f)).sort(),
      complexityOnlyFiles: opts.files.filter((f) => toolSet.has(f)).sort(),
    };
  }
  return discovered;
}

function formatHumanReport(result) {
  const s = result.summary;
  const b = result.baselineSummary;
  const lines = [];
  lines.push(`CRAP Gate [${result.mode}]: ${result.ok ? 'PASS' : 'FAIL'}`);
  if (result.testRun) {
    const tr = result.testRun;
    lines.push(`  Tests: ${tr.pass}/${tr.tests} pass (${tr.testFileCount} files, fail=${tr.fail ?? 0})`);
  }
  lines.push(`  Scope: ${s.productFiles} product files + ${s.toolingFiles} tooling files (${s.totalFunctions} functions)`);
  if (s.lineCoveragePct !== null) {
    lines.push(`  Line coverage:   ${s.lineCoveragePct}% (${s.linesHit}/${s.linesFound}) [baseline: ${b.lineCoveragePct}%]`);
    lines.push(`  Branch coverage: ${s.branchCoveragePct}% (${s.branchesHit}/${s.branchesFound}) [baseline: ${b.branchCoveragePct}%]`);
    lines.push(`  Unloaded product files: ${s.unloadedProductFiles.length}`);
    lines.push(`  Functions > CRAP ${result.thresholds.maxNewCrap}: ${s.functionsOverMaxCrap} [baseline: ${b.functionsOverMaxCrap}]`);
  }
  lines.push(`  Functions > CCN  ${result.thresholds.maxNewCcn}: ${s.functionsOverMaxCcn} [baseline: ${b.functionsOverMaxCcn}]`);

  if (result.violations.length > 0) {
    lines.push(`  Violations (${result.violations.length}):`);
    for (const v of result.violations) {
      lines.push(`    - [${v.code}] ${v.message}`);
    }
  }
  if (result.improvements.length > 0) {
    lines.push(`  Ratchet opportunities (${result.improvements.length}) — run with --update-baseline to lock in gains.`);
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const mode = resolveGateMode(opts);
  const { fullFiles, complexityOnlyFiles } = resolveTargetScope(opts);
  const functions = await extractFunctionComplexity(opts.root, fullFiles, complexityOnlyFiles);

  let lcovMap = null;
  let testRun = null;
  if (!opts.complexityOnly) {
    if (opts.lcov) {
      const lcovText = fs.readFileSync(path.resolve(opts.root, opts.lcov), 'utf8');
      lcovMap = parseLcov(lcovText, opts.root);
    } else if (fullFiles.length > 0) {
      const allTests = listCoverageTests(opts.root);
      const selectedTests = selectScopedCoverageTests(opts.root, allTests, fullFiles, opts);
      const run = runCoverageTests(opts.root, fullFiles, opts.outLcov, {
        testFiles: selectedTests,
        concurrency: opts.concurrency,
      });
      lcovMap = run.lcovMap;
      testRun = { testFileCount: run.testFileCount, concurrency: run.concurrency, ...run.testSummary };
    } else {
      lcovMap = new Map();
    }
  }

  const metrics = computeMetrics(opts.root, fullFiles, complexityOnlyFiles, functions, lcovMap);

  if (opts.updateBaseline) {
    if (mode !== 'full') {
      throw new Error('--update-baseline requires full coverage run (cannot combine with --complexity-only, --unit-only, --changed-only, or --files)');
    }
    const baselineObj = buildBaselineObject(metrics, {
      ...DEFAULT_THRESHOLDS,
      ...(opts.coverageTolerancePct !== undefined ? { coverageTolerancePct: opts.coverageTolerancePct } : {}),
    });
    fs.mkdirSync(path.dirname(opts.baseline), { recursive: true });
    fs.writeFileSync(opts.baseline, `${JSON.stringify(baselineObj, null, 2)}\n`, 'utf8');
    const relOut = toPosix(path.relative(opts.root, opts.baseline));
    process.stdout.write(
      `CRAP baseline updated: ${relOut} ` +
      `(line=${baselineObj.summary.lineCoveragePct}%, branch=${baselineObj.summary.branchCoveragePct}%, ` +
      `CCN>${baselineObj.thresholds.maxNewCcn}=${Object.keys(baselineObj.exemptions.complexity).length}, ` +
      `CRAP>${baselineObj.thresholds.maxNewCrap}=${Object.keys(baselineObj.exemptions.crap).length})\n`
    );
    return;
  }

  if (!fs.existsSync(opts.baseline)) {
    throw new Error(`CRAP baseline not found at ${opts.baseline}. Run with --update-baseline to initialize Stage 0.`);
  }
  const baseline = JSON.parse(fs.readFileSync(opts.baseline, 'utf8'));
  const result = evaluateCrapGate(metrics, baseline, {
    mode,
    complexityOnly: opts.complexityOnly,
    coverageTolerancePct: opts.coverageTolerancePct,
  });
  if (testRun) result.testRun = testRun;

  if (opts.format === 'json') {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(formatHumanReport(result));
  }
  if (!result.ok) process.exit(1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`crap-gate error: ${err.message}\n`);
    process.exit(1);
  });
}
