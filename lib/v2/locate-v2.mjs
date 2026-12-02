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

function findYamlDeclSpan(lines, sectionKey, name) {
  let inSection = !sectionKey;
  let sectionIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (sectionKey && !inSection) {
      const m = line.match(new RegExp(`^(\\s*)${escapeRe(sectionKey)}:\\s*$`, 'u'));
      if (m) {
        inSection = true;
        sectionIndent = m[1].length;
      }
      continue;
    }
    if (sectionKey && inSection) {
      if (line.trim() && !line.startsWith(' '.repeat(sectionIndent + 1)) && !line.trim().startsWith('#')) {
        inSection = false;
        continue;
      }
    }
    const nm = line.match(/^(\s*)-\s+(?:name|id):\s*(.+?)\s*$/u);
    if (nm && nm[2].replace(/^['"]|['"]$/gu, '') === name) {
      const itemIndent = nm[1].length;
      const startLine = i + 1;
      let endLine = startLine;
      for (let j = i + 1; j < Math.min(lines.length, i + 45); j += 1) {
        const next = lines[j];
        if (!next.trim()) continue;
        const nextIndent = next.match(/^(\s*)/u)[1].length;
        if (nextIndent <= itemIndent) break;
        endLine = j + 1;
      }
      return { startLine, endLine };
    }
    if (sectionKey === 'roles' && inSection) {
      const rm = line.match(/^(\s*)-\s+([A-Za-z0-9_-]+)\s*$/u);
      if (rm && rm[2] === name) {
        return { startLine: i + 1, endLine: i + 1 };
      }
    }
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

function parseKnowledgeAnchorToNodeId(anchor, nodeById) {
  // Formats:
  //   source:<sys>/<ctx>#/aggregates/<Agg>/commands/<Cmd>
  //   source:<sys>/<ctx>#/aggregates/<Agg>/events/<Ev>
  //   source:<sys>/<ctx>#/aggregates/<Agg>
  //   source:<sys>/<ctx>#/valueObjects/<VO>
  //   source:<sys>/<ctx>#/readModels/<RM>
  //   source:<sys>/<ctx>#/ports/<Port>
  //   source:<sys>/<ctx>#/sagas/<Saga>
  const hashIdx = anchor.indexOf('#/');
  if (hashIdx < 0) return null;
  const parts = anchor.slice(hashIdx + 2).split('/').filter(Boolean);
  let cand = null;
  if (parts[0] === 'aggregates' && parts[1] && parts[2] === 'commands' && parts[3]) {
    cand = `cmd:${parts[1]}.${parts[3]}`;
  } else if (parts[0] === 'aggregates' && parts[1] && parts[2] === 'events' && parts[3]) {
    cand = `event:${parts[1]}.${parts[3]}`;
  } else if (parts[0] === 'aggregates' && parts[1]) {
    cand = `agg:${parts[1]}`;
  } else if (parts[0] === 'valueObjects' && parts[1]) {
    cand = `vo:${parts[1]}`;
  } else if (parts[0] === 'readModels' && parts[1]) {
    cand = `readmodel:${parts[1]}`;
  } else if (parts[0] === 'ports' && parts[1]) {
    cand = `port:${parts[1]}`;
  } else if (parts[0] === 'sagas' && parts[1]) {
    cand = `saga:${parts[1]}`;
  } else if (parts[0] === 'stories' && parts[1]) {
    cand = `story:${parts[1]}`;
  }
  if (cand && nodeById.has(cand)) return cand;
  // Fallback to aggregate if command/event node missing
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

export function buildTraceIndexV2({
  rootDir = process.cwd(),
  dbFile = null,
  canonicalFile = null,
} = {}) {
  const { absRoot, dbPath, canPath } = resolveProjectDbAndCanonical(rootDir, { dbFile, canonicalFile });
  if (!existsSync(dbPath)) {
    throw new Error(`V2_LOCATE_MISSING_DB: knowledge SQLite not found at "${dbPath}"; run truthsrc compile-v2 first`);
  }

  const db = new DatabaseSync(dbPath);
  let dbNodes;
  let dbCloze;
  let dbCoverage;
  try {
    dbNodes = db.prepare('SELECT id, kind, name, layer, payload FROM nodes ORDER BY id').all();
    dbCloze = db.prepare('SELECT slot_id, target, kind, layer, tier, rule_ids FROM cloze_slots ORDER BY slot_id').all();
    try {
      dbCoverage = db.prepare('SELECT path, branch, tier, stage, evidence_tier, contract_ref FROM file_coverage').all();
    } catch {
      dbCoverage = [];
    }
  } finally {
    db.close();
  }

  const canonical = existsSync(canPath) ? JSON.parse(readFileSync(canPath, 'utf8')) : null;
  const nodeById = new Map(dbNodes.map(n => [n.id, n]));
  const ruleByShortId = new Map();
  for (const n of dbNodes) {
    if (n.kind === 'rule') {
      const shortId = n.name.includes('#') ? n.name.split('#')[1] : n.name;
      if (!ruleByShortId.has(shortId)) ruleByShortId.set(shortId, []);
      ruleByShortId.get(shortId).push(n.id);
    }
  }

  // 1. Scan all truth/ files for exact truth_spans
  const truthDir = join(absRoot, 'truth');
  const truthFiles = walkFiles(truthDir, absRoot).filter(f => /\.(?:yaml|yml|ears)$/u.test(f));
  const truthFileLines = new Map();
  for (const rel of truthFiles) {
    truthFileLines.set(rel, readLines(join(absRoot, rel)));
  }

  const truthSpans = [];
  const addTruthSpan = (nodeId, truthFile, startLine, endLine, matchKind) => {
    if (!nodeId || !truthFile || !startLine) return;
    truthSpans.push({
      nodeId,
      truthFile: toPosix(truthFile),
      startLine,
      endLine: Math.max(startLine, endLine ?? startLine),
      matchKind,
    });
  };

  // Use canonical behavior/rule exact source spans for .ears first
  if (canonical) {
    const earsByBase = new Map();
    for (const tf of truthFiles) {
      if (tf.endsWith('.ears')) earsByBase.set(basename(tf), tf);
    }
    for (const b of canonical.behaviors ?? []) {
      const tf = (b.sourceFile && earsByBase.get(basename(b.sourceFile)))
        || truthFiles.find(f => f.endsWith('.ears') && findEarsHeaderSpan(truthFileLines.get(f), b.target));
      if (!tf) continue;
      const lines = truthFileLines.get(tf);
      const bSpan = b.span?.line
        ? { startLine: b.span.line, endLine: Math.min(lines.length, b.span.line + 15) }
        : findEarsHeaderSpan(lines, b.target);
      if (bSpan) addTruthSpan(`behavior:${b.target}`, tf, bSpan.startLine, bSpan.endLine, 'ears-header');

      for (const r of b.rules ?? []) {
        const rNodeId = `rule:${b.target}#${r.id}`;
        const rSpan = findEarsRuleSpan(lines, r.id)
          || (r.span?.line ? { startLine: r.span.line, endLine: r.span.line } : null);
        if (rSpan && nodeById.has(rNodeId)) {
          addTruthSpan(rNodeId, tf, rSpan.startLine, rSpan.endLine, 'ears-rule');
        }
      }
      if (b.theory?.codegenChannel === 'cloze' && bSpan) {
        const slot = dbCloze.find(c => c.target === b.target);
        if (slot && nodeById.has(`cloze:${slot.slot_id}`)) {
          addTruthSpan(`cloze:${slot.slot_id}`, tf, bSpan.startLine, bSpan.endLine, 'ears-cloze-target');
        }
      }
    }
  }

  // Scan YAML truth files for every structural node
  const yamlFiles = truthFiles.filter(f => /\.(?:yaml|yml)$/u.test(f));
  const sectionByKind = {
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

  for (const n of dbNodes) {
    if (truthSpans.some(s => s.nodeId === n.id)) continue;
    if (sectionByKind[n.kind]) {
      const sec = sectionByKind[n.kind];
      const lookupName = n.kind === 'extern-contract' && n.name.includes('.') ? n.name.split('.').slice(1).join('.') : n.name;
      for (const yf of yamlFiles) {
        const span = findYamlDeclSpan(truthFileLines.get(yf), sec, lookupName);
        if (span) {
          addTruthSpan(n.id, yf, span.startLine, span.endLine, `yaml-${sec}`);
          break;
        }
      }
    } else if (n.kind === 'command' || n.kind === 'event') {
      const [aggName, memberName] = n.name.split('.');
      const childSec = n.kind === 'command' ? 'commands' : 'events';
      for (const yf of yamlFiles) {
        const span = findNestedYamlSpan(truthFileLines.get(yf), 'aggregates', aggName, childSec, memberName);
        if (span) {
          addTruthSpan(n.id, yf, span.startLine, span.endLine, `yaml-${childSec}`);
          break;
        }
      }
    } else if (n.kind === 'authz-policy') {
      const [portName, opName] = n.name.split('.');
      for (const yf of yamlFiles) {
        const span = findNestedYamlSpan(truthFileLines.get(yf), 'ports', portName, 'operations', opName);
        if (span) {
          addTruthSpan(n.id, yf, span.startLine, span.endLine, 'yaml-authz');
          break;
        }
      }
    } else if (n.kind === 'behavior' || n.kind === 'rule' || n.kind === 'cloze-slot') {
      for (const ef of truthFiles.filter(f => f.endsWith('.ears'))) {
        const lines = truthFileLines.get(ef);
        if (n.kind === 'rule') {
          const shortId = n.name.includes('#') ? n.name.split('#')[1] : n.name;
          const span = findEarsRuleSpan(lines, shortId);
          if (span) {
            addTruthSpan(n.id, ef, span.startLine, span.endLine, 'ears-rule');
            break;
          }
        } else {
          const target = n.kind === 'cloze-slot' ? (dbCloze.find(c => `cloze:${c.slot_id}` === n.id)?.target ?? n.name) : n.name;
          const span = findEarsHeaderSpan(lines, target);
          if (span) {
            addTruthSpan(n.id, ef, span.startLine, span.endLine, 'ears-header');
            break;
          }
        }
      }
    } else if (n.kind === 'event-fold') {
      const [aggName, evName] = n.name.split('.');
      for (const ef of truthFiles.filter(f => f.endsWith('.ears'))) {
        const lines = truthFileLines.get(ef);
        const idx = lines.findIndex(l => l.includes(evName));
        if (idx >= 0) {
          addTruthSpan(n.id, ef, idx + 1, Math.min(lines.length, idx + 6), 'ears-fold');
          break;
        }
      }
      if (!truthSpans.some(s => s.nodeId === n.id)) {
        for (const yf of yamlFiles) {
          const span = findNestedYamlSpan(truthFileLines.get(yf), 'aggregates', aggName, 'events', evName);
          if (span) {
            addTruthSpan(n.id, yf, span.startLine, span.endLine, 'yaml-event');
            break;
          }
        }
      }
    }
  }

  // 2. Scan all code files for line-exact, symbol-span, and file-level code_spans
  const codeSpans = [];
  const addCodeSpan = (codeFile, startLine, endLine, nodeId, precision, anchorTag = null) => {
    if (!codeFile || !nodeId) return;
    codeSpans.push({
      codeFile: toPosix(codeFile),
      startLine,
      endLine: Math.max(startLine, endLine),
      nodeId,
      precision,
      anchorTag,
    });
  };

  // Precompute stem matchers for file-level & symbol-level fallback
  const namedNodes = dbNodes
    .filter(n => ['aggregate', 'story', 'read-model', 'port', 'saga', 'value-object', 'extern-contract', 'command', 'event'].includes(n.kind))
    .map(n => {
      const rawShort = n.name.includes('.') ? n.name.split('.').slice(1).join('.') : n.name;
      const pascal = toPascal(rawShort);
      return { node: n, rawShort, pascal };
    })
    .filter(x => x.pascal.length >= 3)
    .sort((a, b) => b.pascal.length - a.pascal.length);

  const primaryEntityNodes = namedNodes.filter(x => ['aggregate', 'story', 'read-model', 'port', 'saga', 'value-object'].includes(x.node.kind));

  for (const rootSub of CODE_ROOTS) {
    const dir = join(absRoot, rootSub);
    const files = walkFiles(dir, absRoot);
    for (const relFile of files) {
      const absFile = join(absRoot, relFile);
      let lines;
      try {
        lines = readLines(absFile);
      } catch {
        continue;
      }
      const totalLines = Math.max(1, lines.length);
      let matchedAny = false;

      // Tier 1: Explicit line-exact anchors (@knowledge, @ProvenanceId, @cloze:start..end)
      const openCloze = new Map();
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];

        const km = line.match(/@knowledge\s+(\S+)/u);
        if (km) {
          const nid = parseKnowledgeAnchorToNodeId(km[1], nodeById);
          if (nid) {
            const endLine = findBlockEndFromAnchor(lines, i);
            addCodeSpan(relFile, i + 1, endLine, nid, 'line-exact', `@knowledge ${km[1]}`);
            matchedAny = true;
          }
        }

        const pm = line.match(/@ProvenanceId\(([^)]+)\)/u);
        if (pm) {
          const provId = pm[1].trim();
          const ruleNodes = ruleByShortId.get(provId) ?? (nodeById.has(`rule:${provId}`) ? [`rule:${provId}`] : []);
          const endLine = findBlockEndFromAnchor(lines, i, 35);
          for (const rn of ruleNodes) {
            addCodeSpan(relFile, i + 1, endLine, rn, 'line-exact', `@ProvenanceId(${provId})`);
            matchedAny = true;
          }
        }

        const cs = line.match(/@cloze:start\(([^)]+)\)/u);
        if (cs) {
          openCloze.set(cs[1].trim(), i + 1);
        }
        const ce = line.match(/@cloze:end\(([^)]+)\)/u);
        if (ce) {
          const sid = ce[1].trim();
          const startLine = openCloze.get(sid) ?? (i + 1);
          openCloze.delete(sid);
          const clozeNodeId = nodeById.has(`cloze:${sid}`) ? `cloze:${sid}` : null;
          if (clozeNodeId) {
            addCodeSpan(relFile, startLine, i + 1, clozeNodeId, 'line-exact', `@cloze(${sid})`);
            matchedAny = true;
          }
          const slotRow = dbCloze.find(c => c.slot_id === sid);
          if (slotRow && nodeById.has(`behavior:${slotRow.target}`)) {
            addCodeSpan(relFile, startLine, i + 1, `behavior:${slotRow.target}`, 'line-exact', `@cloze(${sid})`);
            matchedAny = true;
          }
        }

        // Tier 2: Symbol declaration lines matching known command/event/VO/aggregate/story/readmodel/port names
        const symMatch = line.match(/^\s*(?:final\s+|sealed\s+|abstract\s+|export\s+|override\s+)*(?:case\s+class|class|object|trait|interface|type|def|function)\s+([A-Za-z_][A-Za-z0-9_]*)\b/u);
        if (symMatch) {
          const sym = symMatch[1];
          for (const item of namedNodes) {
            if (sym === item.pascal || sym === item.rawShort || sym === `${item.pascal}Rule` || sym === `${item.pascal}Impl`) {
              const endLine = findBlockEndFromAnchor(lines, i, 24);
              addCodeSpan(relFile, i + 1, endLine, item.node.id, 'symbol-span', `symbol:${sym}`);
              matchedAny = true;
              break;
            }
          }
        }
      }

      // Tier 3: File-level fallback so ANY line in ANY file resolves cleanly
      const baseName = basename(relFile);
      const matchedFileNodes = new Set();
      for (const item of primaryEntityNodes) {
        if (baseName.includes(item.pascal)) {
          matchedFileNodes.add(item.node.id);
          if (matchedFileNodes.size >= 2) break;
        }
      }
      // Check file_coverage contract_ref as an additional bridge
      const covRow = dbCoverage.find(c => toPosix(c.path) === relFile);
      if (covRow?.contract_ref) {
        for (const item of primaryEntityNodes) {
          if (String(covRow.contract_ref).includes(item.rawShort) || String(covRow.contract_ref).includes(item.pascal)) {
            matchedFileNodes.add(item.node.id);
          }
        }
      }
      if (matchedFileNodes.size === 0 && !matchedAny) {
        // Connect global wiring files (e.g. ApplicationBootstrap, build.sbt, routes, service.conf) to top aggregates/ports
        for (const n of dbNodes.filter(x => x.kind === 'aggregate' || x.kind === 'port').slice(0, 3)) {
          matchedFileNodes.add(n.id);
        }
      }
      for (const nid of matchedFileNodes) {
        addCodeSpan(relFile, 1, totalLines, nid, 'file-level', `file:${baseName}`);
      }
    }
  }

  const indexResult = writeV2TraceIndex(dbPath, { truthSpans, codeSpans });
  return {
    dbPath,
    truthSpanCount: indexResult.truthSpanCount,
    codeSpanCount: indexResult.codeSpanCount,
  };
}

