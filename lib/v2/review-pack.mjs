// U03 Brownfield Distill Closure & U07 Adversarial Domain-Event Review Pack (OPT-C3).
//
// Deterministically pre-filters compiled canonical-v2.json across completeness,
// exhaustive state-event matrix, feature-map wiring, and ubiquitous-language glossary,
// emitting:
//   1. Pre-debated Human-Verdict ADR Cards (Strict DDD critique + Pragmatic CQRS rebuttal
//      + concrete A/B/C options with consequences).
//   2. Strictly PRD-stripped Round-1 & Round-2 Adversarial Agent Prompt Packets (U07).
//   3. Optional Brownfield Distill Closure Parity Ledger against legacy endpoints/tables (U03).

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildCompletenessReportV2 } from './completeness.mjs';
import { buildStateEventMatrixV2 } from './state-event-matrix.mjs';
import { buildFeatureMapV2 } from './feature-map.mjs';
import { buildGlossaryReportV2 } from './glossary-gate.mjs';

function makeAdrCard(idx, { category, severity, target, strictDddCritique, pragmaticCqrsRebuttal, options }) {
  return {
    cardId: `ADR-${String(idx).padStart(2, '0')}`,
    category,
    severity,
    target,
    strictDddCritique,
    pragmaticCqrsRebuttal,
    options,
    verdict: 'PENDING_HUMAN',
  };
}

function collectUnboundedCollectionCards(aggregates, rawCards) {
  for (const agg of aggregates) {
    const colFields = (agg.stateFields ?? [])
      .filter(f => f.resolvedType?.kind === 'map' || f.resolvedType?.kind === 'sequence')
      .map(f => `${f.name}:${f.resolvedType.kind}`);
    if (colFields.length === 0) continue;
    rawCards.push({
      category: 'unbounded-collection-state',
      severity: colFields.length >= 2 ? 'high' : 'medium',
      target: agg.name,
      strictDddCritique: `Aggregate "${agg.name}" embeds collection state field(s) [${colFields.join(', ')}] which risk hot-key contention and unbounded snapshot growth.`,
      pragmaticCqrsRebuttal: `Splitting "${agg.name}" may break single-aggregate transactional invariants or require a Saga if cardinality is already bounded per batch/window.`,
      options: [
        { key: 'A', label: 'ACCEPT_REFACTOR', consequence: 'Split per-item child aggregate or bound collection size via explicit domain axiom.' },
        { key: 'B', label: 'WAIVE_WITH_RATIONALE', consequence: 'Keep embedded collection and record explicit bounded-cardinality rationale in truth/.' },
        { key: 'C', label: 'DEFER_TO_BACKLOG', consequence: 'Monitor snapshot payload size in production before splitting event streams.' },
      ],
    });
  }
}

function collectZeroFoldNoiseCards(aggregates, stateMatrix, rawCards) {
  const aggFoldCount = new Map();
  for (const m of stateMatrix.machines ?? []) {
    const missing = (m.eventFolds ?? []).filter(ef => ef.foldKind === 'missing-fold').map(ef => ef.event);
    if (missing.length > 0) {
      const prev = aggFoldCount.get(m.aggregate) ?? new Set();
      for (const ev of missing) prev.add(ev);
      aggFoldCount.set(m.aggregate, prev);
    }
  }
  for (const agg of aggregates) {
    const missingSet = aggFoldCount.get(agg.name);
    if (!missingSet || missingSet.size === 0) continue;
    const list = [...missingSet].sort();
    rawCards.push({
      category: 'event-fold-noise',
      severity: list.length >= 3 ? 'high' : 'medium',
      target: `${agg.name} (${list.slice(0, 4).join(', ')})`,
      strictDddCritique: `${list.length} event(s) on "${agg.name}" never fold aggregate state (${list.slice(0, 4).join(', ')}); check whether transport/polling steps leaked into domain events.`,
      pragmaticCqrsRebuttal: 'Audit milestones or external choreography triggers intentionally emit 0-fold events; deleting or renaming persisted events requires event-store upcasters.',
      options: [
        { key: 'A', label: 'ACCEPT_REFACTOR', consequence: 'Add missing post: fold assignments or move transport ticks into application/orchestration layer.' },
        { key: 'B', label: 'WAIVE_WITH_RATIONALE', consequence: 'Retain as explicit audit/trigger milestones and document via event waiver or fold comment.' },
        { key: 'C', label: 'DEFER_TO_BACKLOG', consequence: 'Track in backlog; preserve current wire schema until upcaster window.' },
      ],
    });
  }
}

