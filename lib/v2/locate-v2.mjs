// Deterministic bidirectional source-line locator for co-arising 2.0 (`truthsrc locate-v2` & MCP `v2_locate`).
// Given ANY source file + line number (`generated-scaffold/`, `generated-tests/`, `handwritten/`, or `truth/`),
// locates the exact Knowledge Node(s), truth/ file + line range, governance ledger entry, and 1-hop graph neighbors,
// persisting `truth_spans` & `code_spans` into `.truthsrc/knowledge.sqlite`.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeV2TraceIndex } from './knowledge-db.mjs';

const CODE_ROOTS = ['generated-scaffold', 'generated-tests', 'handwritten'];
const IGNORED_DIRS = new Set(['target', 'node_modules', '.git', '.bsp', '.metals', 'project/target']);

function toPosix(p) {
  return String(p ?? '').split(sep).join('/').replace(/^\.\//u, '');
}

function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function toPascal(name) {
  return String(name ?? '')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(p => p[0].toUpperCase() + p.slice(1))
    .join('');
}

function walkFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(toPosix(relative(base, full)));
  }
  return out;
}

function readLines(absPath) {
  return readFileSync(absPath, 'utf8').replace(/\r\n?/gu, '\n').split('\n');
}

function sliceSnippet(lines, startLine, endLine, { before = 2, after = 3, highlightLine = null } = {}) {
  const total = lines.length;
  const from = Math.max(1, startLine - before);
  const to = Math.min(total, endLine + after);
  const gutter = String(to).length;
  const out = [];
  for (let ln = from; ln <= to; ln += 1) {
    let marker = '   ';
    if (highlightLine !== null) {
      marker = ln === highlightLine ? '>>>' : '   ';
    } else if (ln >= startLine && ln <= endLine) {
      marker = ' > ';
    }
    out.push(`${marker} ${String(ln).padStart(gutter, ' ')} | ${lines[ln - 1] ?? ''}`);
  }
  return out.join('\n');
}

function findYamlItemEndLine(lines, startIdx, itemIndent) {
  let endLine = startIdx + 1;
  const limit = Math.min(lines.length, startIdx + 45);
  for (let j = startIdx + 1; j < limit; j += 1) {
    const next = lines[j];
    if (!next.trim()) continue;
    const nextIndent = next.match(/^(\s*)/u)[1].length;
    if (nextIndent <= itemIndent) break;
    endLine = j + 1;
  }
  return endLine;
}

