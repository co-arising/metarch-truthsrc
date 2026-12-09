// Executive Quality Control Scorecard for co-arising 2.0 (`truthsrc scorecard-v2`).
// Computes and gates the 4 management governance KPIs:
//   KPI-1: Generated Code Ratio >= minGeneratedRatioPct (default 85%)
//   KPI-2: CI Effective Test Execution Rate == 100% (no non-Docker testOnly whitelist filter)
//   KPI-3: Core Aggregate Axiom Coverage == 100% (zero 0-axiom aggregates)
//   KPI-4: Handwritten Quality Defense (Scoverage statement >= 80% + Domain 100% / Handwritten >= 85% mutation kill rate)
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseScoverageXml } from './verify-gate.mjs';

function collectFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'target' || entry.name === 'node_modules' || entry.name === '.git') continue;
      collectFiles(full, exts, out);
    } else if (entry.isFile() && exts.some(ext => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function countLoc(files) {
  let total = 0;
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (text.length === 0) continue;
    total += text.split('\n').length;
  }
  return total;
}

function findFirstScoverage(absRoot, explicit = null) {
  if (explicit && existsSync(resolve(explicit))) return resolve(explicit);
  for (const base of [absRoot, join(absRoot, 'generated-scaffold'), join(absRoot, 'play-scaffold')]) {
    const targetDir = join(base, 'target');
    if (!existsSync(targetDir)) continue;
    for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('scala-')) continue;
      const cand = join(targetDir, entry.name, 'scoverage-report/scoverage.xml');
      if (existsSync(cand)) return cand;
    }
  }
  return null;
}

function parseJunitReports(junitDir) {
  if (!junitDir || !existsSync(junitDir)) return null;
  const xmlFiles = collectFiles(junitDir, ['.xml']);
  if (xmlFiles.length === 0) return null;
  let tests = 0;
  let failures = 0;
  let errors = 0;
  let skipped = 0;
  for (const f of xmlFiles) {
    const text = readFileSync(f, 'utf8');
    const m = text.match(/<testsuite\b([^>]+)>/u);
    if (!m) continue;
    const attrs = m[1];
    tests += Number(attrs.match(/\btests="(\d+)"/u)?.[1] ?? 0);
    failures += Number(attrs.match(/\bfailures="(\d+)"/u)?.[1] ?? 0);
    errors += Number(attrs.match(/\berrors="(\d+)"/u)?.[1] ?? 0);
    skipped += Number(attrs.match(/\bskipped="(\d+)"/u)?.[1] ?? 0);
  }
  return { suites: xmlFiles.length, tests, failures, errors, skipped, executed: tests - skipped };
}

function auditCiWorkflow(ciPath) {
  if (!ciPath || !existsSync(ciPath)) {
    return { present: false, hasRestrictiveTestOnly: false, matchedLines: [], runsFullSbtTest: false };
  }
  const text = readFileSync(ciPath, 'utf8');
  const lines = text.split('\n');
  const restrictive = [];
  let runsFullSbtTest = false;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (/\bsbt\b[^\n]*\btest\b/u.test(l) && !/\btestOnly\b/u.test(l)) {
      runsFullSbtTest = true;
    }
    if (/\btestOnly\b/u.test(l) && !/Docker|E2E_REAL_DB/u.test(l)) {
      restrictive.push({ line: i + 1, text: l.trim() });
    }
  }
  return {
    present: true,
    hasRestrictiveTestOnly: restrictive.length > 0,
    matchedLines: restrictive,
    runsFullSbtTest,
  };
}

