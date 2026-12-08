// Unified Problem-Space & Solution-Space Diagram Exporters for co-arising 2.0.
// Produces deterministic Mermaid, Story Map CSV, ContextMapper (.cml), Markdown, and
// rich structured payloads consumed by the unified offline Atlas HTML viewer (atlas-viewer.mjs).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildEventMatrixFromCanonical,
  extractEventMatrixFromIngestJson,
  extractEventMatrixFromV1Tree,
  renderEventFlowYamlSnippet,
  renderEventMatrixMarkdown,
  renderEventMatrixMermaid,
} from './event-matrix.mjs';
import {
  buildDomainModelDiagram,
  buildFieldLineageDiagram,
  buildSubdomainMapDiagram,
} from './diagrams/_internal/lineage-and-subdomain.mjs';
import {
  csvCell,
  escapeMermaidLabel,
  sanitizeId,
} from './diagrams/_internal/helpers.mjs';
import {
  buildAuthzMatrixDiagram,
  buildDeploymentTopologyDiagram,
  buildOnionArchitectureDiagram,
  buildReadSideDiagram,
  buildTestingStrategyDiagram,
} from './diagrams/_internal/solution-diagrams.mjs';

export { buildSubdomainMapDiagram };

function resolveEffectiveJourneys(canonical, structures) {
  const journeys = structures.journeys ?? [];
  if (journeys.length > 0) return journeys;
  const eventFlow = structures.eventFlow ?? null;
  if (!(eventFlow?.timelines?.length > 0)) return [];
  return [{
    id: 'derived-eventflow-journey',
    name: `${canonical.subdomain || canonical.context} End-to-End Journey`,
    persona: (structures.roles ?? []).find(r => r.kind === 'human')?.name || 'User',
    goal: 'Derived automatically from EventFlow timelines',
    release: 'R1',
    stages: eventFlow.timelines.map(tl => ({
      name: tl.name,
      stories: [],
      useCases: [],
      screens: [],
      events: (tl.events ?? []).map(e => e.event),
    })),
  }];
}

function appendEmptyStageRow(j, st, stageCtx) {
  const { persona, stageRelease, emotion, mermaidLines, csvRows } = stageCtx;
  const label = (st.useCases ?? [])[0] || (st.events ?? [])[0] || st.name;
  mermaidLines.push(`    ${escapeMermaidLabel(label)}: ${emotion}: ${escapeMermaidLabel(persona)}`);
  csvRows.push([
    j.name,
    st.name,
    stageRelease,
    persona,
    '',
    j.goal || '',
    '',
    (st.useCases ?? []).join('; '),
    (st.screens ?? []).join('; '),
    st.channel || '',
    emotion,
    (st.painPoints ?? []).join('; '),
  ]);
}

function appendStageStoryRow(j, st, sName, stageCtx) {
  const { storyByName, persona, stageRelease, emotion, mermaidLines, csvRows } = stageCtx;
  const sObj = storyByName.get(sName);
  const rel = sObj?.release || stageRelease;
  const actor = sObj?.role || persona;
  mermaidLines.push(`    ${escapeMermaidLabel(sName)}: ${emotion}: ${escapeMermaidLabel(actor)}`);
  csvRows.push([
    j.name,
    st.name,
    rel,
    actor,
    sName,
    sObj?.goal || sObj?.description || '',
    sObj?.soThat || '',
    (st.useCases ?? sObj?.coversUseCases ?? []).join('; '),
    (st.screens ?? []).join('; '),
    st.channel || '',
    emotion,
    (st.painPoints ?? []).join('; '),
  ]);
}

function buildStageStoryRows(j, st, stageCtx) {
  const stStories = st.stories ?? [];
  if (stStories.length === 0) {
    appendEmptyStageRow(j, st, stageCtx);
    return;
  }
  for (const sName of stStories) {
    appendStageStoryRow(j, st, sName, stageCtx);
  }
}