function matchYamlDeclAtLine(lines, i, { sectionKey, inSection, name }) {
  const line = lines[i];
  const nm = line.match(/^(\s*)-\s+(?:name|id):\s*(.+?)\s*$/u);
  if (nm && nm[2].replace(/^['"]|['"]$/gu, '') === name) {
    return { startLine: i + 1, endLine: findYamlItemEndLine(lines, i, nm[1].length) };
  }
  if (sectionKey === 'roles' && inSection) {
    const rm = line.match(/^(\s*)-\s+([A-Za-z0-9_-]+)\s*$/u);
    if (rm && rm[2] === name) {
      return { startLine: i + 1, endLine: i + 1 };
    }
  }
  return null;
}

function findYamlDeclSpan(lines, sectionKey, name) {
  let inSection = !sectionKey;
  let sectionIndent = -1;
  const sectionRe = sectionKey ? new RegExp(`^(\\s*)${escapeRe(sectionKey)}:\\s*$`, 'u') : null;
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
    const trimmed = line.trim();
    if (sectionKey && inSection && trimmed && !line.startsWith(' '.repeat(sectionIndent + 1)) && !trimmed.startsWith('#')) {
      inSection = false;
      continue;
    }
    const hit = matchYamlDeclAtLine(lines, i, { sectionKey, inSection, name });
    if (hit) return hit;
  }
  return null;
}

function findNestedYamlSpan(lines, parentSection, parentName, childSection, childName) {
  const parentSpan = findYamlDeclSpan(lines, parentSection, parentName);
  if (!parentSpan) return null;
  const slice = lines.slice(parentSpan.startLine - 1, parentSpan.endLine);
  const child = findYamlDeclSpan(slice, childSection, childName);
  if (!child) return null;
  return {
    startLine: parentSpan.startLine + child.startLine - 1,
    endLine: parentSpan.startLine + child.endLine - 1,
  };
}

function findEarsRuleSpan(lines, ruleId) {
  const re = new RegExp(`^\\s*\\[${escapeRe(ruleId)}\\]`, 'u');
  for (let i = 0; i < lines.length; i += 1) {
    if (!re.test(lines[i])) continue;
    const startLine = i + 1;
    let endLine = startLine;
    for (let j = i + 1; j < Math.min(lines.length, i + 25); j += 1) {
      const t = lines[j].trim();
      if (!t || /^\[[A-Z0-9_-]+\]/u.test(t) || /^(?:axioms|where|post):/u.test(t)) break;
      endLine = j + 1;
    }
    return { startLine, endLine };
  }
  return null;
}

function findEarsHeaderSpan(lines, targetName) {
  const re = new RegExp(`^\\s*(?:slice|story)\\s+${escapeRe(targetName)}\\b`, 'u');
  for (let i = 0; i < lines.length; i += 1) {
    if (re.test(lines[i])) {
      return { startLine: i + 1, endLine: Math.min(lines.length, i + 12) };
    }
  }
  return null;
}

const ANCHOR_NODE_PREFIX_BY_SECTION = {
  valueObjects: 'vo',
  readModels: 'readmodel',
  ports: 'port',
  sagas: 'saga',
  stories: 'story',
};

function candidateNodeIdFromAnchorParts(parts) {
  const [section, name, subSection, subName] = parts;
  if (!name) return null;
  if (section === 'aggregates') {
    if (subSection === 'commands' && subName) return `cmd:${name}.${subName}`;
    if (subSection === 'events' && subName) return `event:${name}.${subName}`;
    return `agg:${name}`;
  }
  const prefix = ANCHOR_NODE_PREFIX_BY_SECTION[section];
  return prefix ? `${prefix}:${name}` : null;
}

function parseKnowledgeAnchorToNodeId(anchor, nodeById) {
  const hashIdx = anchor.indexOf('#/');
  if (hashIdx < 0) return null;
  const parts = anchor.slice(hashIdx + 2).split('/').filter(Boolean);
  const cand = candidateNodeIdFromAnchorParts(parts);
  if (cand && nodeById.has(cand)) return cand;
  if (parts[0] === 'aggregates' && parts[1] && nodeById.has(`agg:${parts[1]}`)) {
    return `agg:${parts[1]}`;
  }
  return null;
}

function findBlockEndFromAnchor(lines, startIdx, maxLines = 28) {
  let braceDepth = 0;
  let sawBrace = false;
  let endIdx = startIdx;
  for (let j = startIdx + 1; j < Math.min(lines.length, startIdx + maxLines); j += 1) {
    const line = lines[j];
    const trimmed = line.trim();
    if (j > startIdx + 1 && (/^\/\/\s*@(?:knowledge|ProvenanceId|cloze:)/u.test(trimmed))) break;
    if (!sawBrace && trimmed === '' && j > startIdx + 2) break;
    for (const ch of line) {
      if (ch === '{') { braceDepth += 1; sawBrace = true; }
      else if (ch === '}') braceDepth -= 1;
    }
    endIdx = j;
    if (sawBrace && braceDepth <= 0) break;
  }
  return endIdx + 1;
}

function resolveProjectDbAndCanonical(rootDir, { dbFile = null, canonicalFile = null } = {}) {
  const absRoot = resolve(rootDir);
  let dbPath = dbFile ? resolve(dbFile) : join(absRoot, '.truthsrc', 'knowledge.sqlite');
  let canPath = canonicalFile ? resolve(canonicalFile) : join(absRoot, '.truthsrc', 'canonical-v2.json');
  const projFile = join(absRoot, 'truthsrc.v2.json');
  if (existsSync(projFile)) {
    try {
      const proj = JSON.parse(readFileSync(projFile, 'utf8'));
      if (!dbFile && proj.db) dbPath = resolve(absRoot, proj.db);
      if (!canonicalFile && proj.canonical) canPath = resolve(absRoot, proj.canonical);
    } catch {
      // ignore malformed project manifest
    }
  }
  return { absRoot, dbPath, canPath };
}

const TRACE_YAML_SECTION_BY_KIND = {
  aggregate: 'aggregates',
  'value-object': 'valueObjects',
  'exact-type': 'exactTypes',
  'read-model': 'readModels',
  port: 'ports',
  story: 'stories',
  saga: 'sagas',
  role: 'roles',
  'extern-contract': 'externContracts',
};

function loadTraceDbTables(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const dbNodes = db.prepare('SELECT id, kind, name, layer, payload FROM nodes ORDER BY id').all();
    const dbCloze = db.prepare('SELECT slot_id, target, kind, layer, tier, rule_ids FROM cloze_slots ORDER BY slot_id').all();
    let dbCoverage = [];
    try {
      dbCoverage = db.prepare('SELECT path, branch, tier, stage, evidence_tier, contract_ref FROM file_coverage').all();
    } catch { /* older db without file_coverage */ }
    return { dbNodes, dbCloze, dbCoverage };
  } finally {
    db.close();
  }
}