function computeGeneratedCodeRatioKpi(absRoot, minGeneratedRatioPct) {
  const truthFiles = collectFiles(join(absRoot, 'truth'), ['.yaml', '.yml', '.ears']);
  const genProdFiles = collectFiles(join(absRoot, 'generated-scaffold/scala'), ['.scala']);
  const hwProdFiles = collectFiles(join(absRoot, 'handwritten/scala'), ['.scala']);
  const genTestFiles = collectFiles(join(absRoot, 'generated-tests/scala'), ['.scala']);
  const hwTestFiles = collectFiles(join(absRoot, 'handwritten/test'), ['.scala']);
  const e2eFiles = collectFiles(join(absRoot, 'local-e2e'), ['.sh', '.sql', '.conf', '.yml', '.yaml']);

  const truthLoc = countLoc(truthFiles);
  const genProdLoc = countLoc(genProdFiles);
  const hwProdLoc = countLoc(hwProdFiles);
  const genTestLoc = countLoc(genTestFiles);
  const hwTestLoc = countLoc(hwTestFiles);
  const e2eLoc = countLoc(e2eFiles);

  const totalGenLoc = genProdLoc + genTestLoc;
  const totalGovernedLoc = totalGenLoc + hwProdLoc + hwTestLoc + e2eLoc;
  const generatedRatioPct = totalGovernedLoc > 0 ? Number(((totalGenLoc / totalGovernedLoc) * 100).toFixed(2)) : 0;
  const prodHandwrittenRatioPct = (genProdLoc + hwProdLoc) > 0 ? Number(((hwProdLoc / (genProdLoc + hwProdLoc)) * 100).toFixed(2)) : 0;
  const codeLeverage = truthLoc > 0 ? Number((totalGenLoc / truthLoc).toFixed(2)) : 0;
  return {
    genTestFiles,
    hwTestFiles,
    kpi: {
      passed: generatedRatioPct >= minGeneratedRatioPct,
      generatedRatioPct,
      prodHandwrittenRatioPct,
      codeLeverage,
      counts: {
        truthFiles: truthFiles.length, truthLoc,
        genProdFiles: genProdFiles.length, genProdLoc,
        hwProdFiles: hwProdFiles.length, hwProdLoc,
        genTestFiles: genTestFiles.length, genTestLoc,
        hwTestFiles: hwTestFiles.length, hwTestLoc,
        e2eLoc,
      },
    },
  };
}

function computeCiExecutionKpi(absRoot, ciWorkflowFile, junitDir, genTestFiles, hwTestFiles) {
  const ciPath = ciWorkflowFile ? resolve(ciWorkflowFile) : join(absRoot, '.github/workflows/ci.yml');
  const ciAudit = auditCiWorkflow(ciPath);
  const defaultJunitCandidates = [
    join(absRoot, 'target/test-reports'),
    join(absRoot, 'generated-scaffold/target/test-reports'),
  ];
  const effectiveJunitDir = junitDir
    ? resolve(junitDir)
    : defaultJunitCandidates.find(d => existsSync(d));
  const junit = parseJunitReports(effectiveJunitDir);
  const totalSpecFiles = genTestFiles.filter(f => f.endsWith('Spec.scala')).length + hwTestFiles.filter(f => f.endsWith('Spec.scala')).length;
  const passed = (!ciAudit.present || (!ciAudit.hasRestrictiveTestOnly && ciAudit.runsFullSbtTest))
    && (!junit || (junit.failures === 0 && junit.errors === 0));
  return {
    passed,
    ciWorkflowPresent: ciAudit.present,
    runsFullSbtTest: ciAudit.runsFullSbtTest,
    hasRestrictiveTestOnly: ciAudit.hasRestrictiveTestOnly,
    restrictiveLines: ciAudit.matchedLines,
    totalSpecFiles,
    junit,
  };
}

function computeAggregateAxiomKpi(canonical) {
  const aggregates = [];
  const behs = canonical?.behaviors ?? [];
  for (const agg of canonical?.structures?.aggregates ?? []) {
    const aggBehs = behs.filter(b => b.layer === 'domain'
      && (!agg.subdomain || !b.subdomain || b.subdomain === agg.subdomain)
      && (b.target === agg.name || String(b.target ?? '').startsWith(`${agg.name}.`)));
    const ruleCount = aggBehs.reduce((sum, b) => sum + (b.rules?.length ?? 0), 0);
    const axiomIds = new Set();
    for (const b of aggBehs) {
      for (const ax of b.axioms ?? []) {
        if (ax.kind === 'invariant') axiomIds.add(ax.canonicalExpr ?? ax.id);
      }
    }
    aggregates.push({ name: agg.name, sliceCount: aggBehs.length, ruleCount, axiomCount: axiomIds.size, deadlineCount: (agg.deadlines ?? []).length });
  }
  const zeroAxiomAggregates = aggregates.filter(a => a.axiomCount === 0).map(a => a.name);
  const coveragePct = aggregates.length > 0 ? Number((((aggregates.length - zeroAxiomAggregates.length) / aggregates.length) * 100).toFixed(2)) : 0;
  return {
    passed: aggregates.length > 0 && zeroAxiomAggregates.length === 0,
    coveragePct,
    totalAggregates: aggregates.length,
    coveredAggregates: aggregates.length - zeroAxiomAggregates.length,
    zeroAxiomAggregates,
    totalDeadlines: aggregates.reduce((s, a) => s + a.deadlineCount, 0),
    aggregates,
  };
}

