// Aggregated single-command gate for co-arising 2.0: compile-v2 (+ optional sync) -> verify-v2 -> audit-coverage-v2.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { compileCanonicalV2 } from './compiler.mjs';
import { getCodegenPlugin } from './codegen/interface.mjs';
import './codegen/typescript.mjs';
import './codegen/scala.mjs';
import './targets/scala-play/scala-domain.mjs';
import { generateScalaCqrsPlayServiceV2ForBc, mergeCanonicalsForBc } from '../../generators/scala-cqrs-play-service-v2/generate.mjs';
import { annotateMergedCanonicalForIsolation } from '../../generators/scala-cqrs-play-service-v2/subdomain-isolated.mjs';
import { emitV2ExecutableTests } from './test-emitter/emit.mjs';
import { runV2VerifyGate } from './verify-gate.mjs';
import { auditFullCoverageV2 } from './coverage-audit.mjs';
import { resolveEffectiveTargets } from './target-resolution.mjs';
import { writeV2KnowledgeGraph } from './knowledge-db.mjs';
import { parseStructuredDoc } from './yaml-parser.mjs';
import { buildSubdomainIsolationMetadata, resolveSubdomainIsolationConfig } from './subdomain-isolation.mjs';
import {
  collectRatchetableDebt,
  evaluateDebtRatchet,
  scanBrownfieldStaticGates,
} from './baseline-v2.mjs';

function loadProjectConfig(rootDir, projectFile) {
  const candidate = projectFile ? resolve(projectFile) : join(resolve(rootDir), 'truthsrc.v2.json');
  if (!existsSync(candidate)) return { config: null, configDir: resolve(rootDir), configPath: null };
  return {
    config: JSON.parse(readFileSync(candidate, 'utf8')),
    configDir: dirname(candidate),
    configPath: candidate,
  };
}

function resolveConfigPath(explicit, configValue, absRoot) {
  if (explicit) return resolve(explicit);
  if (configValue) return resolve(absRoot, configValue);
  return null;
}

function evaluateBrownfieldBaseline({ absRoot, config, staticScan, coverage, baselineFile, updateBaselineFile, ratchet }) {
  const items = collectRatchetableDebt({
    rootDir: absRoot,
    onionViolations: staticScan.onionCheck.violations,
    testabilityViolations: staticScan.testabilityCheck.violations,
    coverageDiagnostics: coverage?.diagnostics ?? [],
  });
  const baselineEval = evaluateDebtRatchet({
    currentItems: items,
    baselineFile: baselineFile ? resolve(absRoot, baselineFile) : null,
    updateBaselineFile: updateBaselineFile ? resolve(absRoot, updateBaselineFile) : null,
    ratchet,
    system: config?.system ?? null,
    context: config?.context ?? null,
  });
  const passed = baselineEval.passed;
  return { baselineEval, passed, failedStage: passed ? null : 'baseline' };
}

function evaluateBrownfieldOutcome(opts) {
  const { staticScan, coverage, baselineFile, updateBaselineFile } = opts;
  const staticOk = staticScan.onionCheck.passed && staticScan.testabilityCheck.passed;
  if (baselineFile || updateBaselineFile) {
    return { staticOk, ...evaluateBrownfieldBaseline(opts) };
  }
  const coverageOk = coverage ? coverage.passed : true;
  let failedStage = null;
  if (!staticOk) failedStage = 'verify';
  else if (!coverageOk) failedStage = 'coverage';
  return { staticOk, baselineEval: null, passed: staticOk && coverageOk, failedStage };
}

