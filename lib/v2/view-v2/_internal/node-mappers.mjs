// Node-kind source/location mappers extracted from view-v2.mjs (#19, OPT-C2).

export function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function findBlockSpan(lines, predicate, { maxLines = 18 } = {}) {
  for (let i = 0; i < lines.length; i += 1) {
    if (!predicate(lines[i], i)) continue;
    const startLine = i + 1;
    let endLine = startLine;
    for (let j = i + 1; j < Math.min(lines.length, i + maxLines); j += 1) {
      const line = lines[j];
      if (line.trim() === '' || /^\s*\/\/\s*@(ProvenanceId|CoArisingSpec|cloze:)/u.test(line)) break;
      if (/^\s*\[[A-Z0-9_-]+\]/u.test(line)) break;
      if (/^\s{0,2}-\s+name:\s/u.test(line) && j > i) break;
      endLine = j + 1;
    }
    return { startLine, endLine };
  }
  return null;
}

export function toSnake(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
    .toLowerCase();
}

export function toPascal(name) {
  return String(name ?? '')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(p => p[0].toUpperCase() + p.slice(1))
    .join('');
}

function mapExactOrVoNode(ctx, { row, sources, locations, seenLoc }) {
  const isExact = row.kind === 'exact-type';
  const section = isExact ? 'exactTypes' : 'valueObjects';
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, section, row.name);
  if (hit) sources.push(ctx.makeSource(hit.rel, `正交结构声明（${section}）`, `${section}/${row.name}`, hit.span));
  ctx.addProvHits(row, locations, seenLoc, `${isExact ? 'exact' : 'vo'}:${row.name}`);
  const nameRe = new RegExp(`\\b${escapeRe(row.name)}\\b`, 'u');
  for (const rel of ctx.scaffoldFiles) {
    if (rel.endsWith(`/domain/values/${row.name}.scala`) || (isExact && (rel.endsWith('DomainTypes.scala') || rel.endsWith('exact.ts')))) {
      const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => nameRe.test(l) || (isExact && l.includes('export function dec(')), { maxLines: 14 });
      ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
    } else if (rel.endsWith('shared_value_objects.proto')) {
      const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(`message ${row.name}PO`), { maxLines: 8 });
      if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
    }
  }
}

function mapReadModelNode(ctx, { row, sources, locations, seenLoc }) {
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'readModels', row.name);
  if (hit) sources.push(ctx.makeSource(hit.rel, '正交结构声明（readModels）', `readModels/${row.name}`, hit.span));
  ctx.addProvHits(row, locations, seenLoc, `readmodel:${row.name}`);
  for (const khit of ctx.knowledgeIndex.get(row.name) ?? []) {
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(khit.rel, row.id, khit.span, { sourceIdentity: row.id }));
  }
  const stem = toPascal(row.name).replace(/View$/u, '');
  const isReadsidePath = rel => rel.includes('/readside/') || rel.includes('/readmodels/') || rel.includes('/projection/') || rel.endsWith('ReadsideBootstrap.scala');
  for (const rel of ctx.scaffoldFiles) {
    if (isReadsidePath(rel) && (rel.includes(stem) || rel.includes(row.name))) {
      const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => /\b(?:class|object|trait)\s+/u.test(l), { maxLines: 14 });
      ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
    }
  }
  for (const rel of ctx.handwrittenFiles) {
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(row.name), { maxLines: 8 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapPortNode(ctx, { row, sources, locations, seenLoc }) {
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'ports', row.name);
  if (hit) sources.push(ctx.makeSource(hit.rel, '应用端口声明（ports）', `ports/${row.name}`, hit.span));
  const isPortFile = rel => rel.includes('port') || rel.includes('Port') || rel.includes('router') || rel.includes('Router')
    || rel.includes('Contract.scala') || rel.includes('PlayController.scala') || rel.endsWith('/routes') || rel.includes('CommandDsl.scala');
  for (const rel of ctx.scaffoldFiles) {
    if (!isPortFile(rel)) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(row.name) || l.includes('Handler') || l.includes('RouteDescriptor') || l.includes('api.'), { maxLines: 12 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapAggregateNode(ctx, { row, sources, locations, seenLoc }) {
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'aggregates', row.name);
  if (hit) sources.push(ctx.makeSource(hit.rel, '聚合结构声明（aggregates）', `aggregates/${row.name}`, hit.span));
  ctx.addProvHits(row, locations, seenLoc, `agg:${row.name}`, { before: 1, after: 18 });
  const strictSuffixes = [
    `/domain/entities/${row.name}Entity.scala`,
    `/domain/entities/behaviors/${row.name}EventHandler.scala`,
    `/domain/entities/${row.name}Axioms.scala`,
    `/domain/invariants/${row.name}Rules.scala`,
    `/application/aggregates/${row.name}Protocol.scala`,
    `/application/aggregates/${row.name}Aggregate.scala`,
    `/application/aggregates/behaviors/${row.name}Behaviors.scala`,
    `/application/aggregates/repository/${row.name}Repository.scala`,
    `/infrastructure/bootstrap/${row.name}Bootstrap.scala`,
    `protobuf/${toSnake(row.name)}.proto`,
  ];
  for (const suffix of strictSuffixes) {
    const rel = ctx.scaffoldFiles.find(f => f.endsWith(suffix));
    if (!rel) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => /\b(?:object|trait|class|message)\s+/u.test(l), { maxLines: 16 });
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id, before: 1, after: 10 }));
  }
}

