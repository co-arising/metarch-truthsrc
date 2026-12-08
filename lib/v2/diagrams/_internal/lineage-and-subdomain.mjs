// Field-lineage & Subdomain/ContextMapper diagram builders extracted from diagrams.mjs (#19, OPT-C2).
import { renderSystemLineageMarkdown } from '../../system-lineage.mjs';
import {
  escapeMermaidLabel,
  normalizeSystemLineageForDiagrams,
  sanitizeId,
} from './helpers.mjs';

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

export function buildFieldLineageDiagram(canonical, systemLineage = null) {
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

export function buildDomainModelDiagram(canonical) {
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