function buildStructuredJourneyStage(st, storyByName, persona, stageRelease) {
  return {
    name: st.name,
    release: stageRelease,
    channel: st.channel || null,
    emotionScore: st.emotionScore ?? null,
    painPoints: st.painPoints ?? [],
    stories: (st.stories ?? []).map(sn => {
      const so = storyByName.get(sn);
      return {
        name: sn,
        role: so?.role || persona,
        goal: so?.goal || so?.description || '',
        soThat: so?.soThat || '',
        release: so?.release || stageRelease,
      };
    }),
    useCases: st.useCases ?? [],
    screens: st.screens ?? [],
  };
}

function appendUnplacedStoriesCsv(unplacedStories, csvRows) {
  for (const s of unplacedStories) {
    csvRows.push([
      'Backlog',
      'Unassigned',
      s.release || 'R1',
      s.role || 'User',
      s.name,
      s.goal || s.description || '',
      s.soThat || '',
      (s.coversUseCases ?? []).join('; '),
      '',
      '',
      '',
      '',
    ]);
  }
}

function renderStoryMapMarkdown(canonical, mermaid, structuredJourneys) {
  const mdLines = [
    `# 2D User Journey & Story Map (${canonical.system}/${canonical.subdomain || canonical.context})`,
    '',
    '```mermaid',
    mermaid,
    '```',
    '',
  ];
  for (const j of structuredJourneys) {
    mdLines.push(`## ${j.name} (\`${j.id}\`) — Persona: ${j.persona}`);
    mdLines.push('| Stage | Release | Stories | Use Cases | Screens | Pain Points |');
    mdLines.push('| :--- | :---: | :--- | :--- | :--- | :--- |');
    for (const st of j.stages) {
      mdLines.push(`| ${st.name} | ${st.release} | ${st.stories.map(s => s.name).join(', ') || '—'} | ${st.useCases.join(', ') || '—'} | ${st.screens.join(', ') || '—'} | ${st.painPoints.join('; ') || '—'} |`);
    }
    mdLines.push('');
  }
  return mdLines.join('\n');
}

// ── 1. Story Map (Mermaid `journey` + StoriesOnBoard/Miro CSV + 2D structured grid) ──
export function buildStoryMapDiagram(canonical) {
  const structures = canonical.structures ?? {};
  const stories = structures.stories ?? [];
  const useCases = structures.useCases ?? [];
  const storyByName = new Map(stories.map(s => [s.name, s]));
  const effectiveJourneys = resolveEffectiveJourneys(canonical, structures);

  const csvRows = [
    ['Journey', 'Stage', 'Release', 'Persona', 'Story', 'Goal', 'SoThat', 'UseCases', 'Screens', 'Channel', 'EmotionScore', 'PainPoints'],
  ];
  const mermaidLines = [
    'journey',
    `  title ${escapeMermaidLabel(effectiveJourneys[0]?.name || `${canonical.system} User Journey`)}`,
  ];

  const structuredJourneys = [];
  for (const j of effectiveJourneys) {
    const persona = j.persona || 'User';
    const stagesOut = [];
    for (const st of j.stages ?? []) {
      const stageRelease = st.release || j.release || 'R1';
      const emotion = st.emotionScore ?? 4;
      mermaidLines.push(`  section ${escapeMermaidLabel(st.name)}`);
      buildStageStoryRows(j, st, { storyByName, persona, stageRelease, emotion, mermaidLines, csvRows });
      stagesOut.push(buildStructuredJourneyStage(st, storyByName, persona, stageRelease));
    }
    structuredJourneys.push({
      id: j.id,
      name: j.name,
      persona,
      goal: j.goal || '',
      release: j.release || 'R1',
      stages: stagesOut,
    });
  }

  // Include orphan stories not yet placed on any journey
  const placedStories = new Set(structuredJourneys.flatMap(j => j.stages.flatMap(s => s.stories.map(x => x.name))));
  const unplacedStories = stories.filter(s => !placedStories.has(s.name));
  appendUnplacedStoriesCsv(unplacedStories, csvRows);

  const csv = `${csvRows.map(r => r.map(csvCell).join(',')).join('\n')}\n`;
  const mermaid = mermaidLines.join('\n');
  const releases = [...new Set([
    ...structuredJourneys.flatMap(j => j.stages.flatMap(st => [st.release, ...st.stories.map(s => s.release)])),
    ...unplacedStories.map(s => s.release || 'R1'),
  ])].filter(Boolean).sort();

  return {
    id: 'story-map',
    space: 'problem',
    category: '11-stories-journeys',
    title: '用户旅程与 2D 故事地图 (Story Map)',
    subtitle: '横向阶段骨架 × 纵向迭代切分 + 痛点/触点/CSV 导出',
    summary: `${structuredJourneys.length} 条旅程 · ${stories.length} 个用户故事 · ${useCases.length} 个用例 · 支持 Miro / StoriesOnBoard CSV 导出`,
    mermaid,
    csv,
    markdown: renderStoryMapMarkdown(canonical, mermaid, structuredJourneys),
    structured: {
      kind: 'story-map',
      journeys: structuredJourneys,
      releases: releases.length > 0 ? releases : ['R1'],
      unplacedStories: unplacedStories.map(s => ({
        name: s.name,
        role: s.role || 'User',
        goal: s.goal || s.description || '',
        release: s.release || 'R1',
      })),
    },
  };
}

