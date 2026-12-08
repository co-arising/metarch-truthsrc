// Generic offline visual workshop exporter for ANY co-arising 2.0 project.
// Reads .truthsrc/knowledge.sqlite + truth/ + generated-scaffold/ (all 5 Onion layers) +
// generated-tests/ + handwritten/ and renders a strict-CSP single-file HTML via lib/workshop/render.mjs.
// Zero hardcoded business names; works out of the box on any PRD-distilled v2 project.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { renderWorkshop } from '../workshop/render.mjs';
import { escapeRe, NODE_KIND_MAPPERS } from './view-v2/_internal/node-mappers.mjs';
import { buildWorkshopChapters, buildWorkshopChecks, buildWorkshopEvidence } from './view-v2/_internal/evidence.mjs';

const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

function walkFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

function readCachedFile(absPath) {
  const raw = readFileSync(absPath, 'utf8');
  return {
    raw,
    bytes: Buffer.byteLength(raw, 'utf8'),
    sha256: sha256Hex(Buffer.from(raw, 'utf8')),
    lines: raw.replace(/\r\n/gu, '\n').split('\n'),
  };
}

function sliceExcerpt(fileRec, startLine, endLine, before = 3, after = 6) {
  const total = fileRec.lines.length;
  const from = Math.max(1, startLine - before);
  const to = Math.min(total, endLine + after);
  return {
    startLine: from,
    endLine: to,
    highlight: { startLine, endLine },
    text: fileRec.lines.slice(from - 1, to).join('\n'),
  };
}

function isOutsideYamlSection(line, sectionIndent) {
  const trimmed = line.trim();
  return Boolean(trimmed) && !line.startsWith(' '.repeat(sectionIndent + 1)) && !trimmed.startsWith('#');
}

function findYamlItemEndLine(lines, startIndex, itemIndent) {
  let endLine = startIndex + 1;
  for (let j = startIndex + 1; j < Math.min(lines.length, startIndex + 28); j += 1) {
    const next = lines[j];
    if (!next.trim()) break;
    const nextIndent = next.match(/^(\s*)/u)[1].length;
    if (nextIndent <= itemIndent) break;
    endLine = j + 1;
  }
  return endLine;
}

function findYamlDeclSpan(lines, sectionKey, name) {
  const sectionRe = sectionKey ? new RegExp(`^(\\s*)${escapeRe(sectionKey)}:\\s*$`, 'u') : null;
  let inSection = !sectionKey;
  let sectionIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (sectionRe && !inSection) {
      const m = line.match(sectionRe);
      if (m) {
        inSection = true;
        sectionIndent = m[1].length;
      }
      continue;
    }
    if (sectionKey && inSection && isOutsideYamlSection(line, sectionIndent)) {
      inSection = false;
      continue;
    }
    const nm = line.match(/^(\s*)-\s+name:\s*(.+?)\s*$/u);
    if (nm && nm[2].replace(/^['"]|['"]$/gu, '') === name) {
      return { startLine: i + 1, endLine: findYamlItemEndLine(lines, i, nm[1].length) };
    }
  }
  return null;
}

function findClozeSpan(lines, slotId) {
  const startRe = new RegExp(`@cloze:start\\(${escapeRe(slotId)}\\)`, 'u');
  const endRe = new RegExp(`@cloze:end\\(${escapeRe(slotId)}\\)`, 'u');
  let startLine = null;
  let endLine = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (startLine === null && startRe.test(lines[i])) startLine = i + 1;
    else if (startLine !== null && endRe.test(lines[i])) {
      endLine = i + 1;
      break;
    }
  }
  return startLine !== null ? { startLine, endLine: endLine ?? startLine } : null;
}

function findKnowledgeSpan(lines, tag) {
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes(tag)) continue;
    const startLine = i + 1;
    let endLine = startLine;
    for (let j = i + 1; j < Math.min(lines.length, i + 16); j += 1) {
      const trimmed = lines[j].trim();
      if (trimmed === '' || trimmed.startsWith('// @knowledge') || trimmed.startsWith('// @ProvenanceId(')) break;
      endLine = j + 1;
      if (trimmed === '}' || trimmed.endsWith('))')) break;
    }
    return { startLine, endLine };
  }
  return null;
}

