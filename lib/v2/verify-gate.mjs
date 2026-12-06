// Stop Hook Triple Verification Gate & Provenance Reconciler for co-arising 2.0:
//   1. SHA-256 tamper check on generated-tests/manifest.sha256.json
//   2. Real executable BDD test execution (Node 22 TS node:test and/or scalac+ScalaTest)
//   3. Provenance anchor & @cloze slot boundary reconciliation + SQLite provenance recording
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { checkSolverAvailable } from '../ears/smt-solver.mjs';
import { recordClozeProvenance } from './knowledge-db.mjs';
import { prepareStandaloneKernelFiles, runDomainMutationGate } from './mutation-gate.mjs';
import { hasSbtFrameworkImport } from './scala-framework-filter.mjs';
import { resolveEffectiveTargets } from './target-resolution.mjs';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function collectFiles(dir, ext, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, ext, out);
    else if (entry.isFile() && entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

export function verifyLockedTestsManifest(manifestPath) {
  if (!existsSync(manifestPath)) {
    return { passed: false, errors: [`locked manifest missing: ${manifestPath}`], verifiedFiles: 0 };
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const baseDir = dirname(manifestPath);
  const errors = [];
  for (const entry of manifest.files ?? []) {
    const abs = resolve(baseDir, entry.path);
    if (!existsSync(abs)) {
      errors.push(`locked test file missing: ${entry.path}`);
      continue;
    }
    const actual = sha256File(abs);
    if (actual !== entry.sha256) {
      errors.push(`tamper detected in locked test "${entry.path}" (expected ${entry.sha256.slice(0, 12)}, got ${actual.slice(0, 12)})`);
    }
  }
  return {
    passed: errors.length === 0,
    errors,
    verifiedFiles: (manifest.files ?? []).length,
    manifestSha256: sha256File(manifestPath),
  };
}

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

function findScoverageReport(rootDir, explicitPath = null) {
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

function runTypeScriptOracleSuite(rootDir, { collectCoverage = false } = {}) {
  const testDir = join(rootDir, 'generated-tests/ts');
  const specFiles = collectFiles(testDir, '.ears.spec.ts');
  if (specFiles.length === 0) {
    return { skipped: true, passed: true, specFiles: [], failedSpecIds: [], coverage: null, stdout: '', stderr: '' };
  }
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const nodeArgs = ['--test', '--test-reporter=tap', '--test-concurrency=1'];
  if (collectCoverage) nodeArgs.push('--experimental-test-coverage');
  nodeArgs.push(...specFiles);
  const proc = spawnSync(process.execPath, nodeArgs, {
    cwd: rootDir,
    env: childEnv,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const combined = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`;
  const failedSpecIds = extractFailedTsSpecIds(combined);
  const coverage = collectCoverage ? extractNodeCoverageMetrics(combined) : null;
  return {
    skipped: false,
    passed: proc.status === 0,
    exitCode: proc.status,
    specFiles: specFiles.map(f => relative(rootDir, f).split(sep).join('/')),
    failedSpecIds,
    coverage,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

export function detectScalaToolchain(env = process.env) {
  const scalacBin = env.COARISING_SCALAC_BIN || 'scalac';
  const scalaBin = env.COARISING_SCALA_BIN || 'scala';
  const scalacProc = spawnSync(scalacBin, ['-version'], { encoding: 'utf8', timeout: 10_000 });
  const scalaProc = spawnSync(scalaBin, ['-version'], { encoding: 'utf8', timeout: 10_000 });
  const available = !scalacProc.error && scalacProc.status === 0 && !scalaProc.error && scalaProc.status === 0;
  const versionText = `${scalacProc.stderr ?? ''}\n${scalacProc.stdout ?? ''}`.trim();
  const verMatch = versionText.match(/version\s+((\d+\.\d+)\.\d+)/u);
  return {
    available,
    scalacBin,
    scalaBin,
    fullVersion: verMatch ? verMatch[1] : null,
    binaryVersion: verMatch ? verMatch[2] : null,
    versionText: versionText.split('\n')[0] || null,
  };
}

export function readExpectedScalaVersion(rootDir) {
  const candidates = [
    join(rootDir, 'generated-scaffold/build.sbt'),
    join(rootDir, 'build.sbt'),
  ];
  for (const sbtPath of candidates) {
    if (!existsSync(sbtPath)) continue;
    const text = readFileSync(sbtPath, 'utf8');
    const m = text.match(/scalaVersion\s*:=\s*"((\d+\.\d+)(?:\.\d+)?)"/u);
    if (m) {
      return {
        fullVersion: m[1],
        binaryVersion: m[2],
        sourceFile: relative(rootDir, sbtPath).split(sep).join('/'),
      };
    }
  }
  return null;
}

export function candidateMavenRoots(env = process.env, homeDir = homedir()) {
  const roots = [];
  const push = p => {
    if (p && !roots.includes(p)) roots.push(p);
  };
  const home = homeDir || env.HOME || env.USERPROFILE || '';
  if (env.COURSIER_CACHE) {
    push(join(env.COURSIER_CACHE, 'https/repo1.maven.org/maven2'));
    push(env.COURSIER_CACHE);
  }
  if (home) {
    // macOS Coursier
    push(join(home, 'Library/Caches/Coursier/v1/https/repo1.maven.org/maven2'));
    // Linux XDG Coursier
    const xdgCache = env.XDG_CACHE_HOME || join(home, '.cache');
    push(join(xdgCache, 'coursier/v1/https/repo1.maven.org/maven2'));
    // Maven local repository
    push(join(home, '.m2/repository'));
    // Ivy2 cache
    push(join(home, '.ivy2/cache'));
  }
  if (env.LOCALAPPDATA) {
    // Windows Coursier
    push(join(env.LOCALAPPDATA, 'Coursier/cache/v1/https/repo1.maven.org/maven2'));
  }
  return roots;
}

function compareVersionSegments(a, b) {
  const pa = String(a).split(/[.-]/u).map(x => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/u).map(x => Number.parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return String(a).localeCompare(String(b));
}

export function findScalaTestJarsInRoot(baseDir, scalaBinaryVersion) {
  if (!existsSync(baseDir)) return [];
  const v = scalaBinaryVersion || '2.12';
  const mavenDirs = [
    `org/scalatest/scalatest-funsuite_${v}`,
    `org/scalatest/scalatest-core_${v}`,
    'org/scalatest/scalatest-compatible',
    `org/scalactic/scalactic_${v}`,
    `org/scala-lang/modules/scala-xml_${v}`,
    // GL-27 P3-b: SFTP TCK suites import org.apache.sshd — best-effort, skipped when not cached
    'org/apache/sshd/sshd-core',
    'org/apache/sshd/sshd-common',
    'org/apache/sshd/sshd-sftp',
    'org/slf4j/slf4j-api',
    // GL-27: Allow @Inject/@Singleton handwritten connectors & readside services in standalone oracle
    'javax/inject/javax.inject',
  ];
  const ivyDirs = [
    `org.scalatest/scalatest-funsuite_${v}/jars`,
    `org.scalatest/scalatest-core_${v}/jars`,
    'org.scalatest/scalatest-compatible/jars',
    `org.scalactic/scalactic_${v}/jars`,
    `org.scala-lang.modules/scala-xml_${v}/jars`,
    'org.apache.sshd/sshd-core/jars',
    'org.apache.sshd/sshd-common/jars',
    'org.apache.sshd/sshd-sftp/jars',
    'org.slf4j/slf4j-api/jars',
    'javax.inject/javax.inject/jars',
  ];

  const jars = [];
  for (let idx = 0; idx < mavenDirs.length; idx += 1) {
    const dir = join(baseDir, mavenDirs[idx]);
    if (existsSync(dir)) {
      // numeric-aware sort: lexicographic order would pick 2.4.0 over 2.12.1 / 3.2.9 over 3.2.19
      const versions = readdirSync(dir).sort(compareVersionSegments);
      for (let i = versions.length - 1; i >= 0; i -= 1) {
        const vDir = join(dir, versions[i]);
        if (!statSync(vDir).isDirectory()) continue;
        const found = collectFiles(vDir, '.jar').filter(j => !j.endsWith('-sources.jar') && !j.endsWith('-javadoc.jar'));
        if (found.length > 0) {
          jars.push(found[0]);
          break;
        }
      }
      continue;
    }
    const ivyDir = join(baseDir, ivyDirs[idx]);
    if (existsSync(ivyDir)) {
      const found = collectFiles(ivyDir, '.jar').filter(j => !j.endsWith('-sources.jar') && !j.endsWith('-javadoc.jar'));
      if (found.length > 0) jars.push(found[found.length - 1]);
    }
  }
  return jars;
}

export function resolveScalaTestClasspath({
  scalaClasspath = null,
  scalaBinaryVersion = null,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const explicit = scalaClasspath || env.COARISING_SCALA_CP || '';
  if (explicit) {
    const entries = explicit
      .split(delimiter)
      .flatMap(part => (delimiter === ':' ? [part] : part.split(':')))
      .map(s => s.trim())
      .filter(Boolean)
      .filter(p => existsSync(p));
    if (entries.length > 0) {
      return { jars: entries, source: scalaClasspath ? 'flag' : 'env', searchedRoots: [] };
    }
    return { jars: [], source: 'explicit-missing', searchedRoots: [explicit] };
  }

  const roots = candidateMavenRoots(env, homeDir);
  const versionsToTry = scalaBinaryVersion
    ? [scalaBinaryVersion, scalaBinaryVersion === '2.13' ? '2.12' : '2.13']
    : ['2.12', '2.13'];

  for (const binVer of versionsToTry) {
    for (const root of roots) {
      const jars = findScalaTestJarsInRoot(root, binVer);
      if (jars.length >= 3) {
        return { jars, source: `cache:${root}`, binaryVersion: binVer, searchedRoots: roots };
      }
    }
  }
  return { jars: [], source: 'not-found', searchedRoots: roots };
}

function scalaPreflightGuidance(binVer) {
  const v = binVer || '2.12';
  return `Ensure scalac/scala are on PATH and ScalaTest ${v} jars are cached (e.g., cs fetch org.scalatest:scalatest-funsuite_${v}:3.2.19) or pass --scala-classpath / COARISING_SCALA_CP.`;
}

function isScalaTarget(t) {
  return t === 'scala' || t === 'scala-strict' || t === 'scala-cqrs-play-service-v2';
}

export function partitionStandaloneScalaFiles(files, { allowJavaxInject = false } = {}) {
  const standalone = [];
  const sbtFramework = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    if (hasSbtFrameworkImport(src, { allowJavaxInject }) || /\bAggregateCommandDispatcher\b/u.test(src)) sbtFramework.push(f);
    else standalone.push(f);
  }
  return { standalone, sbtFramework };
}

function preflightScalaOracle(rootDir, specFiles, { strict, scalaClasspath }) {
  const relSpecs = specFiles.map(f => relative(rootDir, f).split(sep).join('/'));
  const toolchain = detectScalaToolchain();
  if (!toolchain.available) {
    return {
      ok: false,
      result: {
        skipped: !strict,
        passed: !strict,
        stage: 'preflight',
        reason: 'scalac/scala binaries not found on PATH',
        guidance: scalaPreflightGuidance(null),
        specFiles: relSpecs,
        failedSpecIds: [],
      },
    };
  }

  const expectedScala = readExpectedScalaVersion(rootDir);
  if (expectedScala && toolchain.binaryVersion && expectedScala.binaryVersion !== toolchain.binaryVersion) {
    const reason = `V2_SCALA_VERSION_MISMATCH: ${expectedScala.sourceFile} declares scalaVersion "${expectedScala.fullVersion}" (${expectedScala.binaryVersion}), but ${toolchain.scalacBin} is ${toolchain.fullVersion ?? toolchain.binaryVersion}`;
    const guidance = `Switch PATH to Scala ${expectedScala.fullVersion} (e.g. export PATH="$HOME/.local/scala${expectedScala.binaryVersion.replace('.', '')}/bin:$PATH") or set COARISING_SCALAC_BIN and COARISING_SCALA_BIN to matching ${expectedScala.binaryVersion}.x binaries.`;
    return {
      ok: false,
      result: {
        skipped: false,
        passed: false,
        stage: 'preflight',
        code: 'V2_SCALA_VERSION_MISMATCH',
        expectedScalaVersion: expectedScala.fullVersion,
        detectedScalaVersion: toolchain.fullVersion ?? toolchain.binaryVersion,
        reason,
        guidance,
        specFiles: relSpecs,
        failedSpecIds: [],
      },
    };
  }

  const resolvedCp = resolveScalaTestClasspath({ scalaClasspath, scalaBinaryVersion: toolchain.binaryVersion });
  if (resolvedCp.jars.length === 0) {
    return {
      ok: false,
      result: {
        skipped: !strict,
        passed: !strict,
        stage: 'preflight',
        reason: `ScalaTest jars not found (source=${resolvedCp.source})`,
        guidance: scalaPreflightGuidance(toolchain.binaryVersion),
        specFiles: relSpecs,
        failedSpecIds: [],
      },
    };
  }

  return { ok: true, toolchain, resolvedCp };
}

function compileScalaOracleSources(rootDir, { toolchain, cp, outClasses, scaffoldFiles, clozeFiles, standaloneSpecFiles, sbtRuntimeFilesCount }) {
  const kernelStubTmp = mkdtempSync(join(tmpdir(), 'coarising-scalac-kernel-'));
  const kernelStubs = prepareStandaloneKernelFiles(kernelStubTmp, scaffoldFiles);
  const SCALAC_TIMEOUT_MS = 240_000;
  let compile;
  try {
    compile = spawnSync(toolchain.scalacBin, ['-cp', cp, '-d', outClasses, ...kernelStubs, ...scaffoldFiles, ...clozeFiles, ...standaloneSpecFiles], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: SCALAC_TIMEOUT_MS,
    });
  } finally {
    rmSync(kernelStubTmp, { recursive: true, force: true });
  }
  if (compile.error?.code === 'ETIMEDOUT' || (compile.signal !== null && compile.status !== 0)) {
    return {
      skipped: false,
      passed: false,
      stage: 'scalac',
      code: 'V2_SCALA_ORACLE_TIMEOUT',
      reason: `standalone oracle scalac did not finish within ${SCALAC_TIMEOUT_MS / 1000}s (signal=${compile.signal ?? 'none'}, status=${compile.status}); this is a gate timeout, not a compile error — rerun on a quieter machine or raise the oracle timeout`,
      failedSpecIds: [],
      sbtRuntimeFilesCount,
      stderr: compile.stderr ?? '',
    };
  }
  if (compile.status !== 0) {
    return {
      skipped: false,
      passed: false,
      stage: 'scalac',
      exitCode: compile.status,
      failedSpecIds: [],
      sbtRuntimeFilesCount,
      stderr: compile.stderr ?? compile.stdout ?? '',
    };
  }
  return null;
}

function executeScalaTestOracle(rootDir, { toolchain, outClasses, cp, standaloneSpecFiles, classpathSource, sbtRuntimeFilesCount }) {
  const suiteClasses = standaloneSpecFiles.map(f => {
    const text = readFileSync(f, 'utf8');
    const pkg = text.match(/^package\s+([A-Za-z0-9_.]+)/mu)?.[1] ?? '';
    const cls = text.match(/final class\s+([A-Za-z0-9_]+)\s+extends\s+AnyFunSuite/u)?.[1] ?? '';
    return pkg ? `${pkg}.${cls}` : cls;
  }).filter(Boolean);

  const SCALATEST_TIMEOUT_MS = 180_000;
  const runArgs = ['-cp', `${outClasses}${delimiter}${cp}`, 'org.scalatest.tools.Runner', '-oD', ...suiteClasses.flatMap(c => ['-s', c])];
  const run = spawnSync(toolchain.scalaBin, runArgs, { cwd: rootDir, encoding: 'utf8', timeout: SCALATEST_TIMEOUT_MS });
  if (run.error?.code === 'ETIMEDOUT' || (run.signal !== null && run.status !== 0)) {
    return {
      skipped: false,
      passed: false,
      stage: 'scalatest',
      code: 'V2_SCALA_ORACLE_TIMEOUT',
      reason: `ScalaTest oracle run did not finish within ${SCALATEST_TIMEOUT_MS / 1000}s (signal=${run.signal ?? 'none'}, status=${run.status}) — a suite is hanging (embedded server not shut down?) or the machine is oversubscribed`,
      exitCode: run.status,
      classpathSource,
      suiteClasses,
      failedSpecIds: [],
      sbtRuntimeFilesCount,
      stdout: run.stdout ?? '',
      stderr: run.stderr ?? '',
    };
  }
  const combined = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const failedSpecIds = [...new Set([...combined.matchAll(/\[([A-Z0-9_-]+)\].*\*\*\* FAILED \*\*\*/gu)].map(m => m[1]))];
  return {
    skipped: false,
    passed: run.status === 0,
    stage: 'scalatest',
    exitCode: run.status,
    classpathSource,
    suiteClasses,
    failedSpecIds,
    sbtRuntimeFilesCount,
    stdout: run.stdout ?? '',
    stderr: run.stderr ?? '',
  };
}

export function runScalaOracleSuite(rootDir, { strict = false, scalaClasspath = null } = {}) {
  const allScaffoldFiles = collectFiles(join(rootDir, 'generated-scaffold/scala'), '.scala');
  const allHandwrittenFiles = collectFiles(join(rootDir, 'handwritten/scala'), '.scala');
  const specFiles = collectFiles(join(rootDir, 'generated-tests/scala'), '.scala');
  if (specFiles.length === 0) {
    const { sbtFramework: sbtScaffoldFiles } = partitionStandaloneScalaFiles(allScaffoldFiles);
    const { sbtFramework: sbtHandwrittenFiles } = partitionStandaloneScalaFiles(allHandwrittenFiles);
    return { skipped: true, passed: true, specFiles: [], failedSpecIds: [], sbtRuntimeFilesCount: sbtScaffoldFiles.length + sbtHandwrittenFiles.length };
  }

  const preflight = preflightScalaOracle(rootDir, specFiles, { strict, scalaClasspath });
  if (!preflight.ok) return preflight.result;
  const { toolchain, resolvedCp } = preflight;

  const hasJavaxInjectJar = resolvedCp.jars.some(j => /javax\.inject/i.test(j));
  const { standalone: scaffoldFiles, sbtFramework: sbtScaffoldFiles } = partitionStandaloneScalaFiles(allScaffoldFiles, { allowJavaxInject: hasJavaxInjectJar });
  const { standalone: clozeFiles, sbtFramework: sbtHandwrittenFiles } = partitionStandaloneScalaFiles(allHandwrittenFiles, { allowJavaxInject: hasJavaxInjectJar });
  const { standalone: standaloneSpecFiles, sbtFramework: sbtSpecFiles } = partitionStandaloneScalaFiles(specFiles, { allowJavaxInject: hasJavaxInjectJar });
  const sbtRuntimeFilesCount = sbtScaffoldFiles.length + sbtHandwrittenFiles.length + sbtSpecFiles.length;

  const outClasses = join(rootDir, '.truthsrc/scala-classes');
  mkdirSync(outClasses, { recursive: true });
  const cp = resolvedCp.jars.join(delimiter);

  const compileFailure = compileScalaOracleSources(rootDir, {
    toolchain, cp, outClasses, scaffoldFiles, clozeFiles, standaloneSpecFiles, sbtRuntimeFilesCount,
  });
  if (compileFailure) return compileFailure;

  return executeScalaTestOracle(rootDir, {
    toolchain, outClasses, cp, standaloneSpecFiles, classpathSource: resolvedCp.source, sbtRuntimeFilesCount,
  });
}

export function runV2Preflight({
  solver = 'z3',
  targets = ['typescript'],
  scalaClasspath = null,
} = {}) {
  const smt = checkSolverAvailable(solver);
  const scalaNeeded = targets.some(isScalaTarget);
  const scalaToolchain = scalaNeeded ? detectScalaToolchain() : null;
  const scalaCp = scalaNeeded
    ? resolveScalaTestClasspath({ scalaClasspath, scalaBinaryVersion: scalaToolchain?.binaryVersion })
    : null;
  const scalaReady = !scalaNeeded || (Boolean(scalaToolchain?.available) && (scalaCp?.jars.length ?? 0) > 0);
  return {
    ready: smt.available && scalaReady,
    nodeVersion: process.version,
    smt,
    scala: scalaNeeded ? {
      ready: scalaReady,
      available: scalaToolchain.available,
      binaryVersion: scalaToolchain.binaryVersion,
      classpathSource: scalaCp.source,
      jarCount: scalaCp.jars.length,
      guidance: scalaReady ? null : scalaPreflightGuidance(scalaToolchain.binaryVersion),
    } : null,
  };
}

function collectAnchorIdsFromFiles(files, pattern) {
  const ids = new Set();
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(pattern)) ids.add(m[1]);
  }
  return ids;
}

function reconcileHandwrittenClozeFile(rootDir, f, errors, clozeSlots) {
  const text = readFileSync(f, 'utf8');
  const startMatches = [...text.matchAll(/^\s*\/\/\s*@cloze:start\(([^)]+)\)\s*$/gmu)];
  const endMatches = [...text.matchAll(/^\s*\/\/\s*@cloze:end\(([^)]+)\)\s*$/gmu)];
  const starts = startMatches.map(m => m[1].trim());
  const ends = endMatches.map(m => m[1].trim());
  if (starts.length !== ends.length) {
    errors.push(`unbalanced @cloze markers in ${relative(rootDir, f)}`);
  }
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] !== ends[i]) {
      errors.push(`mismatched @cloze marker pair "${starts[i]}" vs "${ends[i]}" in ${relative(rootDir, f)}`);
    } else {
      const slotBody = text.slice(startMatches[i].index, endMatches[i].index + endMatches[i][0].length);
      clozeSlots.push({
        slotId: starts[i],
        file: relative(rootDir, f).split(sep).join('/'),
        unimplemented: slotBody.includes('CLOZE_NOT_IMPLEMENTED'),
      });
    }
  }
}

export function reconcileV2Provenance(rootDir, canonicalV2 = null) {
  const scaffoldFiles = [
    ...collectFiles(join(rootDir, 'generated-scaffold/ts'), '.ts'),
    ...collectFiles(join(rootDir, 'generated-scaffold/scala'), '.scala'),
  ];
  const testFiles = [
    ...collectFiles(join(rootDir, 'generated-tests/ts'), '.ts'),
    ...collectFiles(join(rootDir, 'generated-tests/scala'), '.scala'),
  ];
  const handwrittenFiles = [
    ...collectFiles(join(rootDir, 'handwritten'), '.ts'),
    ...collectFiles(join(rootDir, 'handwritten'), '.scala'),
  ];

  const provenanceIds = collectAnchorIdsFromFiles(scaffoldFiles, /@ProvenanceId\(([^)]+)\)/gu);
  const specAnchors = collectAnchorIdsFromFiles(testFiles, /@CoArisingSpec\(id="([^"]+)"/gu);

  const errors = [];
  const clozeSlots = [];
  for (const f of handwrittenFiles) {
    reconcileHandwrittenClozeFile(rootDir, f, errors, clozeSlots);
  }

  for (const beh of canonicalV2?.behaviors ?? []) {
    for (const rule of beh.rules) {
      if (!specAnchors.has(rule.id)) {
        errors.push(`missing locked @CoArisingSpec anchor for rule [${rule.id}] on ${beh.target}`);
      }
    }
  }

  return {
    passed: errors.length === 0,
    errors,
    provenanceIdCount: provenanceIds.size,
    specAnchorCount: specAnchors.size,
    clozeSlots,
  };
}

export function checkOnionDipBoundaries(rootDir) {
  const absRoot = resolve(rootDir);
  const violations = [];
  const checkedFiles = [];

  const checkFile = (absFile, layer, rules) => {
    const rel = relative(absRoot, absFile).split(sep).join('/');
    checkedFiles.push({ file: rel, layer });
    const lines = readFileSync(absFile, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      for (const r of rules) {
        if (r.re.test(trimmed)) {
          violations.push({
            file: rel,
            line: i + 1,
            layer,
            rule: r.id,
            message: `${r.id}: ${layer} file "${rel}:${i + 1}" violates Onion DIP (${r.reason})`,
          });
        }
      }
    }
  };

  const tsDomainRules = [
    { id: 'ONION_DOMAIN_NO_OUTER_TS', re: /\bfrom\s+["'][^"']*(?:\/(?:application|interfaces|infrastructure|modules|handwritten)\/|node:http)/u, reason: 'domain must never depend on application/interfaces/infrastructure/modules/http' },
  ];
  const tsAppRules = [
    { id: 'ONION_APP_NO_OUTER_TS', re: /\bfrom\s+["'][^"']*(?:\/(?:interfaces|infrastructure|modules|handwritten)\/|node:http)/u, reason: 'application must never depend on interfaces/infrastructure/modules/http' },
  ];
  const tsIfRules = [
    { id: 'ONION_INTERFACES_NO_INFRA_TS', re: /\bfrom\s+["'][^"']*\/(?:infrastructure|modules|handwritten)\//u, reason: 'interfaces must never depend on infrastructure/modules' },
  ];
  const tsInfraRules = [
    { id: 'ONION_INFRA_NO_INTERFACES_TS', re: /\bfrom\s+["'][^"']*\/(?:interfaces|modules|handwritten)\//u, reason: 'infrastructure must never depend on interfaces/modules' },
  ];

  for (const absFile of collectFiles(join(absRoot, 'generated-scaffold/ts'), '.ts')) {
    const rel = relative(absRoot, absFile).split(sep).join('/');
    if (rel.startsWith('generated-scaffold/ts/domain/') || /^generated-scaffold\/ts\/(?:exact|types|[^/]+\.behavior)\.ts$/u.test(rel)) {
      checkFile(absFile, 'domain', tsDomainRules);
    } else if (rel.startsWith('generated-scaffold/ts/application/') || /^generated-scaffold\/ts\/[^/]+\.port\.ts$/u.test(rel)) {
      checkFile(absFile, 'application', tsAppRules);
    } else if (rel.startsWith('generated-scaffold/ts/interfaces/')) {
      checkFile(absFile, 'interfaces', tsIfRules);
    } else if (rel.startsWith('generated-scaffold/ts/infrastructure/')) {
      checkFile(absFile, 'infrastructure', tsInfraRules);
    }
  }

  const scDomainRules = [
    { id: 'ONION_DOMAIN_NO_OUTER_SCALA', re: /^import\s+(?:play\.|akka\.|[^\s]+\.(?:application|interfaces|infrastructure|modules)\.)/u, reason: 'Scala domain must remain 100% pure with zero framework or outer-layer imports' },
  ];
  const scAppRules = [
    { id: 'ONION_APP_NO_OUTER_SCALA', re: /^import\s+(?:play\.|[^\s]+\.(?:interfaces|infrastructure|modules)\.)/u, reason: 'Scala application layer must never import interfaces/infrastructure/modules/play' },
  ];
  const scIfRules = [
    { id: 'ONION_INTERFACES_NO_INFRA_SCALA', re: /^import\s+[^\s]+\.(?:infrastructure|modules)\./u, reason: 'Scala interfaces layer must never import infrastructure/modules' },
  ];
  const scInfraRules = [
    { id: 'ONION_INFRA_NO_INTERFACES_SCALA', re: /^import\s+[^\s]+\.(?:interfaces(?!\.api\.ApiAcknowledgements\b)|modules)\./u, reason: 'Scala infrastructure layer must never import interfaces/modules' },
  ];

  for (const absFile of collectFiles(join(absRoot, 'generated-scaffold/scala'), '.scala')) {
    const rel = relative(absRoot, absFile).split(sep).join('/');
    if (rel.includes('/domain/') || /(?:DomainTypes|Behavior)\.scala$/u.test(rel)) {
      checkFile(absFile, 'domain', scDomainRules);
    } else if (rel.includes('/application/') || /Port\.scala$/u.test(rel)) {
      checkFile(absFile, 'application', scAppRules);
    } else if (rel.includes('/interfaces/')) {
      checkFile(absFile, 'interfaces', scIfRules);
    } else if (rel.includes('/infrastructure/')) {
      checkFile(absFile, 'infrastructure', scInfraRules);
    }
  }

  return {
    passed: violations.length === 0,
    checkedCount: checkedFiles.length,
    violations,
  };
}

function resolveVerifyThresholds(opts, canonicalV2) {
  const domainCfg = canonicalV2?.testing?.layers?.domain ?? {};
  const effectiveMinCoverage = opts.minCoverage !== null && opts.minCoverage !== undefined
    ? Number(opts.minCoverage)
    : (domainCfg.minLineCoverage ?? null);
  const effectiveMinBranchCoverage = opts.minBranchCoverage !== null && opts.minBranchCoverage !== undefined
    ? Number(opts.minBranchCoverage)
    : (domainCfg.minBranchCoverage ?? null);
  const collectTsCoverage = (effectiveMinCoverage !== null && Number.isFinite(effectiveMinCoverage))
    || (effectiveMinBranchCoverage !== null && Number.isFinite(effectiveMinBranchCoverage));
  const effectiveMutationGate = opts.mutationGate !== null && opts.mutationGate !== undefined
    ? Boolean(opts.mutationGate)
    : Boolean(domainCfg.mutationGate);
  return { effectiveMinCoverage, effectiveMinBranchCoverage, collectTsCoverage, effectiveMutationGate };
}

function runVerifyOracleSuites(absRoot, effTargets, hasScalaTarget, collectTsCoverage, opts) {
  const tsStart = Date.now();
  const hasTs = effTargets.includes('typescript');
  if (opts.progress && hasTs) process.stderr.write('[verify-v2] running TypeScript oracle suites...\n');
  const tsCheck = hasTs
    ? runTypeScriptOracleSuite(absRoot, { collectCoverage: collectTsCoverage })
    : { skipped: true, passed: true, failedSpecIds: [], coverage: null };
  const tsMs = Date.now() - tsStart;
  if (opts.progress && hasTs && !tsCheck.skipped) {
    process.stderr.write(`[verify-v2] TypeScript oracle ${tsCheck.passed ? 'PASS' : 'FAIL'} (${(tsMs / 1000).toFixed(1)}s)\n`);
  }
  const scalaStart = Date.now();
  if (opts.progress && hasScalaTarget) process.stderr.write('[verify-v2] running Scala oracle (scalac + ScalaTest)...\n');
  const scalaCheck = hasScalaTarget
    ? runScalaOracleSuite(absRoot, { strict: opts.strict, scalaClasspath: opts.scalaClasspath })
    : { skipped: true, passed: true, failedSpecIds: [] };
  const scalaMs = Date.now() - scalaStart;
  if (opts.progress && hasScalaTarget && !scalaCheck.skipped) {
    process.stderr.write(`[verify-v2] Scala oracle ${scalaCheck.passed ? 'PASS' : 'FAIL'} (${(scalaMs / 1000).toFixed(1)}s)\n`);
  }
  return { tsCheck, tsMs, scalaCheck, scalaMs };
}

function checkScalaCoverageThresholds(scalaCoverage, effectiveMinCoverage, effectiveMinBranchCoverage, coverageErrors, mustHaveScoverage) {
  if (mustHaveScoverage && !scalaCoverage) {
    coverageErrors.push('Scala scoverage.xml report is missing while coverage threshold is enforced (run "sbt coverage test coverageReport", pass --scoverage <path>, or pass --sbt-coverage)');
    return;
  }
  const stmtPct = scalaCoverage?.statementPct;
  if (effectiveMinCoverage !== null && stmtPct !== null && stmtPct !== undefined && stmtPct < effectiveMinCoverage) {
    coverageErrors.push(`Scala scoverage statement coverage ${stmtPct}% is below required threshold ${effectiveMinCoverage}%`);
  }
  const branchPct = scalaCoverage?.branchPct;
  if (effectiveMinBranchCoverage !== null && branchPct !== null && branchPct !== undefined && branchPct < effectiveMinBranchCoverage) {
    coverageErrors.push(`Scala scoverage branch coverage ${branchPct}% is below required threshold ${effectiveMinBranchCoverage}%`);
  }
}

function checkTsCoverageThresholds(tsCheck, effectiveMinCoverage, effectiveMinBranchCoverage, coverageErrors) {
  if (tsCheck.skipped || !tsCheck.passed) return;
  const actualLine = tsCheck.coverage?.avgLinePct ?? null;
  if (effectiveMinCoverage !== null && actualLine !== null && actualLine < effectiveMinCoverage) {
    coverageErrors.push(`TypeScript behavioral line coverage ${actualLine}% is below required threshold ${effectiveMinCoverage}%`);
  }
  const actualBranch = tsCheck.coverage?.avgBranchPct ?? null;
  if (effectiveMinBranchCoverage !== null && actualBranch !== null && actualBranch < effectiveMinBranchCoverage) {
    coverageErrors.push(`TypeScript behavioral branch coverage ${actualBranch}% is below required threshold ${effectiveMinBranchCoverage}%`);
  }
}

function formatCoverageGateResult({ absRoot, effectiveMinCoverage, effectiveMinBranchCoverage, tsCoverage, scalaCoverage, scoveragePath, sbtCoverageRun, coverageErrors }) {
  const tsCov = tsCoverage ?? {};
  const scCov = scalaCoverage ?? {};
  return {
    passed: coverageErrors.length === 0,
    minLineCoverage: effectiveMinCoverage,
    minBranchCoverage: effectiveMinBranchCoverage,
    tsLinePct: tsCov.avgLinePct ?? null,
    tsBranchPct: tsCov.avgBranchPct ?? null,
    scalaStatementPct: scCov.statementPct ?? null,
    scalaBranchPct: scCov.branchPct ?? null,
    scalaHandwrittenCoverage: scCov.handwritten ?? null,
    scoveragePath: scoveragePath ? relative(absRoot, scoveragePath).split(sep).join('/') : null,
    sbtCoverageRun,
    errors: coverageErrors,
  };
}

function evaluateVerifyCoverageGate({ absRoot, hasScalaTarget, tsCheck, collectTsCoverage, effectiveMinCoverage, effectiveMinBranchCoverage, opts }) {
  const coverageErrors = [];
  let sbtCoverageRun = null;
  if (opts.sbtCoverage && hasScalaTarget) {
    sbtCoverageRun = runSbtScoverage(absRoot);
    if (!sbtCoverageRun.passed) coverageErrors.push(`Scala sbt scoverage failed: ${sbtCoverageRun.error}`);
  }
  const scoveragePath = findScoverageReport(absRoot, opts.scoverageFile);
  const scalaCoverage = scoveragePath ? parseScoverageXml(readFileSync(scoveragePath, 'utf8')) : null;
  if (collectTsCoverage) checkTsCoverageThresholds(tsCheck, effectiveMinCoverage, effectiveMinBranchCoverage, coverageErrors);
  const hasScalaThreshold = effectiveMinCoverage !== null || effectiveMinBranchCoverage !== null;
  const mustHaveScoverage = hasScalaTarget && (opts.requireScoverage === true || (opts.strict && opts.requireScoverage !== false && hasScalaThreshold));
  checkScalaCoverageThresholds(scalaCoverage, effectiveMinCoverage, effectiveMinBranchCoverage, coverageErrors, mustHaveScoverage);
  return formatCoverageGateResult({
    absRoot, effectiveMinCoverage, effectiveMinBranchCoverage,
    tsCoverage: tsCheck.coverage, scalaCoverage, scoveragePath, sbtCoverageRun, coverageErrors,
  });
}

function evaluateVerifyMutationGate({ absRoot, effTargets, hasScalaTarget, effectiveMutationGate, manifestCheck, tsCheck, scalaCheck, opts }) {
  const mutationRequested = Boolean(effectiveMutationGate || opts.handwrittenMutationGate);
  if (!mutationRequested) {
    return { mutationCheck: { enabled: false, passed: true, minKillRate: 100, ts: null, scala: null, handwritten: null, errors: [] }, mutationMs: 0 };
  }
  if (!manifestCheck.passed || !tsCheck.passed || !scalaCheck.passed) {
    return {
      mutationCheck: {
        enabled: true, skipped: true, skipReason: 'UPSTREAM_CHECK_FAILED', passed: false, minKillRate: 100,
        ts: null, scala: null, handwritten: null,
        errors: ['V2_MUTATION_GATE_SKIPPED_UPSTREAM_FAIL: mutation-gate skipped because manifest, ts, or scala checks failed'],
      },
      mutationMs: 0,
    };
  }
  const mutStart = Date.now();
  let scalaJars = [];
  if (hasScalaTarget && !scalaCheck.skipped) {
    const tc = detectScalaToolchain();
    scalaJars = resolveScalaTestClasspath({ scalaClasspath: opts.scalaClasspath, scalaBinaryVersion: tc.binaryVersion }).jars;
  }
  const mutationCheck = runDomainMutationGate({
    rootDir: absRoot,
    targets: effTargets,
    scalaJars,
    maxMutants: opts.maxMutants,
    includeHandwritten: Boolean(opts.handwrittenMutationGate),
    maxHandwrittenMutants: opts.maxHandwrittenMutants,
    minHandwrittenKillRate: opts.minHandwrittenKillRate,
    precompiledBaseClasses: hasScalaTarget && !scalaCheck.skipped ? join(absRoot, '.truthsrc/scala-classes') : null,
    concurrency: opts.mutationConcurrency,
    progress: opts.progress,
  });
  const mutationMs = Date.now() - mutStart;
  if (opts.progress) process.stderr.write(`[verify-v2] mutation-gate ${mutationCheck.passed ? 'PASS' : 'FAIL'} (${(mutationMs / 1000).toFixed(1)}s)\n`);
  return { mutationCheck, mutationMs };
}

function buildExpectedClozeRed(provenanceCheck, tsCheck, scalaCheck) {
  const unimplementedSlots = (provenanceCheck.clozeSlots ?? []).filter(s => s.unimplemented);
  const mappedSlots = unimplementedSlots.map(s => ({ slotId: s.slotId, file: s.file }));
  if ((!scalaCheck.passed || !tsCheck.passed) && unimplementedSlots.length > 0) {
    return {
      isExpectedTddRed: true,
      unimplementedCount: unimplementedSlots.length,
      slots: mappedSlots,
      nextCommand: 'truthsrc tasks-v2 --root . --next --format human',
    };
  }
  return { isExpectedTddRed: false, unimplementedCount: unimplementedSlots.length, slots: mappedSlots };
}

function formatVerifyGateRecord({ passed, strict, canonicalV2, expectedClozeRed, manifestCheck, tsCheck, scalaCheck, provenanceCheck, onionCheck, testabilityCheck, coverageCheck, mutationCheck, timingsMs }) {
  return {
    schemaVersion: 'co-arising.verify-v2/v1',
    passed,
    strict,
    canonicalSha256: canonicalV2?.canonicalSha256 ?? null,
    expectedClozeRed,
    manifestCheck,
    tsCheck: {
      skipped: tsCheck.skipped, passed: tsCheck.passed, exitCode: tsCheck.exitCode ?? null,
      specFiles: tsCheck.specFiles ?? [], failedSpecIds: tsCheck.failedSpecIds ?? [],
    },
    scalaCheck: {
      skipped: scalaCheck.skipped, passed: scalaCheck.passed, stage: scalaCheck.stage ?? null,
      reason: scalaCheck.reason ?? null, guidance: scalaCheck.guidance ?? null,
      classpathSource: scalaCheck.classpathSource ?? null, exitCode: scalaCheck.exitCode ?? null,
      suiteClasses: scalaCheck.suiteClasses ?? [], failedSpecIds: scalaCheck.failedSpecIds ?? [],
      sbtRuntimeFilesCount: scalaCheck.sbtRuntimeFilesCount ?? 0,
      ...(scalaCheck.passed ? {} : { stderr: scalaCheck.stderr ?? null }),
    },
    provenanceCheck,
    onionCheck,
    testabilityCheck,
    coverageCheck,
    mutationCheck,
    timingsMs,
    verifiedAt: new Date().toISOString(),
  };
}

function persistVerifiedProvenance({ absRoot, provenanceOut, dbFile, canonicalV2, provenanceCheck, manifestCheck, record }) {
  const outPath = provenanceOut ? resolve(provenanceOut) : join(absRoot, '.truthsrc/v2-provenance.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
  if (!dbFile || !existsSync(resolve(dbFile))) return;
  const slotBehaviorSha = new Map();
  if (canonicalV2) {
    const behByTarget = new Map((canonicalV2.behaviors ?? []).map(b => [b.target, b]));
    for (const cs of canonicalV2.clozeSlots ?? []) {
      const beh = behByTarget.get(cs.target);
      slotBehaviorSha.set(cs.slotId, beh?.verification?.canonicalSha256 ?? canonicalV2.canonicalSha256 ?? null);
    }
  }
  for (const slot of provenanceCheck.clozeSlots) {
    recordClozeProvenance(resolve(dbFile), slot.slotId, {
      passed: true,
      file: slot.file,
      behaviorSha256: slotBehaviorSha.get(slot.slotId) ?? canonicalV2?.canonicalSha256 ?? null,
      manifestSha256: manifestCheck.manifestSha256,
      verifiedAt: record.verifiedAt,
    });
  }
}

export function runV2VerifyGate(rawOpts = {}) {
  const opts = {
    targets: null, canonicalFile: null, dbFile: null, provenanceOut: null,
    strict: Boolean(process.env.CI), scalaClasspath: null, minCoverage: null,
    minBranchCoverage: null, scoverageFile: null, requireScoverage: null, sbtCoverage: false,
    mutationGate: null, maxMutants: 12, handwrittenMutationGate: false,
    maxHandwrittenMutants: 24, minHandwrittenKillRate: 85, mutationConcurrency: null, progress: false,
    ...rawOpts,
  };
  const absRoot = resolve(opts.rootDir);
  const effTargets = resolveEffectiveTargets({ explicitTargets: opts.targets, rootDir: absRoot });
  const canonicalV2 = opts.canonicalFile && existsSync(resolve(opts.canonicalFile))
    ? JSON.parse(readFileSync(resolve(opts.canonicalFile), 'utf8'))
    : null;
  const { effectiveMinCoverage, effectiveMinBranchCoverage, collectTsCoverage, effectiveMutationGate } = resolveVerifyThresholds(opts, canonicalV2);

  const verifyStartedAt = Date.now();
  const hasScalaTarget = effTargets.some(isScalaTarget);
  const manifestCheck = verifyLockedTestsManifest(join(absRoot, 'generated-tests/manifest.sha256.json'));
  const { tsCheck, tsMs, scalaCheck, scalaMs } = runVerifyOracleSuites(absRoot, effTargets, hasScalaTarget, collectTsCoverage, opts);
  const provenanceCheck = reconcileV2Provenance(absRoot, canonicalV2);
  const onionCheck = checkOnionDipBoundaries(absRoot);
  const testabilityCheck = checkBehavioralTestability(absRoot);
  const coverageCheck = evaluateVerifyCoverageGate({
    absRoot, hasScalaTarget, tsCheck, collectTsCoverage, effectiveMinCoverage, effectiveMinBranchCoverage, opts,
  });
  const { mutationCheck, mutationMs } = evaluateVerifyMutationGate({
    absRoot, effTargets, hasScalaTarget, effectiveMutationGate, manifestCheck, tsCheck, scalaCheck, opts,
  });

  const expectedClozeRed = buildExpectedClozeRed(provenanceCheck, tsCheck, scalaCheck);
  const passed = [manifestCheck, tsCheck, scalaCheck, provenanceCheck, onionCheck, testabilityCheck, coverageCheck, mutationCheck].every(c => c.passed);
  const record = formatVerifyGateRecord({
    passed, strict: opts.strict, canonicalV2, expectedClozeRed, manifestCheck, tsCheck, scalaCheck,
    provenanceCheck, onionCheck, testabilityCheck, coverageCheck, mutationCheck,
    timingsMs: { tsMs, scalaMs, mutationMs, totalMs: Date.now() - verifyStartedAt },
  });

  if (passed) {
    persistVerifiedProvenance({ absRoot, provenanceOut: opts.provenanceOut, dbFile: opts.dbFile, canonicalV2, provenanceCheck, manifestCheck, record });
  }
  return record;
}