function registerUseCaseParticipants(uc, reg) {
  if (uc.actor) reg(uc.actor, uc.actor);
  for (const st of uc.steps ?? []) {
    if (st.actor) reg(st.actor, st.actor);
    if (st.aggregate) reg(st.aggregate, st.aggregate);
    if (st.pipeline) reg(`PL_${st.pipeline}`, `Pipeline:${st.pipeline}`);
    if (st.readsView) reg(`RM_${st.readsView}`, `View:${st.readsView}`);
    for (const v of st.updatesViews ?? []) reg(`RM_${v}`, `View:${v}`);
  }
}

function resolveUseCaseStepTarget(st) {
  if (st.aggregate) return { targetLabel: st.aggregate, targetGroup: 'aggregate' };
  if (st.pipeline) return { targetLabel: `Pipeline:${st.pipeline}`, targetGroup: 'pipeline' };
  return { targetLabel: 'Application', targetGroup: 'application' };
}

function appendUseCaseStep(st, ucActor, stepCtx) {
  const { reg, lines, addNode, graphEdges } = stepCtx;
  const fromLabel = st.actor ?? ucActor ?? 'System';
  const from = reg(fromLabel, fromLabel);
  addNode(`actor:${fromLabel}`, fromLabel, 'actor');

  const { targetLabel, targetGroup } = resolveUseCaseStepTarget(st);
  const target = reg(targetLabel, targetLabel);
  addNode(`${targetGroup}:${targetLabel}`, targetLabel, targetGroup);

  const labelParts = [st.port, st.command].filter(Boolean);
  const callLabel = labelParts.length > 0 ? labelParts.join(' -> ') : (st.intent || st.id || 'step');
  lines.push(`  ${from}->>${target}: ${escapeMermaidLabel(callLabel)}`);
  graphEdges.push({ from: `actor:${fromLabel}`, to: `${targetGroup}:${targetLabel}`, label: callLabel });

  for (const ev of st.emissions ?? []) {
    lines.push(`  ${target}-->>${from}: emit ${escapeMermaidLabel(ev)}`);
    addNode(`event:${ev}`, ev, 'event');
    graphEdges.push({ from: `${targetGroup}:${targetLabel}`, to: `event:${ev}`, label: 'emits' });
    for (const v of st.updatesViews ?? []) {
      const vk = reg(`RM_${v}`, `View:${v}`);
      lines.push(`  ${target}->>${vk}: project ${escapeMermaidLabel(ev)}`);
      addNode(`rm:${v}`, v, 'readModel');
      graphEdges.push({ from: `event:${ev}`, to: `rm:${v}`, label: 'projects' });
    }
  }
}