function mapCommandOrEventNode(ctx, { row, sources, locations, seenLoc }) {
  const isCmd = row.kind === 'command';
  const section = isCmd ? 'commands' : 'events';
  const label = isCmd ? '命令声明' : '事件声明';
  const shortName = row.name.split('.').at(-1);
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, section, shortName) || ctx.findInYamlFiles(ctx.yamlStructureFiles, null, shortName);
  if (hit) sources.push(ctx.makeSource(hit.rel, `${label}（${row.name}）`, `${section}/${row.name}`, hit.span));
  const re = new RegExp(`\\b${escapeRe(shortName)}\\b`, 'u');
  for (const rel of [...ctx.scaffoldFiles, ...ctx.handwrittenFiles]) {
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => re.test(l), { maxLines: 8 });
    if (span) {
      ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
      if (locations.length >= 6) break;
    }
  }
}

function mapBehaviorNode(ctx, { row, sources, locations, seenLoc }) {
  const earsRel = ctx.behaviorEarsMap.get(row.name);
  if (earsRel) {
    const rec = ctx.fileCache.get(earsRel);
    sources.push(ctx.makeSource(earsRel, 'EARS 行为真源', row.name, { startLine: 1, endLine: Math.min(rec.lines.length, 38) }));
  }
  const pascal = toPascal(row.name);
  if (row.layer === 'application') {
    for (const bRel of ctx.yamlBindingFiles) {
      const bSpan = findBlockSpan(ctx.fileCache.get(bRel).lines, l => l.includes(row.name), { maxLines: 10 });
      if (bSpan) sources.push(ctx.makeSource(bRel, '副作用绑定（bindings）', `bindings/${row.name}`, bSpan));
    }
    ctx.addProvHits(row, locations, seenLoc, `story:${row.name}`, { before: 1, after: 18 });
    ctx.addProvHits(row, locations, seenLoc, `interfaces:http:${row.name}`, { before: 1, after: 18 });
    const suffixes = [`/application/services/${pascal}Port.scala`, `/application/services/${pascal}Impl.scala`, `/application/services/${pascal}Cloze.scala`];
    for (const rel of [...ctx.scaffoldFiles, ...ctx.handwrittenFiles]) {
      if (!suffixes.some(s => rel.endsWith(s))) continue;
      const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => /\b(?:trait|object|class)\s+/u.test(l), { maxLines: 14 });
      ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
    }
    return;
  }
  const aggName = row.name.split('.')[0];
  ctx.addProvHits(row, locations, seenLoc, `agg:${aggName}`, { before: 1, after: 18 });
  const suffixes = [
    `/domain/invariants/${aggName}Rules.scala`,
    `/domain/entities/behaviors/${aggName}EventHandler.scala`,
    `/domain/services/impl/${pascal}Impl.scala`,
    `/domain/services/impl/${pascal}Cloze.scala`,
  ];
  for (const rel of [...ctx.scaffoldFiles, ...ctx.handwrittenFiles]) {
    if (!suffixes.some(s => rel.endsWith(s))) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => /\b(?:object|class)\s+/u.test(l), { maxLines: 16 });
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapClozeSlotNode(ctx, { row, sources, locations, seenLoc }) {
  const slot = ctx.clozeMap.get(row.name);
  const earsRel = slot ? ctx.behaviorEarsMap.get(slot.target) : null;
  if (earsRel) {
    const rec = ctx.fileCache.get(earsRel);
    sources.push(ctx.makeSource(earsRel, `关联 EARS 契约（${slot.target}）`, slot.target, { startLine: 1, endLine: Math.min(rec.lines.length, 32) }));
  }
  for (const hit of ctx.clozeIndex.get(row.name) ?? []) {
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(hit.rel, row.id, hit.span, { sourceIdentity: `cloze:${row.name}`, before: 2, after: 2 }));
  }
}