function collectLifecycleGapCards(stateMatrix, rawCards) {
  for (const m of stateMatrix.machines ?? []) {
    const s = m.summary;
    const issues = [];
    if (s.unhandledReachableCells > 0) issues.push(`${s.unhandledReachableCells} unhandled reachable State×Command cell(s)`);
    if (s.unreachableStateCount > 0) issues.push(`${s.unreachableStateCount} unreachable state(s)`);
    if (s.suspiciousDeadEndCount > 0) issues.push(`${s.suspiciousDeadEndCount} non-terminal dead-end state(s)`);
    if (issues.length === 0) continue;
    rawCards.push({
      category: 'lifecycle-asymmetry-or-gap',
      severity: s.unhandledReachableCells > 0 ? 'high' : 'medium',
      target: `${m.aggregate}.${m.stateField}`,
      strictDddCritique: `State machine "${m.aggregate}.${m.stateField}" has ${issues.join(', ')}, risking silent runtime rejects or trapped entities.`,
      pragmaticCqrsRebuttal: 'Some terminal/legacy states or intentionally asymmetric timeout paths are business-approved; blindly forcing transitions can violate domain invariants.',
      options: [
        { key: 'A', label: 'ACCEPT_REFACTOR', consequence: 'Add explicit EARS rules/folds or prune dead enum values in structures/*.yaml.' },
        { key: 'B', label: 'WAIVE_WITH_RATIONALE', consequence: 'Confirm intentional terminal/asymmetric states and lock the decision in truth/.' },
        { key: 'C', label: 'DEFER_TO_BACKLOG', consequence: 'Leave read-only diagnostic open until next slice iteration.' },
      ],
    });
  }
}

function collectReadModelAndGlossaryCards(featureMap, glossaryReport, rawCards) {
  const blocked = (featureMap.demoPlan ?? []).filter(step => step.status !== 'runnable');
  if (blocked.length > 0) {
    rawCards.push({
      category: 'readmodel-readback-gap',
      severity: 'medium',
      target: blocked.slice(0, 4).map(b => b.story).join(', '),
      strictDddCritique: `${blocked.length} write-then-read demo step(s) lack a verifiable ReadModel query route or updated projection.`,
      pragmaticCqrsRebuttal: 'Headless batch/background policies or write-only intake endpoints may not require an interactive query endpoint.',
      options: [
        { key: 'A', label: 'ACCEPT_REFACTOR', consequence: 'Expose ReadModel query route and declare stories[].readsViews for human read-before-act.' },
        { key: 'B', label: 'WAIVE_WITH_RATIONALE', consequence: 'Document readModels[].rationale or mark story headless/internal-only.' },
        { key: 'C', label: 'DEFER_TO_BACKLOG', consequence: 'Defer interactive read-back route to a follow-up UI slice.' },
      ],
    });
  }

  for (const d of (glossaryReport.drifts ?? []).filter(x => x.severity === 'error')) {
    rawCards.push({
      category: 'ubiquitous-language-drift',
      severity: 'high',
      target: d.term,
      strictDddCritique: d.detail,
      pragmaticCqrsRebuttal: 'Unifying field types across API VOs and domain commands may require a versioned wire contract or DTO adapter.',
      options: [
        { key: 'A', label: 'ACCEPT_REFACTOR', consequence: 'Align domain & VO type/vocabulary under one canonical ubiquitous term.' },
        { key: 'B', label: 'WAIVE_WITH_RATIONALE', consequence: 'Rename one side to distinguish the distinct business concept explicitly.' },
        { key: 'C', label: 'DEFER_TO_BACKLOG', consequence: 'Keep adapter conversion until breaking API version.' },
      ],
    });
  }
}

function normalizeToken(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/gu, '');
}

