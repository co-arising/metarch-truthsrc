import {
  escapeMermaidLabel,
  normalizeSystemLineageForDiagrams,
  sanitizeId,
} from './helpers.mjs';

function renderOnionMermaid(canonical, parts) {
  const { inboundPorts, outboundPorts, appBehs, domBehs, aggregates, clozeSet } = parts;
  const mvs = canonical.readside?.materializedViews ?? [];
  const lines = ['flowchart TB', '  subgraph L_IF["4. Interfaces Layer (HTTP / Event / Scheduler Entrypoints)"]'];
  for (const p of inboundPorts) {
    for (const op of p.operations ?? []) {
      const id = `IF_${sanitizeId(p.name)}_${sanitizeId(op.name)}`;
      const kind = op.callerKind || op.authz?.mode || 'http';
      lines.push(`    ${id}["${escapeMermaidLabel(`${p.name}.${op.name} [${kind}]`)}"]`);
    }
  }
  if (inboundPorts.length === 0) lines.push('    IF_NONE["(no inbound ports)"]');
  lines.push('  end', '  subgraph L_APP["3. Application Layer (Stories & Orchestration)"]');
  for (const b of appBehs) {
    const ch = clozeSet.has(b.target) ? '4B @cloze' : '4A det';
    lines.push(`    APP_${sanitizeId(b.target)}["${escapeMermaidLabel(`${b.target} [${ch}]`)}"]`);
  }
  if (appBehs.length === 0) lines.push('    APP_NONE["(no application stories)"]');
  lines.push('  end', '  subgraph L_DOM["1-2. Pure Domain Layer (Zero-IO Aggregates & Z3 Slices)"]');
  for (const a of aggregates) {
    const sliceCount = domBehs.filter(b => b.target.startsWith(`${a.name}.`)).length;
    lines.push(`    DOM_${sanitizeId(a.name)}["${escapeMermaidLabel(`Aggregate: ${a.name} (${sliceCount} Z3 slices)`)}"]`);
  }
  lines.push('  end', '  subgraph L_INFRA["5. Infrastructure Layer (Outbound Adapters & Persistence)"]');
  for (const p of outboundPorts) lines.push(`    INF_${sanitizeId(p.name)}["${escapeMermaidLabel(`Adapter: ${p.name}`)}"]`);
  for (const mv of mvs) {
    lines.push(`    MV_${sanitizeId(mv.name)}["${escapeMermaidLabel(`ReadSide MV: ${mv.name} (${mv.refreshMode || 'stream'})`)}"]`);
  }
  if (outboundPorts.length === 0 && mvs.length === 0) lines.push('    INF_NONE["(pure in-memory / no outbound ports)"]');
  lines.push('  end', '  L_IF --> L_APP', '  L_APP --> L_DOM', '  L_INFRA -.->|"implements Ports (DIP)"| L_APP');
  return lines.join('\n');
}

function buildOnionStructuredLayers(canonical, parts) {
  const { inboundPorts, outboundPorts, appBehs, aggregates, clozeSet } = parts;
  return [
    {
      name: 'Interfaces (HTTP / Event / Scheduler)',
      tone: 'blue',
      items: inboundPorts.flatMap(p => (p.operations ?? []).map(op => ({
        label: `${p.name}.${op.name}`,
        badge: op.authz?.mode || op.callerKind || 'http',
      }))),
    },
    {
      name: 'Application (Orchestration & Policies)',
      tone: 'purple',
      items: appBehs.map(b => ({
        label: b.target,
        badge: clozeSet.has(b.target) ? '4B @cloze' : '4A deterministic',
      })),
    },
    {
      name: 'Pure Domain (Aggregates & Z3 Verified Slices)',
      tone: 'emerald',
      items: aggregates.map(a => ({
        label: a.name,
        badge: `${a.commands.length} cmds / ${a.events.length} evts`,
      })),
    },
    {
      name: 'Infrastructure (Outbound Ports & Materialized Views)',
      tone: 'amber',
      items: [
        ...outboundPorts.map(p => ({ label: p.name, badge: 'outbound port' })),
        ...(canonical.readside?.materializedViews ?? []).map(mv => ({
          label: mv.name,
          badge: `${mv.refreshMode || 'stream'} · ${mv.storage}`,
        })),
      ],
    },
  ];
}