function mapRuleNode(ctx, { row, sources, locations, seenLoc }) {
  const [behName, ruleId] = row.id.replace(/^rule:/u, '').split('#');
  const earsRel = ctx.behaviorEarsMap.get(behName);
  if (earsRel) {
    const span = findBlockSpan(ctx.fileCache.get(earsRel).lines, l => l.includes(`[${ruleId}]`), { maxLines: 14 });
    sources.push(ctx.makeSource(earsRel, `EARS 规则 [${ruleId}]`, `${behName}#${ruleId}`, span));
  }
  ctx.addProvHits(row, locations, seenLoc, `${behName}#${ruleId}`);
  for (const hit of ctx.knowledgeIndex.get(ruleId) ?? []) {
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(hit.rel, row.id, hit.span, { sourceIdentity: `${behName}#${ruleId}`, before: 1, after: 4 }));
  }
  const re = new RegExp(`["']${escapeRe(ruleId)}["']`, 'u');
  for (const rel of ctx.handwrittenFiles) {
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => re.test(l), { maxLines: 4 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: `${behName}#${ruleId}`, before: 1, after: 2 }));
  }
  for (const [specKey, srcId] of [[ruleId, `${behName}#${ruleId}`], [`HTTP_${ruleId}`, `HTTP_${ruleId}`]]) {
    for (const hit of ctx.specIndex.get(specKey) ?? []) {
      ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(hit.rel, row.id, hit.span, { sourceIdentity: srcId, before: 1, after: 3 }));
    }
  }
}