function collectBehaviorEarsTruthSpans(b, tf, lines, { nodeById, dbCloze, addTruthSpan }) {
  const bSpan = b.span?.line
    ? { startLine: b.span.line, endLine: Math.min(lines.length, b.span.line + 15) }
    : findEarsHeaderSpan(lines, b.target);
  if (bSpan) addTruthSpan(`behavior:${b.target}`, tf, bSpan.startLine, bSpan.endLine, 'ears-header');

  for (const r of b.rules ?? []) {
    const rNodeId = `rule:${b.target}#${r.id}`;
    const rSpan = findEarsRuleSpan(lines, r.id) || (r.span?.line ? { startLine: r.span.line, endLine: r.span.line } : null);
    if (rSpan && nodeById.has(rNodeId)) addTruthSpan(rNodeId, tf, rSpan.startLine, rSpan.endLine, 'ears-rule');
  }
  if (b.theory?.codegenChannel === 'cloze' && bSpan) {
    const slot = dbCloze.find(c => c.target === b.target);
    if (slot && nodeById.has(`cloze:${slot.slot_id}`)) {
      addTruthSpan(`cloze:${slot.slot_id}`, tf, bSpan.startLine, bSpan.endLine, 'ears-cloze-target');
    }
  }
}

function collectCanonicalEarsTruthSpans(canonical, truthFiles, ctx) {
  if (!canonical) return;
  const { truthFileLines, nodeById, dbCloze, addTruthSpan } = ctx;
  const earsFiles = truthFiles.filter(f => f.endsWith('.ears'));
  const earsByBase = new Map(earsFiles.map(tf => [basename(tf), tf]));
  for (const b of canonical.behaviors ?? []) {
    const tf = (b.sourceFile && earsByBase.get(basename(b.sourceFile)))
      || earsFiles.find(f => findEarsHeaderSpan(truthFileLines.get(f), b.target));
    if (tf) collectBehaviorEarsTruthSpans(b, tf, truthFileLines.get(tf), { nodeById, dbCloze, addTruthSpan });
  }
}

function addNestedYamlTruthSpan(n, spec, ctx) {
  const { parentSec, childSec, matchKind } = spec;
  const { yamlFiles, truthFileLines, addTruthSpan } = ctx;
  const [parentName, childName] = n.name.split('.');
  for (const yf of yamlFiles) {
    const span = findNestedYamlSpan(truthFileLines.get(yf), parentSec, parentName, childSec, childName);
    if (span) {
      addTruthSpan(n.id, yf, span.startLine, span.endLine, matchKind);
      return true;
    }
  }
  return false;
}

function addEarsFallbackTruthSpan(n, earsFiles, truthFileLines, dbCloze, addTruthSpan) {
  for (const ef of earsFiles) {
    const lines = truthFileLines.get(ef);
    if (n.kind === 'rule') {
      const shortId = n.name.includes('#') ? n.name.split('#')[1] : n.name;
      const span = findEarsRuleSpan(lines, shortId);
      if (span) { addTruthSpan(n.id, ef, span.startLine, span.endLine, 'ears-rule'); return; }
    } else {
      const target = n.kind === 'cloze-slot' ? (dbCloze.find(c => `cloze:${c.slot_id}` === n.id)?.target ?? n.name) : n.name;
      const span = findEarsHeaderSpan(lines, target);
      if (span) { addTruthSpan(n.id, ef, span.startLine, span.endLine, 'ears-header'); return; }
    }
  }
}