// ── 6. Solution Space: Onion 5-Layer Architecture & Codegen Channels ──
export function buildOnionArchitectureDiagram(canonical) {
  const structures = canonical.structures ?? {};
  const behaviors = canonical.behaviors ?? [];
  const clozeSlots = canonical.clozeSlots ?? [];
  const ports = structures.ports ?? [];
  const parts = {
    inboundPorts: ports.filter(p => p.direction === 'inbound'),
    outboundPorts: ports.filter(p => p.direction === 'outbound'),
    appBehs: behaviors.filter(b => b.layer === 'application'),
    domBehs: behaviors.filter(b => b.layer === 'domain'),
    aggregates: structures.aggregates ?? [],
    clozeSet: new Set(clozeSlots.map(s => s.target)),
  };

  const mermaid = renderOnionMermaid(canonical, parts);
  return {
    id: 'onion-architecture',
    space: 'solution',
    category: 'solution-onion',
    title: '洋葱五层架构与代码生成通道 (Onion 5-Layer & Channels)',
    subtitle: 'Interfaces → Application → Pure Domain ← Infrastructure（DIP 依赖倒置 + 4A 确定性 / 4B @cloze 槽位）',
    summary: `Domain ${parts.domBehs.length} 切片 · Application ${parts.appBehs.length} 故事 · 4A 确定性 ${canonical.verificationSummary?.deterministicCount ?? 0} · 4B @cloze ${clozeSlots.length}`,
    mermaid,
    markdown: `# Solution Space — Onion 5-Layer Architecture\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
    structured: {
      kind: 'onion-layers',
      layers: buildOnionStructuredLayers(canonical, parts),
    },
  };
}

function appendAuthzCallerEdges(row, opId, ctx) {
  if (row.mode === 'external-pdp') {
    const ref = row.policyRef || 'external';
    const pdpId = `PDP_${sanitizeId(ref)}`;
    ctx.lines.push(`  ${pdpId}{{"PDP: ${escapeMermaidLabel(ref)}"}}`);
    ctx.lines.push(`  ${pdpId} -->|"${escapeMermaidLabel(row.action || 'allow')}"| ${opId}`);
    ctx.addNode(pdpId, `PDP: ${ref}`, 'pdp');
    ctx.graphEdges.push({ from: pdpId, to: opId, label: `${row.action || ''} (${row.scope || ''})` });
    return;
  }
  if ((row.allowedRoles ?? []).length > 0) {
    for (const r of row.allowedRoles) {
      const rid = `ROLE_${sanitizeId(r)}`;
      ctx.lines.push(`  ${rid}["Role: ${escapeMermaidLabel(r)}"]`);
      ctx.lines.push(`  ${rid} -->|"${escapeMermaidLabel(row.action || row.mode)}"| ${opId}`);
      ctx.addNode(rid, r, 'role');
      ctx.graphEdges.push({ from: rid, to: opId, label: `${row.mode} · ${row.scope || ''}` });
    }
    return;
  }
  const caller = row.mode || row.callerKind || 'public';
  const callerId = `CALLER_${sanitizeId(caller)}`;
  ctx.lines.push(`  ${callerId}["${escapeMermaidLabel(caller)}"]`, `  ${callerId} --> ${opId}`);
  ctx.addNode(callerId, caller, 'role');
  ctx.graphEdges.push({ from: callerId, to: opId, label: row.callerKind || '' });
}

function appendAuthzResourceAndEntitlements(row, opId, ctx) {
  if (row.resource?.type) {
    const resId = `RES_${sanitizeId(row.resource.type)}`;
    const resLabel = `Resource: ${row.resource.type}${row.resource.ownerField ? ` (${row.resource.ownerField})` : ''}`;
    const rel = row.resource.relation || 'resource';
    ctx.lines.push(`  ${resId}[("${escapeMermaidLabel(resLabel)}")]`, `  ${opId} -->|"${escapeMermaidLabel(rel)}"| ${resId}`);
    ctx.addNode(resId, resLabel, 'resource');
    ctx.graphEdges.push({ from: opId, to: resId, label: rel });
  }
  for (const ent of row.requiresEntitlement ?? []) {
    const entId = `ENT_${sanitizeId(ent.code)}`;
    ctx.lines.push(`  ${entId}{{"Entitlement: ${escapeMermaidLabel(ent.code)}"}}`, `  ${entId} -.->|"requires"| ${opId}`);
    ctx.addNode(entId, `Entitlement: ${ent.code}`, 'pdp');
    ctx.graphEdges.push({ from: entId, to: opId, label: ent.matchParam ? `match:${ent.matchParam}` : 'requires' });
  }
}

// ── 7. Solution Space: Authz PEP / PDP Matrix ──
export function buildAuthzMatrixDiagram(canonical) {
  const authzMatrix = canonical.lineage?.authzMatrix ?? [];
  const roles = canonical.structures?.roles ?? [];
  const lines = ['flowchart LR'];
  const graphNodes = [];
  const graphEdges = [];
  const seen = new Set();
  const addNode = (id, label, group) => {
    if (seen.has(id)) return;
    seen.add(id);
    graphNodes.push({ id, label, group });
  };
  const ctx = { lines, addNode, graphEdges };

  for (const row of authzMatrix) {
    const opId = `OP_${sanitizeId(row.operation)}`;
    lines.push(`  ${opId}["${escapeMermaidLabel(`${row.operation} (${row.mode || 'undeclared'})`)}"]`);
    addNode(opId, `${row.operation}`, 'operation');
    appendAuthzCallerEdges(row, opId, ctx);
    appendAuthzResourceAndEntitlements(row, opId, ctx);
  }
  if (authzMatrix.length === 0) lines.push('  Empty["No inbound authz operations declared"]');

  const mermaid = lines.join('\n');
  return {
    id: 'authz-matrix',
    space: 'solution',
    category: 'solution-authz',
    title: '入站权限边界与 PEP/PDP 矩阵 (Authz Boundary)',
    subtitle: 'auth-core 兼容角色映射 + External PDP (Workday/OPA/OpenFGA) + 内部触发隔离',
    summary: `${roles.length} 个角色 · ${authzMatrix.length} 个入站操作契约`,
    mermaid,
    markdown: `# Solution Space — Authz PEP/PDP Matrix\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
    structured: {
      kind: 'authz-matrix',
      roles,
      rows: authzMatrix,
      nodes: graphNodes,
      edges: graphEdges,
    },
  };
}