function computeBrownfieldParity(canonical, legacyManifest) {
  if (!legacyManifest || typeof legacyManifest !== 'object') return null;
  const structs = canonical?.structures ?? {};
  const truthEndpoints = new Set();
  for (const p of structs.ports ?? []) {
    for (const op of p.operations ?? []) {
      if (op.http?.path) truthEndpoints.add(normalizeToken(op.http.path));
      truthEndpoints.add(normalizeToken(`${p.name}.${op.name}`));
      truthEndpoints.add(normalizeToken(op.name));
    }
  }
  const truthModels = new Set([
    ...(structs.aggregates ?? []).map(a => normalizeToken(a.name)),
    ...(structs.readModels ?? []).map(rm => normalizeToken(rm.name)),
    ...(structs.materializedViews ?? []).map(mv => normalizeToken(mv.name)),
  ]);

  const legacyEndpoints = Array.isArray(legacyManifest.endpoints) ? legacyManifest.endpoints.map(String) : [];
  const legacyTables = Array.isArray(legacyManifest.tables) ? legacyManifest.tables.map(String) : [];

  const mappedEndpoints = legacyEndpoints.filter(ep => truthEndpoints.has(normalizeToken(ep)));
  const unmappedEndpoints = legacyEndpoints.filter(ep => !truthEndpoints.has(normalizeToken(ep)));
  const mappedTables = legacyTables.filter(tb => truthModels.has(normalizeToken(tb)));
  const unmappedTables = legacyTables.filter(tb => !truthModels.has(normalizeToken(tb)));

  const totalItems = legacyEndpoints.length + legacyTables.length;
  const mappedItems = mappedEndpoints.length + mappedTables.length;
  const parityPct = totalItems === 0 ? 100 : Math.round((mappedItems / totalItems) * 10000) / 100;

  return {
    legacyEndpointCount: legacyEndpoints.length,
    mappedEndpointCount: mappedEndpoints.length,
    unmappedEndpoints,
    legacyTableCount: legacyTables.length,
    mappedTableCount: mappedTables.length,
    unmappedTables,
    parityPct,
    closureReady: unmappedEndpoints.length === 0 && unmappedTables.length === 0,
  };
}

function buildAdversarialPrompts(system, context, adrCards) {
  const cardIds = adrCards.map(c => `${c.cardId}:${c.target}`).join(', ') || 'none';
  return {
    round1ReviewerA: [
      `Role: Strict DDD & EventStorming Purist reviewing ${system}/${context}.`,
      'Inputs ONLY (strictly PRD-stripped): signoff/blind-prd-draft.md, signoff/completeness-report.md, signoff/state-event-matrix.md, signoff/feature-map.md, signoff/glossary-report.md.',
      `Pre-filtered ADR cards to inspect: ${cardIds}.`,
      'Output structured findings with { Target, Category, Claim, CanCloseWithoutHuman: yes-deterministic | yes-agent-consensus | no-human-required }.',
    ].join('\n'),
    round1ReviewerB: [
      `Role: Pragmatic CQRS/ES Production Architect reviewing ${system}/${context}.`,
      'Inputs ONLY (strictly PRD-stripped): same blind signoff packet.',
      `Pre-filtered ADR cards to inspect: ${cardIds}.`,
      'Focus on aggregate sizing, transactional invariants, read-your-writes consistency, authz/IDOR boundaries, and event-store evolution.',
    ].join('\n'),
    round2Rebuttal: [
      'Role: Mandatory Adversarial Cross-Review (Round 2).',
      'Challenge EVERY peer finding marked yes-deterministic or yes-agent-consensus.',
      'Hunt specifically for hidden business invariants, security/IDOR risks, 1:N fan-out cardinality errors, and persisted event-store breaking changes.',
      'Any challenged item MUST escalate to a Pre-Debated Human-Verdict ADR Card; zero automatic truth/ mutations permitted.',
    ].join('\n'),
  };
}

function compareRawCards(a, b) {
  if (a.severity !== b.severity) {
    return a.severity === 'high' ? -1 : 1;
  }
  return a.category.localeCompare(b.category) || a.target.localeCompare(b.target);
}

export function buildReviewPackV2(canonical, { legacyManifest = null } = {}) {
  const doc = canonical ?? {};
  const system = doc.system ?? 'unknown';
  const context = doc.context ?? doc.subdomain ?? 'core';
  const completeness = buildCompletenessReportV2(doc);
  const stateMatrix = buildStateEventMatrixV2(doc);
  const featureMap = buildFeatureMapV2(doc);
  const glossary = buildGlossaryReportV2(doc);

  const rawCards = [];
  const aggregates = doc.structures?.aggregates ?? [];
  collectUnboundedCollectionCards(aggregates, rawCards);
  collectZeroFoldNoiseCards(aggregates, stateMatrix, rawCards);
  collectLifecycleGapCards(stateMatrix, rawCards);
  collectReadModelAndGlossaryCards(featureMap, glossary, rawCards);

  rawCards.sort(compareRawCards);
  const adrCards = rawCards.map((c, i) => makeAdrCard(i + 1, c));
  const brownfieldClosure = computeBrownfieldParity(doc, legacyManifest);

  return {
    schemaVersion: 'co-arising.review-pack/v1',
    readOnly: true,
    system,
    context,
    canonicalSha256: doc.canonicalSha256 ?? null,
    summary: {
      adrCardCount: adrCards.length,
      highSeverityCards: adrCards.filter(c => c.severity === 'high').length,
      mediumSeverityCards: adrCards.filter(c => c.severity === 'medium').length,
      completenessGaps: completeness.summary?.totalGaps ?? 0,
      stateMatrixGaps: stateMatrix.summary?.totalNamedGaps ?? 0,
      glossaryErrors: glossary.summary?.errorCount ?? 0,
      brownfieldParityPct: brownfieldClosure ? brownfieldClosure.parityPct : null,
      brownfieldClosureReady: brownfieldClosure ? brownfieldClosure.closureReady : null,
    },
    adrCards,
    brownfieldClosure,
    adversarialPrompts: buildAdversarialPrompts(system, context, adrCards),
  };
}