function collectFallbackNodeTruthSpan(n, { yamlFiles, earsFiles, truthFileLines, dbCloze, addTruthSpan }) {
  if (TRACE_YAML_SECTION_BY_KIND[n.kind]) {
    const sec = TRACE_YAML_SECTION_BY_KIND[n.kind];
    const lookupName = n.kind === 'extern-contract' && n.name.includes('.') ? n.name.split('.').slice(1).join('.') : n.name;
    for (const yf of yamlFiles) {
      const span = findYamlDeclSpan(truthFileLines.get(yf), sec, lookupName);
      if (span) { addTruthSpan(n.id, yf, span.startLine, span.endLine, `yaml-${sec}`); return; }
    }
    return;
  }
  const nestedCtx = { yamlFiles, truthFileLines, addTruthSpan };
  if (n.kind === 'command' || n.kind === 'event') {
    const childSec = n.kind === 'command' ? 'commands' : 'events';
    addNestedYamlTruthSpan(n, { parentSec: 'aggregates', childSec, matchKind: `yaml-${childSec}` }, nestedCtx);
    return;
  }
  if (n.kind === 'authz-policy') {
    addNestedYamlTruthSpan(n, { parentSec: 'ports', childSec: 'operations', matchKind: 'yaml-authz' }, nestedCtx);
    return;
  }
  if (n.kind === 'behavior' || n.kind === 'rule' || n.kind === 'cloze-slot') {
    addEarsFallbackTruthSpan(n, earsFiles, truthFileLines, dbCloze, addTruthSpan);
    return;
  }
  if (n.kind === 'event-fold') {
    const [, evName] = n.name.split('.');
    for (const ef of earsFiles) {
      const lines = truthFileLines.get(ef);
      const idx = lines.findIndex(l => l.includes(evName));
      if (idx >= 0) {
        addTruthSpan(n.id, ef, idx + 1, Math.min(lines.length, idx + 6), 'ears-fold');
        return;
      }
    }
    addNestedYamlTruthSpan(n, { parentSec: 'aggregates', childSec: 'events', matchKind: 'yaml-event' }, nestedCtx);
  }
}

function handleClozeEndLine(relFile, lineNum, sid, openCloze, ctx) {
  const { nodeById, dbCloze, addCodeSpan } = ctx;
  const startLine = openCloze.get(sid) ?? lineNum;
  openCloze.delete(sid);
  let matched = false;
  if (nodeById.has(`cloze:${sid}`)) {
    addCodeSpan({ codeFile: relFile, startLine, endLine: lineNum, nodeId: `cloze:${sid}`, precision: 'line-exact', anchorTag: `@cloze(${sid})` });
    matched = true;
  }
  const slotRow = dbCloze.find(c => c.slot_id === sid);
  if (slotRow && nodeById.has(`behavior:${slotRow.target}`)) {
    addCodeSpan({ codeFile: relFile, startLine, endLine: lineNum, nodeId: `behavior:${slotRow.target}`, precision: 'line-exact', anchorTag: `@cloze(${sid})` });
    matched = true;
  }
  return matched;
}

const SYMBOL_DECL_RE = /^\s*(?:final\s+|sealed\s+|abstract\s+|export\s+|override\s+)*(?:case\s+class|class|object|trait|interface|type|def|function)\s+([A-Za-z_][A-Za-z0-9_]*)\b/u;

function matchLineProvenanceAndKnowledge(relFile, lines, idx, ctx) {
  const { nodeById, ruleByShortId, addCodeSpan } = ctx;
  const line = lines[idx];
  let matched = false;
  const km = line.match(/@knowledge\s+(\S+)/u);
  if (km) {
    const nid = parseKnowledgeAnchorToNodeId(km[1], nodeById);
    if (nid) {
      addCodeSpan({ codeFile: relFile, startLine: idx + 1, endLine: findBlockEndFromAnchor(lines, idx), nodeId: nid, precision: 'line-exact', anchorTag: `@knowledge ${km[1]}` });
      matched = true;
    }
  }
  const pm = line.match(/@ProvenanceId\(([^)]+)\)/u);
  if (pm) {
    const provId = pm[1].trim();
    const ruleNodes = ruleByShortId.get(provId) ?? (nodeById.has(`rule:${provId}`) ? [`rule:${provId}`] : []);
    const endLine = findBlockEndFromAnchor(lines, idx, 35);
    for (const rn of ruleNodes) {
      addCodeSpan({ codeFile: relFile, startLine: idx + 1, endLine, nodeId: rn, precision: 'line-exact', anchorTag: `@ProvenanceId(${provId})` });
      matched = true;
    }
  }
  return matched;
}

