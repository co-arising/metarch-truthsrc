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
import { renderSystemLineageMarkdown } from './system-lineage.mjs';
import {
  csvCell,
  escapeMermaidLabel,
  normalizeSystemLineageForDiagrams,
  sanitizeId,
} from './diagrams/_internal/helpers.mjs';
import {
  buildAuthzMatrixDiagram,
  buildDeploymentTopologyDiagram,
  buildOnionArchitectureDiagram,
  buildReadSideDiagram,
  buildTestingStrategyDiagram,
} from './diagrams/_internal/solution-diagrams.mjs';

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

function appendAggregateClassDecl(agg, aid, ctx) {
  ctx.lines.push(`  class ${aid} {`, '    <<Aggregate>>');
  for (const sf of agg.stateFields ?? []) ctx.lines.push(`    +${sf.name}: ${sf.type}`);
  for (const cmd of agg.commands ?? []) {
    ctx.lines.push(`    +${cmd.name}(${(cmd.parameters ?? []).map(p => p.name).join(', ')})`);
  }
  ctx.lines.push('  }');
  ctx.graphNodes.push({
    id: `agg:${agg.name}`,
    label: agg.name,
    group: 'aggregate',
    detail: `state: ${(agg.stateFields ?? []).map(f => `${f.name}:${f.type}`).join(', ') || '—'}`,
  });
}

function appendAggregateCommands(agg, ctx) {
  for (const cmd of agg.commands ?? []) {
    const cid = `cmd:${agg.name}.${cmd.name}`;
    ctx.graphNodes.push({
      id: cid,
      label: cmd.name,
      group: 'command',
      detail: `params: ${(cmd.parameters ?? []).map(p => `${p.name}:${p.type}`).join(', ') || '—'}`,
    });
    ctx.graphEdges.push({ from: cid, to: `agg:${agg.name}`, label: 'command' });
    for (const evName of cmd.produces ?? []) {
      ctx.graphEdges.push({ from: `agg:${agg.name}`, to: `event:${agg.name}.${evName}`, label: `via ${cmd.name}` });
    }
  }
}

function appendAggregateEvents(agg, aid, ctx) {
  for (const ev of agg.events ?? []) {
    const eid = `event:${agg.name}.${ev.name}`;
    const evClass = sanitizeId(`${agg.name}_${ev.name}`);
    ctx.lines.push(`  class ${evClass} {`, '    <<DomainEvent>>');
    for (const f of ev.fields ?? []) ctx.lines.push(`    +${f.name}: ${f.type}`);
    ctx.lines.push('  }', `  ${aid} ..> ${evClass} : emits`);
    ctx.graphNodes.push({
      id: eid,
      label: ev.name,
      group: 'event',
      detail: `fields: ${(ev.fields ?? []).map(f => `${f.name}:${f.type}${f.sensitivity ? `[${f.sensitivity}]` : ''}`).join(', ') || '—'}`,
    });
  }
}

function appendAggregateDeadlinesAndRelations(agg, aid, ctx) {
  for (const dl of agg.deadlines ?? []) {
    const did = `deadline:${agg.name}.${dl.name}`;
    ctx.graphNodes.push({
      id: did,
      label: `⏰ ${dl.name}`,
      group: 'deadline',
      detail: `${dl.stateField || ''} -> ${dl.triggerCommand || ''} (${dl.graceWindow || 'no-grace'})`,
    });
    ctx.graphEdges.push({ from: did, to: `cmd:${agg.name}.${dl.triggerCommand}`, label: 'triggers' });
  }
  for (const rel of agg.relations ?? []) {
    const targetId = `agg:${rel.target}`;
    const targetClass = sanitizeId(rel.target);
    const [cFrom, cTo] = String(rel.cardinality || '1:N').split(':');
    const relLabel = rel.meaning ? `${rel.cardinality} · ${rel.meaning}` : rel.cardinality;
    ctx.lines.push(`  ${aid} "${cFrom || '1'}" --> "${cTo || 'N'}" ${targetClass} : ${escapeMermaidLabel(rel.meaning || rel.cardinality)}`);
    if (!ctx.graphNodes.some(n => n.id === targetId)) {
      ctx.graphNodes.push({
        id: targetId,
        label: rel.target,
        group: rel.target.includes('.') ? 'supporting' : 'aggregate',
        detail: rel.target.includes('.') ? 'cross-subdomain aggregate' : '',
      });
    }
    ctx.graphEdges.push({ from: `agg:${agg.name}`, to: targetId, label: relLabel });
  }
}