function runBrownfieldOnlyCheck({
  absRoot,
  config,
  effTargets,
  strict,
  effManifest,
  effBinding,
  effDb,
  skipCoverage,
  baselineFile,
  updateBaselineFile,
  ratchet,
}) {
  const totalStart = Date.now();
  const governedRoots = config?.governedRoots ?? [{ root: 'src', extensions: ['.scala', '.java', '.ts'] }];
  const staticScan = scanBrownfieldStaticGates(absRoot, governedRoots);

  let coverage = null;
  if (!skipCoverage && effManifest && existsSync(effManifest)) {
    coverage = auditFullCoverageV2({
      rootDir: absRoot,
      manifestFile: effManifest,
      effectBindingFile: effBinding,
      dbFile: effDb,
    });
  }

  const { staticOk, baselineEval, passed, failedStage } = evaluateBrownfieldOutcome({
    absRoot, config, staticScan, coverage, baselineFile, updateBaselineFile, ratchet,
  });

  return {
    schemaVersion: 'co-arising.check-v2/v1',
    brownfieldMode: true,
    passed,
    failedStage,
    rootDir: absRoot,
    targets: effTargets,
    strict,
    compile: {
      passed: true,
      skipped: true,
      reason: 'brownfield-no-truth',
      canonicalSha256: null,
      verificationSummary: null,
      diagnostics: [],
    },
    sync: null,
    verify: {
      passed: staticOk,
      skippedOracles: true,
      manifestCheck: { passed: true, verifiedFiles: 0, errors: [] },
      tsCheck: { skipped: true, passed: true, specFiles: [] },
      scalaCheck: { skipped: true, passed: true, suiteClasses: [] },
      provenanceCheck: { passed: true, errors: [] },
      onionCheck: staticScan.onionCheck,
      testabilityCheck: staticScan.testabilityCheck,
    },
    coverage,
    baseline: baselineEval,
    timingsMs: { compileMs: 0, verifyMs: Date.now() - totalStart, totalMs: Date.now() - totalStart },
  };
}

function loadPreMergedBcCanonical(effTruthRoot, effStructures, effBehaviors, effCanonical) {
  if (effTruthRoot || (effStructures && effBehaviors) || !existsSync(effCanonical)) return null;
  try {
    const parsed = JSON.parse(readFileSync(effCanonical, 'utf8'));
    if (Array.isArray(parsed?.packagedSubdomains) && parsed.packagedSubdomains.length > 0) return parsed;
  } catch { /* fall through to standard error */ }
  return null;
}

function resolveCheckV2Context(opts) {
  const { config, configDir, configPath } = loadProjectConfig(opts.rootDir, opts.projectFile);
  const absRoot = configPath ? configDir : resolve(opts.rootDir);
  const cfg = config ?? {};
  const effTruthRoot = resolveConfigPath(opts.truthRoot, cfg.truthRoot, absRoot);
  const effStructures = resolveConfigPath(opts.structuresDir, cfg.structures, absRoot);
  const effBehaviors = resolveConfigPath(opts.behaviorsPath, cfg.behaviors, absRoot);
  const effTargets = resolveEffectiveTargets({ explicitTargets: opts.targets, configTargets: cfg.targets, rootDir: absRoot });
  const effPackage = opts.packageName ?? cfg.packageName ?? 'example.v2';
  const effCanonical = cfg.canonicalOut ? resolve(absRoot, cfg.canonicalOut) : join(absRoot, '.truthsrc/canonical-v2.json');
  const effDb = cfg.dbOut ? resolve(absRoot, cfg.dbOut) : join(absRoot, '.truthsrc/knowledge.sqlite');
  const effManifest = resolveConfigPath(opts.coverageManifest, cfg.coverageManifest, absRoot);
  const effBinding = resolveConfigPath(opts.effectBindingFile, cfg.effectBinding, absRoot);
  const effBindingsDir = resolveConfigPath(opts.bindingsPath, cfg.bindings, absRoot) ?? effTruthRoot ?? (effBinding ? dirname(effBinding) : null);
  const subdomainIsolation = resolveSubdomainIsolationConfig(config, absRoot);
  const preMergedBcCanonical = subdomainIsolation ? null : loadPreMergedBcCanonical(effTruthRoot, effStructures, effBehaviors, effCanonical);
  const isBrownfieldNoTruth = Boolean(cfg.brownfield) && !preMergedBcCanonical && !effTruthRoot && (!effStructures || !effBehaviors);
  return {
    config, absRoot, effTruthRoot, effStructures, effBehaviors, effTargets, effPackage,
    effCanonical, effDb, effManifest, effBinding, effBindingsDir, subdomainIsolation,
    preMergedBcCanonical, isBrownfieldNoTruth: subdomainIsolation ? false : isBrownfieldNoTruth,
  };
}