function matchLineSymbolDecl(relFile, lines, idx, ctx) {
  const { namedNodes, addCodeSpan } = ctx;
  const symMatch = lines[idx].match(SYMBOL_DECL_RE);
  if (!symMatch) return false;
  const sym = symMatch[1];
  const hit = namedNodes.find(item => sym === item.pascal || sym === item.rawShort || sym === `${item.pascal}Rule` || sym === `${item.pascal}Impl`);
  if (!hit) return false;
  addCodeSpan({ codeFile: relFile, startLine: idx + 1, endLine: findBlockEndFromAnchor(lines, idx, 24), nodeId: hit.node.id, precision: 'symbol-span', anchorTag: `symbol:${sym}` });
  return true;
}

function scanCodeFileLineSpans(relFile, lines, ctx) {
  let matchedAny = false;
  const openCloze = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (matchLineProvenanceAndKnowledge(relFile, lines, i, ctx)) matchedAny = true;
    const cs = line.match(/@cloze:start\(([^)]+)\)/u);
    if (cs) openCloze.set(cs[1].trim(), i + 1);
    const ce = line.match(/@cloze:end\(([^)]+)\)/u);
    if (ce && handleClozeEndLine(relFile, i + 1, ce[1].trim(), openCloze, ctx)) matchedAny = true;
    if (matchLineSymbolDecl(relFile, lines, i, ctx)) matchedAny = true;
  }
  return matchedAny;
}

function addCodeFileFallbackSpans(relFile, totalLines, matchedAny, ctx) {
  const { primaryEntityNodes, dbCoverage, dbNodes, addCodeSpan } = ctx;
  const baseName = basename(relFile);
  const matchedFileNodes = new Set();
  for (const item of primaryEntityNodes) {
    if (baseName.includes(item.pascal)) {
      matchedFileNodes.add(item.node.id);
      if (matchedFileNodes.size >= 2) break;
    }
  }
  const covRow = dbCoverage.find(c => toPosix(c.path) === relFile);
  if (covRow?.contract_ref) {
    const refStr = String(covRow.contract_ref);
    for (const item of primaryEntityNodes) {
      if (refStr.includes(item.rawShort) || refStr.includes(item.pascal)) matchedFileNodes.add(item.node.id);
    }
  }
  if (matchedFileNodes.size === 0 && !matchedAny) {
    for (const n of dbNodes.filter(x => x.kind === 'aggregate' || x.kind === 'port').slice(0, 3)) {
      matchedFileNodes.add(n.id);
    }
  }
  for (const nid of matchedFileNodes) {
    addCodeSpan({ codeFile: relFile, startLine: 1, endLine: totalLines, nodeId: nid, precision: 'file-level', anchorTag: `file:${baseName}` });
  }
}

