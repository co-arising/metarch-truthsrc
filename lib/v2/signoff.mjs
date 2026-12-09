// Human-friendly read-only Signoff documentation emitter for co-arising 2.0.
// Separates PM signoff artifacts (`signoff/`) from CQRS Read Model projections (`readModels`).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildAtlasBundle, emitDiagramBundleFiles } from './diagrams.mjs';
import { renderAtlasHtml } from './atlas-viewer.mjs';
import { renderSignoffPrdCoverageMarkdown } from './prd-coverage.mjs';
import { buildCompletenessReportV2, writeCompletenessReportFiles } from './completeness.mjs';
import {
  buildBlindBackTranslationPacketV2,
  renderBlindBackTranslationMarkdownV2,
} from './back-translation.mjs';
import { buildStateEventMatrixV2, writeStateEventMatrixFiles } from './state-event-matrix.mjs';
import { buildGlossaryReportV2, writeGlossaryReportFiles } from './glossary-gate.mjs';
import { buildFeatureMapV2, writeFeatureMapFiles } from './feature-map.mjs';

function sanitizeMermaidId(raw) {
  return String(raw ?? 'Actor').replace(/[^A-Za-z0-9_]/gu, '_');
}

function registerUseCaseStepParticipants(step, register) {
  if (step.actor) register(step.actor, step.actor);
  if (step.aggregate) register(step.aggregate, step.aggregate);
  if (step.pipeline) register(`pipeline_${step.pipeline}`, `Pipeline:${step.pipeline}`);
  for (const v of step.updatesViews ?? []) register(`view_${v}`, `View:${v}`);
  if (step.readsView) register(`view_${step.readsView}`, `View:${step.readsView}`);
}

function resolveUseCaseStepTarget(step, register) {
  if (step.aggregate) return register(step.aggregate, step.aggregate);
  if (step.pipeline) return register(`pipeline_${step.pipeline}`, `Pipeline:${step.pipeline}`);
  return register('Application', 'Application');
}

function formatUseCaseStepLabel(step) {
  const labelParts = [];
  if (step.port) labelParts.push(step.port);
  if (step.command) labelParts.push(step.command);
  if (labelParts.length === 0) labelParts.push(step.intent || step.id || 'step');
  return labelParts.join(' -> ');
}

function renderUseCaseStepMermaid(step, defaultActor, register) {
  const lines = [];
  const actorLabel = step.actor ?? defaultActor ?? 'System';
  const from = register(actorLabel, actorLabel);
  if (step.readsView) {
    const viewId = register(`view_${step.readsView}`, `View:${step.readsView}`);
    lines.push(`  ${from}->>${viewId}: query ${step.readsView}`);
  }
  const target = resolveUseCaseStepTarget(step, register);
  lines.push(`  ${from}->>${target}: ${formatUseCaseStepLabel(step)}`);
  for (const ev of step.emissions ?? []) {
    lines.push(`  ${target}-->>${from}: emit ${ev}`);
    for (const v of step.updatesViews ?? []) {
      const viewId = register(`view_${v}`, `View:${v}`);
      lines.push(`  ${target}->>${viewId}: project ${ev}`);
    }
  }
  return lines;
}

function renderUseCaseMermaid(uc) {
  const lines = ['```mermaid', 'sequenceDiagram'];
  const participants = new Map();
  const register = (id, label) => {
    const key = sanitizeMermaidId(id);
    if (!participants.has(key)) participants.set(key, label || id);
    return key;
  };

  if (uc.actor) register(uc.actor, uc.actor);
  for (const step of uc.steps ?? []) {
    registerUseCaseStepParticipants(step, register);
  }
  for (const [id, label] of participants) {
    lines.push(`  participant ${id} as ${label}`);
  }
  for (const step of uc.steps ?? []) {
    lines.push(...renderUseCaseStepMermaid(step, uc.actor, register));
  }
  lines.push('```');
  return lines.join('\n');
}