function appendMaterializedViewToReadSide(mv, readModels, ctx) {
  const mvId = `MV_${sanitizeId(mv.name)}`;
  const mvLabel = `${mv.name} [${mv.refreshMode || 'stream'} · ${mv.storage}]`;
  ctx.lines.push(`  ${mvId}[("${escapeMermaidLabel(mvLabel)}")]`);
  ctx.addNode(mvId, mvLabel, 'materializedView', `${mv.strategy} · ${(mv.derivedColumns ?? []).length} cols`);
  for (const rmName of mv.servesReadModels ?? []) {
    const rm = readModels.find(r => r.name === rmName);
    const rmId = `RM_${sanitizeId(rmName)}`;
    const vis = (rm?.visibleTo ?? []).join(',') || 'default';
    ctx.lines.push(`  ${rmId}["RM: ${escapeMermaidLabel(`${rmName} (${vis})`)}"]`, `  ${mvId} --> ${rmId}`);
    ctx.addNode(rmId, `${rmName} (${vis})`, 'readModel', rm?.rowScope || '');
    ctx.graphEdges.push({ from: mvId, to: rmId, label: mv.strategy });
    for (const evRef of rm?.sourceEvents ?? []) {
      const evId = `EV_${sanitizeId(evRef)}`;
      ctx.lines.push(`  ${evId}["Event: ${escapeMermaidLabel(evRef)}"]`, `  ${evId} --> ${mvId}`);
      ctx.addNode(evId, evRef, 'event');
      ctx.graphEdges.push({ from: evId, to: mvId, label: mv.refreshMode || 'stream' });
    }
  }
}