export function buildTraceIndexV2({
  rootDir = process.cwd(),
  dbFile = null,
  canonicalFile = null,
} = {}) {
  const { absRoot, dbPath, canPath } = resolveProjectDbAndCanonical(rootDir, { dbFile, canonicalFile });
  if (!existsSync(dbPath)) {
    throw new Error(`V2_LOCATE_MISSING_DB: knowledge SQLite not found at "${dbPath}"; run truthsrc compile-v2 first`);
  }

  const { dbNodes, dbCloze, dbCoverage } = loadTraceDbTables(dbPath);
  const canonical = existsSync(canPath) ? JSON.parse(readFileSync(canPath, 'utf8')) : null;
  const nodeById = new Map(dbNodes.map(n => [n.id, n]));
  const ruleByShortId = new Map();
  for (const n of dbNodes) {
    if (n.kind !== 'rule') continue;
    const shortId = n.name.includes('#') ? n.name.split('#')[1] : n.name;
    if (!ruleByShortId.has(shortId)) ruleByShortId.set(shortId, []);
    ruleByShortId.get(shortId).push(n.id);
  }

  const truthFiles = walkFiles(join(absRoot, 'truth'), absRoot).filter(f => /\.(?:yaml|yml|ears)$/u.test(f));
  const truthFileLines = new Map(truthFiles.map(rel => [rel, readLines(join(absRoot, rel))]));
  const truthSpans = [];
  const addTruthSpan = (nodeId, truthFile, startLine, endLine, matchKind) => {
    if (!nodeId || !truthFile || !startLine) return;
    truthSpans.push({ nodeId, truthFile: toPosix(truthFile), startLine, endLine: Math.max(startLine, endLine ?? startLine), matchKind });
  };

  collectCanonicalEarsTruthSpans(canonical, truthFiles, { truthFileLines, nodeById, dbCloze, addTruthSpan });
  const yamlFiles = truthFiles.filter(f => /\.(?:yaml|yml)$/u.test(f));
  const earsFiles = truthFiles.filter(f => f.endsWith('.ears'));
  for (const n of dbNodes) {
    if (!truthSpans.some(s => s.nodeId === n.id)) {
      collectFallbackNodeTruthSpan(n, { yamlFiles, earsFiles, truthFileLines, dbCloze, addTruthSpan });
    }
  }

  const codeSpans = [];
  const addCodeSpan = ({ codeFile, startLine, endLine, nodeId, precision, anchorTag = null }) => {
    if (!codeFile || !nodeId) return;
    codeSpans.push({ codeFile: toPosix(codeFile), startLine, endLine: Math.max(startLine, endLine), nodeId, precision, anchorTag });
  };
  const namedNodes = dbNodes
    .filter(n => ['aggregate', 'story', 'read-model', 'port', 'saga', 'value-object', 'extern-contract', 'command', 'event'].includes(n.kind))
    .map(n => {
      const rawShort = n.name.includes('.') ? n.name.split('.').slice(1).join('.') : n.name;
      return { node: n, rawShort, pascal: toPascal(rawShort) };
    })
    .filter(x => x.pascal.length >= 3)
    .sort((a, b) => b.pascal.length - a.pascal.length);
  const primaryEntityNodes = namedNodes.filter(x => ['aggregate', 'story', 'read-model', 'port', 'saga', 'value-object'].includes(x.node.kind));
  const scanCtx = { nodeById, ruleByShortId, dbCloze, dbCoverage, dbNodes, namedNodes, primaryEntityNodes, addCodeSpan };

  for (const rootSub of CODE_ROOTS) {
    for (const relFile of walkFiles(join(absRoot, rootSub), absRoot)) {
      let lines;
      try { lines = readLines(join(absRoot, relFile)); } catch { continue; }
      const matchedAny = scanCodeFileLineSpans(relFile, lines, scanCtx);
      addCodeFileFallbackSpans(relFile, Math.max(1, lines.length), matchedAny, scanCtx);
    }
  }

  const indexResult = writeV2TraceIndex(dbPath, { truthSpans, codeSpans });
  return { dbPath, truthSpanCount: indexResult.truthSpanCount, codeSpanCount: indexResult.codeSpanCount };
}

function parseLocateFileAndLine(file, line) {
  if (!file) throw new Error('locate-v2 requires --file <path> [--line <N>]');
  let rawFile = String(file).trim();
  let targetLine = Number(line);
  const colonMatch = rawFile.match(/^(.+):(\d+)$/u);
  if (colonMatch && (line === 1 || line === undefined || line === null)) {
    rawFile = colonMatch[1];
    targetLine = Number(colonMatch[2]);
  }
  if (!Number.isInteger(targetLine) || targetLine < 1) {
    throw new Error(`locate-v2 invalid line number: ${line}`);
  }
  return { rawFile, targetLine };
}

function ensureTraceIndexPopulated(dbPath, absRoot, canPath, refreshIndex) {
  let needsIndex = refreshIndex;
  if (!needsIndex) {
    const probeDb = new DatabaseSync(dbPath);
    try {
      const cnt = probeDb.prepare('SELECT COUNT(*) AS n FROM truth_spans').get()?.n ?? 0;
      const codeCnt = probeDb.prepare('SELECT COUNT(*) AS n FROM code_spans').get()?.n ?? 0;
      if (cnt === 0 && codeCnt === 0) needsIndex = true;
    } catch {
      needsIndex = true;
    } finally {
      probeDb.close();
    }
  }
  if (needsIndex) {
    buildTraceIndexV2({ rootDir: absRoot, dbFile: dbPath, canonicalFile: canPath });
  }
}

const PRECISION_RANK = { 'line-exact': 0, 'symbol-span': 1, 'file-level': 2 };