export function locateCodeLineV2({
  rootDir = process.cwd(),
  file,
  line = 1,
  dbFile = null,
  canonicalFile = null,
  refreshIndex = false,
} = {}) {
  if (!file) throw new Error('locate-v2 requires --file <path> [--line <N>]');
  let rawFile = String(file).trim();
  let targetLine = Number(line);
  // Support shorthand `--file path/to/File.scala:42`
  const colonMatch = rawFile.match(/^(.+):(\d+)$/u);
  if (colonMatch && (line === 1 || line === undefined || line === null)) {
    rawFile = colonMatch[1];
    targetLine = Number(colonMatch[2]);
  }
  if (!Number.isInteger(targetLine) || targetLine < 1) {
    throw new Error(`locate-v2 invalid line number: ${line}`);
  }

  const { absRoot, dbPath, canPath } = resolveProjectDbAndCanonical(rootDir, { dbFile, canonicalFile });
  if (!existsSync(dbPath)) {
    throw new Error(`V2_LOCATE_MISSING_DB: knowledge SQLite not found at "${dbPath}"; run truthsrc compile-v2 first`);
  }

  const absTarget = isAbsolute(rawFile) ? resolve(rawFile) : resolve(absRoot, rawFile);
  const relTarget = toPosix(relative(absRoot, absTarget));
  if (!existsSync(absTarget)) {
    throw new Error(`V2_LOCATE_FILE_NOT_FOUND: file "${relTarget}" does not exist under "${absRoot}"`);
  }

  // Ensure trace index exists in SQLite (or rebuild on demand)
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

  const fileLines = readLines(absTarget);
  const clampedLine = Math.max(1, Math.min(targetLine, Math.max(1, fileLines.length)));
  const isTruthFile = relTarget.startsWith('truth/');

  const db = new DatabaseSync(dbPath);
  try {
    const getNode = db.prepare('SELECT id, kind, name, layer, payload FROM nodes WHERE id = ?');
    const getTruthSpansForNode = db.prepare('SELECT truth_file, start_line, end_line, match_kind FROM truth_spans WHERE node_id = ? ORDER BY start_line');
    const getCodeSpansForNode = db.prepare('SELECT code_file, start_line, end_line, precision, anchor_tag FROM code_spans WHERE node_id = ? ORDER BY precision, code_file, start_line');
    const getOutEdges = db.prepare('SELECT to_id, relation FROM edges WHERE from_id = ?');
    const getInEdges = db.prepare('SELECT from_id, relation FROM edges WHERE to_id = ?');
    let coverageRow = null;
    try {
      coverageRow = db.prepare('SELECT path, branch, tier, stage, evidence_tier, contract_ref FROM file_coverage WHERE path = ?').get(relTarget) ?? null;
    } catch {
      coverageRow = null;
    }

    const precisionRank = { 'line-exact': 0, 'symbol-span': 1, 'file-level': 2 };
    let matchedRows = [];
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
      matchedRows.sort((a, b) => (precisionRank[a.precision] ?? 9) - (precisionRank[b.precision] ?? 9) || (a.end_line - a.start_line) - (b.end_line - b.start_line));
    }

    // Prefer tightest precision tier when exact/symbol hits exist
    const bestPrecision = matchedRows[0]?.precision ?? 'unmapped';
    let filteredRows = matchedRows;
    if (bestPrecision === 'line-exact') {
      filteredRows = matchedRows.filter(r => r.precision === 'line-exact');
    } else if (bestPrecision === 'symbol-span') {
      filteredRows = matchedRows.filter(r => r.precision !== 'file-level');
    }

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
        return {
          file: ts.truth_file,
          startLine: ts.start_line,
          endLine: ts.end_line,
          matchKind: ts.match_kind,
          excerpt,
        };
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
  return lines.join('\n');
}