function buildSingleUseCasePart(uc, addNode, graphEdges) {
  const lines = ['sequenceDiagram'];
  const participants = new Map();
  const reg = (id, label) => {
    const k = sanitizeId(id);
    if (!participants.has(k)) participants.set(k, label || id);
    return k;
  };
  registerUseCaseParticipants(uc, reg);
  for (const [k, label] of participants) lines.push(`  participant ${k} as ${escapeMermaidLabel(label)}`);
  for (const st of uc.steps ?? []) {
    appendUseCaseStep(st, uc.actor, { reg, lines, addNode, graphEdges });
  }
  const mermaid = lines.join('\n');
  return {
    id: uc.id,
    name: uc.name,
    actor: uc.actor || 'User',
    intent: uc.intent || '',
    steps: uc.steps ?? [],
    extensions: uc.extensions ?? [],
    mermaid,
  };
}

function appendPipelinesToGraph(pipelines, addNode, graphEdges) {
  for (const pl of pipelines) {
    let prev = null;
    for (const st of pl.steps ?? []) {
      const nid = `pl:${pl.id}:${st.id}`;
      addNode(nid, `${pl.name} · ${st.name || st.id}`, 'pipeline', { saga: st.invokeSaga || null });
      if (prev) graphEdges.push({ from: prev, to: nid, label: 'next' });
      prev = nid;
    }
  }
}

// ── 2. Use Cases & Pipelines (Sequence + Durable Pipeline Flow) ──
function buildUseCasesDiagram(canonical) {
  const useCases = canonical.structures?.useCases ?? [];
  const pipelines = canonical.structures?.pipelines ?? [];
  const graphNodes = [];
  const graphEdges = [];
  const seenNodes = new Set();
  const addNode = (id, label, group, meta = {}) => {
    if (seenNodes.has(id)) return;
    seenNodes.add(id);
    graphNodes.push({ id, label, group, ...meta });
  };

  const ucMermaidParts = useCases.map(uc => buildSingleUseCasePart(uc, addNode, graphEdges));
  appendPipelinesToGraph(pipelines, addNode, graphEdges);

  const primaryMermaid = ucMermaidParts[0]?.mermaid || 'flowchart LR\n  Empty["No useCases declared"]';
  const mdLines = [
    `# Use Cases & Pipelines (${canonical.system}/${canonical.subdomain || canonical.context})`,
    '',
    ...ucMermaidParts.flatMap(u => [`## ${u.name} (\`${u.id}\`)`, '', '```mermaid', u.mermaid, '```', '']),
  ];

  return {
    id: 'use-cases',
    space: 'problem',
    category: '12-use-cases-pipelines',
    title: '端到端用例与编排流水线 (Use Cases & Pipelines)',
    subtitle: '角色 → 端口/命令 → 聚合 → 事件 → 读模型 因果时序图',
    summary: `${useCases.length} 个端到端用例 · ${pipelines.length} 条持久化流水线`,
    mermaid: primaryMermaid,
    markdown: mdLines.join('\n'),
    structured: {
      kind: 'flow-graph',
      useCases: ucMermaidParts,
      pipelines,
      nodes: graphNodes,
      edges: graphEdges,
    },
  };
}

function makeEventMatrixDiagram(matrix, { title, subtitle }) {
  return {
    id: 'event-matrix',
    space: 'problem',
    category: '01-event-flow',
    title,
    subtitle,
    summary: `${matrix.stats.timelineCount} 条时间线 · ${matrix.stats.eventCount} 条事件 · ${matrix.stats.pivotalCount} 个里程碑 · ${matrix.stats.hotspotCount} 个热点`,
    mermaid: renderEventMatrixMermaid(matrix),
    yamlSnippet: renderEventFlowYamlSnippet(matrix),
    markdown: renderEventMatrixMarkdown(matrix),
    structured: { kind: 'event-matrix', matrix },
  };
}