function appendLogicalReadModelsFallback(readModels, ctx) {
  for (const rm of readModels) {
    const rmId = `RM_${sanitizeId(rm.name)}`;
    ctx.lines.push(`  ${rmId}["Logical RM: ${escapeMermaidLabel(rm.name)}"]`);
    ctx.addNode(rmId, rm.name, 'readModel', (rm.visibleTo ?? []).join(','));
    for (const evRef of rm.sourceEvents ?? []) {
      const evId = `EV_${sanitizeId(evRef)}`;
      ctx.lines.push(`  ${evId}["Event: ${escapeMermaidLabel(evRef)}"]`, `  ${evId} --> ${rmId}`);
      ctx.addNode(evId, evRef, 'event');
      ctx.graphEdges.push({ from: evId, to: rmId, label: 'projects' });
    }
  }
}

// ── 8. Solution Space: ReadSide Physical Materialization Topology ──
export function buildReadSideDiagram(canonical) {
  const readModels = canonical.structures?.readModels ?? [];
  const mvs = canonical.readside?.materializedViews ?? [];
  const lines = ['flowchart LR'];
  const graphNodes = [];
  const graphEdges = [];
  const seen = new Set();
  const addNode = (id, label, group, detail = '') => {
    if (seen.has(id)) return;
    seen.add(id);
    graphNodes.push({ id, label, group, detail });
  };
  const ctx = { lines, addNode, graphEdges };

  for (const mv of mvs) appendMaterializedViewToReadSide(mv, readModels, ctx);
  if (mvs.length === 0) appendLogicalReadModelsFallback(readModels, ctx);

  const mermaid = lines.join('\n');
  return {
    id: 'readside-topology',
    space: 'solution',
    category: 'solution-readside',
    title: 'CQRS 读侧物理物化拓扑 (ReadSide Stream/Batch Topology)',
    subtitle: '事件流 → 流/批/流批一体共享物化视图 → 逻辑读模型（行级权限 & 字段脱敏）',
    summary: `${mvs.length} 张物理物化表 · 服务 ${readModels.length} 个逻辑读模型`,
    mermaid,
    markdown: `# Solution Space — ReadSide Physical Materialization\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
    structured: {
      kind: 'flow-graph',
      nodes: graphNodes,
      edges: graphEdges,
      materializedViews: mvs,
      readModels: readModels.map(r => ({
        name: r.name,
        visibleTo: r.visibleTo ?? [],
        rowScope: r.rowScope ?? null,
        fieldCount: (r.fields ?? []).length,
      })),
    },
  };
}

// ── 9. Solution Space: Layered Testing Strategy & Parallel TDD ──
export function buildTestingStrategyDiagram(canonical) {
  const t = canonical.testing ?? null;
  const lines = ['flowchart TB'];
  if (t?.layers) {
    lines.push(`  T_DOM["1. Domain: ${escapeMermaidLabel(t.layers.domain.harness)} · cov>=${t.layers.domain.minLineCoverage ?? '-'}% · mutation=${t.layers.domain.mutationGate}"]`);
    lines.push(`  T_APP["2. Application: ${escapeMermaidLabel(t.layers.application.harness)} · cov>=${t.layers.application.minLineCoverage ?? '-'}% · ${(t.layers.application.doubles ?? []).length} doubles"]`);
    lines.push(`  T_IF["3. Interfaces: ${escapeMermaidLabel(t.layers.interfaces.harness)} · authzMatrix=${t.layers.interfaces.verifyAuthzMatrix}"]`);
    lines.push(`  T_INF["4. Infrastructure: ${escapeMermaidLabel(t.layers.infrastructure.harness)} · requireTck=${t.layers.infrastructure.requireTck}"]`);
    lines.push(`  T_WT["Parallel TDD Isolation: workspaceMode=${escapeMermaidLabel(t.parallelTdd?.workspaceMode || 'share')}"]`);
    lines.push('  T_DOM --> T_APP --> T_IF --> T_INF --> T_WT');
  } else {
    lines.push('  T_DEF["Default v2 Gate: Z3 SMT + Locked Domain/App/Interfaces Oracles + Onion DIP"]');
  }

  const mermaid = lines.join('\n');
  return {
    id: 'testing-strategy',
    space: 'solution',
    category: 'solution-testing',
    title: '分层测试策略与并行 TDD 隔离 (Layered Testing & Worktree)',
    subtitle: '纯域无 Mock + 应用替身策略 + 接口鉴权实测 + 基础设施 TCK + Git Worktree 隔离',
    summary: t
      ? `Domain ${t.layers.domain.harness} · App ${t.layers.application.harness} · Worktree=${t.parallelTdd.workspaceMode}`
      : '使用默认 v2 锁定测试与 Z3 验证门禁',
    mermaid,
    markdown: `# Solution Space — Layered Testing Strategy\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
    structured: {
      kind: 'testing-strategy',
      testing: t,
    },
  };
}

