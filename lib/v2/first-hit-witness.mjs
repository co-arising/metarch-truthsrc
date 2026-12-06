// DMN First-Hit exact witness & anti-hardcoding secondary witness synthesizer via SMT (get-value).
import { createSmtContext, extractIndexedAccess, nestedSelect, substituteBoundVar } from '../ears/smt-encoder.mjs';
import { extractExternProjection } from '../ears/binder.mjs';
import { runSmtJob } from '../ears/smt-solver.mjs';

function sanitizeId(raw) {
  return raw.replace(/[^A-Za-z0-9_]/gu, '_');
}

function walkExpr(expr, fn) {
  if (!expr || typeof expr !== 'object') return;
  fn(expr);
  for (const k of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index', 'body']) {
    if (expr[k]) walkExpr(expr[k], fn);
  }
  for (const k of ['elements', 'args']) {
    if (Array.isArray(expr[k])) expr[k].forEach(c => walkExpr(c, fn));
  }
}

function pathToString(expr) {
  if (!expr) return '';
  if (expr.kind === 'var') return expr.name;
  if (expr.kind === 'member') return `${pathToString(expr.object)}.${expr.field}`;
  return '';
}

function isSimplePath(expr) {
  return expr?.kind === 'var' || (expr?.kind === 'member' && isSimplePath(expr.object));
}

function formatScaledInt(intVal, scale) {
  if (scale <= 0) return String(intVal);
  const neg = intVal < 0n;
  const abs = neg ? -intVal : intVal;
  const s = abs.toString().padStart(scale + 1, '0');
  const whole = s.slice(0, s.length - scale);
  const frac = s.slice(s.length - scale);
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

function tokenizeSexp(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === ';') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push(ch);
      i += 1;
      continue;
    }
    let j = i;
    while (j < input.length && !/[\s()]/u.test(input[j])) j += 1;
    tokens.push(input.slice(i, j));
    i = j;
  }
  return tokens;
}

function parseSexps(input) {
  const tokens = tokenizeSexp(input);
  let pos = 0;
  function readOne() {
    if (pos >= tokens.length) return null;
    const tok = tokens[pos];
    pos += 1;
    if (tok === '(') {
      const list = [];
      while (pos < tokens.length && tokens[pos] !== ')') list.push(readOne());
      if (tokens[pos] === ')') pos += 1;
      return list;
    }
    return tok;
  }
  const out = [];
  while (pos < tokens.length) out.push(readOne());
  return out;
}

function evalSexpScalar(node) {
  if (typeof node === 'string') {
    if (node === 'true') return true;
    if (node === 'false') return false;
    if (/^\d+$/u.test(node)) return BigInt(node);
    return node;
  }
  if (Array.isArray(node) && node.length === 2 && node[0] === '-' && typeof node[1] === 'string' && /^\d+$/u.test(node[1])) {
    return -BigInt(node[1]);
  }
  return null;
}

function parseGetValuePairs(rawStdout) {
  const sexps = parseSexps(rawStdout);
  // Expect: sat, then ((term val) (term val) ...)
  for (const item of sexps) {
    if (Array.isArray(item) && item.length > 0 && Array.isArray(item[0]) && item[0].length === 2) {
      return item.map(pair => evalSexpScalar(pair[1]));
    }
  }
  return null;
}

function maybeAddMapPresenceProbe(m, acc, keyInfo, addProbe) {
  if (!m.hasPresence || acc.depth !== 1) return;
  const presBase = `${m.smtBase}__present`;
  addProbe(`mappres:${acc.mapPath}${keyInfo.keySig}`, nestedSelect(presBase, keyInfo.keyExprs), {
    kind: 'map-present',
    mapPath: acc.mapPath,
    keyPaths: keyInfo.keyPaths,
  });
}