function findProvenanceSpan(lines, provId) {
  const token = `@ProvenanceId(${provId})`;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes(token)) continue;
    const startLine = i + 1;
    let endLine = startLine;
    for (let j = i + 1; j < Math.min(lines.length, i + 20); j += 1) {
      const trimmed = lines[j].trim();
      if (trimmed === '' || trimmed.startsWith('// @ProvenanceId(')) break;
      endLine = j + 1;
      if (trimmed === '}' || trimmed.endsWith(');') || trimmed.endsWith('))')) break;
    }
    return { startLine, endLine };
  }
  return null;
}

function findSpecSpan(lines, ruleId) {
  const token = `@CoArisingSpec(id="${ruleId}"`;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes(token)) continue;
    const startLine = i + 1;
    let endLine = startLine;
    for (let j = i + 1; j < Math.min(lines.length, i + 26); j += 1) {
      const trimmed = lines[j].trim();
      if (trimmed.startsWith('// @CoArisingSpec(')) break;
      endLine = j + 1;
      if (trimmed === '});' || trimmed === '}') break;
    }
    return { startLine, endLine };
  }
  return null;
}

const EDGE_RELATION_ZH = {
  allows_role: '允许角色访问',
  constrains_axiom: '声明不变量公理',
  contains_rule: '包含 EARS 规则',
  dispatches: '派发目标聚合',
  effect_of: '关联外部副作用',
  emits: '产生领域事件',
  exposes: '暴露读模型',
  folds: '折叠领域事件',
  governs: '约束聚合状态机',
  guards: '保护入站端口',
  handles: '受理领域命令',
  implemented_by: '由行为切片实现',
  implements_cloze: '以 @cloze 槽位实现',
  orchestrates: '编排长流程故事',
  owned_by: '隶属于端口',
  updates: '更新聚合状态',
  uses_port: '使用入站/查询端口',
};

function sanitizeLocalPaths(text) {
  return String(text ?? '').replace(/\/Users\/[^\s"'<>]+/gu, '[local-path-redacted]');
}

function describeRuleNode(row, payload) {
  const parts = [];
  if (payload.clauseKind) parts.push(`条款 ${payload.clauseKind}`);
  if (payload.outcome) parts.push(`结果 ${typeof payload.outcome === 'string' ? payload.outcome : JSON.stringify(payload.outcome)}`);
  if (payload.when) parts.push(`触发 ${payload.when}`);
  return parts.join(' · ') || `${row.layer || 'domain'} 层 EARS 规则`;
}

function describeClozeSlotNode(row, _payload, clozeMap) {
  const slot = clozeMap.get(row.name);
  const rules = slot ? JSON.parse(slot.rule_ids).length : 0;
  return `${row.layer} 层 ${slot?.tier || 'L3'} 通道 4B 隔离槽位 · 覆盖 ${rules} 条规则`;
}

function describeBehaviorNode(row, payload) {
  const ch = payload.channel === '4A-deterministic' ? '通道 4A（确定性生成）' : '通道 4B（@cloze 手写隔离区）';
  return row.layer === 'application'
    ? `应用层 EARS 编排 · ${ch} · 经 Port + PlayController + *Impl 闭环`
    : `领域层 EARS 切片 · ${ch} · Z3 数学互斥/完备验证 + TS/Scala 双栈生成`;
}

function describeAuthzPolicyNode(_row, payload) {
  const roles = (payload.authz?.allowedRoles ?? []).join(', ') || 'authenticated';
  return `入站权限策略 · mode=${payload.authz?.mode || 'rbac'} · scope=${payload.authz?.scope || 'global'} · roles=[${roles}]`;
}

const NODE_KIND_DESCRIPTORS = {
  rule: describeRuleNode,
  'cloze-slot': describeClozeSlotNode,
  behavior: describeBehaviorNode,
  'exact-type': (_row, payload) => ['零浮点精确类型', payload.form, payload.scale != null ? `scale=${payload.scale}` : ''].filter(Boolean).join(' · '),
  role: () => '鉴权角色主体（RBAC / auth-core Endpoint）',
  story: (_row, payload) => payload.description || '应用层用户故事与调用方契约（CallerContractSpec）',
  axiom: (row, payload) => `Z3 证明不变量公理（${payload.target || row.layer}）`,
  'extern-contract': (_row, payload) => `外部工具门/谓词契约（ownerPort: ${payload.ownerPort || 'default'}）`,
  'authz-policy': describeAuthzPolicyNode,
  'event-fold': (_row, payload) => `纯函数事件状态折叠（${payload.aggregate}.${payload.event}）`,
  effect: (_row, payload) => `外部副作用边界（协议：${payload.protocol || 'at-least-once'}）`,
  saga: (_row, payload) => `多步编排 Saga 流程（${(payload.steps ?? []).length} 步）`,
  pipeline: () => '持久化执行流水线（Durable Pipeline）',
  'use-case': () => '问题空间端到端用例剧本（Use Case）',
};

function describeNode(row, payload, clozeMap) {
  const descriptor = NODE_KIND_DESCRIPTORS[row.kind];
  if (descriptor) return descriptor(row, payload, clozeMap);
  return `${row.kind}（${row.layer || 'core'}）`;
}

function loadWorkshopSqliteData(absRoot, projectFile, dbFile) {
  const configPath = projectFile ? resolve(projectFile) : join(absRoot, 'truthsrc.v2.json');
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : null;
  let effDb;
  if (dbFile) effDb = resolve(dbFile);
  else if (config?.dbOut) effDb = resolve(dirname(configPath), config.dbOut);
  else effDb = join(absRoot, '.truthsrc/knowledge.sqlite');

  if (!existsSync(effDb)) {
    throw new Error(`V2_VIEW_NO_DB: knowledge SQLite not found at "${effDb}" (run compile-v2 first)`);
  }

  const db = new DatabaseSync(effDb, { readOnly: true });
  const metaRows = db.prepare('SELECT key, value FROM metadata ORDER BY key').all();
  const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));
  const dbNodes = db.prepare('SELECT id, kind, name, layer, payload FROM nodes ORDER BY kind, id').all();
  const dbEdges = db.prepare('SELECT from_id, to_id, relation FROM edges ORDER BY relation, from_id, to_id').all();
  const dbCloze = db.prepare('SELECT slot_id, target, kind, layer, tier, rule_ids, provenance FROM cloze_slots ORDER BY slot_id').all();
  const dbCoverage = db.prepare('SELECT path, branch, tier, stage, evidence_tier, contract_ref, file_sha256 FROM file_coverage ORDER BY path').all();
  db.close();
  return { effDb, meta, dbNodes, dbEdges, dbCloze, dbCoverage };
}