function queryFilteredSpanRows(db, relTarget, clampedLine, isTruthFile) {
  let matchedRows;
  if (isTruthFile) {
    matchedRows = db.prepare(
      'SELECT node_id, truth_file AS file, start_line, end_line, match_kind AS anchor_tag FROM truth_spans WHERE truth_file = ? AND start_line <= ? AND end_line >= ? ORDER BY (end_line - start_line) ASC',
    ).all(relTarget, clampedLine, clampedLine).map(r => ({ ...r, precision: 'line-exact' }));
    if (matchedRows.length === 0) {
      matchedRows = db.prepare(
        'SELECT node_id, truth_file AS file, start_line, end_line, match_kind AS anchor_tag FROM truth_spans WHERE truth_file = ? ORDER BY ABS(start_line - ?) ASC LIMIT 3',
      ).all(relTarget, clampedLine).map(r => ({ ...r, precision: 'file-level' }));
    }
  } else {
    matchedRows = db.prepare(
      'SELECT node_id, code_file AS file, start_line, end_line, precision, anchor_tag FROM code_spans WHERE code_file = ? AND start_line <= ? AND end_line >= ?',
    ).all(relTarget, clampedLine, clampedLine);
    matchedRows.sort((a, b) => (PRECISION_RANK[a.precision] ?? 9) - (PRECISION_RANK[b.precision] ?? 9) || (a.end_line - a.start_line) - (b.end_line - b.start_line));
  }

  const bestPrecision = matchedRows[0]?.precision ?? 'unmapped';
  let filteredRows = matchedRows;
  if (bestPrecision === 'line-exact') {
    filteredRows = matchedRows.filter(r => r.precision === 'line-exact');
  } else if (bestPrecision === 'symbol-span') {
    filteredRows = matchedRows.filter(r => r.precision !== 'file-level');
  }
  return { bestPrecision, filteredRows };
}

function hydrateLocateMatches(db, filteredRows, absRoot, isTruthFile) {
  const getNode = db.prepare('SELECT id, kind, name, layer, payload FROM nodes WHERE id = ?');
  const getTruthSpansForNode = db.prepare('SELECT truth_file, start_line, end_line, match_kind FROM truth_spans WHERE node_id = ? ORDER BY start_line');
  const getCodeSpansForNode = db.prepare('SELECT code_file, start_line, end_line, precision, anchor_tag FROM code_spans WHERE node_id = ? ORDER BY precision, code_file, start_line');
  const getOutEdges = db.prepare('SELECT to_id, relation FROM edges WHERE from_id = ?');
  const getInEdges = db.prepare('SELECT from_id, relation FROM edges WHERE to_id = ?');

  const seenNodeIds = new Set();
  const matches = [];
  for (const row of filteredRows) {
    if (seenNodeIds.has(row.node_id)) continue;
    seenNodeIds.add(row.node_id);
    const node = getNode.get(row.node_id);
    if (!node) continue;
    const tSpans = getTruthSpansForNode.all(node.id).map(ts => {
      const absTf = join(absRoot, ts.truth_file);
      const excerpt = existsSync(absTf)
        ? sliceSnippet(readLines(absTf), ts.start_line, ts.end_line, { before: 1, after: 2 })
        : null;
      return { file: ts.truth_file, startLine: ts.start_line, endLine: ts.end_line, matchKind: ts.match_kind, excerpt };
    });
    const cSpans = isTruthFile
      ? getCodeSpansForNode.all(node.id).map(cs => ({
          file: cs.code_file,
          startLine: cs.start_line,
          endLine: cs.end_line,
          precision: cs.precision,
          anchorTag: cs.anchor_tag,
        }))
      : [];
    const outgoing = getOutEdges.all(node.id).map(e => ({ relation: e.relation, to: e.to_id }));
    const incoming = getInEdges.all(node.id).map(e => ({ relation: e.relation, from: e.from_id }));

    matches.push({
      precision: row.precision,
      anchorTag: row.anchor_tag ?? null,
      codeSpan: { startLine: row.start_line, endLine: row.end_line },
      node: { id: node.id, kind: node.kind, name: node.name, layer: node.layer },
      truthLocations: tSpans,
      ...(isTruthFile ? { downstreamCode: cSpans } : {}),
      neighbors: { outgoing, incoming },
    });
  }
  return matches;
}

