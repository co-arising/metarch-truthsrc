// Bidirectional PRD <-> Truth Coverage Gate & Signoff Matrix for co-arising 2.0.
// Closes the gap between raw natural-language PRDs (docs/prd.md) and compiled Truth structures
// via deterministic SHA-256 drift detection, line-range coverage, forward/reverse ref closure,
// and human-readable unmapped-line surfacing (`signoff/prd-coverage.md`).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const VALID_DISPOSITIONS = new Set(['covered', 'deferred', 'out-of-scope']);

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function resolvePrdSourcePath(sourceFile, { projectRoot = null, structuresDir = null } = {}) {
  if (!sourceFile) return null;
  if (isAbsolute(sourceFile)) return existsSync(sourceFile) ? sourceFile : null;
  const candidates = [];
  if (projectRoot) candidates.push(resolve(projectRoot, sourceFile));
  if (structuresDir) {
    let cur = resolve(structuresDir);
    for (let i = 0; i < 6; i += 1) {
      candidates.push(join(cur, sourceFile));
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  candidates.push(resolve(process.cwd(), sourceFile));
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

function isSubstantivePrdLine(rawLine) {
  const t = String(rawLine ?? '').trim();
  if (!t) return false;
  if (/^#{1,6}\s+/u.test(t)) return false;
  if (/^[-*_]{3,}$/u.test(t)) return false;
  if (/^```/u.test(t)) return false;
  if (/^\|[\s:|-]+\|$/u.test(t)) return false;
  if (/^<!--.*-->$/u.test(t)) return false;
  return true;
}

function normalizeRanges(rawRanges) {
  if (!Array.isArray(rawRanges)) return [];
  const out = [];
  for (const r of rawRanges) {
    if (Array.isArray(r) && r.length === 2) {
      const s = Number(r[0]);
      const e = Number(r[1]);
      if (Number.isInteger(s) && Number.isInteger(e) && s >= 1 && e >= s) {
        out.push([s, e]);
      }
    }
  }
  return out;
}

function computePct(matched, total) {
  return total === 0 ? 100 : Number(((matched / total) * 100).toFixed(1));
}

function collectCoveredPrdLines(prd, items, totalLines, sourceFile, diagnostics) {
  const coveredLineSet = new Set();
  for (const item of items) {
    if (!item.lineRange) continue;
    const [start, end] = item.lineRange;
    if (start < 1 || end < start || end > totalLines) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_PRD_LINE_RANGE_OUT_OF_BOUNDS',
        message: `PRD item "${item.id}" lineRange [${start}, ${end}] is out of bounds for "${sourceFile}" (${totalLines} lines)`,
      });
      continue;
    }
    for (let ln = start; ln <= end; ln += 1) coveredLineSet.add(ln);
  }
  for (const [start, end] of normalizeRanges(prd.nonRequirementLines)) {
    for (let ln = start; ln <= Math.min(end, totalLines); ln += 1) coveredLineSet.add(ln);
  }
  return coveredLineSet;
}

function auditPrdSourceFile(prd, items, { projectRoot, structuresDir, gateSeverity, diagnostics }) {
  const sourceFile = prd.sourceFile ?? null;
  const result = {
    sourceFile,
    sourceStatus: 'unlinked',
    actualSha256: null,
    totalSubstantiveLines: 0,
    coveredSubstantiveLines: 0,
    unmappedLines: [],
  };
  if (!sourceFile) return result;

  const resolvedSource = resolvePrdSourcePath(sourceFile, { projectRoot, structuresDir });
  if (!resolvedSource) {
    result.sourceStatus = 'missing';
    diagnostics.push({
      severity: gateSeverity,
      code: 'V2_PRD_SOURCE_DRIFT',
      message: `prdRequirements.sourceFile "${sourceFile}" was not found on disk`,
    });
    return result;
  }

  const rawBuf = readFileSync(resolvedSource);
  result.actualSha256 = sha256Hex(rawBuf);
  if (prd.sourceSha256 && prd.sourceSha256 !== result.actualSha256) {
    result.sourceStatus = 'stale';
    diagnostics.push({
      severity: gateSeverity,
      code: 'V2_PRD_SOURCE_DRIFT',
      message: `PRD source "${sourceFile}" changed (expected sha256=${prd.sourceSha256.slice(0, 12)}, actual=${result.actualSha256.slice(0, 12)}); re-audit prdRequirements and truth/`,
    });
  } else {
    result.sourceStatus = prd.sourceSha256 ? 'current' : 'unpinned';
  }

  const lines = rawBuf.toString('utf8').replace(/\r\n?/gu, '\n').split('\n');
  const coveredLineSet = collectCoveredPrdLines(prd, items, lines.length, sourceFile, diagnostics);
  for (let i = 0; i < lines.length; i += 1) {
    if (!isSubstantivePrdLine(lines[i])) continue;
    result.totalSubstantiveLines += 1;
    if (coveredLineSet.has(i + 1)) {
      result.coveredSubstantiveLines += 1;
    } else {
      result.unmappedLines.push({ line: i + 1, text: lines[i].trim().slice(0, 140) });
    }
  }
  return result;
}

function collectEmittedEventTargets(behaviors) {
  const emittedEventTargets = new Set();
  for (const b of behaviors) {
    if (b.kind !== 'slice') continue;
    const aggName = String(b.target ?? '').split('.')[0];
    const emitActions = (b.rules ?? []).flatMap(r => r.actions ?? []).filter(a => a.kind === 'emit' && a.event);
    for (const act of emitActions) {
      emittedEventTargets.add(act.event);
      if (aggName) emittedEventTargets.add(`${aggName}.${act.event}`);
    }
  }
  return emittedEventTargets;
}

function buildExecutableIndexes(structures, behaviors) {
  const compiledSliceTargets = new Set(behaviors.filter(b => b.kind === 'slice').map(b => b.target));
  const compiledStoryTargets = new Set(behaviors.filter(b => b.kind === 'story').map(b => b.target));
  const emittedEventTargets = collectEmittedEventTargets(behaviors);

  const storiesCoveringUseCase = new Map();
  for (const st of structures.stories ?? []) {
    for (const ucRef of st.coversUseCases ?? []) {
      if (!storiesCoveringUseCase.has(ucRef)) storiesCoveringUseCase.set(ucRef, []);
      storiesCoveringUseCase.get(ucRef).push(st.name);
    }
  }

  return { compiledSliceTargets, compiledStoryTargets, emittedEventTargets, storiesCoveringUseCase };
}

function isUseCaseExecutable(uc, { compiledSliceTargets, compiledStoryTargets, storiesCoveringUseCase }) {
  for (const step of uc.steps ?? []) {
    if (step.aggregate && step.command && compiledSliceTargets.has(`${step.aggregate}.${step.command}`)) {
      return true;
    }
  }
  const covering = [
    ...(storiesCoveringUseCase.get(uc.id) ?? []),
    ...(storiesCoveringUseCase.get(uc.name) ?? []),
  ];
  return covering.some(sName => compiledStoryTargets.has(sName));
}

function isReadModelExecutable(rm, emittedEventTargets) {
  const srcAgg = rm.sourceAggregate ?? '';
  for (const ev of rm.sourceEvents ?? []) {
    if (emittedEventTargets.has(ev) || (srcAgg && emittedEventTargets.has(`${srcAgg}.${ev}`))) {
      return true;
    }
  }
  return false;
}

function registerTruthUnitEntry(unitSpec, ctx) {
  const { kind, name, prdRefs, waivePrdRef, requireRef } = unitSpec;
  const { itemById, refsByPrdId, truthUnits, gateSeverity, diagnostics } = ctx;
  const refs = Array.isArray(prdRefs) ? prdRefs : [];
  for (const ref of refs) {
    if (!itemById.has(ref)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_PRD_UNKNOWN_REF',
        message: `${kind} "${name}" references undeclared PRD requirement "${ref}"`,
      });
    } else {
      refsByPrdId.get(ref).push({ kind, name });
    }
  }
  const orphan = requireRef && refs.length === 0 && !waivePrdRef;
  if (orphan) {
    diagnostics.push({
      severity: gateSeverity,
      code: 'V2_PRD_ORPHAN_TRUTH',
      message: `${kind} "${name}" has neither prdRefs nor waivePrdRef (potential unrequested/gold-plated scope)`,
    });
  }
  truthUnits.push({ kind, name, prdRefs: refs, ...(waivePrdRef ? { waivePrdRef } : {}), orphan });
}

function collectTruthUnitsAndExecMap(structures, execIdx, ctx) {
  const executableByUnitKey = new Map();
  for (const uc of structures.useCases ?? []) {
    const key = uc.id || uc.name;
    executableByUnitKey.set(`useCase:${key}`, isUseCaseExecutable(uc, execIdx));
    registerTruthUnitEntry({ kind: 'useCase', name: key, prdRefs: uc.prdRefs, waivePrdRef: uc.waivePrdRef, requireRef: true }, ctx);
  }
  for (const st of structures.stories ?? []) {
    const hasStoryBehavior = execIdx.compiledStoryTargets.has(st.name);
    const hasDispatchedSlice = (st.dispatches ?? []).some(d => execIdx.compiledSliceTargets.has(String(d)));
    executableByUnitKey.set(`story:${st.name}`, hasStoryBehavior || hasDispatchedSlice);
    registerTruthUnitEntry({ kind: 'story', name: st.name, prdRefs: st.prdRefs, waivePrdRef: st.waivePrdRef, requireRef: true }, ctx);
  }
  for (const rm of structures.readModels ?? []) {
    executableByUnitKey.set(`readModel:${rm.name}`, isReadModelExecutable(rm, execIdx.emittedEventTargets));
    if ((rm.prdRefs ?? []).length > 0 || rm.waivePrdRef) {
      registerTruthUnitEntry({ kind: 'readModel', name: rm.name, prdRefs: rm.prdRefs, waivePrdRef: rm.waivePrdRef, requireRef: false }, ctx);
    }
  }
  for (const hs of structures.eventFlow?.hotspots ?? []) {
    executableByUnitKey.set(`hotspot:${hs.id}`, false);
    if ((hs.prdRefs ?? []).length > 0) {
      registerTruthUnitEntry({ kind: 'hotspot', name: hs.id, prdRefs: hs.prdRefs, waivePrdRef: null, requireRef: false }, ctx);
    }
  }
  return executableByUnitKey;
}

function evaluateForwardItems(items, refsByPrdId, executableByUnitKey, { gateSeverity, diagnostics }) {
  const itemRows = [];
  let coveredTargetCount = 0;
  let coveredMatchedCount = 0;
  let executableMatchedCount = 0;
  let deferredCount = 0;
  let outOfScopeCount = 0;
  const uncoveredIds = [];
  const narrativeOnlyIds = [];

  for (const item of items) {
    const disposition = VALID_DISPOSITIONS.has(item.disposition) ? item.disposition : 'covered';
    const mappedTruth = refsByPrdId.get(item.id) ?? [];
    const hasExecutableBehavior = mappedTruth.some(m => executableByUnitKey.get(`${m.kind}:${m.name}`) === true);
    if (disposition === 'covered') {
      coveredTargetCount += 1;
      if (mappedTruth.length === 0) {
        uncoveredIds.push(item.id);
        diagnostics.push({
          severity: gateSeverity,
          code: 'V2_PRD_UNCOVERED_REQUIREMENT',
          message: `PRD requirement "${item.id}" ("${item.summary || ''}") is marked covered but referenced by 0 Truth units`,
        });
      } else {
        coveredMatchedCount += 1;
        if (hasExecutableBehavior) {
          executableMatchedCount += 1;
        } else {
          narrativeOnlyIds.push(item.id);
          diagnostics.push({
            severity: 'warning',
            code: 'V2_PRD_NARRATIVE_ONLY',
            message: `PRD requirement "${item.id}" ("${item.summary || ''}") is linked only to narrative YAML (${mappedTruth.map(m => `${m.kind}:${m.name}`).join(', ')}) with 0 compiled *.ears behaviors`,
          });
        }
      }
    } else if (disposition === 'deferred') {
      deferredCount += 1;
    } else {
      outOfScopeCount += 1;
    }
    itemRows.push({
      id: item.id,
      section: item.section ?? '',
      summary: item.summary ?? '',
      priority: item.priority ?? 'must',
      disposition,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.lineRange ? { lineRange: item.lineRange } : {}),
      mappedTruth,
      hasExecutableBehavior,
      covered: disposition !== 'covered' || mappedTruth.length > 0,
    });
  }

  return {
    itemRows,
    coveredTargetCount,
    coveredMatchedCount,
    executableMatchedCount,
    deferredCount,
    outOfScopeCount,
    uncoveredIds,
    narrativeOnlyIds,
  };
}

function collectOpenDebtSummary(structures, compiledStoryTargets) {
  const openHotspots = (structures.eventFlow?.hotspots ?? [])
    .filter(h => h.status === 'open')
    .map(h => ({ id: h.id, question: h.question, blocking: Boolean(h.blocking) }));
  const unverifiedExterns = (structures.externContracts ?? [])
    .filter(ec => ec.protocol && (!ec.protocol.verification || ec.protocol.verification.tier === 'unverified'))
    .map(ec => ({ name: ec.name, ownerPort: ec.ownerPort ?? null, transport: ec.protocol.transport, tier: ec.protocol.verification?.tier ?? 'unverified' }));
  const narrativeOnlyStories = (structures.stories ?? [])
    .filter(st => st.status !== 'deferred' && !st.waiveBehavior && !compiledStoryTargets.has(st.name))
    .map(st => st.name);
  return { openHotspots, unverifiedExterns, narrativeOnlyStories };
}

export function evaluatePrdCoverage({
  structures,
  behaviors = [],
  projectRoot = null,
  structuresDir = null,
  strictPrdCoverage = false,
} = {}) {
  const prd = structures?.prdRequirements ?? null;
  if (!prd) {
    return { report: null, diagnostics: [] };
  }

  const diagnostics = [];
  const gateSeverity = strictPrdCoverage ? 'error' : 'warning';
  const items = Array.isArray(prd.items) ? prd.items : [];
  const itemById = new Map();
  for (const item of items) {
    if (item?.id) itemById.set(item.id, item);
  }

  const sourceAudit = auditPrdSourceFile(prd, items, { projectRoot, structuresDir, gateSeverity, diagnostics });

  const refsByPrdId = new Map();
  for (const id of itemById.keys()) refsByPrdId.set(id, []);
  const truthUnits = [];
  const execIdx = buildExecutableIndexes(structures, behaviors);
  const executableByUnitKey = collectTruthUnitsAndExecMap(structures, execIdx, {
    itemById,
    refsByPrdId,
    truthUnits,
    gateSeverity,
    diagnostics,
  });

  const forward = evaluateForwardItems(items, refsByPrdId, executableByUnitKey, { gateSeverity, diagnostics });
  const openDebt = collectOpenDebtSummary(structures, execIdx.compiledStoryTargets);

  const requiredTruthUnits = truthUnits.filter(u => u.kind === 'useCase' || u.kind === 'story');
  const tracedTruthCount = requiredTruthUnits.filter(u => !u.orphan).length;

  const report = {
    schemaVersion: 'co-arising.prd-coverage/v1',
    sourceFile: sourceAudit.sourceFile,
    expectedSha256: prd.sourceSha256 ?? null,
    actualSha256: sourceAudit.actualSha256,
    sourceStatus: sourceAudit.sourceStatus,
    counts: {
      totalItems: items.length,
      coveredTargets: forward.coveredTargetCount,
      coveredMatched: forward.coveredMatchedCount,
      executableMatched: forward.executableMatchedCount,
      narrativeOnly: forward.narrativeOnlyIds.length,
      uncovered: forward.uncoveredIds.length,
      deferred: forward.deferredCount,
      outOfScope: forward.outOfScopeCount,
      requiredTruthUnits: requiredTruthUnits.length,
      tracedTruthUnits: tracedTruthCount,
      orphanTruthUnits: requiredTruthUnits.length - tracedTruthCount,
      totalSubstantiveLines: sourceAudit.totalSubstantiveLines,
      coveredSubstantiveLines: sourceAudit.coveredSubstantiveLines,
      unmappedLineCount: sourceAudit.unmappedLines.length,
    },
    forwardCoveragePct: computePct(forward.coveredMatchedCount, forward.coveredTargetCount),
    executableCoveragePct: computePct(forward.executableMatchedCount, forward.coveredTargetCount),
    reverseCoveragePct: computePct(tracedTruthCount, requiredTruthUnits.length),
    lineCoveragePct: computePct(sourceAudit.coveredSubstantiveLines, sourceAudit.totalSubstantiveLines),
    uncoveredIds: forward.uncoveredIds,
    narrativeOnlyIds: forward.narrativeOnlyIds,
    openDebt,
    items: forward.itemRows,
    truthUnits,
    unmappedLines: sourceAudit.unmappedLines,
  };

  return { report, diagnostics };
}

function formatPrdItemRow(item) {
  const lr = item.lineRange ? `L${item.lineRange[0]}–L${item.lineRange[1]}` : '—';
  let mapped;
  let verifBadge;
  if (item.mappedTruth.length > 0) {
    mapped = item.mappedTruth.map(m => `\`${m.kind}:${m.name}\``).join(', ');
    verifBadge = item.hasExecutableBehavior ? '`EARS+Z3`' : '**NARRATIVE-ONLY**';
  } else if (item.disposition === 'covered') {
    mapped = '**UNCOVERED**';
    verifBadge = '**MISSING**';
  } else {
    mapped = `*(${item.reason || item.disposition})*`;
    verifBadge = `\`${item.disposition}\``;
  }
  return `| \`${item.id}\` | ${item.section || '—'} | ${lr} | ${item.priority} | \`${item.disposition}\` | ${verifBadge} | ${item.summary || '—'} | ${mapped} |`;
}

function formatTruthUnitRow(u) {
  const refs = u.prdRefs.length > 0 ? u.prdRefs.map(r => `\`${r}\``).join(', ') : '—';
  let status = 'traced';
  if (u.orphan) status = '**ORPHAN (missing prdRefs / waivePrdRef)**';
  else if (u.waivePrdRef) status = `waived: \`${u.waivePrdRef}\``;
  return `| ${u.kind} | \`${u.name}\` | ${refs} | ${status} |`;
}

function appendUnmappedLinesSection(lines, unmappedLines) {
  if (unmappedLines.length === 0) return;
  lines.push('', '## 4. Unmapped Substantive PRD Lines (Human Spot-Check for Missed Clauses)', '');
  lines.push('> Review these lines from the original PRD to confirm no requirement clause was accidentally skipped during distillation:', '');
  lines.push('| Line | Excerpt |');
  lines.push('| :---: | :--- |');
  for (const ul of unmappedLines.slice(0, 80)) {
    lines.push(`| L${ul.line} | ${ul.text.replace(/\|/gu, '\\|')} |`);
  }
  if (unmappedLines.length > 80) {
    lines.push(`| … | *(${unmappedLines.length - 80} more unmapped lines omitted)* |`);
  }
}

export function renderSignoffPrdCoverageMarkdown(canonical) {
  const report = canonical?.prdCoverage;
  if (!report) return null;
  const c = report.counts;
  const debt = report.openDebt ?? { openHotspots: [], unverifiedExterns: [], narrativeOnlyStories: [] };
  const lines = [
    `# PRD <-> Truth Bidirectional Coverage Signoff (${canonical.system}/${canonical.context})`,
    '',
    `> Read-only signoff audit generated from Canonical Model v2 (\`canonicalSha256: ${canonical.canonicalSha256.slice(0, 12)}\`).`,
    '',
    '## 1. Coverage Scorecard',
    '',
    '| Metric | Value | Status |',
    '| :--- | :---: | :---: |',
    `| PRD Source File | \`${report.sourceFile || '—'}\` | \`${report.sourceStatus.toUpperCase()}\` |`,
    `| Forward Narrative Coverage (PRD -> Story/UseCase YAML) | ${c.coveredMatched}/${c.coveredTargets} (${report.forwardCoveragePct}%) | ${c.uncovered === 0 ? 'PASS' : `MISSING ${c.uncovered}`} |`,
    `| Executable Behavior Coverage (PRD -> Z3-Verified \`.ears\`) | ${c.executableMatched}/${c.coveredTargets} (${report.executableCoveragePct}%) | ${c.narrativeOnly === 0 ? 'PASS' : `${c.narrativeOnly} NARRATIVE-ONLY`} |`,
    `| Reverse Traceability (Truth -> PRD) | ${c.tracedTruthUnits}/${c.requiredTruthUnits} (${report.reverseCoveragePct}%) | ${c.orphanTruthUnits === 0 ? 'PASS' : `ORPHAN ${c.orphanTruthUnits}`} |`,
    `| Deferred / Out-of-Scope PRD Items | ${c.deferred} deferred · ${c.outOfScope} out-of-scope | RECORDED |`,
    `| PRD Substantive Line Attribution | ${c.coveredSubstantiveLines}/${c.totalSubstantiveLines} (${report.lineCoveragePct}%) | ${c.unmappedLineCount === 0 ? '100% MAPPED' : `${c.unmappedLineCount} UNMAPPED`} |`,
    '',
    '## 1.5 Honest Open-Debt & Release Readiness Ledger',
    '',
    '| Debt Category | Count | Impact & Gate Behavior |',
    '| :--- | :---: | :--- |',
    `| Open Hotspots (\`eventFlow.hotspots\`) | ${debt.openHotspots.length} | Blocking hotspots stop \`compile-v2\`; non-blocking deferred items remain open until signoff |`,
    `| Unverified External Protocols (\`tier: unverified\`) | ${debt.unverifiedExterns.length} | Inner domain/app TDD unblocked; outer adapter & \`scorecard-v2\` release gate require \`counterparty-fixture\` / \`live-probed\` |`,
    `| Narrative-Only Stories (YAML without \`.ears\`) | ${debt.narrativeOnlyStories.length} | Emit 0 code & 0 locked tests until \`.story.ears\` is authored or story is marked \`status: deferred\` |`,
    '',
    '## 2. Forward Matrix (PRD Requirements -> Truth Units)',
    '',
    '| PRD ID | Section | Lines | Priority | Disposition | Verification | Summary | Mapped Truth Units |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- |',
  ];

  for (const item of report.items) lines.push(formatPrdItemRow(item));

  lines.push('', '## 3. Reverse Traceability (Truth Units -> PRD Requirements)', '');
  lines.push('| Kind | Truth Unit | PRD Refs | Waiver / Status |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const u of report.truthUnits) lines.push(formatTruthUnitRow(u));

  appendUnmappedLinesSection(lines, report.unmappedLines);
  lines.push('');
  return lines.join('\n');
}