function checkEvidenceThreshold(issues, { actual, min, requireEvidence, missingMsg, lowMsg }) {
  if (requireEvidence && actual === null) issues.push(missingMsg);
  else if (actual !== null && actual < min) issues.push(lowMsg(actual, min));
}

function formatActiveMutSummary(mut, includeHandwrittenExtras = false) {
  if (!mut || mut.skipped) return null;
  if (!includeHandwrittenExtras) return { total: mut.total, killed: mut.killed, killRate: mut.killRate };
  return {
    filesSampled: mut.filesSampled ?? null,
    total: mut.total,
    killed: mut.killed,
    killRate: mut.killRate,
    survived: mut.survived ?? [],
  };
}

function collectHandwrittenQualityIssues({ hwStmtPct, domainMutKillRate, hwMutKillRate, driftRec, opts }) {
  const issues = [];
  checkEvidenceThreshold(issues, {
    actual: hwStmtPct, min: opts.minHandwrittenCoveragePct, requireEvidence: opts.requireEvidence,
    missingMsg: 'Missing handwritten Scoverage evidence (scoverage.xml not found or contains no handwritten files)',
    lowMsg: (a, m) => `Handwritten Scoverage statement coverage ${a}% < ${m}%`,
  });
  checkEvidenceThreshold(issues, {
    actual: domainMutKillRate, min: opts.minDomainMutationKillRate, requireEvidence: opts.requireEvidence,
    missingMsg: 'Missing domain mutation gate evidence (run verify-v2/check-v2 with --mutation-gate)',
    lowMsg: (a, m) => `Domain mutation kill rate ${a}% < ${m}%`,
  });
  checkEvidenceThreshold(issues, {
    actual: hwMutKillRate, min: opts.minHandwrittenMutationKillRate, requireEvidence: opts.requireEvidence,
    missingMsg: 'Missing handwritten mutation gate evidence (run verify-v2/check-v2 with --handwritten-mutation-gate)',
    lowMsg: (a, m) => `Handwritten mutation kill rate ${a}% < ${m}%`,
  });
  if (driftRec && !driftRec.passed) issues.push(`Counterparty fixture drift detected (${driftRec.driftCount ?? 1} drift(s))`);
  return issues;
}

function computeHandwrittenQualityKpi(absRoot, verifyRec, driftRec, opts) {
  const resolvedScov = findFirstScoverage(absRoot, opts.scoverageFile);
  const scov = resolvedScov ? parseScoverageXml(readFileSync(resolvedScov, 'utf8')) : null;
  const domainMutation = formatActiveMutSummary(verifyRec?.mutationCheck?.scala ?? null, false);
  const handwrittenMutation = formatActiveMutSummary(verifyRec?.mutationCheck?.handwritten ?? null, true);
  const hw = scov?.handwritten ?? {};
  const hwStmtPct = hw.statementPct ?? null;
  const hwBranchPct = hw.branchPct ?? null;
  const issues = collectHandwrittenQualityIssues({
    hwStmtPct,
    domainMutKillRate: domainMutation ? domainMutation.killRate : null,
    hwMutKillRate: handwrittenMutation ? handwrittenMutation.killRate : null,
    driftRec,
    opts,
  });
  return {
    passed: issues.length === 0,
    scoveragePath: resolvedScov ? relative(absRoot, resolvedScov).split(sep).join('/') : null,
    overallStatementPct: scov?.statementPct ?? null,
    overallBranchPct: scov?.branchPct ?? null,
    handwrittenStatementPct: hwStmtPct,
    handwrittenBranchPct: hwBranchPct,
    domainMutation,
    handwrittenMutation,
    issues,
  };
}