const CANONICAL_EVENT_MATRIX_META = {
  title: '2D 事件矩阵与热点台账 (Event Matrix)',
  subtitle: '横向时间线 × 并发泳道 × Pivotal 里程碑 + 命令/读模型/策略自动联动',
};

function appendSingleCanonicalDiagrams(primary, canonicalList, { domainMap, systemLineage, includeEventMatrix }, diagrams) {
  if (includeEventMatrix) {
    diagrams.push(makeEventMatrixDiagram(buildEventMatrixFromCanonical(primary), CANONICAL_EVENT_MATRIX_META));
  }
  diagrams.push(
    buildStoryMapDiagram(primary),
    buildUseCasesDiagram(primary),
    buildDomainModelDiagram(primary),
    buildFieldLineageDiagram(primary, systemLineage),
    buildSubdomainMapDiagram(canonicalList, domainMap, systemLineage),
    buildOnionArchitectureDiagram(primary),
    buildAuthzMatrixDiagram(primary),
    buildReadSideDiagram(primary),
    buildTestingStrategyDiagram(primary),
    buildDeploymentTopologyDiagram(canonicalList, domainMap, systemLineage),
  );
}

function appendMultiSubdomainDiagrams(canonicalList, { domainMap, systemLineage }, diagrams) {
  const primary = canonicalList[0];
  diagrams.push(
    buildSubdomainMapDiagram(canonicalList, domainMap, systemLineage),
    buildFieldLineageDiagram(primary, systemLineage),
    buildDeploymentTopologyDiagram(canonicalList, domainMap, systemLineage),
  );
  for (const c of canonicalList) {
    const subName = c.subdomain || c.context || 'domain';
    const subSlug = sanitizeId(subName);
    const scopeTag = d => ({ ...d, id: `${subSlug}-${d.id}`, title: `[${subName}] ${d.title}` });
    const subDiagrams = [
      makeEventMatrixDiagram(buildEventMatrixFromCanonical(c), CANONICAL_EVENT_MATRIX_META),
      buildStoryMapDiagram(c),
      buildUseCasesDiagram(c),
      buildDomainModelDiagram(c),
      buildFieldLineageDiagram(c, null),
      buildOnionArchitectureDiagram(c),
      buildAuthzMatrixDiagram(c),
      buildReadSideDiagram(c),
      buildTestingStrategyDiagram(c),
    ];
    diagrams.push(...subDiagrams.map(scopeTag));
  }
}

function resolveCanonicalList(canonical, canonicals) {
  if (Array.isArray(canonicals) && canonicals.length > 0) return [...canonicals];
  return canonical ? [canonical] : [];
}

function appendLegacyRecoveryEventMatrix(v1TreeDir, ingestJsonPath, diagrams) {
  const matrix = v1TreeDir
    ? extractEventMatrixFromV1Tree(v1TreeDir)
    : extractEventMatrixFromIngestJson(ingestJsonPath);
  const subtitle = matrix.stats.recoveredFromAggregates > 0
    ? `已从 aggregates/*/notes/ 无损还原 ${matrix.stats.recoveredFromAggregates} 条被分散的事件便签`
    : 'Timeline 阶段 × Sequence 列序 × Step 并发泳道 + Pivotal 里程碑 + 热点裁决';
  diagrams.push(makeEventMatrixDiagram(matrix, { title: '2D 事件矩阵与热点台账 (EventStorming Event Matrix)', subtitle }));
  return { metaSystem: matrix.system, metaScope: matrix.subdomain };
}

function resolveCanonicalAtlasMeta(canonicalList) {
  const primary = canonicalList[0];
  return {
    metaSystem: primary.system || 'co-arising',
    metaScope: canonicalList.length > 1
      ? canonicalList.map(c => c.subdomain || c.context).join(' + ')
      : (primary.subdomain || primary.context || 'core'),
    metaSha: primary.canonicalSha256 || '',
  };
}

