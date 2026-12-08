// Coverage parsing, sbt scoverage execution, and behavioral testability checks extracted from verify-gate.mjs (#19, OPT-C2).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, resolve, sep } from 'node:path';
import { collectFiles } from './files.mjs';

export function extractFailedTsSpecIds(output) {
  // Strip ANSI SGR sequences so colored spec-reporter output parses cleanly too.
  // eslint-disable-next-line no-control-regex
  const plain = String(output ?? '').replace(/\u001b\[[0-9;]*m/gu, '');
  const ids = new Set();
  for (const m of plain.matchAll(/(?:not ok \d+ -|[✖×])\s+\[([A-Z0-9_-]+)\]/gu)) {
    ids.add(m[1]);
  }
  return [...ids];
}

export function extractNodeCoverageMetrics(output) {
  const files = [];
  const lines = String(output ?? '').split('\n');
  for (const raw of lines) {
    // Match Node --experimental-test-coverage table rows:
    // "# foo.behavior.ts | 95.00 | 88.89 | 100.00 | ..." or "ℹ  foo.behavior.ts | 95.00 | ..."
    const m = raw.match(/^(?:#|ℹ)\s+([^\s|][^|]*?)\s+\|\s+(\d+(?:\.\d+)?)\s+\|\s+(\d+(?:\.\d+)?)\s+\|\s+(\d+(?:\.\d+)?)\s+\|/u);
    if (!m) continue;
    const name = m[1].trim();
    if (name === 'all files' || name === 'file') continue;
    files.push({
      file: name,
      linePct: Number(m[2]),
      branchPct: Number(m[3]),
      funcPct: Number(m[4]),
    });
  }
  const behaviorFiles = files.filter(f => /\.(?:behavior|cloze)\.ts$/u.test(f.file) || f.file.includes('handwritten/'));
  const targetSet = behaviorFiles.length > 0 ? behaviorFiles : files;
  const avgLinePct = targetSet.length > 0
    ? Number((targetSet.reduce((acc, f) => acc + f.linePct, 0) / targetSet.length).toFixed(2))
    : null;
  const avgBranchPct = targetSet.length > 0
    ? Number((targetSet.reduce((acc, f) => acc + f.branchPct, 0) / targetSet.length).toFixed(2))
    : null;
  return { files, behaviorFiles, avgLinePct, avgBranchPct };
}

function isHandwrittenScalaPath(filePath) {
  return filePath.includes('handwritten/scala/') || filePath.includes('handwritten\\scala\\');
}

function collectScoverageStatementMetrics(text) {
  let hwStmtTotal = 0;
  let hwStmtInvoked = 0;
  let hwBranchTotal = 0;
  let hwBranchInvoked = 0;
  const hwFiles = new Set();
  for (const m of text.matchAll(/<statement\b([\s\S]*?)>/gu)) {
    const attrs = m[1];
    if (/\bignored="true"/u.test(attrs)) continue;
    const src = attrs.match(/\bsource="([^"]+)"/u)?.[1] ?? '';
    if (!isHandwrittenScalaPath(src)) continue;
    hwFiles.add(src);
    const inv = Number(attrs.match(/\binvocation-count="(\d+)"/u)?.[1] ?? 0);
    hwStmtTotal += 1;
    if (inv > 0) hwStmtInvoked += 1;
    if (/\bbranch="true"/u.test(attrs)) {
      hwBranchTotal += 1;
      if (inv > 0) hwBranchInvoked += 1;
    }
  }
  return { hwFiles, hwStmtTotal, hwStmtInvoked, hwBranchTotal, hwBranchInvoked };
}

function collectScoverageClassMetrics(text) {
  let hwStmtTotal = 0;
  let hwStmtInvoked = 0;
  let hwBranchTotal = 0;
  let hwBranchInvoked = 0;
  const hwFiles = new Set();
  for (const m of text.matchAll(/<class\b([\s\S]*?)>/gu)) {
    const attrs = m[1];
    const fn = attrs.match(/\bfilename="([^"]+)"/u)?.[1] ?? '';
    if (!isHandwrittenScalaPath(fn)) continue;
    hwFiles.add(fn);
    hwStmtTotal += Number(attrs.match(/\bstatement-count="(\d+)"/u)?.[1] ?? attrs.match(/\bstatements="(\d+)"/u)?.[1] ?? 0);
    hwStmtInvoked += Number(attrs.match(/\bstatements-invoked="(\d+)"/u)?.[1] ?? 0);
    hwBranchTotal += Number(attrs.match(/\bbranch-count="(\d+)"/u)?.[1] ?? attrs.match(/\bbranches="(\d+)"/u)?.[1] ?? 0);
    hwBranchInvoked += Number(attrs.match(/\bbranches-invoked="(\d+)"/u)?.[1] ?? 0);
  }
  return { hwFiles, hwStmtTotal, hwStmtInvoked, hwBranchTotal, hwBranchInvoked };
}

export function parseScoverageXml(xmlText) {
  const text = String(xmlText ?? '');
  const stmtMatch = text.match(/<scoverage[^>]*\bstatement-rate="(\d+(?:\.\d+)?)"/u)
    ?? text.match(/statement-rate="(\d+(?:\.\d+)?)"/u);
  const branchMatch = text.match(/<scoverage[^>]*\bbranch-rate="(\d+(?:\.\d+)?)"/u)
    ?? text.match(/branch-rate="(\d+(?:\.\d+)?)"/u);
  if (!stmtMatch && !branchMatch) return null;

  let hw = collectScoverageStatementMetrics(text);
  if (hw.hwFiles.size === 0) hw = collectScoverageClassMetrics(text);

  const handwritten = hw.hwFiles.size > 0
    ? {
        fileCount: hw.hwFiles.size,
        statementCount: hw.hwStmtTotal,
        statementsInvoked: hw.hwStmtInvoked,
        statementPct: hw.hwStmtTotal > 0 ? Number(((hw.hwStmtInvoked / hw.hwStmtTotal) * 100).toFixed(2)) : 100,
        branchCount: hw.hwBranchTotal,
        branchesInvoked: hw.hwBranchInvoked,
        branchPct: hw.hwBranchTotal > 0 ? Number(((hw.hwBranchInvoked / hw.hwBranchTotal) * 100).toFixed(2)) : 100,
      }
    : null;

  return {
    statementPct: stmtMatch ? Number(stmtMatch[1]) : null,
    branchPct: branchMatch ? Number(branchMatch[1]) : null,
    ...(handwritten ? { handwritten } : {}),
  };
}

export function findScoverageReport(rootDir, explicitPath = null) {
  if (explicitPath && existsSync(resolve(explicitPath))) return resolve(explicitPath);
  const candidateRoots = [rootDir, join(rootDir, 'generated-scaffold'), join(rootDir, 'play-scaffold')];
  for (const base of candidateRoots) {
    const targetDir = join(base, 'target');
    if (!existsSync(targetDir)) continue;
    for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('scala-')) continue;
      const candidate = join(targetDir, entry.name, 'scoverage-report/scoverage.xml');
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function runSbtScoverage(rootDir, { spawnFn = spawnSync } = {}) {
  let sbtDir = null;
  if (existsSync(join(rootDir, 'build.sbt'))) sbtDir = rootDir;
  else if (existsSync(join(rootDir, 'generated-scaffold/build.sbt'))) sbtDir = join(rootDir, 'generated-scaffold');
  else if (existsSync(join(rootDir, 'play-scaffold/build.sbt'))) sbtDir = join(rootDir, 'play-scaffold');
  if (!sbtDir) {
    return { ran: false, passed: false, error: 'sbt coverage requested but no build.sbt found in rootDir, generated-scaffold/, or play-scaffold/' };
  }
  const proc = spawnFn('sbt', ['-batch', 'coverage', 'test', 'coverageReport'], {
    cwd: sbtDir,
    encoding: 'utf8',
    timeout: 480_000,
  });
  if (proc.error || proc.status !== 0) {
    return {
      ran: true,
      passed: false,
      exitCode: proc.status ?? null,
      error: (proc.error?.message || proc.stderr || proc.stdout || 'sbt coverage failed').trim(),
    };
  }
  return { ran: true, passed: true, exitCode: 0, sbtDir };
}

export function checkBehavioralTestability(rootDir) {
  const absRoot = resolve(rootDir);
  const violations = [];
  const checkedFiles = [];

  const scalaForbidden = [
    { id: 'TESTABILITY_WALL_CLOCK_SCALA', re: /\b(?:System\.currentTimeMillis|System\.nanoTime|Instant\.now|LocalDateTime\.now|ZonedDateTime\.now)\s*\(/u, reason: 'inject clock/timestamp via command parameter or port for deterministic testing' },
    { id: 'TESTABILITY_RANDOM_SCALA', re: /\b(?:UUID\.randomUUID|scala\.util\.Random|java\.util\.Random|Math\.random)\b/u, reason: 'inject deterministic ID/randomness via port or parameter' },
    { id: 'TESTABILITY_BLOCKING_AWAIT_SCALA', re: /\bAwait\.result\s*\(/u, reason: 'pure behavioral code must never block threads with Await.result' },
  ];
  const tsForbidden = [
    { id: 'TESTABILITY_WALL_CLOCK_TS', re: /\b(?:Date\.now\s*\(|new\s+Date\s*\(\s*\))/u, reason: 'inject clock/timestamp via command parameter or port for deterministic testing' },
    { id: 'TESTABILITY_RANDOM_TS', re: /\b(?:Math\.random\s*\(|crypto\.randomUUID\s*\()/u, reason: 'inject deterministic ID/randomness via port or parameter' },
  ];

  const scanFile = (absFile, rules) => {
    const rel = relative(absRoot, absFile).split(sep).join('/');
    checkedFiles.push(rel);
    const lines = readFileSync(absFile, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      for (const r of rules) {
        if (r.re.test(trimmed)) {
          violations.push({
            file: rel,
            line: i + 1,
            rule: r.id,
            message: `${r.id}: behavioral file "${rel}:${i + 1}" uses non-deterministic API (${r.reason})`,
          });
        }
      }
    }
  };

  for (const f of collectFiles(join(absRoot, 'generated-scaffold/scala'), '.scala')) {
    if (/(?:Behavior|Rules|EventHandler|Axioms)\.scala$/u.test(f)) scanFile(f, scalaForbidden);
  }
  for (const f of collectFiles(join(absRoot, 'handwritten/scala'), '.scala')) {
    scanFile(f, scalaForbidden);
  }
  for (const f of collectFiles(join(absRoot, 'generated-scaffold/ts'), '.ts')) {
    if (/\.behavior\.ts$/u.test(f)) scanFile(f, tsForbidden);
  }
  for (const f of collectFiles(join(absRoot, 'handwritten/ts'), '.ts')) {
    scanFile(f, tsForbidden);
  }

  return {
    passed: violations.length === 0,
    checkedCount: checkedFiles.length,
    violations,
  };
}