function resolveDeploymentBoundedContexts(canonicals, domainMap) {
  if (Array.isArray(domainMap?.boundedContexts) && domainMap.boundedContexts.length > 0) {
    return domainMap.boundedContexts.map(bc => ({
      name: bc.name,
      deployableUnit: bc.deployableUnit || bc.name,
      subdomains: bc.subdomains ?? [],
    }));
  }
  const byBc = new Map();
  for (const c of canonicals) {
    const bcName = c.context || c.subdomain || 'default';
    if (!byBc.has(bcName)) byBc.set(bcName, []);
    byBc.get(bcName).push(c.subdomain || c.context);
  }
  return [...byBc.entries()].map(([name, subdomains]) => ({ name, deployableUnit: name, subdomains }));
}

function resolveDeploymentStyleLabel(bcs) {
  if (bcs.length === 1 && bcs[0].subdomains.length > 1) return 'Modular Monolith (同进程多子域)';
  if (bcs.length > 1) return `Distributed Microservices (${bcs.length} BCs)`;
  return 'Single BoundedContext';
}

// ── 10. Solution Space: BoundedContexts Deployment Topology ──
export function buildDeploymentTopologyDiagram(canonicals, domainMap = null, systemLineage = null) {
  const bcs = resolveDeploymentBoundedContexts(canonicals, domainMap);
  const lines = ['flowchart LR'];
  for (const bc of bcs) {
    lines.push(`  subgraph BC_${sanitizeId(bc.name)}["BC: ${escapeMermaidLabel(bc.name)} (${escapeMermaidLabel(bc.deployableUnit)})"]`);
    for (const sd of bc.subdomains) {
      lines.push(`    SD_${sanitizeId(sd)}["Subdomain: ${escapeMermaidLabel(sd)}"]`);
    }
    lines.push('  end');
  }
  const normLineage = normalizeSystemLineageForDiagrams(systemLineage, canonicals, domainMap);
  const integrations = normLineage?.integrations ?? [];
  for (const it of integrations) {
    const edgeOp = it.boundary === 'same-bc' ? '-->' : '==>';
    lines.push(`  SD_${sanitizeId(it.fromSubdomain)} ${edgeOp}|"${escapeMermaidLabel(`${it.boundary}: ${it.fromEvent}`)}"| SD_${sanitizeId(it.toSubdomain)}`);
  }

  const mermaid = lines.join('\n');
  const styleLabel = resolveDeploymentStyleLabel(bcs);
  return {
    id: 'deployment-topology',
    space: 'solution',
    category: 'solution-deployment',
    title: '解决方案空间部署拓扑 (BoundedContexts Deployment)',
    subtitle: '问题空间子域 → 可演进限界上下文部署单元（单体 ↔ 微服务零改真源）',
    summary: `${styleLabel} · ${bcs.length} 个部署单元 · 承载 ${bcs.reduce((a, b) => a + b.subdomains.length, 0)} 个问题空间子域`,
    mermaid,
    markdown: `# Solution Space — BoundedContexts Deployment Topology\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
    structured: {
      kind: 'deployment-topology',
      style: styleLabel,
      boundedContexts: bcs,
      integrations,
    },
  };
}