function computeReleaseReadinessKpi(canonical, allowUnverifiedExterns) {
  const specifiedStories = new Set((canonical?.behaviors ?? []).filter(b => b.kind === 'story').map(b => b.target));
  const unverifiedExterns = (canonical?.structures?.externContracts ?? [])
    .filter(ec => ec.protocol && (!ec.protocol.verification || ec.protocol.verification.tier === 'unverified'))
    .map(ec => ({ name: ec.name, ownerPort: ec.ownerPort ?? null, transport: ec.protocol.transport, tier: ec.protocol.verification?.tier ?? 'unverified' }));
  const openHotspots = (canonical?.structures?.eventFlow?.hotspots ?? [])
    .filter(h => h.status === 'open')
    .map(h => ({ id: h.id, question: h.question, blocking: Boolean(h.blocking) }));
  const blockingHotspots = openHotspots.filter(h => h.blocking);
  const narrativeOnlyStories = (canonical?.structures?.stories ?? [])
    .filter(st => st.status !== 'deferred' && !st.waiveBehavior && !specifiedStories.has(st.name))
    .map(st => st.name);

  const issues = [];
  if (!allowUnverifiedExterns && unverifiedExterns.length > 0) {
    issues.push(`${unverifiedExterns.length} external protocol(s) remain tier=unverified (${unverifiedExterns.map(e => e.name).join(', ')}); upgrade via coarising-extern-integrate or pass --allow-unverified-externs for MVP/Demo`);
  }
  if (blockingHotspots.length > 0) {
    issues.push(`${blockingHotspots.length} blocking open hotspot(s) remain unresolved (${blockingHotspots.map(h => h.id).join(', ')})`);
  }
  if (narrativeOnlyStories.length > 0) {
    issues.push(`${narrativeOnlyStories.length} story/stories lack compiled *.ears behaviors (${narrativeOnlyStories.join(', ')}); author *.story.ears or mark status: deferred`);
  }
  return {
    passed: issues.length === 0,
    allowUnverifiedExterns,
    unverifiedExterns,
    openHotspots,
    blockingHotspotCount: blockingHotspots.length,
    narrativeOnlyStories,
    issues,
  };
}

function buildSubdomainIsolationEvidence(verifyRec) {
  const si = verifyRec?.subdomainIsolationCheck;
  if (!si?.enabled) return null;
  return {
    passed: Boolean(si.passed),
    checkedFiles: si.checkedCount ?? 0,
    violations: si.violations?.length ?? 0,
    subdomains: (si.subdomains ?? []).map(s => (typeof s === 'string' ? s : s.name)),
  };
}

function buildScorecardEvidencePack(canonical, verifyRec, driftRec) {
  const vs = canonical?.verificationSummary ?? {};
  const mc = verifyRec?.manifestCheck ?? {};
  const oc = verifyRec?.onionCheck ?? {};
  const subdomainIsolation = buildSubdomainIsolationEvidence(verifyRec);
  return {
    behaviors: vs.behaviorCount ?? null,
    deterministicBehaviors: vs.deterministicCount ?? null,
    clozeSlots: vs.clozeCount ?? null,
    lockedManifestFiles: mc.verifiedFiles ?? null,
    manifestPassed: mc.passed ?? null,
    onionCheckedFiles: oc.checkedCount ?? null,
    onionViolations: oc.violations?.length ?? null,
    ...(subdomainIsolation ? { subdomainIsolation } : {}),
    counterpartyFixtures: driftRec
      ? { passed: Boolean(driftRec.passed), matchedCount: driftRec.matchedCount ?? 0, driftCount: driftRec.driftCount ?? 0 }
      : null,
  };
}

function readJsonIfExists(absPath) {
  return absPath && existsSync(absPath) ? JSON.parse(readFileSync(absPath, 'utf8')) : null;
}

