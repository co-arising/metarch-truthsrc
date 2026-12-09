// Stop Hook Triple Verification Gate & Provenance Reconciler for co-arising 2.0:
//   1. SHA-256 tamper check on generated-tests/manifest.sha256.json
//   2. Real executable BDD test execution (Node 22 TS node:test and/or scalac+ScalaTest)
//   3. Provenance anchor & @cloze slot boundary reconciliation + SQLite provenance recording
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { checkSolverAvailable } from '../ears/smt-solver.mjs';
import { recordClozeProvenance } from './knowledge-db.mjs';
import { prepareStandaloneKernelFiles, runDomainMutationGate } from './mutation-gate.mjs';
import { resolveEffectiveTargets } from './target-resolution.mjs';
import { checkSubdomainPackageIsolation } from './subdomain-isolation.mjs';
import { collectFiles, sha256File } from './verify-gate/_internal/files.mjs';
import {
  partitionStandaloneScalaFiles,
  readExpectedScalaVersion,
  resolveScalaTestClasspath,
} from './verify-gate/_internal/classpath.mjs';
import {
  checkOnionDipBoundaries,
  reconcileV2Provenance,
} from './verify-gate/_internal/provenance-and-onion.mjs';
import {
  checkBehavioralTestability,
  extractFailedTsSpecIds,
  extractNodeCoverageMetrics,
  findScoverageReport,
  parseScoverageXml,
  runSbtScoverage,
} from './verify-gate/_internal/coverage-and-testability.mjs';

export * from './verify-gate/_internal/classpath.mjs';
export * from './verify-gate/_internal/provenance-and-onion.mjs';
export * from './verify-gate/_internal/coverage-and-testability.mjs';
export { checkSubdomainPackageIsolation } from './subdomain-isolation.mjs';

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

function scalaPreflightGuidance(binVer) {
  const v = binVer || '2.12';
  return `Ensure scalac/scala are on PATH and ScalaTest ${v} jars are cached (e.g., cs fetch org.scalatest:scalatest-funsuite_${v}:3.2.19) or pass --scala-classpath / COARISING_SCALA_CP.`;
}

function isScalaTarget(t) {
  return t === 'scala' || t === 'scala-strict' || t === 'scala-cqrs-play-service-v2';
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

function formatVerifyGateRecord({ passed, strict, canonicalV2, expectedClozeRed, manifestCheck, tsCheck, scalaCheck, provenanceCheck, onionCheck, subdomainIsolationCheck, testabilityCheck, coverageCheck, mutationCheck, timingsMs }) {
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
    subdomainIsolationCheck,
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
  const subdomainIsolationCheck = checkSubdomainPackageIsolation(absRoot, { canonicalV2 });
  const testabilityCheck = checkBehavioralTestability(absRoot);
  const coverageCheck = evaluateVerifyCoverageGate({
    absRoot, hasScalaTarget, tsCheck, collectTsCoverage, effectiveMinCoverage, effectiveMinBranchCoverage, opts,
  });
  const { mutationCheck, mutationMs } = evaluateVerifyMutationGate({
    absRoot, effTargets, hasScalaTarget, effectiveMutationGate, manifestCheck, tsCheck, scalaCheck, opts,
  });

  const expectedClozeRed = buildExpectedClozeRed(provenanceCheck, tsCheck, scalaCheck);
  const passed = [
    manifestCheck, tsCheck, scalaCheck, provenanceCheck, onionCheck,
    subdomainIsolationCheck, testabilityCheck, coverageCheck, mutationCheck,
  ].every(c => c.passed);
  const record = formatVerifyGateRecord({
    passed, strict: opts.strict, canonicalV2, expectedClozeRed, manifestCheck, tsCheck, scalaCheck,
    provenanceCheck, onionCheck, subdomainIsolationCheck, testabilityCheck, coverageCheck, mutationCheck,
    timingsMs: { tsMs, scalaMs, mutationMs, totalMs: Date.now() - verifyStartedAt },
  });

  if (passed) {
    persistVerifiedProvenance({ absRoot, provenanceOut: opts.provenanceOut, dbFile: opts.dbFile, canonicalV2, provenanceCheck, manifestCheck, record });
  }
  return record;
}