export function renderReviewPackMarkdownV2(pack) {
  const s = pack.summary;
  const lines = [
    `# Adversarial Review & Human-Verdict ADR Pack: ${pack.system}/${pack.context}`,
    '',
    `> Schema: \`${pack.schemaVersion}\` | canonicalSha256: \`${pack.canonicalSha256 ?? 'n/a'}\``,
    '',
    '## Executive Summary',
    '',
    '| Metric | Value |',
    '| :--- | ---: |',
    `| Pre-Debated ADR Cards | ${s.adrCardCount} (${s.highSeverityCards} high, ${s.mediumSeverityCards} medium) |`,
    `| Layer 1 Completeness Gaps | ${s.completenessGaps} |`,
    `| Layer 3 State-Matrix Gaps | ${s.stateMatrixGaps} |`,
    `| U02 Glossary Drift Errors | ${s.glossaryErrors} |`,
    ...(s.brownfieldParityPct !== null ? [`| U03 Brownfield Closure Parity | ${s.brownfieldParityPct}% (ready=${s.brownfieldClosureReady}) |`] : []),
    '',
  ];

  if (pack.adrCards.length > 0) {
    lines.push('## Human-Verdict ADR Cards', '');
    for (const c of pack.adrCards) {
      lines.push(`### ${c.cardId} [\`${c.severity}\`] \`${c.category}\` — ${c.target}`, '');
      lines.push(`- **Strict DDD Critique (Reviewer A)**: ${c.strictDddCritique}`);
      lines.push(`- **Pragmatic CQRS Rebuttal (Reviewer B)**: ${c.pragmaticCqrsRebuttal}`);
      lines.push(`- **Status**: \`${c.verdict}\``);
      for (const opt of c.options) {
        lines.push(`  - **Option ${opt.key} (\`${opt.label}\`)**: ${opt.consequence}`);
      }
      lines.push('');
    }
  } else {
    lines.push('## Human-Verdict ADR Cards', '', 'No pre-filtered architectural ADR cards raised.', '');
  }

  if (pack.brownfieldClosure) {
    const bc = pack.brownfieldClosure;
    lines.push('## U03 Brownfield Distill Closure Ledger', '');
    lines.push(`- Endpoints mapped: ${bc.mappedEndpointCount}/${bc.legacyEndpointCount} (unmapped: ${bc.unmappedEndpoints.join(', ') || 'none'})`);
    lines.push(`- Tables mapped: ${bc.mappedTableCount}/${bc.legacyTableCount} (unmapped: ${bc.unmappedTables.join(', ') || 'none'})`);
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export function renderReviewPackHumanV2(pack) {
  const s = pack.summary;
  const lines = [
    `[REVIEW-PACK] ${pack.system}/${pack.context} | adrCards=${s.adrCardCount} (high=${s.highSeverityCards}, medium=${s.mediumSeverityCards}) | glossaryErrors=${s.glossaryErrors} | stateMatrixGaps=${s.stateMatrixGaps}`,
  ];
  if (s.brownfieldParityPct !== null) {
    lines.push(`  brownfield-closure: parity=${s.brownfieldParityPct}% ready=${s.brownfieldClosureReady}`);
  }
  for (const c of pack.adrCards.slice(0, 8)) {
    lines.push(`  - ${c.cardId} [${c.severity}] ${c.category} :: ${c.target}`);
  }
  return lines.join('\n');
}

export function writeReviewPackFiles(pack, { outJson = null, outMd = null } = {}) {
  const written = {};
  if (outJson) {
    mkdirSync(dirname(outJson), { recursive: true });
    writeFileSync(outJson, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
    written.outJson = outJson;
  }
  if (outMd) {
    mkdirSync(dirname(outMd), { recursive: true });
    writeFileSync(outMd, renderReviewPackMarkdownV2(pack), 'utf8');
    written.outMd = outMd;
  }
  return written;
}