function runCheckV2SyncStage(compile, ctx) {
  const { effTargets, absRoot, effPackage, subdomainIsolation, config } = ctx;
  const genResults = [];
  let effectiveCanonical = compile.canonical;
  for (const t of effTargets) {
    if (subdomainIsolation && t === 'scala-cqrs-play-service-v2') {
      const bcRes = generateScalaCqrsPlayServiceV2ForBc({
        bcName: config?.context ?? 'monolith',
        canonicals: compile.subdomainCanonicals,
        domainMap: compile.domainMap ?? null,
        outDir: absRoot,
        packageName: effPackage,
        packaging: 'subdomain-isolated',
        subdomainConfigs: subdomainIsolation.subdomains,
        buildSbtMode: subdomainIsolation.buildSbtMode,
        overwriteCloze: false,
      });
      genResults.push(bcRes);
      effectiveCanonical = JSON.parse(readFileSync(bcRes.canonicalPath, 'utf8'));
      continue;
    }
    const plugin = getCodegenPlugin(t);
    if (!plugin) throw new Error(`unknown v2 codegen target: ${t}`);
    genResults.push(plugin.generate(effectiveCanonical, { outDir: absRoot, packageName: effPackage, overwriteCloze: false }));
  }
  const emitRes = emitV2ExecutableTests(effectiveCanonical, { outDir: absRoot, targets: effTargets, packageName: effPackage });
  return {
    generatedTargets: effTargets,
    emittedTestFiles: emitRes.manifestCount,
    syncedHandwrittenMethods: genResults.flatMap(r => r?.syncedHandwrittenMethods ?? []),
    prunedHandwrittenFiles: genResults.flatMap(r => r?.prunedHandwrittenFiles ?? []),
    staleHandwrittenFiles: genResults.flatMap(r => r?.staleHandwrittenFiles ?? []),
    handwrittenDrift: genResults.flatMap(r => r?.handwrittenDrift ?? []),
  };
}

function isHardVerifyRedLinePassed(verify) {
  return Boolean(
    verify.manifestCheck?.passed
    && verify.tsCheck?.passed
    && verify.scalaCheck?.passed
    && verify.provenanceCheck?.passed
    && verify.subdomainIsolationCheck?.passed !== false
    && (verify.coverageCheck ? verify.coverageCheck.passed : true)
    && (verify.mutationCheck ? verify.mutationCheck.passed : true),
  );
}

function collectCheckDebtItems(absRoot, verify, extraScan, coverage) {
  const onionViolations = [...(verify.onionCheck?.violations ?? []), ...(extraScan?.onionCheck?.violations ?? [])];
  const testabilityViolations = [...(verify.testabilityCheck?.violations ?? []), ...(extraScan?.testabilityCheck?.violations ?? [])];
  return collectRatchetableDebt({
    rootDir: absRoot,
    onionViolations,
    testabilityViolations,
    coverageDiagnostics: coverage?.diagnostics ?? [],
  });
}

function evaluateBaselineGate({ absRoot, config, compile, verify, extraScan, coverage, baselineFile, updateBaselineFile, ratchet }) {
  const cfg = config ?? {};
  const can = compile.canonical ?? {};
  const baselineEval = evaluateDebtRatchet({
    currentItems: collectCheckDebtItems(absRoot, verify, extraScan, coverage),
    baselineFile: baselineFile ? resolve(absRoot, baselineFile) : null,
    updateBaselineFile: updateBaselineFile ? resolve(absRoot, updateBaselineFile) : null,
    ratchet,
    system: cfg.system ?? can.system ?? null,
    context: cfg.context ?? can.context ?? null,
  });
  if (!isHardVerifyRedLinePassed(verify)) return { passed: false, failedStage: 'verify', baselineEval };
  const passed = compile.passed && baselineEval.passed;
  return { passed, failedStage: passed ? null : 'baseline', baselineEval };
}