/**
 * Builds the complete unified Atlas Bundle across Problem Space and Solution Space.
 */
export function buildAtlasBundle({
  canonical = null,
  canonicals = null,
  systemLineage = null,
  domainMap = null,
  v1TreeDir = null,
  ingestJsonPath = null,
  title = null,
} = {}) {
  const diagrams = [];
  const canonicalList = resolveCanonicalList(canonical, canonicals);
  let metaSystem = 'co-arising';
  let metaScope = 'atlas';
  let metaSha = '';

  // Legacy v1 tree or .ingest/*.json Event Matrix recovery mode
  const hasLegacyInput = Boolean(v1TreeDir || ingestJsonPath);
  if (hasLegacyInput) {
    ({ metaSystem, metaScope } = appendLegacyRecoveryEventMatrix(v1TreeDir, ingestJsonPath, diagrams));
  }

  if (canonicalList.length > 0) {
    ({ metaSystem, metaScope, metaSha } = resolveCanonicalAtlasMeta(canonicalList));
    if (canonicalList.length === 1) {
      appendSingleCanonicalDiagrams(canonicalList[0], canonicalList, { domainMap, systemLineage, includeEventMatrix: !hasLegacyInput }, diagrams);
    } else {
      appendMultiSubdomainDiagrams(canonicalList, { domainMap, systemLineage }, diagrams);
    }
  }

  return {
    schemaVersion: 'co-arising.atlas-bundle/v1',
    title: title || `${metaSystem} (${metaScope}) · 真源与解空间统一图谱查看器`,
    meta: {
      system: metaSystem,
      scope: metaScope,
      canonicalSha256: metaSha,
      problemDiagramCount: diagrams.filter(d => d.space === 'problem').length,
      solutionDiagramCount: diagrams.filter(d => d.space === 'solution').length,
      totalDiagramCount: diagrams.length,
    },
    diagrams,
  };
}

/**
 * Emits all diagram artifacts (.mmd, .md, .csv, .cml, eventFlow.yaml, manifest) into outDir.
 */
export function emitDiagramBundleFiles(bundle, outDir) {
  const absDir = resolve(outDir);
  const mmdDir = join(absDir, 'diagrams');
  mkdirSync(mmdDir, { recursive: true });
  const written = [];

  for (const d of bundle.diagrams ?? []) {
    if (d.mermaid) {
      const mmdPath = join(mmdDir, `${d.id}.mmd`);
      writeFileSync(mmdPath, `${d.mermaid}\n`, 'utf8');
      written.push({ kind: 'mermaid', id: d.id, file: mmdPath });
    }
    if (d.id === 'event-matrix' && d.markdown) {
      const emPath = join(absDir, 'event-matrix.md');
      writeFileSync(emPath, d.markdown, 'utf8');
      written.push({ kind: 'event-matrix-md', id: d.id, file: emPath });
    }
    if (d.csv) {
      const csvPath = join(absDir, 'story-map.csv');
      writeFileSync(csvPath, d.csv, 'utf8');
      written.push({ kind: 'story-map-csv', id: d.id, file: csvPath });
    }
    if (d.cml) {
      const cmlPath = join(absDir, 'domain-map.cml');
      writeFileSync(cmlPath, d.cml, 'utf8');
      written.push({ kind: 'context-mapper-cml', id: d.id, file: cmlPath });
    }
  }

  const manifestPath = join(absDir, 'atlas-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify({
    schemaVersion: bundle.schemaVersion,
    title: bundle.title,
    meta: bundle.meta,
    diagrams: bundle.diagrams.map(d => ({
      id: d.id,
      space: d.space,
      category: d.category,
      title: d.title,
      summary: d.summary,
      hasCsv: Boolean(d.csv),
      hasCml: Boolean(d.cml),
    })),
  }, null, 2)}\n`, 'utf8');
  written.push({ kind: 'atlas-manifest', file: manifestPath });
  return written;
}