function probeIndexedAccess(node, ctx, addProbe) {
  const acc = extractIndexedAccess(node);
  if (!acc) return;
  const m = ctx.maps.get(acc.mapPath);
  const dm = acc.depth > 1 ? m?.byDepth?.get(acc.depth) : m;
  if (!m || !dm) return;

  const keyExprs = acc.indexExprs.map(e => ctx.encodeExpr(e));
  const keyPaths = acc.indexExprs.map(e => (isSimplePath(e) ? pathToString(e) : ctx.encodeExpr(e)));
  const keySig = keyPaths.map(k => `[${k}]`).join('');
  const keyInfo = { keyExprs, keyPaths, keySig };

  if (acc.fields.length > 0) {
    const sf = dm.subfields?.get(acc.fieldPath);
    if (!sf) return;
    addProbe(`mapsub:${acc.mapPath}${keySig}.${acc.fieldPath}`, nestedSelect(sf.smtName, keyExprs), {
      kind: 'map-subfield',
      mapPath: acc.mapPath,
      keyPaths,
      fieldPath: acc.fieldPath,
      sort: sf.sort,
      scale: sf.scale,
      isEnum: sf.isEnum,
    });
    maybeAddMapPresenceProbe(m, acc, keyInfo, addProbe);
    return;
  }

  const valBase = acc.depth > 1 ? `${m.smtBase}__d${acc.depth}__val` : `${m.smtBase}__val`;
  addProbe(`mapval:${acc.mapPath}${keySig}`, nestedSelect(valBase, keyExprs), {
    kind: 'map-entry',
    mapPath: acc.mapPath,
    keyPaths,
    sort: dm.valSort ?? 'Int',
    scale: dm.valScale ?? 0,
    isEnum: dm.valIsEnum ?? false,
    indexedLookup: true,
  });
  maybeAddMapPresenceProbe(m, acc, keyInfo, addProbe);
}

function probeMapMembership(node, ctx, addProbe) {
  if (node.kind !== 'in' || !isSimplePath(node.target)) return;
  const mp = pathToString(node.target);
  const m = ctx.maps.get(mp);
  if (!m) return;
  const keyExpr = ctx.encodeExpr(node.element);
  const keyPath = isSimplePath(node.element) ? pathToString(node.element) : keyExpr;
  addProbe(`mapval:${mp}[${keyPath}]`, `(select ${m.smtBase}__val ${keyExpr})`, {
    kind: 'map-entry',
    mapPath: mp,
    keyPaths: [keyPath],
    scale: m.valScale,
    isEnum: m.valIsEnum,
    indexedLookup: false,
  });
  addProbe(`mappres:${mp}[${keyPath}]`, `(select ${m.smtBase}__present ${keyExpr})`, {
    kind: 'map-present',
    mapPath: mp,
    keyPaths: [keyPath],
  });
}

function probeExternProjection(node, probeCtx) {
  const extProj = extractExternProjection(node);
  if (!extProj) return false;
  probeCtx.projectedExternRefs.add(extProj.externRef);
  const epKey = `${extProj.externRef.index}::${extProj.fieldPath}`;
  const ep = probeCtx.ctx.externProjections?.get(epKey);
  const extMeta = probeCtx.spec.externs[extProj.externRef.index];
  const name = extMeta?.name ?? extProj.externRef.name ?? `extern_${extProj.externRef.index}`;
  const smtName = ep?.smtName ?? `ext__${extProj.externRef.index}__p_${extProj.fieldPath.replace(/[^A-Za-z0-9_]/gu, '_')}`;
  const smtTerm = (extProj.externRef.args ?? []).length === 0
    ? smtName
    : `(${smtName} ${extProj.externRef.args.map(a => probeCtx.ctx.encodeExpr(a)).join(' ')})`;
  probeCtx.addProbe(`extern-proj:${name}:${extProj.fieldPath}`, smtTerm, {
    kind: 'extern-proj',
    name,
    index: extProj.externRef.index,
    fieldPath: extProj.fieldPath,
    projKind: extProj.projKind,
    sort: ep?.sort ?? 'Int',
    scale: ep?.scale ?? 0,
    isEnum: ep?.isEnum ?? false,
  });
  return true;
}