function evaluateCheckV2Outcome({ absRoot, config, compile, verify, coverage, baselineFile, updateBaselineFile, ratchet }) {
  const coverageOk = coverage ? coverage.passed : true;
  const extraScan = config?.brownfield && Array.isArray(config?.governedRoots)
    ? scanBrownfieldStaticGates(absRoot, config.governedRoots)
    : null;
  const extraStaticOk = extraScan ? (extraScan.onionCheck.passed && extraScan.testabilityCheck.passed) : true;
  if (baselineFile || updateBaselineFile) {
    return evaluateBaselineGate({ absRoot, config, compile, verify, extraScan, coverage, baselineFile, updateBaselineFile, ratchet });
  }
  const passed = compile.passed && verify.passed && coverageOk && extraStaticOk;
  let failedStage = null;
  if (!verify.passed || !extraStaticOk) failedStage = 'verify';
  else if (!coverageOk) failedStage = 'coverage';
  return { passed, failedStage, baselineEval: null };
}

function compileSubdomainIsolatedProject(ctx, opts) {
  const { subdomainIsolation, effCanonical, effDb, config } = ctx;
  const compiledCanonicals = [];
  const diagnostics = [];
  for (const sub of subdomainIsolation.subdomains) {
    if (!existsSync(sub.truthRoot)) {
      return {
        passed: false,
        canonical: null,
        diagnostics: [{
          severity: 'error',
          code: 'V2_SUBDOMAIN_TRUTH_MISSING',
          message: `subdomain "${sub.name}" truthRoot does not exist: ${sub.truthRoot}`,
        }],
      };
    }
    const subRes = compileCanonicalV2({
      truthRoot: sub.truthRoot,
      outFile: null,
      dbFile: null,
      solver: opts.solver,
      bmcSteps: opts.bmcSteps,
      checkGaps: opts.checkGaps,
    });
    for (const d of subRes.diagnostics) {
      diagnostics.push({ ...d, subdomain: sub.name });
    }
    if (!subRes.passed) {
      return { passed: false, canonical: null, diagnostics };
    }
    compiledCanonicals.push({ ...subRes.canonical, subdomain: sub.name, context: sub.name });
  }

  let domainMap = null;
  if (subdomainIsolation.domainMapPath && existsSync(subdomainIsolation.domainMapPath)) {
    domainMap = parseStructuredDoc(readFileSync(subdomainIsolation.domainMapPath, 'utf8'), subdomainIsolation.domainMapPath);
  }
  const bcName = config?.context ?? 'monolith';
  const { mergedCanonical } = mergeCanonicalsForBc(compiledCanonicals, { bcName, domainMap });
  const isolationMeta = buildSubdomainIsolationMetadata({
    basePackage: subdomainIsolation.basePackage,
    subdomains: subdomainIsolation.subdomains,
    domainMap,
    buildSbtMode: subdomainIsolation.buildSbtMode,
  });
  const annotated = annotateMergedCanonicalForIsolation(mergedCanonical, compiledCanonicals, isolationMeta);
  mkdirSync(dirname(effCanonical), { recursive: true });
  writeFileSync(effCanonical, `${JSON.stringify(annotated, null, 2)}\n`, 'utf8');
  writeV2KnowledgeGraph(effDb, annotated);
  return { passed: true, canonical: annotated, subdomainCanonicals: compiledCanonicals, domainMap, diagnostics };
}

function runCheckV2CompileStage(ctx, opts) {
  const compileStart = Date.now();
  if (opts.progress) process.stderr.write('[check-v2] 1/3 compile-v2 (SMT)...\n');
  let compile;
  if (ctx.subdomainIsolation) {
    compile = compileSubdomainIsolatedProject(ctx, opts);
  } else if (ctx.preMergedBcCanonical) {
    compile = { passed: ctx.preMergedBcCanonical.verificationSummary?.passed !== false, canonical: ctx.preMergedBcCanonical, diagnostics: [] };
  } else {
    compile = compileCanonicalV2({
      truthRoot: ctx.effTruthRoot, structuresDir: ctx.effStructures, specsPath: ctx.effBehaviors,
      bindingsPath: ctx.effBindingsDir, outFile: ctx.effCanonical, dbFile: ctx.effDb,
      solver: opts.solver, bmcSteps: opts.bmcSteps, checkGaps: opts.checkGaps,
    });
  }
  const compileMs = Date.now() - compileStart;
  if (opts.progress) process.stderr.write(`[check-v2] 1/3 compile-v2 ${compile.passed ? 'PASS' : 'FAIL'} (${(compileMs / 1000).toFixed(1)}s)\n`);
  return { compile, compileMs };
}