export function locateCodeLineV2({
  rootDir = process.cwd(),
  file,
  line = 1,
  dbFile = null,
  canonicalFile = null,
  refreshIndex = false,
} = {}) {
  const { rawFile, targetLine } = parseLocateFileAndLine(file, line);
  const { absRoot, dbPath, canPath } = resolveProjectDbAndCanonical(rootDir, { dbFile, canonicalFile });
  if (!existsSync(dbPath)) {
    throw new Error(`V2_LOCATE_MISSING_DB: knowledge SQLite not found at "${dbPath}"; run truthsrc compile-v2 first`);
  }

  const absTarget = isAbsolute(rawFile) ? resolve(rawFile) : resolve(absRoot, rawFile);
  const relTarget = toPosix(relative(absRoot, absTarget));
  if (!existsSync(absTarget)) {
    throw new Error(`V2_LOCATE_FILE_NOT_FOUND: file "${relTarget}" does not exist under "${absRoot}"`);
  }

  ensureTraceIndexPopulated(dbPath, absRoot, canPath, refreshIndex);

  const fileLines = readLines(absTarget);
  const clampedLine = Math.max(1, Math.min(targetLine, Math.max(1, fileLines.length)));
  const isTruthFile = relTarget.startsWith('truth/');

  const db = new DatabaseSync(dbPath);
  try {
    let coverageRow = null;
    try {
      coverageRow = db.prepare('SELECT path, branch, tier, stage, evidence_tier, contract_ref FROM file_coverage WHERE path = ?').get(relTarget) ?? null;
    } catch {
      coverageRow = null;
    }

    const { bestPrecision, filteredRows } = queryFilteredSpanRows(db, relTarget, clampedLine, isTruthFile);
    const matches = hydrateLocateMatches(db, filteredRows, absRoot, isTruthFile);

    return {
      schemaVersion: 'co-arising.locate-v2/v1',
      direction: isTruthFile ? 'truth-to-code' : 'code-to-truth',
      query: { file: relTarget, line: clampedLine },
      precision: bestPrecision,
      sourceSnippet: sliceSnippet(fileLines, clampedLine, clampedLine, { before: 2, after: 3, highlightLine: clampedLine }),
      governance: coverageRow,
      matches,
    };
  } finally {
    db.close();
  }
}

function appendLocateMatchLines(lines, m) {
  lines.push(`  - [${m.precision}] ${m.node.id} (${m.node.kind}, layer=${m.node.layer})${m.anchorTag ? ` via ${m.anchorTag}` : ''}`);
  for (const tl of m.truthLocations) {
    lines.push(`      truth -> ${tl.file}:L${tl.startLine}-L${tl.endLine} (${tl.matchKind})`);
    if (tl.excerpt) {
      for (const el of tl.excerpt.split('\n')) lines.push(`        ${el}`);
    }
  }
  if (Array.isArray(m.downstreamCode) && m.downstreamCode.length > 0) {
    lines.push(`      downstream code/tests (${m.downstreamCode.length}):`);
    for (const dc of m.downstreamCode.slice(0, 10)) {
      lines.push(`        - [${dc.precision}] ${dc.file}:L${dc.startLine}-L${dc.endLine}`);
    }
  }
  const edgePreview = [
    ...m.neighbors.outgoing.map(e => `--${e.relation}--> ${e.to}`),
    ...m.neighbors.incoming.map(e => `<--${e.relation}-- ${e.from}`),
  ].slice(0, 8);
  if (edgePreview.length > 0) {
    lines.push(`      graph -> ${edgePreview.join(' | ')}`);
  }
}

export function renderLocateV2Human(res) {
  const lines = [
    `[LOCATE-V2] ${res.query.file}:${res.query.line} (${res.direction} · precision=${res.precision})`,
    '',
    'Source Context:',
    res.sourceSnippet,
  ];
  if (res.governance) {
    const g = res.governance;
    lines.push('', `Governance Ledger: branch=${g.branch} · tier=${g.tier} · stage=${g.stage} · evidence=${g.evidence_tier}${g.contract_ref ? ` · ref=${g.contract_ref}` : ''}`);
  }
  if (res.matches.length === 0) {
    lines.push('', 'No direct knowledge node span mapped to this file.');
    return lines.join('\n');
  }
  lines.push('', `Matched Knowledge Nodes (${res.matches.length}):`);
  for (const m of res.matches) {
    appendLocateMatchLines(lines, m);
  }
  return lines.join('\n');
}