function probeExternRef(node, probeCtx) {
  if (node.kind !== 'extern-ref' || probeCtx.projectedExternRefs.has(node)) return;
  const extMeta = probeCtx.spec.externs[node.index];
  const name = extMeta?.name ?? node.name ?? `extern_${node.index}`;
  const smtTerm = node.args.length === 0
    ? `ext__${node.index}`
    : `(ext__${node.index} ${node.args.map(a => probeCtx.ctx.encodeExpr(a)).join(' ')})`;
  probeCtx.addProbe(`extern:${name}`, smtTerm, {
    kind: 'extern',
    name,
    index: node.index,
  });
}

function collectProbeTerms(spec, ctx) {
  const probes = [];
  const seen = new Set();

  const addProbe = (key, smtTerm, meta) => {
    if (seen.has(key)) return;
    seen.add(key);
    probes.push({ key, smtTerm, ...meta });
  };

  for (const info of ctx.vars.values()) {
    addProbe(`var:${info.displayPath}`, info.smtName, {
      kind: 'var',
      path: info.displayPath,
      sort: info.sort,
      scale: info.scale,
      isEnum: info.isEnum,
      isState: info.isState,
    });
  }

  const intermediateIndexedNodes = new Set();
  const markIntermediateIndexed = expr => walkExpr(expr, node => {
    const acc = extractIndexedAccess(node);
    if (!acc) return;
    let cur = node;
    while (cur?.kind === 'member') {
      if (cur !== node) intermediateIndexedNodes.add(cur);
      cur = cur.object;
    }
    while (cur?.kind === 'index') {
      if (cur !== node) intermediateIndexedNodes.add(cur);
      cur = cur.collection;
    }
  });

  const projectedExternRefs = new WeakSet();
  const intermediateExternNodes = new WeakSet();
  const markIntermediateExterns = expr => walkExpr(expr, node => {
    const ep = extractExternProjection(node);
    if (!ep) return;
    let cur = node.object;
    while (cur?.kind === 'member') {
      intermediateExternNodes.add(cur);
      cur = cur.object;
    }
  });

  const probeCtx = { spec, ctx, projectedExternRefs, addProbe };
  const scanExpr = expr => {
    markIntermediateIndexed(expr);
    markIntermediateExterns(expr);
    walkExpr(expr, node => {
      if (!intermediateIndexedNodes.has(node)) {
        probeIndexedAccess(node, ctx, addProbe);
      }
      probeMapMembership(node, ctx, addProbe);
      if (!intermediateExternNodes.has(node) && probeExternProjection(node, probeCtx)) {
        return;
      }
      probeExternRef(node, probeCtx);
    });
  };

  for (const ax of spec.axioms) {
    if (ax.kind === 'invariant') scanExpr(ax.expandedExpr);
  }
  for (const rule of spec.rules) {
    scanExpr(rule.expandedGuard);
    for (const assign of rule.post) {
      if (assign.expandedIndex) scanExpr(assign.expandedIndex);
      scanExpr(assign.expandedValue);
    }
  }

  return probes;
}

function decodeProbeValue(probe, rawVal, stringReverse) {
  if (rawVal === null || rawVal === undefined) return null;
  if (probe.kind === 'extern' || probe.kind === 'map-present' || probe.sort === 'Bool') {
    return rawVal === true || rawVal === 'true';
  }
  if (probe.isEnum) {
    const idx = Number(rawVal);
    if (idx >= 0 && idx < stringReverse.length && stringReverse[idx] !== '__OTHER__') {
      return stringReverse[idx];
    }
    return `id_${Math.abs(idx) + 1}`;
  }
  if (typeof rawVal === 'bigint') {
    return probe.scale > 0 ? formatScaledInt(rawVal, probe.scale) : Number(rawVal);
  }
  return rawVal;
}

function setNestedField(target, fieldPath, value) {
  const parts = fieldPath.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function ensureNestedMapSlot(rootMap, keyPaths) {
  let cur = rootMap;
  for (let i = 0; i < keyPaths.length - 1; i += 1) {
    const k = keyPaths[i];
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
      cur[k] = {};
    }
    cur = cur[k];
  }
  return { parent: cur, leafKey: keyPaths[keyPaths.length - 1] };
}