export function runCheckV2(rawOpts = {}) {
  const opts = {
    rootDir: process.cwd(), projectFile: null, truthRoot: null, structuresDir: null,
    behaviorsPath: null, bindingsPath: null, coverageManifest: null, effectBindingFile: null,
    targets: null, packageName: null, solver: 'z3', bmcSteps: 4, checkGaps: true,
    strict: Boolean(process.env.CI), scalaClasspath: null, minCoverage: null,
    minBranchCoverage: null, scoverageFile: null, requireScoverage: null, sbtCoverage: false,
    mutationGate: null, maxMutants: 12, handwrittenMutationGate: false,
    maxHandwrittenMutants: 24, minHandwrittenKillRate: 85, mutationConcurrency: null,
    progress: false, sync: false, skipCoverage: false, baselineFile: null,
    updateBaselineFile: null, ratchet: false,
    ...rawOpts,
  };
  const ctx = resolveCheckV2Context(opts);
  if (ctx.isBrownfieldNoTruth) {
    return runBrownfieldOnlyCheck({
      absRoot: ctx.absRoot, config: ctx.config, effTargets: ctx.effTargets, strict: opts.strict,
      effManifest: ctx.effManifest, effBinding: ctx.effBinding, effDb: ctx.effDb,
      skipCoverage: opts.skipCoverage, baselineFile: opts.baselineFile,
      updateBaselineFile: opts.updateBaselineFile, ratchet: opts.ratchet,
    });
  }
  if (!ctx.subdomainIsolation && !ctx.preMergedBcCanonical && !ctx.effTruthRoot && (!ctx.effStructures || !ctx.effBehaviors)) {
    throw new Error('check-v2 requires truthsrc.v2.json, explicit --truth-root or --structures/--behaviors, or a merged BC .truthsrc/canonical-v2.json');
  }

  const totalStart = Date.now();
  const { compile, compileMs } = runCheckV2CompileStage(ctx, opts);
  if (!compile.passed) {
    return {
      schemaVersion: 'co-arising.check-v2/v1', passed: false, failedStage: 'compile',
      rootDir: ctx.absRoot, targets: ctx.effTargets, strict: opts.strict,
      compile, sync: null, verify: null, coverage: null,
    };
  }

  const syncSummary = opts.sync ? runCheckV2SyncStage(compile, ctx) : null;

  const verifyStart = Date.now();
  if (opts.progress) process.stderr.write('[check-v2] 2/3 verify-v2...\n');
  const verify = runV2VerifyGate({
    rootDir: ctx.absRoot, targets: ctx.effTargets, canonicalFile: ctx.effCanonical, dbFile: ctx.effDb,
    strict: opts.strict, scalaClasspath: opts.scalaClasspath, minCoverage: opts.minCoverage,
    minBranchCoverage: opts.minBranchCoverage, scoverageFile: opts.scoverageFile,
    requireScoverage: opts.requireScoverage, sbtCoverage: opts.sbtCoverage,
    mutationGate: opts.mutationGate, maxMutants: opts.maxMutants,
    handwrittenMutationGate: opts.handwrittenMutationGate, maxHandwrittenMutants: opts.maxHandwrittenMutants,
    minHandwrittenKillRate: opts.minHandwrittenKillRate, mutationConcurrency: opts.mutationConcurrency,
    progress: opts.progress,
  });
  const verifyMs = Date.now() - verifyStart;

  const coverage = !opts.skipCoverage && ctx.effManifest && existsSync(ctx.effManifest)
    ? auditFullCoverageV2({ rootDir: ctx.absRoot, manifestFile: ctx.effManifest, effectBindingFile: ctx.effBinding, dbFile: ctx.effDb })
    : null;

  const { passed, failedStage, baselineEval } = evaluateCheckV2Outcome({
    absRoot: ctx.absRoot, config: ctx.config, compile, verify, coverage,
    baselineFile: opts.baselineFile, updateBaselineFile: opts.updateBaselineFile, ratchet: opts.ratchet,
  });

  return {
    schemaVersion: 'co-arising.check-v2/v1',
    ...(ctx.config?.brownfield ? { brownfieldMode: true } : {}),
    passed,
    failedStage,
    rootDir: ctx.absRoot,
    targets: ctx.effTargets,
    strict: opts.strict,
    compile: {
      passed: compile.passed,
      canonicalSha256: compile.canonical.canonicalSha256,
      verificationSummary: compile.canonical.verificationSummary,
      diagnostics: compile.diagnostics,
    },
    sync: syncSummary,
    verify,
    coverage,
    ...(baselineEval ? { baseline: baselineEval } : {}),
    timingsMs: { compileMs, verifyMs, totalMs: Date.now() - totalStart },
  };
}