function renderJourneysSection(journeys) {
  if (journeys.length === 0) return [];
  const lines = ['## User Journeys (Story Mapping)', ''];
  for (const j of journeys) {
    lines.push(`### ${j.name} (\`${j.id}\`)`);
    if (j.persona) lines.push(`- **Persona**: ${j.persona}`);
    if (j.goal) lines.push(`- **Goal**: ${j.goal}`);
    if (j.release) lines.push(`- **Release**: ${j.release}`);
    lines.push('');
    if ((j.stages ?? []).length > 0) {
      lines.push('| Stage | Stories | Use Cases | Screens |');
      lines.push('| :--- | :--- | :--- | :--- |');
      for (const st of j.stages) {
        lines.push(`| ${st.name} | ${(st.stories ?? []).join(', ') || '—'} | ${(st.useCases ?? []).join(', ') || '—'} | ${(st.screens ?? []).join(', ') || '—'} |`);
      }
      lines.push('');
    }
  }
  return lines;
}

function renderStoriesSection(stories) {
  if (stories.length === 0) return [];
  const lines = [
    '## User Stories',
    '',
    '| Story | Role | Goal | So That | Covers Use Cases |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const st of stories) {
    lines.push(`| ${st.name} | ${st.role || '—'} | ${st.goal || st.description || '—'} | ${st.soThat || '—'} | ${(st.coversUseCases ?? []).join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderUseCaseItem(uc) {
  const lines = [
    `### ${uc.name} (\`${uc.id}\`)`,
    `- **Actor**: ${uc.actor || '—'}${uc.beneficiary ? ` (Beneficiary: ${uc.beneficiary})` : ''}`,
  ];
  if (uc.intent) lines.push(`- **Intent**: ${uc.intent}`);
  if ((uc.prdRefs ?? []).length > 0) lines.push(`- **PRD Refs**: ${uc.prdRefs.join(', ')}`);
  if ((uc.readEvidence ?? []).length > 0) lines.push(`- **Observed Read Models**: ${uc.readEvidence.join(', ')}`);
  lines.push('');
  if ((uc.steps ?? []).length > 0) {
    lines.push(renderUseCaseMermaid(uc), '');
  }
  if ((uc.extensions ?? []).length > 0) {
    lines.push('**Exception / Extension Flows:**', '');
    for (const ext of uc.extensions) {
      lines.push(`- **When**: ${ext.condition} → ${ext.behavior}`);
    }
    lines.push('');
  }
  return lines;
}

function renderUseCasesSection(useCases) {
  if (useCases.length === 0) return [];
  const lines = ['## Use Cases & End-to-End Flows', ''];
  for (const uc of useCases) {
    lines.push(...renderUseCaseItem(uc));
  }
  return lines;
}

function renderPipelinesSection(pipelines) {
  if (pipelines.length === 0) return [];
  const lines = [
    '## Durable Execution Pipelines',
    '',
    '| Pipeline | Steps | Sagas |',
    '| :--- | :--- | :--- |',
  ];
  for (const pl of pipelines) {
    const sagas = (pl.steps ?? []).map(s => s.invokeSaga).filter(Boolean);
    lines.push(`| ${pl.name} (\`${pl.id}\`) | ${(pl.steps ?? []).length} | ${sagas.join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

export function renderSignoffUseCasesMarkdown(canonical) {
  const lines = [
    `# Business Signoff — User Stories, Journeys & Use Cases (${canonical.system}/${canonical.context})`,
    '',
    `> Read-only signoff document generated from Canonical Model v2 (\`canonicalSha256: ${canonical.canonicalSha256.slice(0, 12)}\`).`,
    '',
    ...renderJourneysSection(canonical.structures.journeys ?? []),
    ...renderStoriesSection(canonical.structures.stories ?? []),
    ...renderUseCasesSection(canonical.structures.useCases ?? []),
    ...renderPipelinesSection(canonical.structures.pipelines ?? []),
  ];
  return lines.join('\n');
}

function formatCoverageRow(label, items) {
  const list = items ?? [];
  return `| ${label} | ${list.length} | ${list.join(', ') || '—'} |`;
}

function renderLineageCoverageSection(cov) {
  const rows = [
    ['Unspecified Commands', cov.unspecifiedCommands],
    ['Unemitted Events', cov.unemittedEvents],
    ['Unused `produces`', cov.unusedProduces],
    ['Unconsumed Numeric Event Fields', cov.unconsumedNumericEventFields],
    ['Unconsumed Event Fields (Total)', cov.unconsumedEventFields],
    ['Unconsumed Nested Event Fields (VO/Record)', cov.unconsumedNestedEventFields],
    ['Dead State Fields (Neither Read Nor Written)', cov.deadStateFields],
    ['Write-Only State Fields', cov.writeOnlyStateFields],
    ['Unwritten State Fields', cov.unwrittenStateFields],
    ['Dead Nested State Fields (VO/Record)', cov.deadNestedStateFields],
    ['Write-Only Nested State Fields (VO/Record)', cov.writeOnlyNestedStateFields],
    ['Unwritten Nested State Fields (VO/Record)', cov.unwrittenNestedStateFields],
    ['Unused Command Input Parameters', cov.unusedCommandParameters],
    ['Unused Port Input Parameters', cov.unusedPortParameters],
    ['Unused Typed Extern Output Fields', cov.unusedExternOutputs],
    ['Unsourced ReadModel Fields', cov.unsourcedReadModelFields],
  ];
  return [
    '## 1. Field Lineage Coverage Summary',
    '',
    '| Check | Count | Items |',
    '| :--- | :---: | :--- |',
    ...rows.map(([label, items]) => formatCoverageRow(label, items)),
    '',
  ];
}

function renderWaiversSection(waivers) {
  if (waivers.length === 0) return [];
  const byReason = new Map();
  for (const w of waivers) {
    byReason.set(w.reason, (byReason.get(w.reason) ?? 0) + 1);
  }
  const breakdown = [...byReason.entries()].map(([k, v]) => `\`${k}\`=${v}`).join(' · ');
  const lines = [
    '## 2. Explicit Machine-Checked Waivers',
    '',
    `- **Total Waivers**: ${waivers.length} (${breakdown})`,
    '',
    '| Target | Kind | Reason | Ref | Note |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const w of waivers) {
    lines.push(`| \`${w.target}\` | ${w.kind} | \`${w.reason}\` | ${w.ref || '—'} | ${w.note || '—'} |`);
  }
  lines.push('');
  return lines;
}

function formatAuthzResourceLabel(resource) {
  if (!resource) return '—';
  const owner = resource.ownerField ? ` (owner:${resource.ownerField})` : '';
  const rel = resource.relation ? ` [${resource.relation}]` : '';
  return `\`${resource.type}\`${owner}${rel}`;
}

function formatAuthzMatrixRow(row) {
  const rolesOrPolicy = row.mode === 'external-pdp'
    ? `PDP: \`${row.policyRef || '—'}\``
    : ((row.allowedRoles ?? []).join(', ') || '—');
  const resLabel = formatAuthzResourceLabel(row.resource);
  const extras = [
    ...(row.bindPrincipal ?? []).map(b => `bind:${b.param}<-${b.from}`),
    ...(row.requiresEntitlement ?? []).map(e => `ent:${e.code}${e.matchParam ? `(${e.matchParam})` : ''}`),
    ...(row.contextParams ?? []).map(c => `ctx:${c.name}<-${c.from}`),
  ].join(', ') || '—';
  return `| \`${row.operation}\` | ${row.callerKind || 'unspecified'} | \`${row.mode || 'undeclared'}\` | \`${row.action || '—'}\` | ${row.scope || '—'} | ${rolesOrPolicy} | ${resLabel} | ${extras} |`;
}

function renderAuthzMatrixSection(authzMatrix) {
  if (authzMatrix.length === 0) return [];
  return [
    '## 3. Inbound Authz PEP Contract Matrix',
    '',
    '| Operation | Caller Kind | Mode | Action | Scope | Roles / Policy | Resource Target | Principal Bind / Entitlements |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    ...authzMatrix.map(formatAuthzMatrixRow),
    '',
  ];
}

function renderReadsideMaterializationSection(mvs) {
  if (!mvs || mvs.length === 0) return [];
  const lines = [
    '## 4. ReadSide Physical Materialization Map',
    '',
    '| Materialized View | Strategy | Refresh Mode | Storage | Serves Logical ReadModels | Derived Columns |',
    '| :--- | :--- | :---: | :--- | :--- | :--- |',
  ];
  for (const mv of mvs) {
    const cols = (mv.derivedColumns ?? []).map(c => `${c.name}:${c.type}`).join(', ');
    lines.push(`| \`${mv.name}\` | \`${mv.strategy}\` | \`${mv.refreshMode || 'stream'}\` | ${mv.storage} | ${(mv.servesReadModels ?? []).join(', ')} | ${cols} |`);
  }
  lines.push('');
  return lines;
}

function renderTestingStrategySection(testing) {
  if (!testing?.layers) return [];
  const { domain, application, interfaces, infrastructure } = testing.layers;
  const doublesStr = (application.doubles ?? []).map(d => `${d.port}:${d.strategy}`).join(', ') || 'constructor-di';
  return [
    '## 5. Layered Test Strategy & Parallel TDD Isolation',
    '',
    '| Layer | Harness | Min Line % | Min Branch % | Notes |',
    '| :--- | :--- | :---: | :---: | :--- |',
    `| Domain | \`${domain.harness}\` | ${domain.minLineCoverage ?? '—'} | ${domain.minBranchCoverage ?? '—'} | ruleHits=${domain.requireAllRuleHits}, mutationGate=${domain.mutationGate} |`,
    `| Application | \`${application.harness}\` | ${application.minLineCoverage ?? '—'} | ${application.minBranchCoverage ?? '—'} | ${doublesStr} |`,
    `| Interfaces | \`${interfaces.harness}\` | — | — | verifyAuthzMatrix=${interfaces.verifyAuthzMatrix} |`,
    `| Infrastructure | \`${infrastructure.harness}\` | — | — | requireTck=${infrastructure.requireTck} |`,
    '',
    `- **Parallel TDD Isolation**: \`workspaceMode=${testing.parallelTdd.workspaceMode}\`, \`mergeStrategy=${testing.parallelTdd.mergeStrategy}\``,
    '',
  ];
}

function renderComplianceSection(compliance) {
  if (!compliance) return [];
  const lines = [
    '## 6. Regulatory & Privacy Compliance Signoff',
    '',
    `- **Industry**: ${compliance.industry || '—'}`,
    `- **Jurisdictions**: ${(compliance.jurisdictions ?? []).join(', ') || '—'}`,
    `- **Data Residency**: \`${compliance.dataResidency || 'unspecified'}\` · **Erasure Required**: \`${Boolean(compliance.erasureRequired)}\` · **PII Strategy**: \`${compliance.piiStrategy || 'unspecified'}\` · **Retention**: ${compliance.retentionPolicy || '—'}`,
    '',
  ];
  if ((compliance.obligations ?? []).length > 0) {
    lines.push('| ID | Regulation | Summary | Mapped Truth Targets | Legal Signoff |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const ob of compliance.obligations) {
      lines.push(`| \`${ob.id}\` | ${ob.regulation} | ${ob.summary} | ${(ob.mappedTo ?? []).join(', ') || '—'} | \`${ob.legalSignoff}\` |`);
    }
    lines.push('');
  }
  return lines;
}

function renderReadModelRationaleSection(readModels) {
  const withRationale = (readModels ?? []).filter(rm => rm.rationale);
  if (withRationale.length === 0) return [];
  const lines = [
    '## 4b. ReadModel Design Rationale (Query-First ADR)',
    '',
    '| ReadModel | Actor | Question Answered | Decision Supported | Rationale Events |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const rm of withRationale) {
    const r = rm.rationale;
    lines.push(`| \`${rm.name}\` | ${r.actor} | ${r.question} | ${r.decision} | ${(r.sourceEvents ?? []).join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

export function renderSignoffLineageMarkdown(canonical) {
  const lineage = canonical.lineage ?? {};
  const lines = [
    `# Field Lineage, Authz PEP & ReadSide Signoff Report (${canonical.system}/${canonical.context})`,
    '',
    `> Canonical SHA-256: \`${canonical.canonicalSha256}\``,
    '',
    ...renderLineageCoverageSection(lineage.coverage ?? {}),
    ...renderWaiversSection(lineage.waivers ?? []),
    ...renderAuthzMatrixSection(lineage.authzMatrix ?? []),
    ...renderReadsideMaterializationSection(canonical.readside?.materializedViews),
    ...renderReadModelRationaleSection(canonical.structures?.readModels),
    ...renderTestingStrategySection(canonical.testing),
    ...renderComplianceSection(canonical.structures?.compliance),
  ];
  return lines.join('\n');
}

export function emitSignoffDocs(canonical, outSignoffDir) {
  const absDir = resolve(outSignoffDir);
  mkdirSync(absDir, { recursive: true });
  const emitted = [];

  const lineageFile = join(absDir, 'lineage.md');
  writeFileSync(lineageFile, renderSignoffLineageMarkdown(canonical), 'utf8');
  emitted.push({ kind: 'signoff-lineage', file: lineageFile });

  const hasNarrative = (canonical.structures.useCases ?? []).length > 0
    || (canonical.structures.journeys ?? []).length > 0
    || (canonical.structures.pipelines ?? []).length > 0
    || (canonical.structures.stories ?? []).some(s => s.goal || s.role);
  if (hasNarrative) {
    const ucFile = join(absDir, 'use-cases.md');
    writeFileSync(ucFile, renderSignoffUseCasesMarkdown(canonical), 'utf8');
    emitted.push({ kind: 'signoff-use-cases', file: ucFile });
  }

  const prdCovMd = renderSignoffPrdCoverageMarkdown(canonical);
  if (prdCovMd) {
    const prdFile = join(absDir, 'prd-coverage.md');
    writeFileSync(prdFile, prdCovMd, 'utf8');
    emitted.push({ kind: 'signoff-prd-coverage', file: prdFile });
  }

  // Layer 1 read-only completeness report ("No Silent Gaps")
  const completenessReport = buildCompletenessReportV2(canonical);
  const compFiles = writeCompletenessReportFiles(completenessReport, {
    outJson: join(absDir, 'completeness-report.json'),
    outMd: join(absDir, 'completeness-report.md'),
  });
  emitted.push({ kind: 'signoff-completeness-json', file: compFiles.outJson });
  emitted.push({ kind: 'signoff-completeness-md', file: compFiles.outMd });

  // Layer 2 PRD-stripped blind back-translation input packet
  const blindPacket = buildBlindBackTranslationPacketV2(canonical);
  const blindDraftFile = join(absDir, 'blind-prd-draft.md');
  writeFileSync(blindDraftFile, renderBlindBackTranslationMarkdownV2(blindPacket), 'utf8');
  emitted.push({ kind: 'signoff-blind-prd-draft', file: blindDraftFile });

  // Layer 3 exhaustive (State x Command / Event) lifecycle matrix (#13C)
  const stateMatrix = buildStateEventMatrixV2(canonical);
  const smFiles = writeStateEventMatrixFiles(stateMatrix, {
    outJson: join(absDir, 'state-event-matrix.json'),
    outMd: join(absDir, 'state-event-matrix.md'),
  });
  emitted.push({ kind: 'signoff-state-event-matrix-json', file: smFiles.outJson });
  emitted.push({ kind: 'signoff-state-event-matrix-md', file: smFiles.outMd });

  // U02 Ubiquitous-Language Glossary & Drift Report (OPT-Y2)
  const glossaryReport = buildGlossaryReportV2(canonical);
  const glFiles = writeGlossaryReportFiles(glossaryReport, {
    outJson: join(absDir, 'glossary-report.json'),
    outMd: join(absDir, 'glossary-report.md'),
  });
  emitted.push({ kind: 'signoff-glossary-json', file: glFiles.outJson });
  emitted.push({ kind: 'signoff-glossary-md', file: glFiles.outMd });

  // Role x Stage Feature Map, cross-story wiring & executable demo plan (#20, #21, #29)
  const featureMap = buildFeatureMapV2(canonical);
  const fmFiles = writeFeatureMapFiles(featureMap, {
    outJson: join(absDir, 'feature-map.json'),
    outMd: join(absDir, 'feature-map.md'),
    outHtml: join(absDir, 'feature-map.html'),
  });
  emitted.push({ kind: 'signoff-feature-map-json', file: fmFiles.outJson });
  emitted.push({ kind: 'signoff-feature-map-md', file: fmFiles.outMd });
  emitted.push({ kind: 'signoff-feature-map-html', file: fmFiles.outHtml });

  // Emit complete Problem-Space + Solution-Space Diagram Bundle (.mmd, event-matrix.md, story-map.csv, domain-map.cml)
  // AND the unified self-contained offline HTML Atlas viewer (`signoff/atlas.html`).
  const bundle = buildAtlasBundle({ canonical });
  const bundleFiles = emitDiagramBundleFiles(bundle, absDir);
  for (const bf of bundleFiles) emitted.push(bf);

  const atlasHtmlFile = join(absDir, 'atlas.html');
  writeFileSync(atlasHtmlFile, renderAtlasHtml(bundle), 'utf8');
  emitted.push({ kind: 'signoff-atlas-html', file: atlasHtmlFile });

  return emitted;
}