function maybePushRawIntTerm(pendingRawTerms, probe, rawVal, path) {
  if (probe.sort === 'Int' && !probe.isEnum && typeof rawVal === 'bigint') {
    pendingRawTerms.push({
      path,
      smtTerm: probe.smtTerm,
      smtVal: rawVal < 0n ? `(- ${(-rawVal).toString()})` : rawVal.toString(),
    });
  }
}

function applyExternProjProbe(externs, probe, decoded) {
  if (!externs[probe.name] || typeof externs[probe.name] !== 'object') {
    externs[probe.name] = { __externOutcome: true, outcome: 'ok', fields: {} };
  }
  if (probe.projKind === 'outcome') {
    externs[probe.name].outcome = String(decoded || 'ok');
  } else if (probe.projKind === 'code') {
    externs[probe.name].code = String(decoded || 'REJECTED');
  } else if (probe.projKind === 'value') {
    externs[probe.name].value = decoded;
  } else {
    setNestedField(externs[probe.name].fields, probe.fieldPath, decoded);
  }
}

function recordMapProbe(probe, rawVal, decoded, acc) {
  const keyPaths = probe.keyPaths ?? (probe.keyPath !== undefined ? [probe.keyPath] : []);
  const keySig = keyPaths.join('\0');
  const keyPathSuffix = keyPaths.map(k => `[${k}]`).join('');

  if (probe.kind === 'map-present') {
    if (!acc.mapPresence[probe.mapPath]) acc.mapPresence[probe.mapPath] = {};
    acc.mapPresence[probe.mapPath][keySig] = Boolean(decoded);
    return;
  }
  if (probe.kind === 'map-entry') {
    const entry = { mapPath: probe.mapPath, keyPaths, keySig, decoded };
    if (probe.indexedLookup) {
      acc.pendingIndexedEntries.push(entry);
      maybePushRawIntTerm(acc.pendingRawTerms, probe, rawVal, `${probe.mapPath}${keyPathSuffix}`);
    } else {
      acc.pendingMembershipEntries.push(entry);
    }
    return;
  }
  if (probe.kind === 'map-subfield') {
    acc.pendingSubfieldEntries.push({
      mapPath: probe.mapPath,
      keyPaths,
      keySig,
      fieldPath: probe.fieldPath,
      decoded,
    });
    maybePushRawIntTerm(acc.pendingRawTerms, probe, rawVal, `${probe.mapPath}${keyPathSuffix}.${probe.fieldPath}`);
  }
}

function recordDecodedProbe(probe, rawVal, decoded, acc) {
  if (probe.kind === 'var') {
    acc.scalars[probe.path] = decoded;
    maybePushRawIntTerm(acc.pendingRawTerms, probe, rawVal, probe.path);
  } else if (probe.kind === 'extern-proj') {
    applyExternProjProbe(acc.externs, probe, decoded);
  } else if (probe.kind === 'extern' && acc.externs[probe.name] === undefined) {
    acc.externs[probe.name] = Boolean(decoded);
  } else {
    recordMapProbe(probe, rawVal, decoded, acc);
  }
}

function applySubfieldEntries(mapEntries, mapPresence, pendingSubfieldEntries, subfieldsSeen) {
  for (const sf of pendingSubfieldEntries) {
    if (mapPresence[sf.mapPath]?.[sf.keySig] === false) continue;
    if (!mapEntries[sf.mapPath]) mapEntries[sf.mapPath] = {};
    const { parent, leafKey } = ensureNestedMapSlot(mapEntries[sf.mapPath], sf.keyPaths);
    if (!parent[leafKey] || typeof parent[leafKey] !== 'object' || Array.isArray(parent[leafKey])) {
      parent[leafKey] = {};
    }
    setNestedField(parent[leafKey], sf.fieldPath, sf.decoded);
    subfieldsSeen.add(`${sf.mapPath}::${sf.keySig}`);
  }
}