function appendSyncSummaryLines(lines, sync) {
  if (!sync) return;
  const synced = sync.syncedHandwrittenMethods?.length ?? 0;
  const pruned = sync.prunedHandwrittenFiles?.length ?? 0;
  const stale = sync.staleHandwrittenFiles ?? [];
  const drift = sync.handwrittenDrift ?? [];
  lines.push(`  sync          : targets=${(sync.generatedTargets ?? []).join(', ')}, tests=${sync.emittedTestFiles ?? 0}, syncedMethods=${synced}, prunedFiles=${pruned}, staleFiles=${stale.length}, drift=${drift.length}`);
  for (const s of stale) {
    lines.push(`    [WARN] ${s.code ?? 'STALE_HANDWRITTEN_FILE'}: ${s.path} — ${s.message}`);
  }
  for (const d of drift) {
    lines.push(`    [WARN] ${d.code ?? 'HANDWRITTEN_DRIFT'}: ${d.path} — ${d.message}`);
  }
}

function formatMutationSuffix(mut) {
  if (!mut?.enabled) return '';
  const dom = mut.scala && !mut.scala.skipped ? `${mut.scala.killRate}%` : 'N/A';
  const hw = mut.handwritten && !mut.handwritten.skipped ? `${mut.handwritten.killRate}%` : 'N/A';
  return `, domainMut=${dom}, hwMut=${hw}`;
}

function appendBaselineSummaryLines(lines, baseline) {
  if (!baseline) return;
  if (baseline.mode === 'updated') {
    lines.push(`  baseline      : UPDATED (${baseline.baselineCount} historical debt item(s) frozen -> ${baseline.baselineFile})`);
    return;
  }
  lines.push(`  baseline      : ${baseline.passed ? 'PASS' : 'FAIL'} (grandfathered=${baseline.grandfatheredCount}/${baseline.baselineCount}, new=${baseline.newDebtCount}, resolved=${baseline.resolvedDebtCount})`);
  if (baseline.resolvedDebtCount > 0 && !baseline.ratchetViolation) {
    lines.push(`    [RATCHET] ${baseline.resolvedDebtCount} historical debt item(s) resolved! Run --update-baseline to permanently tighten ceiling (${baseline.baselineCount} -> ${baseline.currentCount}).`);
  }
  if (baseline.ratchetViolation) {
    lines.push(`    - [V2_BASELINE_RATCHET_STALE] ${baseline.resolvedDebtCount} historical debt item(s) resolved; re-run with --update-baseline to tighten ceiling (${baseline.baselineCount} -> ${baseline.currentCount})`);
  }
  for (const item of baseline.newDebt ?? []) {
    lines.push(`    - [NEW:${item.code}] ${item.file}: ${item.message}`);
  }
}