export function buildQualityScorecardV2(rawOpts = {}) {
  const opts = {
    canonicalFile: null, verifyFile: null, scoverageFile: null, junitDir: null, ciWorkflowFile: null,
    minGeneratedRatioPct: 85, minHandwrittenCoveragePct: 80, minDomainMutationKillRate: 100,
    minHandwrittenMutationKillRate: 85, allowUnverifiedExterns: false, requireEvidence: false,
    driftFile: null, outJson: null, outMd: null,
    ...rawOpts,
  };
  const absRoot = resolve(opts.rootDir);
  const { genTestFiles, hwTestFiles, kpi: generatedCodeRatio } = computeGeneratedCodeRatioKpi(absRoot, opts.minGeneratedRatioPct);
  const ciExecution = computeCiExecutionKpi(absRoot, opts.ciWorkflowFile, opts.junitDir, genTestFiles, hwTestFiles);
  const canonical = readJsonIfExists(opts.canonicalFile ? resolve(opts.canonicalFile) : join(absRoot, '.truthsrc/canonical-v2.json'));
  const aggregateAxiomCoverage = computeAggregateAxiomKpi(canonical);
  const verifyRec = readJsonIfExists(opts.verifyFile ? resolve(opts.verifyFile) : join(absRoot, '.truthsrc/v2-provenance.json'));
  const driftRec = readJsonIfExists(opts.driftFile ? resolve(opts.driftFile) : null);
  const handwrittenQuality = computeHandwrittenQualityKpi(absRoot, verifyRec, driftRec, opts);
  const releaseReadiness = computeReleaseReadinessKpi(canonical, opts.allowUnverifiedExterns);

  const passed = [generatedCodeRatio, ciExecution, aggregateAxiomCoverage, handwrittenQuality, releaseReadiness].every(k => k.passed);
  const scorecard = {
    schemaVersion: 'co-arising.scorecard-v2/v1',
    generatedAt: new Date().toISOString(),
    canonicalSha256: canonical?.canonicalSha256 ?? null,
    passed,
    thresholds: {
      minGeneratedRatioPct: opts.minGeneratedRatioPct,
      minHandwrittenCoveragePct: opts.minHandwrittenCoveragePct,
      minDomainMutationKillRate: opts.minDomainMutationKillRate,
      minHandwrittenMutationKillRate: opts.minHandwrittenMutationKillRate,
      allowUnverifiedExterns: opts.allowUnverifiedExterns,
      requireEvidence: opts.requireEvidence,
    },
    ...(canonical?.subdomainIsolation?.enabled ? { subdomainIsolation: canonical.subdomainIsolation } : {}),
    evidencePack: buildScorecardEvidencePack(canonical, verifyRec, driftRec),
    kpis: { generatedCodeRatio, ciExecution, aggregateAxiomCoverage, handwrittenQuality, releaseReadiness },
  };

  if (opts.outJson) {
    const absJson = resolve(opts.outJson);
    mkdirSync(dirname(absJson), { recursive: true });
    writeFileSync(absJson, `${JSON.stringify(scorecard, null, 2)}\n`, 'utf8');
  }
  if (opts.outMd) {
    const absMd = resolve(opts.outMd);
    mkdirSync(dirname(absMd), { recursive: true });
    writeFileSync(absMd, renderQualityScorecardMarkdown(scorecard), 'utf8');
  }
  return scorecard;
}

function renderEvidencePackLines(ep, badge) {
  if (!ep) return [];
  const manifestLabel = ep.manifestPassed === null ? 'N/A' : badge(ep.manifestPassed);
  const onionLabel = ep.onionViolations === null
    ? 'N/A'
    : `${ep.onionViolations} violations (${ep.onionCheckedFiles} files)`;
  const out = [
    '## PR Governance Evidence Pack',
    '',
    `- **Z3-Verified Behaviors**: ${ep.behaviors ?? 'N/A'} (${ep.deterministicBehaviors ?? 'N/A'} L1 deterministic, ${ep.clozeSlots ?? 'N/A'} @cloze)`,
    `- **Anti-Tamper Manifest Lock**: ${manifestLabel} (${ep.lockedManifestFiles ?? 'N/A'} locked files)`,
    `- **Onion Architecture DIP**: ${onionLabel}`,
  ];
  if (ep.counterpartyFixtures) {
    out.push(`- **Counterparty Fixture Drift**: **${badge(ep.counterpartyFixtures.passed)}** (${ep.counterpartyFixtures.matchedCount} matched, ${ep.counterpartyFixtures.driftCount} drift)`);
  }
  out.push('');
  return out;
}

