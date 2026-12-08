// Mutant generators extracted from mutation-gate.mjs (#19, OPT-C2).

function findConditionSpan(line) {
  const m = line.match(/\b(?:else\s+)?if\s*\(/u);
  if (!m || m.index === undefined) return null;
  const openIdx = m.index + m[0].length - 1;
  let depth = 0;
  let inString = false;
  let quote = '';
  for (let i = openIdx; i < line.length; i += 1) {
    const ch = line[i];
    if (inString) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { openIdx, closeIdx: i };
    }
  }
  return null;
}

function mutateBoundaryOperator(cond, lang) {
  const pairs = lang === 'ts'
    ? [
        { re: /<=/u, rep: '<', label: '<= -> <' },
        { re: />=/u, rep: '>', label: '>= -> >' },
        { re: /===/u, rep: '!==', label: '=== -> !==' },
        { re: /!==/u, rep: '===', label: '!== -> ===' },
      ]
    : [
        { re: /<=/u, rep: '<', label: '<= -> <' },
        { re: />=/u, rep: '>', label: '>= -> >' },
        { re: /==/u, rep: '!=', label: '== -> !=' },
        { re: /!=/u, rep: '==', label: '!= -> ==' },
      ];
  for (const p of pairs) {
    if (p.re.test(cond)) {
      return { mutatedCond: cond.replace(p.re, p.rep), operator: p.label };
    }
  }
  return null;
}

function buildRuleGuardMutants(provId, guardLine, guardLineIdx, lang) {
  const span = findConditionSpan(guardLine);
  if (!span) return null;
  const ruleId = provId.includes('#') ? provId.split('#')[1] : provId;
  const cond = guardLine.slice(span.openIdx + 1, span.closeIdx);
  const prefix = guardLine.slice(0, span.openIdx + 1);
  const suffix = guardLine.slice(span.closeIdx);
  const negatedLine = `${prefix}!(${cond})${suffix}`;
  const ruleMutants = [{
    ruleId,
    provId,
    line: guardLineIdx + 1,
    kind: 'guard-negation',
    operator: 'cond -> !(cond)',
    originalLine: guardLine,
    mutatedLine: negatedLine,
  }];

  const opMut = mutateBoundaryOperator(cond, lang);
  if (opMut) {
    const opLine = `${prefix}${opMut.mutatedCond}${suffix}`;
    if (opLine !== guardLine && opLine !== negatedLine) {
      ruleMutants.push({
        ruleId,
        provId,
        line: guardLineIdx + 1,
        kind: 'operator-flip',
        operator: opMut.operator,
        originalLine: guardLine,
        mutatedLine: opLine,
      });
    }
  }
  return ruleMutants;
}

function pickRoundRobin(buckets, maxPasses, maxCount) {
  const selected = [];
  for (let pass = 0; pass < maxPasses && selected.length < maxCount; pass += 1) {
    for (const bucket of buckets) {
      if (selected.length >= maxCount) break;
      if (bucket[pass]) selected.push(bucket[pass]);
    }
  }
  return selected;
}

export function generateDomainMutants(sourceText, lang = 'ts', { maxMutants = 12 } = {}) {
  const lines = String(sourceText ?? '').split('\n');
  const perRule = [];

  for (let i = 0; i < lines.length - 1; i += 1) {
    const provMatch = lines[i].match(/\/\/\s*(?:@ProvenanceId\(([^)]+)\)|@knowledge\s+([^\s]+))/u);
    if (!provMatch) continue;
    const provId = (provMatch[1] ?? provMatch[2] ?? '').trim();
    if (provId.startsWith('axiom:') || provId.startsWith('agg:') || provId.startsWith('layer:')) continue;

    const ruleMutants = buildRuleGuardMutants(provId, lines[i + 1], i + 1, lang);
    if (ruleMutants) perRule.push(ruleMutants);
  }

  return pickRoundRobin(perRule, 2, maxMutants);
}