// ── 3. Domain Model (Aggregates, Commands, Events, Deadlines, ValueObjects, ExactTypes) ──
function buildDomainModelDiagram(canonical) {
  const structures = canonical.structures ?? {};
  const aggregates = structures.aggregates ?? [];
  const valueObjects = structures.valueObjects ?? [];
  const exactTypes = structures.exactTypes ?? [];
  const sagas = structures.sagas ?? [];

  const ctx = { lines: ['classDiagram'], graphNodes: [], graphEdges: [] };
  for (const agg of aggregates) {
    const aid = sanitizeId(agg.name);
    appendAggregateClassDecl(agg, aid, ctx);
    appendAggregateCommands(agg, ctx);
    appendAggregateEvents(agg, aid, ctx);
    appendAggregateDeadlinesAndRelations(agg, aid, ctx);
  }

  for (const vo of valueObjects) {
    ctx.lines.push(`  class ${sanitizeId(vo.name)} {`, '    <<ValueObject>>');
    for (const f of vo.fields ?? []) ctx.lines.push(`    +${f.name}: ${f.type}`);
    ctx.lines.push('  }');
  }

  for (const saga of sagas) {
    ctx.graphNodes.push({ id: `saga:${saga.name}`, label: `Saga: ${saga.name}`, group: 'saga', detail: `triggers: ${(saga.triggers ?? []).length}` });
  }

  const mermaid = ctx.lines.join('\n');
  return {
    id: 'domain-model',
    space: 'problem',
    category: '03-06-domain-model',
    title: '领域聚合、事件与值对象模型 (Domain Model)',
    subtitle: '聚合状态机、命令、领域事件、超时 Deadline 与零浮点精确类型',
    summary: `${aggregates.length} 个聚合 · ${valueObjects.length} 个值对象 · ${exactTypes.length} 个精确类型 · ${sagas.length} 个 Saga`,
    mermaid,
    markdown: `# Domain Model (${canonical.system}/${canonical.subdomain || canonical.context})\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
    structured: {
      kind: 'flow-graph',
      nodes: ctx.graphNodes,
      edges: ctx.graphEdges,
      exactTypes,
      valueObjects,
      aggregates: aggregates.map(a => ({
        name: a.name,
        stateFields: a.stateFields,
        commands: a.commands.map(c => c.name),
        events: a.events.map(e => e.name),
        deadlines: a.deadlines ?? [],
      })),
    },
  };
}

const AST_CHILD_KEYS = ['left', 'right', 'operand', 'expr', 'value', 'target', 'key', 'index', 'collection'];
const AST_LIST_KEYS = ['args', 'elements', 'items'];
const AST_EVENT_ROOTS = new Set(['event', 'ev', 'command', 'cmd']);

function extractAstSegmentField(segs, out) {
  if (!Array.isArray(segs) || segs.length === 0) return;
  if (AST_EVENT_ROOTS.has(segs[0])) {
    if (segs.length > 1) out.add(segs.slice(1).join('.'));
  } else if (segs[0] !== 'state') {
    out.add(segs.join('.'));
  }
}

function extractAstFields(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  extractAstSegmentField(node.segments, out);
  if (typeof node.field === 'string' && node.field) out.add(node.field);
  for (const k of AST_CHILD_KEYS) {
    if (node[k] && typeof node[k] === 'object') extractAstFields(node[k], out);
  }
  for (const k of AST_LIST_KEYS) {
    if (Array.isArray(node[k])) node[k].forEach(c => extractAstFields(c, out));
  }
  return out;
}

function appendAggregateEventLineage(aggregates, ctx) {
  for (const agg of aggregates) {
    for (const ev of agg.events ?? []) {
      const evId = `ev_${sanitizeId(agg.name)}_${sanitizeId(ev.name)}`;
      const hasPii = (ev.fields ?? []).some(f => f.sensitivity === 'pii' || f.sensitivity === 'secret' || f.sensitivity === 'tokenized-pii');
      const piiTag = hasPii ? ' [PII]' : '';
      ctx.lines.push(`  ${evId}["Event: ${escapeMermaidLabel(`${agg.name}.${ev.name}${piiTag}`)}"]`);
      ctx.addNode(evId, `${agg.name}.${ev.name}`, 'event', hasPii ? 'pii' : null);

      const evFieldSet = new Set((ev.fields ?? []).map(f => f.name));
      for (const cmd of agg.commands ?? []) {
        if (!(cmd.produces ?? []).includes(ev.name)) continue;
        const cmdId = `cmd_${sanitizeId(agg.name)}_${sanitizeId(cmd.name)}`;
        const mappedFields = (cmd.parameters ?? []).map(p => p.name).filter(n => evFieldSet.has(n));
        const cmdLabel = mappedFields.length > 0 ? mappedFields.join(', ') : `${(cmd.parameters ?? []).length} params`;
        ctx.lines.push(`  ${cmdId}["Cmd: ${escapeMermaidLabel(`${agg.name}.${cmd.name}`)}"]`);
        ctx.lines.push(`  ${cmdId} -->|"${escapeMermaidLabel(cmdLabel)}"| ${evId}`);
        ctx.addNode(cmdId, `${agg.name}.${cmd.name}`, 'command');
        ctx.graphEdges.push({ from: cmdId, to: evId, label: cmdLabel });
      }
    }
  }
}

function resolveFoldStateField(assign) {
  if (assign.field) return assign.field;
  const segs = Array.isArray(assign.target?.segments) ? assign.target.segments : [];
  if (segs.length > 1 && segs[0] === 'state') return segs.slice(1).join('.');
  return segs.join('.') || 'unknown';
}

function appendFoldLineage(folds, ctx) {
  for (const fold of folds) {
    const evId = `ev_${sanitizeId(fold.aggregate)}_${sanitizeId(fold.event)}`;
    const seenFoldPairs = new Set();
    for (const assign of fold.assignments ?? []) {
      const stField = resolveFoldStateField(assign);
      const stId = `st_${sanitizeId(fold.aggregate)}_${sanitizeId(stField)}`;
      const srcFields = [...extractAstFields(assign.value)];
      const foldLabel = srcFields.length > 0 ? `${srcFields.join(', ')} -> ${stField}` : `fold -> ${stField}`;
      const pairKey = `${evId}=>${stId}:${foldLabel}`;
      if (seenFoldPairs.has(pairKey)) continue;
      seenFoldPairs.add(pairKey);
      if (!ctx.seen.has(stId)) {
        ctx.lines.push(`  ${stId}["State: ${escapeMermaidLabel(`${fold.aggregate}.${stField}`)}"]`);
      }
      ctx.lines.push(`  ${evId} -->|"${escapeMermaidLabel(foldLabel)}"| ${stId}`);
      ctx.addNode(stId, `${fold.aggregate}.${stField}`, 'state');
      ctx.graphEdges.push({ from: evId, to: stId, label: foldLabel });
    }
  }
}

function resolveReadModelEventSource(evRef, rm, aggregates) {
  let aggName = rm.sourceAggregate;
  let evName = evRef;
  if (evRef.includes('.')) [aggName, evName] = evRef.split('.');
  if (!aggName) {
    const foundAgg = aggregates.find(a => (a.events ?? []).some(e => e.name === evName));
    aggName = foundAgg?.name || 'Agg';
  }
  return { aggName, evName };
}

function appendReadModelFieldFlow(f, rm, rmId, aggregates, ctx) {
  const src = String(f.source ?? '');
  const evMatch = src.match(/^eventField:([^.]+(?:\.[^.]+)?)\.([^.]+)$/u);
  if (evMatch) {
    const { aggName, evName } = resolveReadModelEventSource(evMatch[1], rm, aggregates);
    const fieldName = evMatch[2];
    const evId = `ev_${sanitizeId(aggName)}_${sanitizeId(evName)}`;
    ctx.lines.push(`  ${evId} -->|"${escapeMermaidLabel(`${fieldName} -> ${f.name}`)}"| ${rmId}`);
    ctx.graphEdges.push({ from: evId, to: rmId, label: `${fieldName} → ${f.name}${f.sensitivity ? ` [${f.sensitivity}]` : ''}` });
  }
  const stMatch = src.match(/^stateField:([^.]+)(?:\.([^.]+))?$/u);
  if (stMatch) {
    const aggName = stMatch[2] ? stMatch[1] : (rm.sourceAggregate || 'Agg');
    const stField = stMatch[2] || stMatch[1];
    const stId = `st_${sanitizeId(aggName)}_${sanitizeId(stField)}`;
    ctx.addNode(stId, `${aggName}.${stField}`, 'state');
    ctx.lines.push(`  ${stId} -->|"${escapeMermaidLabel(f.name)}"| ${rmId}`);
    ctx.graphEdges.push({ from: stId, to: rmId, label: `state → ${f.name}` });
  }
}

function appendReadModelsLineage(readModels, aggregates, ctx) {
  for (const rm of readModels) {
    const rmId = `rm_${sanitizeId(rm.name)}`;
    const hasPii = (rm.fields ?? []).some(f => f.sensitivity === 'pii' || f.sensitivity === 'secret');
    const vis = (rm.visibleTo ?? []).join(',') || 'default';
    ctx.lines.push(`  ${rmId}["RM: ${escapeMermaidLabel(`${rm.name} (${vis})`)}"]`);
    ctx.addNode(rmId, `${rm.name} (${vis})`, 'readModel', hasPii ? 'pii' : null);
    for (const f of rm.fields ?? []) {
      appendReadModelFieldFlow(f, rm, rmId, aggregates, ctx);
    }
  }
}

// ── 4. Field-Level Lineage & PII Compliance Ledger ──
function buildFieldLineageDiagram(canonical, systemLineage = null) {
  const structures = canonical.structures ?? {};
  const aggregates = structures.aggregates ?? [];
  const readModels = structures.readModels ?? [];
  const folds = canonical.eventFolds ?? [];
  const lineage = canonical.lineage ?? {};
  const compliance = structures.compliance ?? null;

  const lines = ['flowchart LR'];
  const graphNodes = [];
  const graphEdges = [];
  const seen = new Set();
  const addNode = (id, label, group, sensitivity = null) => {
    if (seen.has(id)) return;
    seen.add(id);
    graphNodes.push({ id, label, group, sensitivity });
  };
  const ctx = { lines, seen, addNode, graphEdges };

  appendAggregateEventLineage(aggregates, ctx);
  appendFoldLineage(folds, ctx);
  appendReadModelsLineage(readModels, aggregates, ctx);

  const normLineage = normalizeSystemLineageForDiagrams(systemLineage, [canonical]);
  const mermaid = normLineage ? renderSystemLineageMermaid(normLineage) : lines.join('\n');
  const markdown = normLineage
    ? renderSystemLineageMarkdown(systemLineage)
    : `# Field Lineage & Compliance (${canonical.system}/${canonical.subdomain || canonical.context})\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`;

  return {
    id: 'field-lineage',
    space: 'problem',
    category: '09-lineage-compliance',
    title: normLineage ? '跨子域字段血缘与 PII 污点追踪 (System Lineage)' : '字段血缘账本与隐私合规 (Field Lineage & PII)',
    subtitle: '命令参数 → 领域事件 → 聚合状态折叠 → 读模型投影 + 豁免台账 + 合规门禁',
    summary: normLineage
      ? `${normLineage.summary.subdomainCount} 子域 · ${normLineage.summary.integrationEdgeCount} 条跨子域流 · ${normLineage.summary.piiLeakCount} 个 PII 泄露`
      : `${graphNodes.length} 个血缘节点 · ${graphEdges.length} 条字段流 · ${(lineage.waivers ?? []).length} 项机器校验豁免`,
    mermaid,
    markdown,
    structured: {
      kind: 'flow-graph',
      nodes: graphNodes,
      edges: graphEdges,
      coverage: lineage.coverage ?? {},
      waivers: lineage.waivers ?? [],
      compliance,
      systemLineage: normLineage ? {
        summary: normLineage.summary,
        integrations: normLineage.integrations,
        piiLeaks: normLineage.piiLeaks,
      } : null,
    },
  };
}

function renderSystemLineageMermaid(systemLineage) {
  const norm = normalizeSystemLineageForDiagrams(systemLineage);
  const lines = ['flowchart LR'];
  for (const s of norm.subdomains ?? []) {
    lines.push(`  SD_${sanitizeId(s.subdomain)}["Subdomain: ${escapeMermaidLabel(s.subdomain)} (${s.subdomainType || 'domain'})"]`);
  }
  for (const integ of norm.integrations ?? []) {
    const label = `${integ.relation} [${integ.boundary}] (${integ.fromEvent} -> ${integ.toTarget})`;
    lines.push(`  SD_${sanitizeId(integ.fromSubdomain)} -->|"${escapeMermaidLabel(label)}"| SD_${sanitizeId(integ.toSubdomain)}`);
  }
  return lines.join('\n');
}

function normalizeDomainMapIntegration(i) {
  return {
    id: i.id,
    fromSubdomain: i.from?.subdomain ?? i.upstreamSubdomain,
    fromEvent: i.from?.event ?? i.upstreamEvent,
    toSubdomain: i.to?.subdomain ?? i.downstreamSubdomain,
    toTarget: i.to?.command || i.to?.port || i.downstreamTarget,
    relation: i.relation || 'U/D-ACL',
    boundary: i.boundaryKind || 'cross-subdomain',
  };
}

function buildSubdomainGraph(subdomains, integrations) {
  const mLines = ['flowchart LR'];
  const graphNodes = [];
  const graphEdges = [];
  for (const sd of subdomains) {
    const nid = `SD_${sanitizeId(sd.subdomain)}`;
    const label = `${sd.subdomain} [${sd.subdomainType || 'core'}]`;
    mLines.push(`  ${nid}["${escapeMermaidLabel(label)}"]`);
    graphNodes.push({ id: nid, label, group: sd.subdomainType || 'core', detail: `BC: ${sd.boundedContext || sd.subdomain}` });
  }
  for (const it of integrations) {
    if (!it.fromSubdomain || !it.toSubdomain) continue;
    const fromId = `SD_${sanitizeId(it.fromSubdomain)}`;
    const toId = `SD_${sanitizeId(it.toSubdomain)}`;
    const lbl = `${it.relation}: ${it.fromEvent || ''} → ${it.toTarget || ''}`;
    mLines.push(`  ${fromId} -->|"${escapeMermaidLabel(lbl)}"| ${toId}`);
    graphEdges.push({ from: fromId, to: toId, label: lbl });
  }
  return { mermaid: mLines.join('\n'), graphNodes, graphEdges };
}

function resolveBoundedContextGroups(subdomains, domainMap) {
  const bcGroups = new Map();
  if (Array.isArray(domainMap?.boundedContexts) && domainMap.boundedContexts.length > 0) {
    for (const bc of domainMap.boundedContexts) {
      bcGroups.set(bc.name, bc.subdomains ?? []);
    }
    return bcGroups;
  }
  for (const sd of subdomains) {
    const bcName = sd.boundedContext || sd.subdomain;
    if (!bcGroups.has(bcName)) bcGroups.set(bcName, []);
    bcGroups.get(bcName).push(sd.subdomain);
  }
  return bcGroups;
}

function renderContextMapperCml(subdomains, integrations, domainMap) {
  const typeMap = { core: 'CORE_DOMAIN', supporting: 'SUPPORTING_DOMAIN', generic: 'GENERIC_SUBDOMAIN' };
  const cmlLines = [
    `/* Auto-generated ContextMapper (.cml) from co-arising 2.0 Truth (${subdomains[0]?.system || 'System'}) */`,
    `Domain ${sanitizeId(subdomains[0]?.system || 'EnterpriseDomain')} {`,
  ];
  for (const sd of subdomains) {
    cmlLines.push(`  Subdomain ${sanitizeId(sd.subdomain)} {`);
    cmlLines.push(`    type = ${typeMap[sd.subdomainType] || 'CORE_DOMAIN'}`);
    cmlLines.push('  }');
  }
  cmlLines.push('}', '');

  const bcGroups = resolveBoundedContextGroups(subdomains, domainMap);
  for (const [bcName, sds] of bcGroups) {
    cmlLines.push(`BoundedContext ${sanitizeId(bcName)} implements ${sds.map(sanitizeId).join(', ')} {}`);
  }
  if (integrations.length > 0) {
    cmlLines.push('', `ContextMap ${sanitizeId(subdomains[0]?.system || 'System')}ContextMap {`);
    const sdToBc = new Map();
    for (const [bcName, sds] of bcGroups) {
      cmlLines.push(`  contains ${sanitizeId(bcName)}`);
      for (const sd of sds) sdToBc.set(sd, bcName);
    }
    for (const it of integrations) {
      const fromBc = sanitizeId(sdToBc.get(it.fromSubdomain) || it.fromSubdomain);
      const toBc = sanitizeId(sdToBc.get(it.toSubdomain) || it.toSubdomain);
      if (fromBc !== toBc) cmlLines.push(`  ${fromBc} [U,OHS,PL]->[D,ACL] ${toBc}`);
    }
    cmlLines.push('}');
  }
  return `${cmlLines.join('\n')}\n`;
}

// ── 5. Problem-Space Subdomain Map + ContextMapper (.cml) Exporter ──
export function buildSubdomainMapDiagram(canonicals, domainMap = null, systemLineage = null) {
  const normLineage = normalizeSystemLineageForDiagrams(systemLineage, canonicals, domainMap);
  const subdomains = normLineage?.subdomains?.length ? normLineage.subdomains : canonicals.map(c => ({
    system: c.system,
    subdomain: c.subdomain || c.context,
    subdomainType: c.subdomainType || 'core',
    boundedContext: c.context,
  }));
  const integrations = normLineage?.integrations ?? (domainMap?.integrations ?? []).map(normalizeDomainMapIntegration);

  const { mermaid, graphNodes, graphEdges } = buildSubdomainGraph(subdomains, integrations);
  const cml = renderContextMapperCml(subdomains, integrations, domainMap);

  return {
    id: 'subdomain-map',
    space: 'problem',
    category: '04-05-subdomain-context-map',
    title: '问题空间子域与 ACL 上下文映射 (Subdomain & Context Map)',
    subtitle: '稳定问题空间 Subdomain 集成契约 + ContextMapper (.cml) 标准导出',
    summary: `${subdomains.length} 个子域 · ${integrations.length} 条 ACL 跨子域契约 · 支持 ContextMapper .cml 导出`,
    mermaid,
    cml,
    markdown: `# Subdomain & Context Map\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n\n## ContextMapper (.cml)\n\n\`\`\`cml\n${cml}\`\`\`\n`,
    structured: {
      kind: 'flow-graph',
      nodes: graphNodes,
      edges: graphEdges,
      subdomains,
      integrations,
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