export function renderQualityScorecardMarkdown(sc) {
  const k = sc.kpis;
  const badge = ok => (ok ? 'PASS' : 'FAIL');
  const fmtPct = v => (v === null || v === undefined ? 'N/A' : `${v}%`);
  const lines = [
    '# Quality Control Scorecard (co-arising 2.0)',
    '',
    `- **Overall Gate**: **${badge(sc.passed)}**`,
    `- **Canonical SHA-256**: \`${sc.canonicalSha256 ?? 'N/A'}\``,
    `- **Generated At**: ${sc.generatedAt}`,
    '',
    '## Executive Five-KPI Gate Summary',
    '',
    '| KPI | Status | Actual | Threshold |',
    '| :--- | :---: | :--- | :--- |',
    `| 1. Generated Code Ratio | **${badge(k.generatedCodeRatio.passed)}** | ${k.generatedCodeRatio.generatedRatioPct}% (Leverage ${k.generatedCodeRatio.codeLeverage}x; Prod Handwritten ${k.generatedCodeRatio.prodHandwrittenRatioPct}%) | >= ${sc.thresholds.minGeneratedRatioPct}% |`,
    `| 2. CI Effective Execution | **${badge(k.ciExecution.passed)}** | Full \`sbt test\`: ${k.ciExecution.runsFullSbtTest}, Restrictive \`testOnly\`: ${k.ciExecution.hasRestrictiveTestOnly}${k.ciExecution.junit ? ` (JUnit: ${k.ciExecution.junit.tests} tests, ${k.ciExecution.junit.failures} fail)` : ''} | 100% (no whitelist) |`,
    `| 3. Core Aggregate Axiom Coverage | **${badge(k.aggregateAxiomCoverage.passed)}** | ${k.aggregateAxiomCoverage.coveragePct}% (${k.aggregateAxiomCoverage.coveredAggregates}/${k.aggregateAxiomCoverage.totalAggregates}; Deadlines: ${k.aggregateAxiomCoverage.totalDeadlines}) | 100% (0 zero-axiom) |`,
    `| 4. Handwritten Quality Defense | **${badge(k.handwrittenQuality.passed)}** | Scoverage HW: ${fmtPct(k.handwrittenQuality.handwrittenStatementPct)} stmt / ${fmtPct(k.handwrittenQuality.handwrittenBranchPct)} branch · Mut Domain: ${fmtPct(k.handwrittenQuality.domainMutation?.killRate)} · Mut HW: ${fmtPct(k.handwrittenQuality.handwrittenMutation?.killRate)} | HW Stmt >= ${sc.thresholds.minHandwrittenCoveragePct}%, Domain Mut = ${sc.thresholds.minDomainMutationKillRate}%, HW Mut >= ${sc.thresholds.minHandwrittenMutationKillRate}% |`,
    ...(k.releaseReadiness
      ? [`| 5. Release Readiness (Open Debt) | **${badge(k.releaseReadiness.passed)}** | Unverified Externs: ${k.releaseReadiness.unverifiedExterns.length} · Open Hotspots: ${k.releaseReadiness.openHotspots.length} (${k.releaseReadiness.blockingHotspotCount} blocking) · Narrative-Only Stories: ${k.releaseReadiness.narrativeOnlyStories.length} | 0 unverified externs${k.releaseReadiness.allowUnverifiedExterns ? ' (demo waived)' : ''}, 0 blocking hotspots, 0 narrative-only stories |`]
      : []),
    '',
    ...renderEvidencePackLines(sc.evidencePack, badge),
    '## Aggregate Axiom & Deadline Inventory',
    '',
    '| Aggregate | Slices | Rules | Invariant Axioms | Deadlines |',
    '| :--- | :---: | :---: | :---: | :---: |',
    ...k.aggregateAxiomCoverage.aggregates.map(a => `| \`${a.name}\` | ${a.sliceCount} | ${a.ruleCount} | ${a.axiomCount} | ${a.deadlineCount} |`),
    '',
  ];
  const allIssues = [...k.handwrittenQuality.issues, ...(k.releaseReadiness?.issues ?? [])];
  if (allIssues.length > 0) {
    lines.push('## Quality Gate Issues', '');
    for (const iss of allIssues) lines.push(`- ${iss}`);
    lines.push('');
  }
  return lines.join('\n');
}