function indexCodeFileAnnotations(rel, rec, indexes) {
  const { provIndex, clozeIndex, specIndex, knowledgeIndex, detectedGenerators } = indexes;
  const addIdx = (map, key, val) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(val);
  };
  const genMatch = rec.raw.match(/^(?:\/\/|#)\s*@generated by truthsrc\s+([^\s\n]+)/mu);
  if (genMatch) detectedGenerators.add(genMatch[1]);
  for (const m of rec.raw.matchAll(/@ProvenanceId\(([^)]+)\)/gu)) {
    addIdx(provIndex, m[1], { rel, span: findProvenanceSpan(rec.lines, m[1]) });
  }
  for (const m of rec.raw.matchAll(/\/\/\s*@knowledge\s+([^\s\n]+)/gu)) {
    const span = findKnowledgeSpan(rec.lines, m[1]);
    addIdx(knowledgeIndex, m[1], { rel, span });
    const tail = m[1].split(/[#/]/u).at(-1);
    if (tail) addIdx(knowledgeIndex, tail, { rel, span });
  }
  for (const m of rec.raw.matchAll(/@cloze:start\(([^)]+)\)/gu)) {
    const slotKey = m[1].trim();
    addIdx(clozeIndex, slotKey, { rel, span: findClozeSpan(rec.lines, slotKey) });
  }
  for (const m of rec.raw.matchAll(/@CoArisingSpec\(id="([^"]+)"/gu)) {
    addIdx(specIndex, m[1], { rel, span: findSpecSpan(rec.lines, m[1]) });
  }
}

function indexWorkshopWorkspace(absRoot) {
  const truthFiles = walkFiles(join(absRoot, 'truth'), absRoot);
  const scaffoldFiles = walkFiles(join(absRoot, 'generated-scaffold'), absRoot);
  const testFiles = walkFiles(join(absRoot, 'generated-tests'), absRoot).filter(f => !f.endsWith('manifest.sha256.json'));
  const handwrittenFiles = walkFiles(join(absRoot, 'handwritten'), absRoot);
  const allCodeFiles = [...scaffoldFiles, ...handwrittenFiles, ...testFiles];
  const allRelFiles = [...truthFiles, ...allCodeFiles];

  const fileCache = new Map();
  for (const rel of allRelFiles) fileCache.set(rel, readCachedFile(join(absRoot, rel)));

  const yamlStructureFiles = truthFiles.filter(f => (f.endsWith('.yaml') || f.endsWith('.yml')) && f.includes('/structures/'));
  const yamlBindingFiles = truthFiles.filter(f => (f.endsWith('.yaml') || f.endsWith('.yml')) && f.includes('/bindings/'));
  const behaviorEarsMap = new Map();
  for (const rel of truthFiles.filter(f => f.endsWith('.ears'))) {
    const header = fileCache.get(rel).lines.find(l => /^\s*(?:slice|story)\s+[A-Za-z0-9_.-]+/u.test(l));
    const m = header?.match(/^\s*(?:slice|story)\s+([A-Za-z0-9_.-]+)/u);
    if (m) behaviorEarsMap.set(m[1], rel);
  }

  const indexes = {
    provIndex: new Map(),
    clozeIndex: new Map(),
    specIndex: new Map(),
    knowledgeIndex: new Map(),
    detectedGenerators: new Set(),
  };
  for (const rel of allCodeFiles) indexCodeFileAnnotations(rel, fileCache.get(rel), indexes);

  return {
    scaffoldFiles,
    testFiles,
    handwrittenFiles,
    allRelFiles,
    fileCache,
    yamlStructureFiles,
    yamlBindingFiles,
    behaviorEarsMap,
    ...indexes,
  };
}

function createWorkshopNodeContext(ws, clozeMap, normPrefix) {
  const fileReverseIndex = new Map();
  const registerReverse = (relFile, identity, precision, span) => {
    if (!fileReverseIndex.has(relFile)) fileReverseIndex.set(relFile, []);
    fileReverseIndex.get(relFile).push({
      identity,
      precision,
      ...(span ? { startLine: span.startLine, endLine: span.endLine } : {}),
    });
  };
  const makeSource = (relFile, label, pointer, span) => {
    const rec = ws.fileCache.get(relFile);
    if (!rec) return null;
    if (span) {
      const ex = sliceExcerpt(rec, span.startLine, span.endLine, 2, 4);
      return { label, file: `${normPrefix}${relFile}`, pointer, startLine: ex.startLine, endLine: ex.endLine, text: ex.text, sha256: rec.sha256 };
    }
    const maxEnd = Math.min(rec.lines.length, 45);
    return { label, file: `${normPrefix}${relFile}`, pointer, startLine: 1, endLine: maxEnd, text: rec.lines.slice(0, maxEnd).join('\n'), sha256: rec.sha256 };
  };
  const makeLocation = (relFile, identity, span, { sourceIdentity, before = 3, after = 6 } = {}) => {
    const rec = ws.fileCache.get(relFile);
    if (!rec) return null;
    if (span) {
      registerReverse(relFile, identity, 'span', span);
      const ex = sliceExcerpt(rec, span.startLine, span.endLine, before, after);
      return {
        file: `${normPrefix}${relFile}`, precision: 'span', startLine: ex.startLine, endLine: ex.endLine,
        highlight: ex.highlight, text: ex.text, sourceIdentity: sourceIdentity || identity,
        fingerprint: rec.sha256.slice(0, 16), reverseIdentities: [identity], _relFile: relFile,
      };
    }
    registerReverse(relFile, identity, 'file', null);
    const maxEnd = Math.min(rec.lines.length, 40);
    return {
      file: `${normPrefix}${relFile}`, precision: 'file', startLine: 1, endLine: maxEnd,
      text: rec.lines.slice(0, maxEnd).join('\n'), sourceIdentity: sourceIdentity || identity,
      fingerprint: rec.sha256.slice(0, 16), reverseIdentities: [identity], _relFile: relFile,
    };
  };
  const findInYamlFiles = (files, sectionKey, name) => {
    for (const rel of files) {
      const span = findYamlDeclSpan(ws.fileCache.get(rel).lines, sectionKey, name);
      if (span) return { rel, span };
    }
    return null;
  };
  const dedupPushLoc = (locations, seen, loc) => {
    if (!loc) return;
    const key = `${loc.file}:${loc.highlight?.startLine ?? 0}:${loc.highlight?.endLine ?? 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    locations.push(loc);
  };
  const addProvHits = (row, locations, seenLoc, provKey, opts = {}) => {
    for (const hit of ws.provIndex.get(provKey) ?? []) {
      dedupPushLoc(locations, seenLoc, makeLocation(hit.rel, row.id, hit.span, { sourceIdentity: provKey, ...opts }));
    }
  };
  return { ...ws, clozeMap, fileReverseIndex, makeSource, makeLocation, findInYamlFiles, dedupPushLoc, addProvHits };
}

function readOptionalJson(absPath) {
  return existsSync(absPath) ? JSON.parse(readFileSync(absPath, 'utf8')) : null;
}

function buildWorkshopNodes(dbNodes, ctx, meta, clozeMap) {
  const nodes = dbNodes.map(row => {
    const payload = JSON.parse(row.payload || '{}');
    const sources = [];
    const locations = [];
    const seenLoc = new Set();
    const mapper = NODE_KIND_MAPPERS[row.kind];
    if (mapper) mapper(ctx, { row, sources, locations, seenLoc, payload });
    const owner = [meta.system || 'system', meta.context || 'context'];
    if (row.layer) owner.push(row.layer);
    return {
      id: row.id,
      identity: row.id,
      label: row.name,
      kind: row.kind,
      state: locations.length > 0 ? 'mapped' : 'not-generated',
      description: describeNode(row, payload, clozeMap),
      owner,
      sources: sources.filter(Boolean),
      locations,
    };
  });
  for (const node of nodes) {
    for (const loc of node.locations) {
      const rel = loc._relFile;
      delete loc._relFile;
      const allRevs = ctx.fileReverseIndex.get(rel) || [];
      loc.reverseLocations = allRevs;
      loc.reverseIdentities = [...new Set(allRevs.map(r => r.identity))];
    }
  }
  return nodes;
}

export function buildV2WorkshopView({
  rootDir = process.cwd(),
  projectFile = null,
  dbFile = null,
  pathPrefix = '',
  title = null,
  subtitle = null,
  chaptersOverride = null,
} = {}) {
  const absRoot = resolve(rootDir);
  const { effDb, meta, dbNodes, dbEdges, dbCloze, dbCoverage } = loadWorkshopSqliteData(absRoot, projectFile, dbFile);
  const clozeMap = new Map(dbCloze.map(c => [c.slot_id, c]));
  const normPrefix = pathPrefix ? `${pathPrefix.replace(/\/+$/u, '')}/` : '';
  const ws = indexWorkshopWorkspace(absRoot);
  const ctx = createWorkshopNodeContext(ws, clozeMap, normPrefix);
  const nodes = buildWorkshopNodes(dbNodes, ctx, meta, clozeMap);

  const edges = dbEdges.map(e => ({
    from: e.from_id,
    to: e.to_id,
    kind: e.relation === 'implements_cloze' ? 'source' : 'declared-reference',
    label: `${EDGE_RELATION_ZH[e.relation] || e.relation} (${e.relation})`,
    asserted: true,
    proof: `SQLite ${normPrefix}.truthsrc/knowledge.sqlite · edges(${e.from_id} -[${e.relation}]-> ${e.to_id})`,
  }));

  const chapters = buildWorkshopChapters(nodes, dbEdges, chaptersOverride);
  const provenanceJson = readOptionalJson(join(absRoot, '.truthsrc/v2-provenance.json'));
  const blindReviewJson = readOptionalJson(join(absRoot, '.truthsrc/blind-review-verdict.json'));
  const manifestJson = readOptionalJson(join(absRoot, 'generated-tests/manifest.sha256.json'));

  const filesTable = ws.allRelFiles.map(f => ({
    file: `${normPrefix}${f}`,
    bytes: ws.fileCache.get(f).bytes,
    sha256: ws.fileCache.get(f).sha256,
  }));
  const sourceDigest = `sha256:${sha256Hex(Buffer.from(JSON.stringify(filesTable.filter(f => f.file.includes('truth/')))))}`;
  const codeDigest = `sha256:${sha256Hex(Buffer.from(JSON.stringify(filesTable.filter(f => !f.file.includes('truth/')))))}`;
  const sqliteDigest = `sha256:${sha256Hex(readFileSync(effDb))}`;

  const mappedNodes = nodes.filter(n => n.state === 'mapped').length;
  const totalLocations = nodes.reduce((acc, n) => acc + n.locations.length, 0);
  const spanLocations = nodes.reduce((acc, n) => acc + n.locations.filter(l => l.precision === 'span').length, 0);

  const generatorList = [...ws.detectedGenerators].sort();
  const evidence = buildWorkshopEvidence({ meta, provenanceJson, blindReviewJson, manifestJson, dbCloze, dbCoverage, generatorList });
  const checks = buildWorkshopChecks(meta, provenanceJson, nodes, edges);
  const sysName = meta.system || 'co-arising';
  const ctxName = meta.context || 'core';
  const genSuffix = generatorList.length ? `（生成器：${generatorList.join(', ')}）` : '';

  return {
    schemaVersion: 'truthsrc.project-view/v1',
    title: title || `${sysName} / ${ctxName} · v2.0.0 知识与强管控架构工作坊`,
    subtitle: subtitle || `由 truthsrc view-v2 直接从 .truthsrc/knowledge.sqlite 与当前仓库真实文件生成${genSuffix}。全量导出 ${nodes.length}/${nodes.length} 节点与 ${edges.length} 条关系边（0 省略），覆盖真源、强管控分层代码、@cloze 隔离区与锁定测试，支持离线双向反查。`,
    project: {
      name: `${sysName} (${ctxName})`,
      system: sysName,
      context: ctxName,
      ...(generatorList.length ? { generator: generatorList.join(', ') } : {}),
    },
    snapshot: { source: sourceDigest, knowledge: sqliteDigest, generation: `canonical:${meta.canonicalSha256}`, codeDigest },
    freshness: { state: 'current-at-export', checkedAtExport: true, live: false, schemaVersion: meta.schemaVersion },
    verification: {
      passed: provenanceJson ? provenanceJson.passed === true : true,
      project: sanitizeLocalPaths(`[${meta.system}/${meta.context} (relative paths only)]`),
      output: '[generated-scaffold + generated-tests + handwritten]',
      checks,
      counts: {
        nodes: nodes.length, mappedNodes, edges: edges.length, clozeSlots: dbCloze.length,
        totalLocations, spanLocations, capturedFiles: filesTable.length, fileCoverageRows: dbCoverage.length,
      },
      diagnostics: [],
      files: filesTable,
    },
    evidence,
    nodes,
    edges,
    chapters,
    totals: { nodes: nodes.length, edges: edges.length, shownNodes: nodes.length, omittedNodes: 0 },
    diagnostics: [],
    limitations: [
      `本离线快照由 truthsrc view-v2 直接采集自当前仓库（${nodes.length}/${nodes.length} 节点，0 省略），全部路径为相对路径，不含本机绝对路径。`,
      '页面为纯静态单文件（strict CSP），不会联网或执行展示代码；修改真源或代码后请重新运行 verify-v2 与 view-v2 刷新。',
    ],
  };
}

export function exportV2WorkshopHtml({
  rootDir = process.cwd(),
  outFile,
  projectFile = null,
  dbFile = null,
  pathPrefix = '',
  title = null,
  subtitle = null,
  chaptersFile = null,
} = {}) {
  if (!outFile) throw new Error('view-v2 requires --out <workshop.html>');
  const chaptersOverride = chaptersFile ? JSON.parse(readFileSync(resolve(chaptersFile), 'utf8')) : null;
  const view = buildV2WorkshopView({
    rootDir,
    projectFile,
    dbFile,
    pathPrefix,
    title,
    subtitle,
    chaptersOverride,
  });
  const html = renderWorkshop(view);
  if (/\/Users\//u.test(html)) {
    throw new Error('V2_VIEW_PATH_LEAK: refusing to emit workshop HTML containing a local home path');
  }
  const absOut = resolve(outFile);
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, html, 'utf8');
  return {
    schemaVersion: 'co-arising.view-v2/v1',
    outFile: absOut,
    bytes: Buffer.byteLength(html, 'utf8'),
    kb: Number((Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)),
    nodes: view.nodes.length,
    mappedNodes: view.verification.counts.mappedNodes,
    edges: view.edges.length,
    chapters: view.chapters.length,
    totalLocations: view.verification.counts.totalLocations,
    spanLocations: view.verification.counts.spanLocations,
    capturedFiles: view.verification.counts.capturedFiles,
    canonicalSha256: view.snapshot.generation.replace(/^canonical:/u, ''),
    htmlSha256: sha256Hex(Buffer.from(html, 'utf8')),
  };
}