function renderCheckV2PassHuman(res) {
  const lines = [];
  const modeTag = res.brownfieldMode ? ', brownfield' : '';
  lines.push(`[PASS] co-arising 2.0 check-v2 (${res.targets.join(', ')}, strict=${res.strict}${modeTag})`);
  if (res.compile?.skipped) {
    lines.push('  1. compile-v2 : SKIPPED (brownfield stage-0-raw; no truth/ slice adopted yet)');
    lines.push(`  2. verify-v2  : STATIC-ONLY (onion=${res.verify.onionCheck.checkedCount} files, onionViolations=${res.verify.onionCheck.violations.length}, testabilityViolations=${res.verify.testabilityCheck.violations.length})`);
  } else {
    const s = res.compile.verificationSummary;
    lines.push(`  1. compile-v2 : PASS (${s.behaviorCount} behaviors: ${s.deterministicCount} L1 deterministic, ${s.clozeCount} @cloze, sha=${res.compile.canonicalSha256.slice(0, 12)})`);
    const mutSuffix = formatMutationSuffix(res.verify.mutationCheck);
    const iso = res.verify.subdomainIsolationCheck;
    const isoSuffix = iso?.enabled ? `, subdomainIso=${iso.checkedCount} files (0 violations)` : '';
    lines.push(`  2. verify-v2  : PASS (manifest=${res.verify.manifestCheck.verifiedFiles} locked, ts=${res.verify.tsCheck.specFiles.length} suites, scala=${res.verify.scalaCheck.suiteClasses.length} suites${isoSuffix}${mutSuffix})`);
  }
  if (res.timingsMs) {
    lines.push(`  timings       : total=${(res.timingsMs.totalMs / 1000).toFixed(1)}s (compile=${(res.timingsMs.compileMs / 1000).toFixed(1)}s, verify=${(res.timingsMs.verifyMs / 1000).toFixed(1)}s)`);
  }
  if (res.coverage) {
    lines.push(`  3. coverage   : ${res.coverage.passed ? 'PASS' : 'BASELINED'} (${res.coverage.classifiedFiles}/${res.coverage.totalGovernedFiles}, archViolations=${res.coverage.effectBindingSummary?.importViolations ?? 0})`);
  } else {
    lines.push('  3. coverage   : SKIPPED (no coverage manifest configured)');
  }
  appendBaselineSummaryLines(lines, res.baseline);
  appendSyncSummaryLines(lines, res.sync);
  return lines.join('\n');
}

function appendCheckListErrors(lines, check, tag, field = 'errors') {
  if (!check || check.passed) return;
  for (const item of check[field] ?? []) {
    lines.push(`  - [${tag}] ${typeof item === 'string' ? item : item.message}`);
  }
}

function appendVerifyFailureLines(lines, verify) {
  appendCheckListErrors(lines, verify.manifestCheck, 'MANIFEST');
  if (!verify.tsCheck.passed) {
    lines.push(`  - [TS] failed specs: ${verify.tsCheck.failedSpecIds.join(', ') || `exit ${verify.tsCheck.exitCode}`}`);
  }
  if (!verify.scalaCheck.passed) {
    lines.push(`  - [SCALA] stage=${verify.scalaCheck.stage} ${verify.scalaCheck.reason ?? verify.scalaCheck.failedSpecIds.join(', ')}`);
    if (verify.scalaCheck.guidance) lines.push(`    guidance: ${verify.scalaCheck.guidance}`);
  }
  appendCheckListErrors(lines, verify.provenanceCheck, 'PROVENANCE');
  appendCheckListErrors(lines, verify.onionCheck, 'ONION', 'violations');
  appendCheckListErrors(lines, verify.subdomainIsolationCheck, 'SUBDOMAIN_ISOLATION', 'violations');
  appendCheckListErrors(lines, verify.testabilityCheck, 'TESTABILITY', 'violations');
  appendCheckListErrors(lines, verify.coverageCheck, 'COVERAGE');
  appendCheckListErrors(lines, verify.mutationCheck, 'MUTATION');
}

export function renderCheckV2Human(res) {
  if (res.passed) return renderCheckV2PassHuman(res);

  const lines = [`[FAIL] co-arising 2.0 check-v2 failed at stage: ${res.failedStage}`];
  appendBaselineSummaryLines(lines, res.baseline);
  appendSyncSummaryLines(lines, res.sync);
  if (res.failedStage === 'compile') {
    for (const d of res.compile?.diagnostics ?? []) {
      lines.push(`  - [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
    }
  } else if (res.failedStage === 'verify') {
    appendVerifyFailureLines(lines, res.verify);
  } else if (res.failedStage === 'coverage') {
    for (const d of res.coverage?.diagnostics ?? []) {
      lines.push(`  - [${d.code}] ${d.file ?? ''}: ${d.message}`);
    }
  }
  return lines.join('\n');
}
