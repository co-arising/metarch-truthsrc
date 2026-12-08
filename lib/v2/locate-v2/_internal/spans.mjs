// YAML/EARS span & anchor parsers extracted from locate-v2.mjs (#19, OPT-C2).

function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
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

export function findYamlDeclSpan(lines, sectionKey, name) {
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

export function findNestedYamlSpan(lines, parentSection, parentName, childSection, childName) {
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

export function findEarsRuleSpan(lines, ruleId) {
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

export function findEarsHeaderSpan(lines, targetName) {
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

export function parseKnowledgeAnchorToNodeId(anchor, nodeById) {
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

export function findBlockEndFromAnchor(lines, startIdx, maxLines = 28) {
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