export const HANDWRITTEN_SKIP_FILE_RE = /(?:BindingsModule|ApplyEventSemanticsImpl|AuthorizationPortImpl|ServerSnapshotProvider)\.scala$/u;
const HANDWRITTEN_DECL_RE = /^(?:package|import|sealed|trait|object|class|final\s+class|case\s+class|override\s+def|private\s+def|def)\b/u;

function isSkippableHandwrittenLine(trimmed) {
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return true;
  if (HANDWRITTEN_DECL_RE.test(trimmed)) return true;
  return trimmed.includes('CLOZE_NOT_IMPLEMENTED') || trimmed.includes('throw new UnsupportedOperationException');
}

function collectHandwrittenCondMutants(line, lineNumber, candidates) {
  const span = findConditionSpan(line);
  if (!span) return false;
  const cond = line.slice(span.openIdx + 1, span.closeIdx);
  const prefix = line.slice(0, span.openIdx + 1);
  const suffix = line.slice(span.closeIdx);
  if (cond.trim().length > 0 && !/^\s*!\s*\(/.test(cond)) {
    candidates.push({
      ruleId: `hw-L${lineNumber}`,
      provId: `handwritten:L${lineNumber}`,
      line: lineNumber,
      kind: 'handwritten-cond-negation',
      operator: 'cond -> !(cond)',
      originalLine: line,
      mutatedLine: `${prefix}!(${cond})${suffix}`,
    });
  }
  const opMut = mutateBoundaryOperator(cond, 'scala');
  if (opMut) {
    const opLine = `${prefix}${opMut.mutatedCond}${suffix}`;
    if (opLine !== line) {
      candidates.push({
        ruleId: `hw-L${lineNumber}`,
        provId: `handwritten:L${lineNumber}`,
        line: lineNumber,
        kind: 'handwritten-op-flip',
        operator: opMut.operator,
        originalLine: line,
        mutatedLine: opLine,
      });
    }
  }
  return true;
}

function collectHandwrittenExprMutant(line, trimmed, lineNumber, candidates) {
  if (/\bcase\b.*=>\s*(?:true|false)\s*$/u.test(trimmed)) {
    const isTrue = /\btrue\s*$/u.test(line);
    candidates.push({
      ruleId: `hw-L${lineNumber}`,
      provId: `handwritten:L${lineNumber}`,
      line: lineNumber,
      kind: 'handwritten-bool-flip',
      operator: isTrue ? 'true -> false' : 'false -> true',
      originalLine: line,
      mutatedLine: isTrue ? line.replace(/true(\s*)$/u, 'false$1') : line.replace(/false(\s*)$/u, 'true$1'),
    });
    return;
  }
  if (/\+\s*1L?\b/u.test(trimmed) && !trimmed.includes('indexOf') && !trimmed.includes('length')) {
    candidates.push({
      ruleId: `hw-L${lineNumber}`,
      provId: `handwritten:L${lineNumber}`,
      line: lineNumber,
      kind: 'handwritten-arith-flip',
      operator: '+ 1 -> - 1',
      originalLine: line,
      mutatedLine: line.replace(/\+\s*(1L?)\b/u, '- $1'),
    });
  }
}

export function generateHandwrittenMutants(sourceText, { maxMutants = 4 } = {}) {
  const lines = String(sourceText ?? '').split('\n');
  const candidates = [];
  let inCloze = false;
  const hasClozeFences = lines.some(l => l.includes('@cloze:start'));

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.includes('@cloze:start')) { inCloze = true; continue; }
    if (trimmed.includes('@cloze:end')) { inCloze = false; continue; }
    if (isSkippableHandwrittenLine(trimmed) || (hasClozeFences && !inCloze)) continue;

    if (!collectHandwrittenCondMutants(line, i + 1, candidates)) {
      collectHandwrittenExprMutant(line, trimmed, i + 1, candidates);
    }
  }

  return candidates.slice(0, maxMutants);
}