function applyIndexedEntries(mapEntries, mapPresence, pendingIndexedEntries, subfieldsSeen) {
  for (const item of pendingIndexedEntries) {
    if (mapPresence[item.mapPath]?.[item.keySig] === false) continue;
    if (subfieldsSeen.has(`${item.mapPath}::${item.keySig}`)) continue;
    if (!mapEntries[item.mapPath]) mapEntries[item.mapPath] = {};
    const { parent, leafKey } = ensureNestedMapSlot(mapEntries[item.mapPath], item.keyPaths);
    parent[leafKey] = item.decoded;
  }
}

function applyMembershipEntries(mapEntries, mapPresence, pendingMembershipEntries, subfieldsSeen) {
  for (const item of pendingMembershipEntries) {
    if (mapPresence[item.mapPath]?.[item.keySig] !== true) continue;
    if (subfieldsSeen.has(`${item.mapPath}::${item.keySig}`)) continue;
    if (!mapEntries[item.mapPath]) mapEntries[item.mapPath] = {};
    const { parent, leafKey } = ensureNestedMapSlot(mapEntries[item.mapPath], item.keyPaths);
    if (!Object.hasOwn(parent, leafKey)) {
      parent[leafKey] = item.decoded;
    }
  }
}

function assembleWitness(probes, values, stringReverse) {
  const acc = {
    scalars: {},
    mapPresence: {},
    pendingIndexedEntries: [],
    pendingMembershipEntries: [],
    pendingSubfieldEntries: [],
    externs: {},
    pendingRawTerms: [],
  };

  for (let i = 0; i < probes.length; i += 1) {
    const rawVal = values[i];
    if (rawVal === null || rawVal === undefined) continue;
    const probe = probes[i];
    const decoded = decodeProbeValue(probe, rawVal, stringReverse);
    recordDecodedProbe(probe, rawVal, decoded, acc);
  }

  const rawTerms = [];
  for (const term of acc.pendingRawTerms) {
    // Skip dead payload variables of absent Optional[T] fields (.__present === false)
    // so secondary witness synthesis cannot trivially flip an ignored inner value.
    if (acc.scalars[`${term.path}.__present`] === false) continue;
    rawTerms.push({ smtTerm: term.smtTerm, smtVal: term.smtVal });
  }

  // Assemble record subfields for present (or unconstrained-presence) map entries
  const mapEntries = {};
  const subfieldsSeen = new Set();
  applySubfieldEntries(mapEntries, acc.mapPresence, acc.pendingSubfieldEntries, subfieldsSeen);
  applyIndexedEntries(mapEntries, acc.mapPresence, acc.pendingIndexedEntries, subfieldsSeen);
  applyMembershipEntries(mapEntries, acc.mapPresence, acc.pendingMembershipEntries, subfieldsSeen);

  return { scalars: acc.scalars, mapEntries, externs: acc.externs, rawTerms };
}

function buildRealisticHints(ctx) {
  const hints = [];
  for (const info of ctx.vars.values()) {
    if (info.sort !== 'Int') continue;
    if (info.isEnum) {
      hints.push(`(>= ${info.smtName} 0)`);
      hints.push(`(<= ${info.smtName} ${Math.max(0, ctx.stringReverse.length - 1)})`);
    } else {
      hints.push(`(>= ${info.smtName} 0)`);
      hints.push(`(<= ${info.smtName} 1000000)`);
    }
  }
  return hints;
}

function solveSingleWitness(baseLines, probes, extraAsserts, { solver, timeoutSec }, stringReverse) {
  if (probes.length === 0) {
    return { sat: true, witness: { scalars: {}, mapEntries: {}, externs: {}, rawTerms: [] } };
  }
  const getValTerms = probes.map(p => p.smtTerm).join(' ');
  const smt2 = [
    ...baseLines,
    '(push 1)',
    ...extraAsserts.map(a => `  (assert ${a})`),
    '  (check-sat)',
    `  (get-value (${getValTerms}))`,
    '(pop 1)',
  ].join('\n');

  const res = runSmtJob(smt2, { solver, timeoutSec });
  if (res.status !== 'sat') return { sat: false, status: res.status };
  const vals = parseGetValuePairs(res.rawStdout);
  if (!vals || vals.length !== probes.length) {
    return { sat: false, status: 'error' };
  }
  return { sat: true, witness: assembleWitness(probes, vals, stringReverse) };
}