function mapRoleNode(ctx, { row, sources, locations, seenLoc }) {
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'roles', row.name);
  if (hit) sources.push(ctx.makeSource(hit.rel, '角色声明（roles）', `roles/${row.name}`, hit.span));
  const matchFiles = ['PlayController.scala', 'HttpRouter.scala', 'router.ts', 'InterfacesHttpSpec'];
  for (const rel of [...ctx.scaffoldFiles, ...ctx.testFiles]) {
    if (!matchFiles.some(m => rel.includes(m))) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(`"${row.name}"`), { maxLines: 8 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapAuthzPolicyNode(ctx, { row, sources, locations, seenLoc, payload }) {
  const portName = payload.port || row.name.split('.')[0];
  const opName = payload.operation || row.name.split('.')[1] || '';
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'ports', portName);
  if (hit) sources.push(ctx.makeSource(hit.rel, `权限策略声明（${row.name}）`, `ports/${portName}/${opName}`, hit.span));
  const isRouteFile = rel => rel.includes('PlayController.scala') || rel.includes('HttpRouter.scala') || rel.includes('router.ts') || rel.endsWith('/routes') || rel.includes('InterfacesHttpSpec');
  for (const rel of [...ctx.scaffoldFiles, ...ctx.testFiles]) {
    if (!isRouteFile(rel)) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(row.name) || (opName && l.includes(`${portName}/${opName}`)) || (opName && l.includes(`${portName}${toPascal(opName)}`)), { maxLines: 10 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapExternContractNode(ctx, { row, sources, locations, seenLoc, payload }) {
  const ecName = payload.name || row.name.split('.').at(-1);
  const ownerPort = payload.ownerPort || row.name.split('.')[0];
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'externContracts', ecName);
  if (hit) sources.push(ctx.makeSource(hit.rel, `外部契约声明（${ecName}）`, `externContracts/${ecName}`, hit.span));
  const matchFiles = ['ConnectorPort.scala', 'ConnectorImpl.scala', 'Port.scala', 'GeneratedBindingsModule.scala'];
  for (const rel of [...ctx.scaffoldFiles, ...ctx.handwrittenFiles]) {
    if (!matchFiles.some(m => rel.includes(m))) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(`def ${ecName}(`) || l.includes(`${ownerPort}Connector`), { maxLines: 6 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapAxiomNode(ctx, { row, sources, locations, seenLoc, payload }) {
  const target = payload.target || row.id.replace(/^axiom:/u, '').split('#')[0];
  const axId = payload.id || row.name;
  const earsRel = ctx.behaviorEarsMap.get(target);
  if (earsRel) {
    const span = findBlockSpan(ctx.fileCache.get(earsRel).lines, l => l.includes(`[${axId}]`), { maxLines: 6 });
    sources.push(ctx.makeSource(earsRel, `EARS 公理 [${axId}]`, `${target}#${axId}`, span));
  }
  const aggName = target.split('.')[0];
  ctx.addProvHits(row, locations, seenLoc, `axiom:${target}#${axId}`);
  ctx.addProvHits(row, locations, seenLoc, `axiom:${aggName}#${axId}`);
  for (const hitK of ctx.knowledgeIndex.get(axId) ?? []) {
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(hitK.rel, row.id, hitK.span, { sourceIdentity: row.id }));
  }
  for (const rel of [...ctx.scaffoldFiles, ...ctx.handwrittenFiles]) {
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(axId), { maxLines: 6 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapEventFoldNode(ctx, { row, sources, locations, seenLoc, payload }) {
  const aggName = payload.aggregate || row.name.split('.')[0];
  const evName = payload.event || row.name.split('.')[1];
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'events', evName) || ctx.findInYamlFiles(ctx.yamlStructureFiles, 'aggregates', aggName);
  if (hit) sources.push(ctx.makeSource(hit.rel, `事件状态折叠声明（${row.name}）`, `events/${row.name}`, hit.span));
  const tsSuffix = `${toSnake(aggName).replaceAll('_', '-')}.behavior.ts`;
  for (const rel of ctx.scaffoldFiles) {
    if (!rel.endsWith(`${aggName}EventHandler.scala`) && !rel.endsWith(tsSuffix)) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => l.includes(evName), { maxLines: 10 });
    if (span) ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapStoryNode(ctx, { row, sources, locations, seenLoc }) {
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, 'stories', row.name);
  if (hit) sources.push(ctx.makeSource(hit.rel, '故事契约声明（stories）', `stories/${row.name}`, hit.span));
  const pascal = toPascal(row.name);
  const suffixes = [`/${pascal}Port.scala`, `/${pascal}Impl.scala`, `/${pascal}PlayController.scala`, '/CallerContractSpec.scala'];
  for (const rel of [...ctx.scaffoldFiles, ...ctx.handwrittenFiles]) {
    if (!suffixes.some(s => rel.endsWith(s))) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => /\b(?:object|trait|final class)\s+/u.test(l), { maxLines: 14 });
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapSagaOrPipelineNode(ctx, { row, sources, locations, seenLoc, payload }) {
  const stem = toPascal(row.name).replace(/Saga$/u, '');
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, row.kind === 'pipeline' ? 'pipelines' : 'sagas', row.name)
    || ctx.findInYamlFiles(ctx.yamlStructureFiles, 'stories', payload.story || stem);
  if (hit) sources.push(ctx.makeSource(hit.rel, `${row.kind} 编排声明`, `${row.kind}/${row.name}`, hit.span));
  const suffixes = [
    `/${stem}SagaModule.scala`, `/${stem}CompositionHost.scala`, `/${stem}InvocationFace.scala`,
    `/${stem}ProcessBootstrap.scala`, '/SagaCoordinatorBootstrap.scala', `/${toSnake(stem)}_host.proto`,
  ];
  for (const rel of ctx.scaffoldFiles) {
    if (!suffixes.some(s => rel.endsWith(s))) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => /\b(?:object|trait|final class|message)\s+/u.test(l), { maxLines: 14 });
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapEffectNode(ctx, { row, sources, locations, seenLoc }) {
  const stem = toPascal(row.name).replace(/Effect$/u, '');
  for (const bRel of ctx.yamlBindingFiles) {
    const span = findBlockSpan(ctx.fileCache.get(bRel).lines, l => l.includes(row.name) || l.includes('protocol:'), { maxLines: 12 });
    if (span) sources.push(ctx.makeSource(bRel, '副作用协议绑定（bindings）', `effects/${row.name}`, span));
  }
  const suffixes = [
    `/${stem}EffectFace.scala`, `/${stem}EffectPortImpl.scala`, `/${stem}EffectBootstrap.scala`,
    `/${toSnake(stem)}_effect.proto`, `/${toSnake(stem).replaceAll('_', '-')}.effect-adapter.ts`, '/ta-effect-adapter.ts',
  ];
  for (const rel of [...ctx.scaffoldFiles, ...ctx.handwrittenFiles]) {
    if (!suffixes.some(s => rel.endsWith(s))) continue;
    const span = findBlockSpan(ctx.fileCache.get(rel).lines, l => /\b(?:object|trait|final class|message|export)\s+/u.test(l), { maxLines: 14 });
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(rel, row.id, span, { sourceIdentity: row.id }));
  }
}

function mapNarrativeNode(ctx, { row, sources, locations, seenLoc }) {
  const SECTION_BY_KIND = { 'use-case': 'useCases', journey: 'journeys', compliance: 'compliance' };
  const sec = SECTION_BY_KIND[row.kind] ?? 'compliance';
  const hit = ctx.findInYamlFiles(ctx.yamlStructureFiles, sec, row.name);
  if (hit) sources.push(ctx.makeSource(hit.rel, `${row.kind} 声明`, `${sec}/${row.name}`, hit.span));
  for (const hitK of ctx.knowledgeIndex.get(row.name) ?? []) {
    ctx.dedupPushLoc(locations, seenLoc, ctx.makeLocation(hitK.rel, row.id, hitK.span, { sourceIdentity: row.id }));
  }
}

export const NODE_KIND_MAPPERS = {
  'exact-type': mapExactOrVoNode,
  'value-object': mapExactOrVoNode,
  'read-model': mapReadModelNode,
  port: mapPortNode,
  aggregate: mapAggregateNode,
  command: mapCommandOrEventNode,
  event: mapCommandOrEventNode,
  behavior: mapBehaviorNode,
  'cloze-slot': mapClozeSlotNode,
  rule: mapRuleNode,
  role: mapRoleNode,
  'authz-policy': mapAuthzPolicyNode,
  'extern-contract': mapExternContractNode,
  axiom: mapAxiomNode,
  'event-fold': mapEventFoldNode,
  story: mapStoryNode,
  saga: mapSagaOrPipelineNode,
  pipeline: mapSagaOrPipelineNode,
  effect: mapEffectNode,
  'use-case': mapNarrativeNode,
  journey: mapNarrativeNode,
  compliance: mapNarrativeNode,
};