function collectOptionalPresenceTerms(expr, ctx, out = new Set()) {
  if (!expr || typeof expr !== 'object') return out;
  if (isSimplePath(expr)) {
    const segs = pathToString(expr).split('.');
    for (let i = segs.length; i >= 1; i -= 1) {
      const prefix = segs.slice(0, i).join('.');
      const presInfo = ctx.vars.get(`v__${sanitizeId(`${prefix}.__present`)}`);
      if (presInfo) out.add(presInfo.smtName);
    }
    return out;
  }
  for (const k of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index']) {
    if (expr[k]) collectOptionalPresenceTerms(expr[k], ctx, out);
  }
  for (const k of ['elements', 'args']) {
    if (Array.isArray(expr[k])) expr[k].forEach(c => collectOptionalPresenceTerms(c, ctx, out));
  }
  return out;
}

function collectBoundaryEqualityAssertions(expr, ctx) {
  const entries = [];
  const seen = new Set();
  const addEntry = (eqSmt, pathConds, extraConds = []) => {
    const conds = [...pathConds, ...extraConds];
    const key = `${eqSmt}@@${conds.join('&')}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ eqSmt, conds });
  };

  const visit = (node, pathConds) => {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'binary' && node.op === 'or') {
      const leftSmt = ctx.encodeExpr(node.left);
      const rightSmt = ctx.encodeExpr(node.right);
      visit(node.left, [...pathConds, `(not ${rightSmt})`]);
      visit(node.right, [...pathConds, `(not ${leftSmt})`]);
      return;
    }
    if (node.kind === 'quantifier') {
      const q = ctx.getQuantifier?.(node);
      if (q && node.body) {
        visit(substituteBoundVar(node.body, node.variable, q.elVar), pathConds);
        visit(substituteBoundVar(node.body, node.variable, `@qdef(${q.colPath})`), pathConds);
      }
      return;
    }
    if (node.kind === 'compare' && ['<', '<=', '>', '>='].includes(node.op)) {
      const eqExpr = { kind: 'compare', op: '==', left: node.left, right: node.right };
      const eqSmt = ctx.encodeExpr(eqExpr);
      const pres = [...collectOptionalPresenceTerms(node.left, ctx), ...collectOptionalPresenceTerms(node.right, ctx)];
      addEntry(eqSmt, pathConds, pres);
    }
    if (node.kind === 'in' && node.target?.kind === 'interval') {
      for (const bound of [node.target.min, node.target.max]) {
        const eqSmt = ctx.encodeExpr({ kind: 'compare', op: '==', left: node.element, right: bound });
        const pres = [...collectOptionalPresenceTerms(node.element, ctx), ...collectOptionalPresenceTerms(bound, ctx)];
        addEntry(eqSmt, pathConds, pres);
      }
    }
    for (const k of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index']) {
      if (node[k]) visit(node[k], pathConds);
    }
    for (const k of ['elements', 'args']) {
      if (Array.isArray(node[k])) node[k].forEach(c => visit(c, pathConds));
    }
  };
  visit(expr, []);
  return entries;
}

function mergeSiblingInvariantAxioms(spec, extraInvariantAxioms) {
  // TS-17: Merge aggregate-level sibling invariant axioms BEFORE createSmtContext/collectProbeTerms
  // so slices with zero local axioms or unreferenced state fields still declare, constrain, and probe them.
  const seenAxiomKeys = new Set(
    (spec.axioms ?? [])
      .filter(a => a.kind === 'invariant')
      .map(a => a.canonicalExpr ?? JSON.stringify(a.expandedExpr)),
  );
  const mergedSiblingAxioms = [];
  for (const ax of extraInvariantAxioms ?? []) {
    if (!ax || ax.kind !== 'invariant' || !ax.expandedExpr) continue;
    const key = ax.canonicalExpr ?? JSON.stringify(ax.expandedExpr);
    if (seenAxiomKeys.has(key)) continue;
    seenAxiomKeys.add(key);
    mergedSiblingAxioms.push({
      ...ax,
      id: ax.id ? `agg_${ax.id}` : `agg_axiom_${mergedSiblingAxioms.length + 1}`,
    });
  }
  return mergedSiblingAxioms.length > 0
    ? { ...spec, axioms: [...(spec.axioms ?? []), ...mergedSiblingAxioms] }
    : spec;
}

function buildWitnessSolverContext(effectiveSpec, solverOpts) {
  const ctx = createSmtContext(effectiveSpec);
  const logic = effectiveSpec.theory?.logic ?? 'QF_AUFLIA';
  const invariantAxioms = effectiveSpec.axioms.filter(a => a.kind === 'invariant');
  // GL-25: When invariant axioms exist and rules have post: state folds, also declare '__next'
  // post-state variables so synthesized witnesses satisfy all aggregate invariants in BOTH pre- and post-state.
  const hasPostAxiomChecks = invariantAxioms.length > 0 && effectiveSpec.rules.some(r => (r.post ?? []).length > 0);
  const baseDecls = ctx.emitDeclarations({ suffixes: hasPostAxiomChecks ? ['', '__next'] : [''] });
  const axiomAsserts = invariantAxioms.map(ax => `(assert (! ${ctx.encodeExpr(ax.expandedExpr)} :named ${sanitizeId(ax.id)}))`);
  const nextAxiomAsserts = hasPostAxiomChecks
    ? invariantAxioms.map(ax => ctx.encodeExpr(ax.expandedExpr, { suffix: '__next' }))
    : [];
  const baseLines = [
    `(set-option :produce-models true)`,
    `(set-logic ${logic})`,
    ...baseDecls,
    ...axiomAsserts,
  ];
  return {
    ctx,
    baseLines,
    probes: collectProbeTerms(effectiveSpec, ctx),
    realisticHints: buildRealisticHints(ctx),
    hasPostAxiomChecks,
    nextAxiomAsserts,
    solverOpts,
  };
}

function groupRulesByCommand(rules) {
  const commandGroups = new Map();
  for (const rule of rules) {
    const cmd = rule.command ?? '*';
    if (!commandGroups.has(cmd)) commandGroups.set(cmd, []);
    commandGroups.get(cmd).push(rule);
  }
  return commandGroups;
}

function toPublicWitness(witness) {
  return {
    scalars: witness.scalars,
    mapEntries: witness.mapEntries,
    externs: witness.externs,
  };
}

function solvePrimaryWitness(exactAsserts, solveCtx) {
  // Try with realistic non-negative hints first so generated tests are readable and realistic
  const hinted = solveSingleWitness(
    solveCtx.baseLines,
    solveCtx.probes,
    [...exactAsserts, ...solveCtx.realisticHints],
    solveCtx.solverOpts,
    solveCtx.ctx.stringReverse,
  );
  if (hinted.sat) return hinted;
  return solveSingleWitness(
    solveCtx.baseLines,
    solveCtx.probes,
    exactAsserts,
    solveCtx.solverOpts,
    solveCtx.ctx.stringReverse,
  );
}

function solveSecondaryWitness(primaryWitness, exactAsserts, solveCtx) {
  // Synthesize a distinct secondary witness to defeat single-witness hardcoding
  if (primaryWitness.rawTerms.length === 0) return null;
  const diffClauses = primaryWitness.rawTerms.map(t => `(not (= ${t.smtTerm} ${t.smtVal}))`);
  const diffAssert = diffClauses.length === 1 ? diffClauses[0] : `(or ${diffClauses.join(' ')})`;
  const secAttempt = solveSingleWitness(
    solveCtx.baseLines,
    solveCtx.probes,
    [...exactAsserts, ...solveCtx.realisticHints, diffAssert],
    solveCtx.solverOpts,
    solveCtx.ctx.stringReverse,
  );
  return secAttempt.sat ? toPublicWitness(secAttempt.witness) : null;
}

function solveBoundaryAttempt(eqSmt, conds, exactAsserts, solveCtx) {
  const candidates = [
    [...exactAsserts, ...solveCtx.realisticHints, ...conds, eqSmt],
    ...(conds.length > 0 ? [[...exactAsserts, ...conds, eqSmt]] : []),
    [...exactAsserts, ...solveCtx.realisticHints, eqSmt],
    [...exactAsserts, eqSmt],
  ];
  for (const asserts of candidates) {
    const attempt = solveSingleWitness(
      solveCtx.baseLines,
      solveCtx.probes,
      asserts,
      solveCtx.solverOpts,
      solveCtx.ctx.stringReverse,
    );
    if (attempt.sat) return attempt;
  }
  return { sat: false };
}

function solveBoundaryWitnesses(rule, seenBoundSig, exactAsserts, solveCtx) {
  // Synthesize exact boundary-equality witnesses to kill off-by-one (< vs <=, > vs >=) mutants
  const boundaries = [];
  const eqEntries = collectBoundaryEqualityAssertions(rule.expandedGuard, solveCtx.ctx);
  for (const { eqSmt, conds } of eqEntries) {
    const bAttempt = solveBoundaryAttempt(eqSmt, conds, exactAsserts, solveCtx);
    if (!bAttempt.sat) continue;
    const sig = JSON.stringify(bAttempt.witness.scalars);
    if (seenBoundSig.has(sig)) continue;
    seenBoundSig.add(sig);
    boundaries.push(toPublicWitness(bAttempt.witness));
  }
  return boundaries;
}

function synthesizeRuleWitness(rule, firstHitOrder, priorNegations, solveCtx) {
  const guardSmt = solveCtx.ctx.encodeExpr(rule.expandedGuard);
  const postStepAsserts = solveCtx.hasPostAxiomChecks && (rule.post ?? []).length > 0
    ? [...solveCtx.ctx.encodePostTransition(rule.post, '', '__next'), ...solveCtx.nextAxiomAsserts]
    : [];
  const exactAsserts = [...priorNegations, guardSmt, ...postStepAsserts];

  const primary = solvePrimaryWitness(exactAsserts, solveCtx);
  if (!primary.sat) {
    return { guardSmt, sat: false, status: primary.status ?? 'unsat' };
  }

  const secondary = solveSecondaryWitness(primary.witness, exactAsserts, solveCtx);
  const seenBoundSig = new Set([
    JSON.stringify(primary.witness.scalars),
    secondary ? JSON.stringify(secondary.scalars) : '',
  ]);
  const boundaries = solveBoundaryWitnesses(rule, seenBoundSig, exactAsserts, solveCtx);

  return {
    guardSmt,
    sat: true,
    entry: {
      ruleId: rule.id,
      firstHitOrder,
      primary: toPublicWitness(primary.witness),
      secondary,
      boundaries,
    },
  };
}

export function synthesizeFirstHitWitnesses(spec, { solver = 'z3', timeoutSec, extraInvariantAxioms = [] } = {}) {
  const effectiveTimeout = timeoutSec ?? spec.theory?.timeoutSec ?? 5;
  const effectiveSpec = mergeSiblingInvariantAxioms(spec, extraInvariantAxioms);
  const solveCtx = buildWitnessSolverContext(effectiveSpec, { solver, timeoutSec: effectiveTimeout });
  const commandGroups = groupRulesByCommand(spec.rules);

  const byRuleId = new Map();
  const shadowedRules = [];
  const solverErrors = [];

  for (const [command, rules] of commandGroups) {
    const priorNegations = [];
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      const result = synthesizeRuleWitness(rule, i, priorNegations, solveCtx);
      if (result.sat) {
        byRuleId.set(rule.id, result.entry);
      } else {
        const record = { command, ruleId: rule.id, firstHitOrder: i, status: result.status };
        if (result.status === 'unsat') shadowedRules.push(record);
        else solverErrors.push(record);
      }
      priorNegations.push(`(not ${result.guardSmt})`);
    }
  }

  return { byRuleId, shadowedRules, solverErrors };
}
