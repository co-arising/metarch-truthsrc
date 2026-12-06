// Single-hop deterministic compiler from normalized/bound EARS AST to standard SMT-LIB 2 (.smt2).
import { extractExternProjection, resolveExternProjectionType } from './binder.mjs';

function sanitizeId(raw) {
  return raw.replace(/[^A-Za-z0-9_]/gu, '_');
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

function scaleInt(numStr, targetScale) {
  const neg = numStr.startsWith('-');
  const unsigned = neg ? numStr.slice(1) : numStr;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const padded = fracPart.padEnd(targetScale, '0').slice(0, targetScale);
  const combined = BigInt((intPart || '0') + padded);
  return neg ? `(- ${combined.toString()})` : combined.toString();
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

function pow10(n) {
  return (10n ** BigInt(n)).toString();
}

function parseNumLiteralScaledBigInt(expr, targetScale) {
  if (!expr || typeof expr !== 'object') return null;
  if (expr.kind === 'neg') {
    const inner = parseNumLiteralScaledBigInt(expr.argument, targetScale);
    return inner === null ? null : -inner;
  }
  if (expr.kind !== 'number') return null;
  const rawStr = String(expr.value ?? '0').trim();
  const neg = rawStr.startsWith('-');
  const unsigned = neg ? rawStr.slice(1) : rawStr;
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  if (fracPart.length > targetScale) return null;
  const padded = fracPart.padEnd(targetScale, '0');
  const combined = BigInt((intPart || '0') + padded);
  return neg ? -combined : combined;
}

function smtIntLiteral(bi) {
  return bi < 0n ? `(- ${(-bi).toString()})` : bi.toString();
}

function maxBigIntOpt(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

function minBigIntOpt(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

function mulConstSmtTerm(coeff, symExpr) {
  if (coeff === 0n) return '0';
  if (coeff === 1n) return symExpr;
  return `(* ${smtIntLiteral(coeff)} ${symExpr})`;
}

const FLIP_CMP_DIR = Object.freeze({ '>': '<', '>=': '<=', '<': '>', '<=': '>=', '==': '==', '!=': '!=' });
const NEGATE_CMP_OP = Object.freeze({ '>': '<=', '>=': '<', '<': '>=', '<=': '>', '==': '!=', '!=': '==' });

function extractCompareLiteralBounds(expr, varName, targetScale, negated) {
  const empty = { lo: null, hi: null };
  let op = expr.op;
  let lit = null;
  if (expr.left?.kind === 'var' && expr.left.name === varName) {
    lit = parseNumLiteralScaledBigInt(expr.right, targetScale);
  } else if (expr.right?.kind === 'var' && expr.right.name === varName) {
    lit = parseNumLiteralScaledBigInt(expr.left, targetScale);
    op = FLIP_CMP_DIR[op] ?? op;
  }
  if (lit === null) return empty;
  if (negated) op = NEGATE_CMP_OP[op] ?? op;
  if (op === '>=') return { lo: lit, hi: null };
  if (op === '>') return { lo: lit + 1n, hi: null };
  if (op === '<=') return { lo: null, hi: lit };
  if (op === '<') return { lo: null, hi: lit - 1n };
  if (op === '==') return { lo: lit, hi: lit };
  return empty;
}

function extractIntervalLiteralBounds(expr, varName, targetScale) {
  if (expr.target?.kind !== 'interval' || expr.element?.kind !== 'var' || expr.element.name !== varName) {
    return { lo: null, hi: null };
  }
  const minBi = parseNumLiteralScaledBigInt(expr.target.min, targetScale);
  const maxBi = parseNumLiteralScaledBigInt(expr.target.max, targetScale);
  let lo = null;
  if (minBi !== null) lo = expr.target.leftInclusive ? minBi : minBi + 1n;
  let hi = null;
  if (maxBi !== null) hi = expr.target.rightInclusive ? maxBi : maxBi - 1n;
  return { lo, hi };
}

export function extractScalarLiteralBounds(expr, varName, targetScale, negated = false) {
  const empty = { lo: null, hi: null };
  if (!expr || typeof expr !== 'object') return empty;
  if (expr.kind === 'not') {
    return extractScalarLiteralBounds(expr.argument, varName, targetScale, !negated);
  }
  if (expr.kind === 'binary') {
    if ((!negated && expr.op === 'and') || (negated && expr.op === 'or')) {
      const l = extractScalarLiteralBounds(expr.left, varName, targetScale, negated);
      const r = extractScalarLiteralBounds(expr.right, varName, targetScale, negated);
      return { lo: maxBigIntOpt(l.lo, r.lo), hi: minBigIntOpt(l.hi, r.hi) };
    }
    return empty;
  }
  if (expr.kind === 'compare') return extractCompareLiteralBounds(expr, varName, targetScale, negated);
  if (!negated && expr.kind === 'in') return extractIntervalLiteralBounds(expr, varName, targetScale);
  return empty;
}

function walkNode(expr, fn, { skipQuantBody = false } = {}) {
  if (!expr || typeof expr !== 'object') return;
  fn(expr);
  const childKeys = skipQuantBody && expr.kind === 'quantifier'
    ? ['collection']
    : ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index', 'body'];
  for (const k of childKeys) {
    if (expr[k]) walkNode(expr[k], fn, { skipQuantBody });
  }
  for (const k of ['elements', 'args']) {
    if (Array.isArray(expr[k])) expr[k].forEach(c => walkNode(c, fn, { skipQuantBody }));
  }
}

const BOOL_AST_KINDS = new Set(['boolean', 'not', 'binary', 'compare', 'in', 'emptiness', 'quantifier']);

export function nestedArraySort(depth, leafSort) {
  let sort = leafSort;
  for (let i = 0; i < depth; i += 1) {
    sort = `(Array Int ${sort})`;
  }
  return sort;
}

export function nestedSelect(arrSmt, keySmts) {
  let acc = arrSmt;
  for (const k of keySmts) {
    acc = `(select ${acc} ${k})`;
  }
  return acc;
}

export function extractIndexedAccess(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.kind !== 'member' && node.kind !== 'index') return null;
  const fields = [];
  let cur = node;
  while (cur?.kind === 'member') {
    fields.unshift(cur.field);
    cur = cur.object;
  }
  const indexExprs = [];
  while (cur?.kind === 'index') {
    indexExprs.unshift(cur.index);
    cur = cur.collection;
  }
  if (indexExprs.length > 0 && isSimplePath(cur)) {
    return {
      mapPath: pathToString(cur),
      indexExprs,
      depth: indexExprs.length,
      fields,
      fieldPath: fields.join('.'),
    };
  }
  return null;
}

function buildAlphaEnv(boundVar, boundEnv) {
  if (boundEnv instanceof Map) return boundEnv;
  if (boundVar) return new Map([[boundVar, 0]]);
  return new Map();
}

const ALPHA_KEY_HANDLERS = {
  var: (expr, env) => (env.has(expr.name) ? `var($${env.get(expr.name)})` : `var(${expr.name})`),
  number: expr => `num(${expr.value}:${expr.scale ?? 0})`,
  string: expr => `str(${JSON.stringify(expr.value)})`,
  boolean: expr => `bool(${expr.value})`,
  none: () => 'none',
  member: (expr, env) => `mem(${alphaExprKey(expr.object, null, env)},${expr.field})`,
  index: (expr, env) => `idx(${alphaExprKey(expr.collection, null, env)},${alphaExprKey(expr.index, null, env)})`,
  not: (expr, env) => `not(${alphaExprKey(expr.argument, null, env)})`,
  neg: (expr, env) => `neg(${alphaExprKey(expr.argument, null, env)})`,
  binary: (expr, env) => `bin(${expr.op},${alphaExprKey(expr.left, null, env)},${alphaExprKey(expr.right, null, env)})`,
  compare: (expr, env) => `cmp(${expr.op},${alphaExprKey(expr.left, null, env)},${alphaExprKey(expr.right, null, env)})`,
  arith: (expr, env) => `arith(${expr.op},${alphaExprKey(expr.left, null, env)},${alphaExprKey(expr.right, null, env)})`,
  in: (expr, env) => `in(${alphaExprKey(expr.element, null, env)},${alphaExprKey(expr.target, null, env)})`,
  set: (expr, env) => `set(${(expr.elements ?? []).map(e => alphaExprKey(e, null, env)).join(',')})`,
  interval: (expr, env) => `iv(${expr.leftInclusive ? '[' : '('}${alphaExprKey(expr.min, null, env)},${alphaExprKey(expr.max, null, env)}${expr.rightInclusive ? ']' : ')'})`,
  emptiness: (expr, env) => `emp(${expr.check},${alphaExprKey(expr.target, null, env)})`,
  call: (expr, env) => `call(${expr.name},${(expr.args ?? []).map(a => alphaExprKey(a, null, env)).join(',')})`,
  host: (expr, env) => `host(${expr.name},${(expr.args ?? []).map(a => alphaExprKey(a, null, env)).join(',')})`,
  'extern-ref': (expr, env) => `ext(${expr.index},${(expr.args ?? []).map(a => alphaExprKey(a, null, env)).join(',')})`,
  quantifier: (expr, env) => {
    const nextEnv = new Map(env);
    nextEnv.set(expr.variable, env.size);
    return `q(${expr.quantifier},${alphaExprKey(expr.collection, null, env)},${alphaExprKey(expr.body, null, nextEnv)})`;
  },
};

export function alphaExprKey(expr, boundVar = null, boundEnv = null) {
  if (!expr || typeof expr !== 'object') return String(expr);
  const env = buildAlphaEnv(boundVar, boundEnv);
  const handler = ALPHA_KEY_HANDLERS[expr.kind];
  return handler ? handler(expr, env) : JSON.stringify(expr);
}

const subUnaryArg = (expr, v, t) => ({ ...expr, argument: substituteBoundVar(expr.argument, v, t) });
const subBinaryLR = (expr, v, t) => ({ ...expr, left: substituteBoundVar(expr.left, v, t), right: substituteBoundVar(expr.right, v, t) });
const subArgsList = (expr, v, t) => ({ ...expr, args: (expr.args ?? []).map(a => substituteBoundVar(a, v, t)) });

const SUB_BOUND_HANDLERS = {
  var: (expr, v, t) => (expr.name === v ? { kind: 'var', name: t } : expr),
  member: (expr, v, t) => ({ ...expr, object: substituteBoundVar(expr.object, v, t) }),
  index: (expr, v, t) => ({
    ...expr,
    collection: substituteBoundVar(expr.collection, v, t),
    index: substituteBoundVar(expr.index, v, t),
  }),
  not: subUnaryArg,
  neg: subUnaryArg,
  binary: subBinaryLR,
  compare: subBinaryLR,
  arith: subBinaryLR,
  in: (expr, v, t) => ({ ...expr, element: substituteBoundVar(expr.element, v, t), target: substituteBoundVar(expr.target, v, t) }),
  set: (expr, v, t) => ({ ...expr, elements: expr.elements.map(e => substituteBoundVar(e, v, t)) }),
  interval: (expr, v, t) => ({ ...expr, min: substituteBoundVar(expr.min, v, t), max: substituteBoundVar(expr.max, v, t) }),
  emptiness: (expr, v, t) => ({ ...expr, target: substituteBoundVar(expr.target, v, t) }),
  call: subArgsList,
  host: subArgsList,
  'extern-ref': subArgsList,
  quantifier: (expr, v, t) => ({
    ...expr,
    collection: substituteBoundVar(expr.collection, v, t),
    body: expr.variable === v ? expr.body : substituteBoundVar(expr.body, v, t),
  }),
};

export function substituteBoundVar(expr, varName, targetName) {
  if (!expr || typeof expr !== 'object') return expr;
  const handler = SUB_BOUND_HANDLERS[expr.kind];
  return handler ? handler(expr, varName, targetName) : expr;
}

const AGG_FUNCS = new Set(['sum', 'count', 'len']);

function aggCallKey(node) {
  const argPath = node.args?.[0] ? pathToString(node.args[0]) : 'arg';
  return `@agg(${node.name}:${argPath || 'expr'})`;
}

function quantSignature(node) {
  const colPath = pathToString(node.collection) || 'col';
  return `${node.quantifier}:${colPath}:${alphaExprKey(node.body, node.variable)}`;
}

function buildStateAliases(spec) {
  const stateAliases = new Set(spec.stateAliases ?? ['state']);
  if (spec.kind === 'slice' && spec.target) {
    const aggName = spec.target.split('.')[0];
    const parts = aggName.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').split(' ').map(s => s.toLowerCase());
    stateAliases.add(aggName.toLowerCase());
    if (parts.length > 0) stateAliases.add(parts[parts.length - 1]);
  }
  return stateAliases;
}

function createSmtState(spec) {
  const stringPool = new Map([['', 0]]);
  const stringReverse = [''];
  const internString = str => {
    if (!stringPool.has(str)) {
      stringPool.set(str, stringReverse.length);
      stringReverse.push(str);
    }
    return stringPool.get(str);
  };
  return {
    spec,
    stateAliases: buildStateAliases(spec),
    stringPool,
    stringReverse,
    internString,
    vars: new Map(), // smtName -> { smtName, displayPath, sort, scale, isEnum, isState, nonNegative }
    maps: new Map(), // mapPath -> { smtBase, displayPath, keySort, valSort, valScale, valIsEnum, isState, subfields, byDepth }
    externs: new Map(), // index -> { smtName, arity, argSorts }
    externProjections: new Map(),
    projectedExternRefs: new WeakSet(),
    recordMembers: new Map(), // parentPath -> Set<fieldName>
    quantifiers: new Map(),
    quantBySig: new Map(),
    qelColMap: new Map(),
    quantsByCol: new Map(),
    aggCollections: new Set(),
    membershipChecks: [],
    membershipSeen: new Set(),
    intermediateExternNodes: new WeakSet(),
  };
}

function isStatePath(p, state) {
  return state.stateAliases.has(p.split('.')[0]);
}

function traverseBoundRecord(baseType, fields) {
  let cur = baseType?.kind === 'optional' ? baseType.element : baseType;
  for (const f of fields) {
    if (cur?.kind === 'record' && cur.fields?.[f]) cur = cur.fields[f];
    else if (cur?.kind === 'optional' && cur.element?.kind === 'record' && cur.element.fields?.[f]) cur = cur.element.fields[f];
    else return null;
  }
  return cur;
}

function lookupBoundType(p, state) {
  if (!p) return null;
  // Resolve synthetic quantifier element paths (@qel_0, @qel_0.score, @qdef(items), @qdef(items).score)
  const dot = p.indexOf('.');
  const head = dot >= 0 ? p.slice(0, dot) : p;
  if (state.qelColMap.has(head)) {
    const colType = lookupBoundType(state.qelColMap.get(head), state);
    let elemType = null;
    if (colType?.kind === 'sequence') elemType = colType.element;
    else if (colType?.kind === 'map') elemType = colType.value;
    if (!elemType) return null;
    if (dot < 0) return elemType;
    return traverseBoundRecord(elemType, p.slice(dot + 1).split('.'));
  }
  if (!state.spec.resolvedSymbols) return null;
  for (const [k, v] of state.spec.resolvedSymbols) {
    if (k.endsWith(`::${p}`)) return v.type;
  }
  return null;
}

function lookupMapValueTypeAtDepth(mapPath, depth, state) {
  let cur = lookupBoundType(mapPath, state);
  for (let i = 0; i < depth; i += 1) {
    if (cur?.kind !== 'map') return null;
    cur = cur.value;
  }
  return cur;
}

function lookupMapSubfieldType(mapPath, fields, depth, state) {
  const valType = lookupMapValueTypeAtDepth(mapPath, depth, state);
  if (!valType) return null;
  return traverseBoundRecord(valType, fields);
}

function inferTypeDefaults(rawType) {
  const effType = rawType?.kind === 'optional' ? rawType.element : rawType;
  return {
    sort: effType?.kind === 'bool' ? 'Bool' : 'Int',
    scale: effType?.kind === 'decimal' ? (effType.scale ?? 2) : 0,
    isEnum: effType?.kind === 'string',
  };
}

function inferExternProjectionProps(proj, rt, hints, internString) {
  let enumValues = null;
  if (proj.projKind === 'outcome') enumValues = ['ok', 'rejected', 'unknown'];
  else if (Array.isArray(rt?.enumValues) && rt.enumValues.length > 0) enumValues = rt.enumValues;
  if (enumValues) {
    for (const v of enumValues) internString(v);
  }
  let sort = hints.sort ?? 'Int';
  let scale = hints.scale ?? 0;
  let isEnum = Boolean(hints.isEnum);
  if (proj.projKind === 'outcome') {
    return { sort: 'Int', scale, isEnum: true, enumValues };
  }
  if (rt?.kind === 'bool') sort = 'Bool';
  else if (rt?.kind === 'decimal') {
    sort = 'Int';
    scale = Math.max(scale, rt.scale ?? 2);
  } else if (rt?.kind === 'string' || rt?.kind === 'enum') {
    sort = 'Int';
    isEnum = true;
  }
  return { sort, scale, isEnum, enumValues };
}

function registerExternProjection(proj, state, hints = {}) {
  const extIdx = proj.externRef.index;
  const key = `${extIdx}::${proj.fieldPath}`;
  state.projectedExternRefs.add(proj.externRef);
  let entry = state.externProjections.get(key);
  if (!entry) {
    const resolved = resolveExternProjectionType(proj, state.spec.externDefs);
    const rt = resolved.resolved ? resolved.type : null;
    const props = inferExternProjectionProps(proj, rt, hints, state.internString);
    const args = proj.externRef.args ?? [];
    entry = {
      key,
      extIndex: extIdx,
      extName: state.spec.externs?.[extIdx]?.name ?? proj.externRef.name ?? `extern_${extIdx}`,
      fieldPath: proj.fieldPath,
      projKind: proj.projKind,
      smtName: `ext__${extIdx}__p_${sanitizeId(proj.fieldPath)}`,
      arity: args.length,
      argSorts: args.map(() => 'Int'),
      ...props,
      callSites: new Map(),
    };
    state.externProjections.set(key, entry);
  } else {
    if (hints.sort === 'Bool') entry.sort = 'Bool';
    if (hints.isEnum) entry.isEnum = true;
    if (typeof hints.scale === 'number' && hints.scale > entry.scale) entry.scale = hints.scale;
  }
  const callSig = (proj.externRef.args ?? []).map(a => alphaExprKey(a, null)).join(',');
  if (!entry.callSites.has(callSig)) {
    entry.callSites.set(callSig, proj.externRef.args ?? []);
  }
  return entry;
}

function recordParentMember(displayPath, state) {
  const dotIdx = displayPath.lastIndexOf('.');
  if (dotIdx <= 0) return;
  const parent = displayPath.slice(0, dotIdx);
  const field = displayPath.slice(dotIdx + 1);
  if (field === '__present' || state.stateAliases.has(parent)) return;
  if (!state.recordMembers.has(parent)) state.recordMembers.set(parent, new Set());
  state.recordMembers.get(parent).add(field);
}

function mergeScalarHints(existing, hints) {
  if (hints.sort === 'Bool') existing.sort = 'Bool';
  if (typeof hints.scale === 'number' && hints.scale > existing.scale) existing.scale = hints.scale;
  if (hints.isEnum) existing.isEnum = true;
  if (hints.nonNegative) existing.nonNegative = true;
}

function registerScalar(displayPath, state, hints = {}) {
  const smtName = `v__${sanitizeId(displayPath)}`;
  const existing = state.vars.get(smtName);
  if (!existing) {
    const defaults = inferTypeDefaults(lookupBoundType(displayPath, state));
    state.vars.set(smtName, {
      smtName,
      displayPath,
      sort: hints.sort ?? defaults.sort,
      scale: hints.scale ?? defaults.scale,
      isEnum: hints.isEnum ?? defaults.isEnum,
      isState: isStatePath(displayPath, state),
      nonNegative: Boolean(hints.nonNegative),
    });
  } else {
    mergeScalarHints(existing, hints);
  }
  recordParentMember(displayPath, state);
  return state.vars.get(smtName);
}

function registerMap(displayPath, state, hints = {}) {
  const smtBase = `m__${sanitizeId(displayPath)}`;
  const bt = lookupBoundType(displayPath, state);
  if (!state.maps.has(displayPath)) {
    state.maps.set(displayPath, {
      smtBase,
      displayPath,
      keySort: 'Int',
      valSort: hints.valSort ?? 'Int',
      valScale: hints.valScale ?? (bt?.value?.kind === 'decimal' ? (bt.value.scale ?? 2) : 0),
      valIsEnum: hints.valIsEnum ?? (bt?.value?.kind === 'string'),
      isState: isStatePath(displayPath, state),
      hasPresence: Boolean(hints.hasPresence),
      subfields: new Map(),
      byDepth: new Map(),
    });
  } else {
    const m = state.maps.get(displayPath);
    if (hints.hasPresence) m.hasPresence = true;
    if (hints.valIsEnum) m.valIsEnum = true;
    if (typeof hints.valScale === 'number' && hints.valScale > m.valScale) m.valScale = hints.valScale;
  }
  return state.maps.get(displayPath);
}

function registerMapDepth(displayPath, depth, state, hints = {}) {
  const m = registerMap(displayPath, state, depth === 1 ? hints : {});
  if (depth <= 1) return m;
  const defaults = inferTypeDefaults(lookupMapValueTypeAtDepth(displayPath, depth, state));
  if (!m.byDepth.has(depth)) {
    m.byDepth.set(depth, {
      depth,
      valSort: hints.valSort ?? defaults.sort,
      valScale: hints.valScale ?? defaults.scale,
      valIsEnum: hints.valIsEnum ?? defaults.isEnum,
      subfields: new Map(),
    });
  } else {
    const dm = m.byDepth.get(depth);
    if (hints.valSort === 'Bool') dm.valSort = 'Bool';
    if (hints.valIsEnum) dm.valIsEnum = true;
    if (typeof hints.valScale === 'number' && hints.valScale > dm.valScale) dm.valScale = hints.valScale;
  }
  return m.byDepth.get(depth);
}

function registerMapSubfield(mapPath, fields, state, { hints = {}, depth = 1 } = {}) {
  const m = registerMap(mapPath, state);
  const targetSubfields = depth > 1 ? registerMapDepth(mapPath, depth, state).subfields : m.subfields;
  const fieldPath = fields.join('.');
  const defaults = inferTypeDefaults(lookupMapSubfieldType(mapPath, fields, depth, state));
  const depthPrefix = depth > 1 ? `__d${depth}` : '';
  const existing = targetSubfields.get(fieldPath);
  if (!existing) {
    targetSubfields.set(fieldPath, {
      fieldPath,
      smtName: `${m.smtBase}${depthPrefix}__f_${sanitizeId(fieldPath)}`,
      sort: hints.sort ?? defaults.sort,
      isEnum: hints.isEnum ?? defaults.isEnum,
      scale: hints.scale ?? defaults.scale,
    });
    return targetSubfields.get(fieldPath);
  }
  if (hints.sort === 'Bool') existing.sort = 'Bool';
  if (hints.isEnum) existing.isEnum = true;
  if (typeof hints.scale === 'number' && hints.scale > existing.scale) existing.scale = hints.scale;
  return existing;
}

function scanInNode(node, state) {
  if (isSimplePath(node.target)) {
    const colPath = pathToString(node.target);
    registerMap(colPath, state, { hasPresence: true });
    const mKey = `${colPath}::${alphaExprKey(node.element)}`;
    if (!state.membershipSeen.has(mKey)) {
      state.membershipSeen.add(mKey);
      state.membershipChecks.push({ colPath, elementNode: node.element });
    }
  }
  if (node.target.kind === 'set') {
    const allStr = node.target.elements.every(e => e.kind === 'string');
    if (allStr && isSimplePath(node.element)) registerScalar(pathToString(node.element), state, { isEnum: true });
    const elProj = extractExternProjection(node.element);
    if (allStr && elProj) registerExternProjection(elProj, state, { isEnum: true });
    const acc = extractIndexedAccess(node.element);
    if (allStr && acc) {
      if (acc.fields.length > 0) registerMapSubfield(acc.mapPath, acc.fields, state, { hints: { isEnum: true }, depth: acc.depth });
      else registerMapDepth(acc.mapPath, acc.depth, state, { valIsEnum: true });
    }
  }
  if (node.target.kind === 'interval' && isSimplePath(node.element)) {
    registerScalar(pathToString(node.element), state, { sort: 'Int' });
  }
}

function registerComparedRecordField(lp, rp, f, ft, state) {
  const lVar = state.vars.get(`v__${sanitizeId(`${lp}.${f}`)}`);
  const rVar = state.vars.get(`v__${sanitizeId(`${rp}.${f}`)}`);
  const isDec = ft?.kind === 'decimal';
  const isStr = ft?.kind === 'string' || ft?.kind === 'enum';
  const opts = {
    sort: ft?.kind === 'bool' ? 'Bool' : 'Int',
    scale: isDec ? (ft.scale ?? 2) : (lVar?.scale ?? rVar?.scale ?? 0),
    isEnum: isStr || Boolean(lVar?.isEnum ?? rVar?.isEnum),
  };
  registerScalar(`${lp}.${f}`, state, opts);
  registerScalar(`${rp}.${f}`, state, opts);
  if (!state.recordMembers.has(lp)) state.recordMembers.set(lp, new Set());
  if (!state.recordMembers.has(rp)) state.recordMembers.set(rp, new Set());
  state.recordMembers.get(lp).add(f);
  state.recordMembers.get(rp).add(f);
}

function scanRecordCompareNode(node, state) {
  if ((node.op !== '==' && node.op !== '!=') || !isSimplePath(node.left) || !isSimplePath(node.right)) return;
  const lp = pathToString(node.left);
  const rp = pathToString(node.right);
  const lBt = lookupBoundType(lp, state);
  const rBt = lookupBoundType(rp, state);
  let recType = null;
  if (lBt?.kind === 'record') recType = lBt;
  else if (rBt?.kind === 'record') recType = rBt;
  const fieldNames = new Set([
    ...Object.keys(recType?.fields ?? {}),
    ...(state.recordMembers.get(lp) ?? []),
    ...(state.recordMembers.get(rp) ?? []),
  ]);
  for (const f of fieldNames) registerComparedRecordField(lp, rp, f, recType?.fields?.[f], state);
}

function markCompareOther(other, hints, state) {
  if (isSimplePath(other)) { registerScalar(pathToString(other), state, hints); return; }
  const otherProj = extractExternProjection(other);
  if (otherProj) { registerExternProjection(otherProj, state, hints); return; }
  const acc = extractIndexedAccess(other);
  if (!acc) return;
  if (acc.fields.length > 0) {
    registerMapSubfield(acc.mapPath, acc.fields, state, { hints, depth: acc.depth });
    return;
  }
  registerMapDepth(acc.mapPath, acc.depth, state, {
    ...(hints.sort ? { valSort: hints.sort } : {}),
    ...(hints.isEnum ? { valIsEnum: true } : {}),
    ...(typeof hints.scale === 'number' ? { valScale: hints.scale } : {}),
  });
}

function scanCompareNode(node, state) {
  scanRecordCompareNode(node, state);
  const lStr = node.left.kind === 'string';
  const rStr = node.right.kind === 'string';
  const lBool = node.left.kind === 'boolean';
  const rBool = node.right.kind === 'boolean';
  if (lStr || rStr) markCompareOther(lStr ? node.right : node.left, { isEnum: true }, state);
  if (lBool || rBool) markCompareOther(lBool ? node.right : node.left, { sort: 'Bool' }, state);
  if (node.left.kind === 'number' && node.left.scale > 0) markCompareOther(node.right, { sort: 'Int', scale: node.left.scale }, state);
  if (node.right.kind === 'number' && node.right.scale > 0) markCompareOther(node.left, { sort: 'Int', scale: node.right.scale }, state);
}

function scanEmptinessNode(node, state) {
  if (!isSimplePath(node.target)) return;
  const p = pathToString(node.target);
  const bt = lookupBoundType(p, state);
  if (bt?.kind === 'optional' || node.optionSyntax) {
    registerScalar(`${p}.__present`, state, { sort: 'Bool' });
  } else if (bt?.kind === 'sequence' || bt?.kind === 'map') {
    state.aggCollections.add(p);
    registerScalar(`@agg(len:${p})`, state, { sort: 'Int', scale: 0, nonNegative: true });
  } else {
    registerScalar(p, state, { isEnum: true });
  }
}

function markBoolOperand(operand, state) {
  if (isSimplePath(operand)) registerScalar(pathToString(operand), state, { sort: 'Bool' });
  const proj = extractExternProjection(operand);
  if (proj) registerExternProjection(proj, state, { sort: 'Bool' });
}

function scanAggCallNode(node, state) {
  const key = aggCallKey(node);
  const colPath = node.args?.[0] && isSimplePath(node.args[0]) ? pathToString(node.args[0]) : null;
  if (colPath) state.aggCollections.add(colPath);
  const colType = colPath ? lookupBoundType(colPath, state) : null;
  const sumScale = colType?.element?.kind === 'decimal' ? (colType.element.scale ?? 2) : 0;
  registerScalar(key, state, {
    sort: 'Int',
    scale: node.name === 'sum' ? sumScale : 0,
    nonNegative: node.name === 'len' || node.name === 'count',
  });
}

function scanQuantifierNode(node, state) {
  const colPath = pathToString(node.collection) || 'col';
  state.aggCollections.add(colPath);
  const sig = quantSignature(node);
  if (state.quantBySig.has(sig)) return;
  const id = state.quantBySig.size;
  const elVar = `@qel_${id}`;
  const qKey = `@quant(${node.quantifier}:${elVar}:${colPath})`;
  state.qelColMap.set(elVar, colPath);
  state.qelColMap.set(`@qdef(${colPath})`, colPath);
  const qInfo = registerScalar(qKey, state, { sort: 'Bool' });
  const entry = { id, sig, key: qKey, smtName: qInfo.smtName, quantifier: node.quantifier, variable: node.variable, elVar, colPath, body: node.body };
  state.quantBySig.set(sig, entry);
  state.quantifiers.set(qKey, entry);
}

function scanHostNode(node, state) {
  const argSig = (node.args ?? []).map(a => alphaExprKey(a, null)).join(',');
  registerScalar(argSig ? `@host(${node.name}:${argSig})` : `@host(${node.name})`, state, { sort: 'Int' });
}

const SCAN_KIND_HANDLERS = {
  in: scanInNode,
  compare: scanCompareNode,
  emptiness: scanEmptinessNode,
  not: (node, state) => markBoolOperand(node.argument, state),
  binary: (node, state) => { markBoolOperand(node.left, state); markBoolOperand(node.right, state); },
  host: scanHostNode,
  call: (node, state) => { if (AGG_FUNCS.has(node.name)) scanAggCallNode(node, state); },
  quantifier: scanQuantifierNode,
};

function scanNode(node, state) {
  if (node.kind === 'string') state.internString(node.value);
  const extProj = !state.intermediateExternNodes.has(node) ? extractExternProjection(node) : null;
  if (extProj) { registerExternProjection(extProj, state); return; }
  if (node.kind === 'extern-ref') {
    if (!state.projectedExternRefs.has(node) && !state.externs.has(node.index)) {
      state.externs.set(node.index, { smtName: `ext__${node.index}`, arity: node.args.length, argSorts: node.args.map(() => 'Int') });
    }
    return;
  }
  const idxAcc = extractIndexedAccess(node);
  if (idxAcc) {
    if (idxAcc.fields.length > 0) registerMapSubfield(idxAcc.mapPath, idxAcc.fields, state, { depth: idxAcc.depth });
    else registerMapDepth(idxAcc.mapPath, idxAcc.depth, state);
  }
  SCAN_KIND_HANDLERS[node.kind]?.(node, state);
}

function scanExpr(expr, state) {
  walkNode(expr, node => {
    if (!extractExternProjection(node)) return;
    let cur = node.object;
    while (cur?.kind === 'member') {
      state.intermediateExternNodes.add(cur);
      cur = cur.object;
    }
  });
  walkNode(expr, node => scanNode(node, state), { skipQuantBody: true });
}

function scanSpecPostAssignment(assign, state) {
  const lhs = assign.target.segments.join('.');
  if (assign.expandedIndex) {
    registerMap(lhs, state, { valIsEnum: assign.expandedValue.kind === 'string' });
    scanExpr(assign.expandedIndex, state);
  } else {
    registerScalar(lhs, state, { isEnum: assign.expandedValue.kind === 'string' });
    const bt = lookupBoundType(lhs, state);
    if (bt?.kind === 'optional' && assign.expandedValue.kind === 'none') {
      registerScalar(`${lhs}.__present`, state, { sort: 'Bool' });
    }
  }
  scanExpr(assign.expandedValue, state);
}

function scanSpecExpressions(spec, state) {
  for (const ax of spec.axioms) {
    if (ax.kind === 'invariant') scanExpr(ax.expandedExpr, state);
  }
  for (const rule of spec.rules) {
    scanExpr(rule.expandedGuard, state);
    if (isSimplePath(rule.expandedGuard)) registerScalar(pathToString(rule.expandedGuard), state, { sort: 'Bool' });
    for (const assign of rule.post) scanSpecPostAssignment(assign, state);
  }
}

function deriveQuantifierExprs(qs, peerList, colPath) {
  const derived = [];
  const defVar = `@qdef(${colPath})`;
  for (const q of qs) {
    if (!q.body) continue;
    derived.push(substituteBoundVar(q.body, q.variable, q.elVar));
    derived.push(substituteBoundVar(q.body, q.variable, defVar));
    for (const other of peerList) {
      if (other !== q) derived.push(substituteBoundVar(q.body, q.variable, other.elVar));
    }
  }
  return derived;
}

function buildInitialQuantDerivedExprs(state) {
  for (const q of state.quantifiers.values()) {
    if (!state.quantsByCol.has(q.colPath)) state.quantsByCol.set(q.colPath, []);
    state.quantsByCol.get(q.colPath).push(q);
  }
  const quantDerivedExprs = [];
  for (const [colPath, qs] of state.quantsByCol) {
    quantDerivedExprs.push(...deriveQuantifierExprs(qs, qs, colPath));
  }
  for (const qExpr of quantDerivedExprs) scanExpr(qExpr, state);
  return quantDerivedExprs;
}

function ensurePathsInExpr(expr, state) {
  walkNode(expr, node => {
    if (node.kind === 'var') {
      if (!state.maps.has(node.name) && !state.stateAliases.has(node.name)) registerScalar(node.name, state);
    } else if (node.kind === 'member' && isSimplePath(node)) {
      const p = pathToString(node);
      if (!state.maps.has(p)) registerScalar(p, state);
    }
  }, { skipQuantBody: true });
}

function ensureAllPaths(spec, quantDerivedExprs, state) {
  for (const ax of spec.axioms) {
    if (ax.kind === 'invariant') ensurePathsInExpr(ax.expandedExpr, state);
  }
  for (const rule of spec.rules) {
    ensurePathsInExpr(rule.expandedGuard, state);
    for (const assign of rule.post) {
      if (assign.expandedIndex) ensurePathsInExpr(assign.expandedIndex, state);
      ensurePathsInExpr(assign.expandedValue, state);
    }
  }
  for (const qExpr of quantDerivedExprs) ensurePathsInExpr(qExpr, state);
}

function expandNestedQuantifiers(state) {
  // E2-01 fix: register nested quantifiers discovered inside quantDerivedExprs into quantsByCol
  const expandedQuantKeys = new Set([...state.quantsByCol.values()].flat().map(q => q.key));
  for (let pass = 0; pass < 3; pass += 1) {
    const newQuants = [...state.quantifiers.values()].filter(q => !expandedQuantKeys.has(q.key));
    if (newQuants.length === 0) break;
    for (const q of newQuants) {
      expandedQuantKeys.add(q.key);
      if (!state.quantsByCol.has(q.colPath)) state.quantsByCol.set(q.colPath, []);
      state.quantsByCol.get(q.colPath).push(q);
    }
    for (const q of newQuants) {
      const derived = deriveQuantifierExprs([q], state.quantsByCol.get(q.colPath) ?? [], q.colPath);
      for (const nExpr of derived) ensurePathsInExpr(nExpr, state);
    }
  }
}

function synthesizeImplicitLenForSumQuantifiers(state) {
  // E2-06 fix: synthesize implicit non-negative len when sum + quantifiers co-occur without explicit len/count
  for (const colPath of state.aggCollections) {
    const hasSum = state.vars.has(`v__${sanitizeId(`@agg(sum:${colPath})`)}`);
    const hasLenOrCount = state.vars.has(`v__${sanitizeId(`@agg(len:${colPath})`)}`)
      || state.vars.has(`v__${sanitizeId(`@agg(count:${colPath})`)}`);
    if (hasSum && !hasLenOrCount && (state.quantsByCol.get(colPath)?.length ?? 0) > 0) {
      registerScalar(`@agg(len:${colPath})`, state, { sort: 'Int', scale: 0, nonNegative: true });
    }
  }
}

function indexedAccessScale(acc, state) {
  const m = state.maps.get(acc.mapPath);
  const dm = acc.depth > 1 ? m?.byDepth.get(acc.depth) : m;
  if (acc.fields.length > 0) return dm?.subfields.get(acc.fieldPath)?.scale ?? 0;
  return dm?.valScale ?? 0;
}

function exprScale(expr, state) {
  if (!expr) return 0;
  if (expr.kind === 'number') return expr.scale ?? 0;
  if (expr.kind === 'call' && AGG_FUNCS.has(expr.name)) {
    return state.vars.get(`v__${sanitizeId(aggCallKey(expr))}`)?.scale ?? 0;
  }
  if (isSimplePath(expr)) return state.vars.get(`v__${sanitizeId(pathToString(expr))}`)?.scale ?? 0;
  const epScale = extractExternProjection(expr);
  if (epScale) return state.externProjections.get(`${epScale.externRef.index}::${epScale.fieldPath}`)?.scale ?? 0;
  const acc = extractIndexedAccess(expr);
  if (acc) return indexedAccessScale(acc, state);
  if (expr.kind === 'arith') {
    const ls = exprScale(expr.left, state);
    const rs = exprScale(expr.right, state);
    return expr.op === '*' ? ls + rs : Math.max(ls, rs);
  }
  if (expr.kind === 'neg') return exprScale(expr.argument, state);
  return 0;
}

function indexedAccessIsEnum(acc, state) {
  const m = state.maps.get(acc.mapPath);
  const dm = acc.depth > 1 ? m?.byDepth.get(acc.depth) : m;
  if (acc.fields.length > 0) {
    return Boolean(
      dm?.subfields.get(acc.fieldPath)?.isEnum
      || lookupMapSubfieldType(acc.mapPath, acc.fields, acc.depth, state)?.kind === 'string',
    );
  }
  return Boolean(dm?.valIsEnum || lookupMapValueTypeAtDepth(acc.mapPath, acc.depth, state)?.kind === 'string');
}

function exprIsEnum(expr, state) {
  if (!expr) return false;
  if (expr.kind === 'string') return true;
  if (isSimplePath(expr)) {
    const p = pathToString(expr);
    return Boolean(state.vars.get(`v__${sanitizeId(p)}`)?.isEnum || lookupBoundType(p, state)?.kind === 'string');
  }
  const epEnum = extractExternProjection(expr);
  if (epEnum) {
    return Boolean(state.externProjections.get(`${epEnum.externRef.index}::${epEnum.fieldPath}`)?.isEnum);
  }
  const acc = extractIndexedAccess(expr);
  if (acc) return indexedAccessIsEnum(acc, state);
  return false;
}

function markPathEnum(expr, state) {
  if (isSimplePath(expr)) { registerScalar(pathToString(expr), state, { isEnum: true }); return; }
  const ep = extractExternProjection(expr);
  if (ep) { registerExternProjection(ep, state, { isEnum: true }); return; }
  const acc = extractIndexedAccess(expr);
  if (!acc) return;
  if (acc.fields.length > 0) registerMapSubfield(acc.mapPath, acc.fields, state, { hints: { isEnum: true }, depth: acc.depth });
  else registerMapDepth(acc.mapPath, acc.depth, state, { valIsEnum: true });
}

function markPathScale(expr, s, state) {
  if (isSimplePath(expr)) { registerScalar(pathToString(expr), state, { scale: s }); return; }
  const ep = extractExternProjection(expr);
  if (ep) { registerExternProjection(ep, state, { scale: s }); return; }
  const acc = extractIndexedAccess(expr);
  if (!acc) return;
  if (acc.fields.length > 0) registerMapSubfield(acc.mapPath, acc.fields, state, { hints: { scale: s }, depth: acc.depth });
  else registerMapDepth(acc.mapPath, acc.depth, state, { valScale: s });
}

function propagateNodeScaleAndEnum(node, state) {
  if (node.kind === 'arith' && (node.op === '+' || node.op === '-')) {
    const s = Math.max(exprScale(node.left, state), exprScale(node.right, state));
    if (s > 0) {
      markPathScale(node.left, s, state);
      markPathScale(node.right, s, state);
    }
  }
  if (node.kind === 'compare') {
    const ls = exprScale(node.left, state);
    const rs = exprScale(node.right, state);
    const hasMul = (node.left.kind === 'arith' && node.left.op === '*') || (node.right.kind === 'arith' && node.right.op === '*');
    if (!hasMul && ls !== rs) {
      const maxS = Math.max(ls, rs);
      markPathScale(node.left, maxS, state);
      markPathScale(node.right, maxS, state);
    }
    if (exprIsEnum(node.left, state) || exprIsEnum(node.right, state)) {
      markPathEnum(node.left, state);
      markPathEnum(node.right, state);
    }
  }
  if (node.kind === 'in' && node.target.kind === 'interval') {
    const s = Math.max(exprScale(node.element, state), exprScale(node.target.min, state), exprScale(node.target.max, state));
    if (s > 0) {
      markPathScale(node.element, s, state);
      markPathScale(node.target.min, s, state);
      markPathScale(node.target.max, s, state);
    }
  }
}

function propagatePostAssignmentEnum(assign, state) {
  const lhs = assign.target.segments.join('.');
  const lhsEnum = assign.expandedIndex
    ? Boolean(state.maps.get(lhs)?.valIsEnum || lookupBoundType(lhs, state)?.value?.kind === 'string')
    : Boolean(state.vars.get(`v__${sanitizeId(lhs)}`)?.isEnum || lookupBoundType(lhs, state)?.kind === 'string');
  if (!lhsEnum && !exprIsEnum(assign.expandedValue, state)) return;
  if (assign.expandedIndex) registerMap(lhs, state, { valIsEnum: true });
  else registerScalar(lhs, state, { isEnum: true });
  markPathEnum(assign.expandedValue, state);
}

function propagateScalesAndEnums(spec, quantDerivedExprs, state) {
  // Propagate decimal scales across arithmetic & comparisons (3 fixed-point passes)
  const propagate = expr => walkNode(expr, node => propagateNodeScaleAndEnum(node, state), { skipQuantBody: true });
  for (let pass = 0; pass < 3; pass += 1) {
    for (const ax of spec.axioms) if (ax.kind === 'invariant') propagate(ax.expandedExpr);
    for (const r of spec.rules) {
      propagate(r.expandedGuard);
      for (const assign of r.post) {
        propagate(assign.expandedValue);
        propagatePostAssignmentEnum(assign, state);
      }
    }
    for (const qExpr of quantDerivedExprs) propagate(qExpr);
  }
}

function applyScaleUp(raw, curScale, targetScale) {
  if (targetScale !== null && targetScale > curScale) {
    return `(* ${raw} ${pow10(targetScale - curScale)})`;
  }
  return raw;
}

function resolveVarName(p, state, encCtx) {
  const info = state.vars.get(`v__${sanitizeId(p)}`);
  const base = info ? info.smtName : `v__${sanitizeId(p)}`;
  if (info?.isState) return encCtx.suffix ? `${base}${encCtx.suffix}` : base;
  return encCtx.paramSuffix ? `${base}${encCtx.paramSuffix}` : base;
}

function resolveMapName(p, part, state, encCtx) {
  const info = state.maps.get(p);
  const base = info ? info.smtBase : `m__${sanitizeId(p)}`;
  if (info?.isState) return encCtx.suffix ? `${base}${encCtx.suffix}__${part}` : `${base}__${part}`;
  return encCtx.paramSuffix ? `${base}${encCtx.paramSuffix}__${part}` : `${base}__${part}`;
}

function encodeScaledVarKey(key, targetScale, state, encCtx) {
  const raw = resolveVarName(key, state, encCtx);
  const curScale = state.vars.get(`v__${sanitizeId(key)}`)?.scale ?? 0;
  return applyScaleUp(raw, curScale, targetScale);
}

function encodeExternProjVal(extProj, targetScale, state, encCtx) {
  const ep = state.externProjections.get(`${extProj.externRef.index}::${extProj.fieldPath}`);
  const smtName = ep?.smtName ?? `ext__${extProj.externRef.index}__p_${sanitizeId(extProj.fieldPath)}`;
  const args = extProj.externRef.args ?? [];
  const raw = args.length === 0 ? smtName : `(${smtName} ${args.map(a => encodeVal(a, null, state, encCtx)).join(' ')})`;
  if (ep?.sort === 'Bool') return raw;
  return applyScaleUp(raw, ep?.scale ?? 0, targetScale);
}

function encodeIndexedAccessVal(idxAcc, targetScale, state, encCtx) {
  const keySmts = idxAcc.indexExprs.map(k => encodeVal(k, null, state, encCtx));
  const m = state.maps.get(idxAcc.mapPath);
  const dm = idxAcc.depth > 1 ? m?.byDepth.get(idxAcc.depth) : m;
  const depthTag = idxAcc.depth > 1 ? `d${idxAcc.depth}__` : '';
  if (idxAcc.fields.length > 0) {
    const raw = nestedSelect(resolveMapName(idxAcc.mapPath, `${depthTag}f_${sanitizeId(idxAcc.fieldPath)}`, state, encCtx), keySmts);
    return applyScaleUp(raw, dm?.subfields.get(idxAcc.fieldPath)?.scale ?? 0, targetScale);
  }
  const raw = nestedSelect(resolveMapName(idxAcc.mapPath, `${depthTag}val`, state, encCtx), keySmts);
  return applyScaleUp(raw, dm?.valScale ?? 0, targetScale);
}

function encodeArithVal(node, targetScale, state, encCtx) {
  if (node.op === '*') {
    const prod = `(* ${encodeVal(node.left, null, state, encCtx)} ${encodeVal(node.right, null, state, encCtx)})`;
    const prodScale = exprScale(node.left, state) + exprScale(node.right, state);
    return applyScaleUp(prod, prodScale, targetScale);
  }
  const s = targetScale ?? Math.max(exprScale(node.left, state), exprScale(node.right, state));
  return `(${node.op} ${encodeVal(node.left, s, state, encCtx)} ${encodeVal(node.right, s, state, encCtx)})`;
}

function encodeLiteralVal(node, targetScale, state) {
  if (node.kind === 'boolean') return node.value ? 'true' : 'false';
  if (node.kind === 'none') return '0';
  if (node.kind === 'string') return String(state.internString(node.value));
  if (node.kind === 'number') return scaleInt(node.value, targetScale ?? node.scale ?? 0);
  return null;
}

function encodeExternRefVal(node, state, encCtx) {
  const ext = state.externs.get(node.index);
  if (!ext || node.args.length === 0) return `ext__${node.index}`;
  return `(ext__${node.index} ${node.args.map(a => encodeVal(a, null, state, encCtx)).join(' ')})`;
}

function encodeVal(node, targetScale, state, encCtx) {
  const lit = encodeLiteralVal(node, targetScale, state);
  if (lit !== null) return lit;
  if (node.kind === 'neg') return `(- ${encodeVal(node.argument, targetScale, state, encCtx)})`;
  if (node.kind === 'host') {
    const argSig = (node.args ?? []).map(a => alphaExprKey(a, null)).join(',');
    return encodeScaledVarKey(argSig ? `@host(${node.name}:${argSig})` : `@host(${node.name})`, targetScale, state, encCtx);
  }
  if (node.kind === 'call' && AGG_FUNCS.has(node.name)) {
    return encodeScaledVarKey(aggCallKey(node), targetScale, state, encCtx);
  }
  const extProj = extractExternProjection(node);
  if (extProj) return encodeExternProjVal(extProj, targetScale, state, encCtx);
  if (node.kind === 'extern-ref') return encodeExternRefVal(node, state, encCtx);
  const idxAcc = extractIndexedAccess(node);
  if (idxAcc) return encodeIndexedAccessVal(idxAcc, targetScale, state, encCtx);
  if (isSimplePath(node)) return encodeScaledVarKey(pathToString(node), targetScale, state, encCtx);
  if (node.kind === 'arith') return encodeArithVal(node, targetScale, state, encCtx);
  if (BOOL_AST_KINDS.has(node.kind)) return encodeBool(node, state, encCtx);
  return '0';
}

function encodeRecordCompare(node, state, encCtx) {
  if ((node.op !== '==' && node.op !== '!=') || !isSimplePath(node.left) || !isSimplePath(node.right)) return null;
  const lp = pathToString(node.left);
  const rp = pathToString(node.right);
  const lBt = lookupBoundType(lp, state);
  const rBt = lookupBoundType(rp, state);
  let recType = null;
  if (lBt?.kind === 'record') recType = lBt;
  else if (rBt?.kind === 'record') recType = rBt;
  const allFields = [...new Set([
    ...Object.keys(recType?.fields ?? {}),
    ...(state.recordMembers.get(lp) ?? []),
    ...(state.recordMembers.get(rp) ?? []),
  ])].sort();
  if (allFields.length === 0) return null;
  const parts = allFields.map(f => `(= ${resolveVarName(`${lp}.${f}`, state, encCtx)} ${resolveVarName(`${rp}.${f}`, state, encCtx)})`);
  const eq = parts.length === 1 ? parts[0] : `(and ${parts.join(' ')})`;
  return node.op === '==' ? eq : `(not ${eq})`;
}

function encodeCompareBool(node, state, encCtx) {
  const recCmp = encodeRecordCompare(node, state, encCtx);
  if (recCmp) return recCmp;
  const s = Math.max(exprScale(node.left, state), exprScale(node.right, state));
  const lSmt = encodeVal(node.left, s, state, encCtx);
  const rSmt = encodeVal(node.right, s, state, encCtx);
  if (node.op === '==') return `(= ${lSmt} ${rSmt})`;
  if (node.op === '!=') return `(not (= ${lSmt} ${rSmt}))`;
  return `(${node.op} ${lSmt} ${rSmt})`;
}

function encodeInBool(node, state, encCtx) {
  if (node.target.kind === 'set') {
    const elSmt = encodeVal(node.element, null, state, encCtx);
    const opts = node.target.elements.map(e => `(= ${elSmt} ${encodeVal(e, null, state, encCtx)})`);
    if (opts.length === 0) return 'false';
    return opts.length === 1 ? opts[0] : `(or ${opts.join(' ')})`;
  }
  if (node.target.kind === 'interval') {
    const s = Math.max(exprScale(node.element, state), exprScale(node.target.min, state), exprScale(node.target.max, state));
    const elSmt = encodeVal(node.element, s, state, encCtx);
    const minSmt = encodeVal(node.target.min, s, state, encCtx);
    const maxSmt = encodeVal(node.target.max, s, state, encCtx);
    const loOp = node.target.leftInclusive ? '>=' : '>';
    const hiOp = node.target.rightInclusive ? '<=' : '<';
    return `(and (${loOp} ${elSmt} ${minSmt}) (${hiOp} ${elSmt} ${maxSmt}))`;
  }
  if (isSimplePath(node.target)) {
    const mp = pathToString(node.target);
    return `(select ${resolveMapName(mp, 'present', state, encCtx)} ${encodeVal(node.element, null, state, encCtx)})`;
  }
  return 'true';
}

function encodeEmptinessBool(node, state, encCtx) {
  const p = pathToString(node.target);
  const presKey = `v__${sanitizeId(`${p}.__present`)}`;
  if (state.vars.has(presKey)) {
    const sym = resolveVarName(`${p}.__present`, state, encCtx);
    return node.check === 'empty' ? `(not ${sym})` : sym;
  }
  const lenKey = `v__${sanitizeId(`@agg(len:${p})`)}`;
  const bt = lookupBoundType(p, state);
  if ((bt?.kind === 'sequence' || bt?.kind === 'map') && state.vars.has(lenKey)) {
    const sym = resolveVarName(`@agg(len:${p})`, state, encCtx);
    return node.check === 'empty' ? `(= ${sym} 0)` : `(> ${sym} 0)`;
  }
  const sym = resolveVarName(p, state, encCtx);
  return node.check === 'empty' ? `(= ${sym} 0)` : `(not (= ${sym} 0))`;
}

function encodeBool(node, state, encCtx) {
  if (!node) return 'true';
  if (node.kind === 'boolean') return node.value ? 'true' : 'false';
  if (node.kind === 'not') return `(not ${encodeBool(node.argument, state, encCtx)})`;
  if (node.kind === 'binary') return `(${node.op} ${encodeBool(node.left, state, encCtx)} ${encodeBool(node.right, state, encCtx)})`;
  if (node.kind === 'compare') return encodeCompareBool(node, state, encCtx);
  if (node.kind === 'in') return encodeInBool(node, state, encCtx);
  if (node.kind === 'quantifier') {
    const q = state.quantBySig.get(quantSignature(node));
    return resolveVarName(q ? q.key : `@quant(${node.quantifier}:${node.variable}:${pathToString(node.collection) || 'col'})`, state, encCtx);
  }
  if (node.kind === 'emptiness' && isSimplePath(node.target)) return encodeEmptinessBool(node, state, encCtx);
  if (BOOL_AST_KINDS.has(node.kind)) return 'true';
  return encodeVal(node, null, state, encCtx);
}

function encodeExprWithState(expr, state, { suffix = '', paramSuffix = '' } = {}) {
  return encodeBool(expr, state, { suffix, paramSuffix });
}

function emitSingleMapDeclarations(lines, m, suffix) {
  lines.push(`(declare-const ${m.smtBase}${suffix}__present (Array ${m.keySort} Bool))`);
  lines.push(`(declare-const ${m.smtBase}${suffix}__val (Array ${m.keySort} ${m.valSort}))`);
  for (const sf of m.subfields.values()) {
    const name = suffix ? `${m.smtBase}${suffix}__f_${sf.smtName.split('__f_')[1]}` : sf.smtName;
    lines.push(`(declare-const ${name} (Array ${m.keySort} ${sf.sort}))`);
  }
  for (const [d, dm] of m.byDepth) {
    lines.push(`(declare-const ${m.smtBase}${suffix}__d${d}__present ${nestedArraySort(d, 'Bool')})`);
    lines.push(`(declare-const ${m.smtBase}${suffix}__d${d}__val ${nestedArraySort(d, dm.valSort)})`);
    for (const sf of dm.subfields.values()) {
      const name = suffix ? `${m.smtBase}${suffix}__d${d}__f_${sf.smtName.split('__f_')[1]}` : sf.smtName;
      lines.push(`(declare-const ${name} ${nestedArraySort(d, sf.sort)})`);
    }
  }
}

function emitVarAndMapDeclarations(lines, suffixList, wantState, state) {
  for (const suffix of suffixList) {
    for (const info of state.vars.values()) {
      if (Boolean(info.isState) !== wantState) continue;
      lines.push(`(declare-const ${info.smtName}${suffix} ${info.sort})`);
      if (info.nonNegative && info.sort === 'Int') {
        lines.push(`(assert (>= ${info.smtName}${suffix} 0))`);
      }
    }
    for (const m of state.maps.values()) {
      if (Boolean(m.isState) !== wantState) continue;
      emitSingleMapDeclarations(lines, m, suffix);
    }
  }
}

function emitExternProjectionEnumAxioms(lines, ep, suffixes, paramSuffixes, state) {
  if (!ep.enumValues || ep.enumValues.length === 0 || ep.sort !== 'Int') return;
  const enumIds = ep.enumValues.map(v => state.internString(v));
  const baseSuffix = suffixes[0] ?? '';
  for (const pSuffix of paramSuffixes) {
    for (const args of ep.callSites.values()) {
      const callSmt = args.length === 0
        ? ep.smtName
        : `(${ep.smtName} ${args.map(a => encodeExprWithState(a, state, { suffix: baseSuffix, paramSuffix: pSuffix })).join(' ')})`;
      const disj = enumIds.map(id => `(= ${callSmt} ${id})`);
      lines.push(`(assert ${disj.length === 1 ? disj[0] : `(or ${disj.join(' ')})`})`);
    }
  }
}

function emitExternDeclarations(lines, suffixes, paramSuffixes, state) {
  for (const ext of state.externs.values()) {
    lines.push(ext.arity === 0
      ? `(declare-const ${ext.smtName} Bool)`
      : `(declare-fun ${ext.smtName} (${ext.argSorts.join(' ')}) Bool)`);
  }
  for (const ep of state.externProjections.values()) {
    lines.push(ep.arity === 0
      ? `(declare-const ${ep.smtName} ${ep.sort})`
      : `(declare-fun ${ep.smtName} (${ep.argSorts.join(' ')}) ${ep.sort})`);
    emitExternProjectionEnumAxioms(lines, ep, suffixes, paramSuffixes, state);
  }
}

function emitSingleQuantifierAxioms(lines, q, qs, ctx) {
  if (!q.body) return;
  const qSym = `${q.smtName}${ctx.pSuffix}`;
  const encOpts = { suffix: ctx.baseStateSuffix, paramSuffix: ctx.pSuffix };
  const ownBody = encodeExprWithState(substituteBoundVar(q.body, q.variable, q.elVar), ctx.state, encOpts);
  const defBody = encodeExprWithState(substituteBoundVar(q.body, q.variable, ctx.defVar), ctx.state, encOpts);

  if (q.quantifier === 'forall') {
    if (ctx.sizeSym) {
      lines.push(`(assert (=> (= ${ctx.sizeSym} 0) ${qSym}))`);
      lines.push(`(assert (=> (not ${qSym}) (>= ${ctx.sizeSym} 1)))`);
      lines.push(`(assert (=> (and (> ${ctx.sizeSym} 0) ${qSym}) ${defBody}))`);
    } else {
      lines.push(`(assert (=> ${qSym} ${defBody}))`);
    }
    lines.push(`(assert (=> (not ${qSym}) (not ${ownBody})))`);
  } else {
    if (ctx.sizeSym) {
      lines.push(`(assert (=> (= ${ctx.sizeSym} 0) (not ${qSym})))`);
      lines.push(`(assert (=> ${qSym} (>= ${ctx.sizeSym} 1)))`);
      lines.push(`(assert (=> (and (> ${ctx.sizeSym} 0) (not ${qSym})) (not ${defBody})))`);
    } else {
      lines.push(`(assert (=> (not ${qSym}) (not ${defBody})))`);
    }
    lines.push(`(assert (=> ${qSym} ${ownBody}))`);
  }

  for (const other of qs) {
    if (other === q) continue;
    const bodyOnOther = encodeExprWithState(substituteBoundVar(q.body, q.variable, other.elVar), ctx.state, encOpts);
    if (q.quantifier === 'forall') {
      lines.push(`(assert (=> (and ${qSym} ${ctx.activeSmt(other)}) ${bodyOnOther}))`);
    } else {
      lines.push(`(assert (=> (and (not ${qSym}) ${ctx.activeSmt(other)}) (not ${bodyOnOther})))`);
    }
  }
}

function emitDistinctWitnessCardinality(lines, qs, ctx) {
  if (!ctx.sizeSym || qs.length <= 1) return;
  for (let i = 0; i < qs.length; i += 1) {
    const elInfoI = ctx.state.vars.get(`v__${sanitizeId(qs[i].elVar)}`);
    if (!elInfoI) continue;
    for (let j = i + 1; j < qs.length; j += 1) {
      const elInfoJ = ctx.state.vars.get(`v__${sanitizeId(qs[j].elVar)}`);
      if (!elInfoJ) continue;
      lines.push(`(assert (=> (and ${ctx.activeSmt(qs[i])} ${ctx.activeSmt(qs[j])} (not (= ${ctx.symOf(elInfoI)} ${ctx.symOf(elInfoJ)}))) (>= ${ctx.sizeSym} 2)))`);
    }
  }
}

function emitCrossQuantifierSumBounds(lines, q, qs, bounds, ctx) {
  for (const other of qs) {
    if (other === q) continue;
    const otherInfo = ctx.state.vars.get(`v__${sanitizeId(other.elVar)}`);
    if (!otherInfo || otherInfo.sort !== 'Int' || otherInfo.isEnum || (otherInfo.scale ?? 0) > ctx.sumScale) continue;
    const otherAligned = ctx.alignToSumScale(ctx.symOf(otherInfo), otherInfo);
    if (bounds.lo !== null) {
      const restLo = mulConstSmtTerm(bounds.lo, `(- ${ctx.sizeSym} 1)`);
      lines.push(`(assert (=> (and ${ctx.univGuard} ${ctx.activeSmt(other)} (>= ${ctx.sizeSym} 1)) (>= ${ctx.sumSym} (+ ${otherAligned} ${restLo}))))`);
    }
    if (bounds.hi !== null) {
      const restHi = mulConstSmtTerm(bounds.hi, `(- ${ctx.sizeSym} 1)`);
      lines.push(`(assert (=> (and ${ctx.univGuard} ${ctx.activeSmt(other)} (>= ${ctx.sizeSym} 1)) (<= ${ctx.sumSym} (+ ${otherAligned} ${restHi}))))`);
    }
  }
}

function emitUniversalSumBoundAxioms(lines, qs, ctx) {
  if (!ctx.sizeSym || !ctx.sumSym || ctx.sumInfo?.sort !== 'Int') return;
  const sumScale = ctx.sumInfo.scale ?? 0;
  const alignToSumScale = (sym, info) => {
    const diff = sumScale - (info?.scale ?? 0);
    return diff > 0 ? `(* ${sym} ${pow10(diff)})` : sym;
  };
  const defInfo = ctx.state.vars.get(`v__${sanitizeId(ctx.defVar)}`);
  if (defInfo && defInfo.sort === 'Int' && !defInfo.isEnum && (defInfo.scale ?? 0) <= sumScale) {
    const defAligned = alignToSumScale(ctx.symOf(defInfo), defInfo);
    lines.push(`(assert (=> (= ${ctx.sizeSym} 1) (= ${ctx.sumSym} ${defAligned})))`);
  }
  for (const q of qs) {
    if (!q.body) continue;
    const isForall = q.quantifier === 'forall';
    const univGuard = isForall ? `${q.smtName}${ctx.pSuffix}` : `(not ${q.smtName}${ctx.pSuffix})`;
    const bounds = extractScalarLiteralBounds(q.body, q.variable, sumScale, !isForall);
    if (bounds.lo === null && bounds.hi === null) continue;
    if (bounds.lo !== null) {
      lines.push(`(assert (=> (and ${univGuard} (> ${ctx.sizeSym} 0)) (>= ${ctx.sumSym} ${mulConstSmtTerm(bounds.lo, ctx.sizeSym)})))`);
    }
    if (bounds.hi !== null) {
      lines.push(`(assert (=> (and ${univGuard} (> ${ctx.sizeSym} 0)) (<= ${ctx.sumSym} ${mulConstSmtTerm(bounds.hi, ctx.sizeSym)})))`);
    }
    emitCrossQuantifierSumBounds(lines, q, qs, bounds, { ...ctx, sumScale, alignToSumScale, univGuard });
  }
}

function emitCollectionCouplingForSuffix(lines, baseStateSuffix, pSuffix, state) {
  const symOf = info => (info.isState ? `${info.smtName}${baseStateSuffix}` : `${info.smtName}${pSuffix}`);
  const activeSmt = q => (q.quantifier === 'exists' ? `${q.smtName}${pSuffix}` : `(not ${q.smtName}${pSuffix})`);
  for (const colPath of state.aggCollections) {
    const lenInfo = state.vars.get(`v__${sanitizeId(`@agg(len:${colPath})`)}`);
    const countInfo = state.vars.get(`v__${sanitizeId(`@agg(count:${colPath})`)}`);
    const sumInfo = state.vars.get(`v__${sanitizeId(`@agg(sum:${colPath})`)}`);
    const lenSym = lenInfo ? symOf(lenInfo) : null;
    const countSym = countInfo ? symOf(countInfo) : null;
    const sumSym = sumInfo ? symOf(sumInfo) : null;
    if (lenSym && countSym) lines.push(`(assert (= ${lenSym} ${countSym}))`);
    const sizeSym = lenSym ?? countSym;
    if (sizeSym && sumSym) lines.push(`(assert (=> (= ${sizeSym} 0) (= ${sumSym} 0)))`);

    const qs = state.quantsByCol.get(colPath) ?? [];
    if (qs.length === 0) continue;
    const ctx = { state, baseStateSuffix, pSuffix, defVar: `@qdef(${colPath})`, sizeSym, sumSym, sumInfo, symOf, activeSmt };
    for (const q of qs) emitSingleQuantifierAxioms(lines, q, qs, ctx);
    emitDistinctWitnessCardinality(lines, qs, ctx);
    emitUniversalSumBoundAxioms(lines, qs, ctx);
  }
}

function emitMembershipCardinalityAxioms(lines, suffixes, paramSuffixes, state) {
  const pSuf = paramSuffixes[0] ?? '';
  for (const suffix of suffixes) {
    for (const mc of state.membershipChecks) {
      const lenInfo = state.vars.get(`v__${sanitizeId(`@agg(len:${mc.colPath})`)}`)
        ?? state.vars.get(`v__${sanitizeId(`@agg(count:${mc.colPath})`)}`);
      if (!lenInfo || !state.maps.get(mc.colPath)) continue;
      const lenSym = lenInfo.isState ? `${lenInfo.smtName}${suffix}` : `${lenInfo.smtName}${pSuf}`;
      const elSmt = encodeExprWithState({ kind: 'in', element: mc.elementNode, target: { kind: 'var', name: mc.colPath } }, state, { stateSuffix: suffix, paramSuffix: pSuf });
      if (elSmt && elSmt.startsWith('(select ')) {
        lines.push(`(assert (=> ${elSmt} (>= ${lenSym} 1)))`);
      }
    }
  }
}

function emitDeclarationsWithState(state, { suffixes = [''], paramSuffixes = [''] } = {}) {
  const lines = [];
  emitVarAndMapDeclarations(lines, suffixes, true, state);
  emitVarAndMapDeclarations(lines, paramSuffixes, false, state);
  emitExternDeclarations(lines, suffixes, paramSuffixes, state);
  const baseStateSuffix = suffixes[0] ?? '';
  for (const pSuffix of paramSuffixes) {
    emitCollectionCouplingForSuffix(lines, baseStateSuffix, pSuffix, state);
  }
  emitMembershipCardinalityAxioms(lines, suffixes, paramSuffixes, state);
  return lines;
}

function resolveRhsSymbol(info, fromSuffix, paramSuffix) {
  if (info.isState && fromSuffix) return `${info.smtName}${fromSuffix}`;
  if (!info.isState && paramSuffix) return `${info.smtName}${paramSuffix}`;
  return info.smtName;
}

function encodeIndexedPostAssignment(assign, lhsPath, state, transCtx) {
  const { fromSuffix, toSuffix, paramSuffix, modifiedMaps, assertions } = transCtx;
  modifiedMaps.add(lhsPath);
  const m = state.maps.get(lhsPath);
  const keySmt = encodeExprWithState(assign.expandedIndex, state, { suffix: fromSuffix, paramSuffix });
  const valSmt = encodeExprWithState(assign.expandedValue, state, { suffix: fromSuffix, paramSuffix });
  assertions.push(`(= ${m.smtBase}${toSuffix}__present (store ${m.smtBase}${fromSuffix}__present ${keySmt} true))`);
  assertions.push(`(= ${m.smtBase}${toSuffix}__val (store ${m.smtBase}${fromSuffix}__val ${keySmt} ${valSmt}))`);
}

function encodeRecordPostAssignment(assign, lhsPath, lFields, state, transCtx) {
  const { fromSuffix, toSuffix, paramSuffix, modifiedScalars, assertions } = transCtx;
  const rhsBase = pathToString(assign.expandedValue);
  for (const f of [...lFields].sort()) {
    const subLhs = `${lhsPath}.${f}`;
    modifiedScalars.add(subLhs);
    const subInfo = state.vars.get(`v__${sanitizeId(subLhs)}`);
    const rhsInfo = state.vars.get(`v__${sanitizeId(`${rhsBase}.${f}`)}`);
    if (!subInfo || !rhsInfo) continue;
    assertions.push(`(= ${subInfo.smtName}${toSuffix} ${resolveRhsSymbol(rhsInfo, fromSuffix, paramSuffix)})`);
  }
}

function markParentOptionalPresent(lhsPath, state, transCtx) {
  // E2-10 fix: writing a nested field inside an Optional[Record] (e.g. state.opt.inner' = 7)
  // must also mark any parent Optional container's __present flag true in the post-state.
  const { toSuffix, modifiedScalars, assertions } = transCtx;
  const lhsSegs = lhsPath.split('.');
  for (let i = lhsSegs.length - 1; i >= 1; i -= 1) {
    const parentPath = lhsSegs.slice(0, i).join('.');
    const parentPres = state.vars.get(`v__${sanitizeId(`${parentPath}.__present`)}`);
    if (!parentPres) continue;
    modifiedScalars.add(parentPres.displayPath);
    assertions.push(`(= ${parentPres.smtName}${toSuffix} true)`);
  }
}

function encodeOptionalPresentPost(assign, presInfo, state, transCtx) {
  if (!presInfo) return;
  const { fromSuffix, toSuffix, paramSuffix, modifiedScalars, assertions } = transCtx;
  modifiedScalars.add(presInfo.displayPath);
  if (assign.expandedValue.kind === 'none') {
    assertions.push(`(= ${presInfo.smtName}${toSuffix} false)`);
    return;
  }
  const rhsPres = isSimplePath(assign.expandedValue)
    ? state.vars.get(`v__${sanitizeId(`${pathToString(assign.expandedValue)}.__present`)}`)
    : null;
  const rhsSym = rhsPres ? resolveRhsSymbol(rhsPres, fromSuffix, paramSuffix) : 'true';
  assertions.push(`(= ${presInfo.smtName}${toSuffix} ${rhsSym})`);
}

function encodeScalarPostAssignment(assign, lhsPath, state, transCtx) {
  const { fromSuffix, toSuffix, paramSuffix, modifiedScalars, assertions } = transCtx;
  modifiedScalars.add(lhsPath);
  const info = state.vars.get(`v__${sanitizeId(lhsPath)}`);
  const lFields = state.recordMembers.get(lhsPath);
  if (lFields && lFields.size > 0 && isSimplePath(assign.expandedValue)) {
    encodeRecordPostAssignment(assign, lhsPath, lFields, state, transCtx);
    return;
  }
  if (!info) return;
  if (assign.expandedValue.kind !== 'none') markParentOptionalPresent(lhsPath, state, transCtx);
  const presInfo = state.vars.get(`v__${sanitizeId(`${lhsPath}.__present`)}`);
  encodeOptionalPresentPost(assign, presInfo, state, transCtx);
  if (assign.expandedValue.kind === 'none') {
    assertions.push(`(= ${info.smtName}${toSuffix} ${info.sort === 'Bool' ? 'false' : '0'})`);
    return;
  }
  const valSmt = encodeExprWithState(assign.expandedValue, state, { suffix: fromSuffix, paramSuffix });
  assertions.push(`(= ${info.smtName}${toSuffix} ${valSmt})`);
}

function emitUnmodifiedMapFrame(m, fromSuffix, toSuffix, assertions) {
  assertions.push(`(= ${m.smtBase}${toSuffix}__present ${m.smtBase}${fromSuffix}__present)`);
  assertions.push(`(= ${m.smtBase}${toSuffix}__val ${m.smtBase}${fromSuffix}__val)`);
  for (const fieldName of m.subfields.keys()) {
    const fId = sanitizeId(fieldName);
    assertions.push(`(= ${m.smtBase}${toSuffix}__f_${fId} ${m.smtBase}${fromSuffix}__f_${fId})`);
  }
  for (const [d, dm] of m.byDepth) {
    assertions.push(`(= ${m.smtBase}${toSuffix}__d${d}__present ${m.smtBase}${fromSuffix}__d${d}__present)`);
    assertions.push(`(= ${m.smtBase}${toSuffix}__d${d}__val ${m.smtBase}${fromSuffix}__d${d}__val)`);
    for (const fieldName of dm.subfields.keys()) {
      const fId = sanitizeId(fieldName);
      assertions.push(`(= ${m.smtBase}${toSuffix}__d${d}__f_${fId} ${m.smtBase}${fromSuffix}__d${d}__f_${fId})`);
    }
  }
}

function encodePostTransitionWithState(postAssignments, state, { fromSuffix, toSuffix, paramSuffix = '' }) {
  const modifiedScalars = new Set();
  const modifiedMaps = new Set();
  const assertions = [];
  const transCtx = { fromSuffix, toSuffix, paramSuffix, modifiedScalars, modifiedMaps, assertions };

  for (const assign of postAssignments) {
    const lhsPath = assign.target.segments.join('.');
    if (assign.expandedIndex) encodeIndexedPostAssignment(assign, lhsPath, state, transCtx);
    else encodeScalarPostAssignment(assign, lhsPath, state, transCtx);
  }

  // Frame conditions for unmodified state variables & maps
  for (const info of state.vars.values()) {
    if (!info.isState || modifiedScalars.has(info.displayPath)) continue;
    assertions.push(`(= ${info.smtName}${toSuffix} ${info.smtName}${fromSuffix})`);
  }
  for (const m of state.maps.values()) {
    if (!m.isState || modifiedMaps.has(m.displayPath)) continue;
    emitUnmodifiedMapFrame(m, fromSuffix, toSuffix, assertions);
  }
  return assertions;
}

function decodeModelWithState(rawModel, state) {
  const decoded = {};
  for (const [smtName, rawVal] of Object.entries(rawModel)) {
    const info = state.vars.get(smtName);
    if (!info) continue;
    if (info.sort === 'Bool') {
      decoded[info.displayPath] = rawVal === 'true' || rawVal === true;
    } else if (info.isEnum) {
      const idx = Number(rawVal);
      decoded[info.displayPath] = state.stringReverse[idx] ?? `enum#${idx}`;
    } else if (typeof rawVal === 'bigint' || /^-?\d+$/u.test(String(rawVal))) {
      const bi = BigInt(rawVal);
      decoded[info.displayPath] = info.scale > 0 ? formatScaledInt(bi, info.scale) : Number(bi);
    } else {
      decoded[info.displayPath] = rawVal;
    }
  }
  return decoded;
}

export function createSmtContext(spec) {
  const state = createSmtState(spec);
  scanSpecExpressions(spec, state);
  const quantDerivedExprs = buildInitialQuantDerivedExprs(state);
  ensureAllPaths(spec, quantDerivedExprs, state);
  expandNestedQuantifiers(state);
  synthesizeImplicitLenForSumQuantifiers(state);
  propagateScalesAndEnums(spec, quantDerivedExprs, state);

  // Reserve sentinel for unknown string outside known literals
  state.internString('__OTHER__');

  return {
    vars: state.vars,
    maps: state.maps,
    externs: state.externs,
    externProjections: state.externProjections,
    quantifiers: state.quantifiers,
    getQuantifier: node => state.quantBySig.get(quantSignature(node)) ?? null,
    stringPool: state.stringPool,
    stringReverse: state.stringReverse,
    encodeExpr: (expr, opts) => encodeExprWithState(expr, state, opts),
    emitDeclarations: opts => emitDeclarationsWithState(state, opts),
    encodePostTransition: (postAssignments, fromSuffix, toSuffix, { paramSuffix = '' } = {}) =>
      encodePostTransitionWithState(postAssignments, state, { fromSuffix, toSuffix, paramSuffix }),
    decodeModel: rawModel => decodeModelWithState(rawModel, state),
  };
}

function classifyRuleOutcome(rule) {
  const kinds = new Set(rule.actions.map(a => a.kind));
  const hasReject = rule.actions.some(a => a.kind === 'reject' && a.modality === 'SHALL');
  const hasPositive = rule.actions.some(a => ['emit', 'transition', 'dispatch', 'pin', 'respond', 'expose'].includes(a.kind) && a.modality === 'SHALL');
  const hasSucceedEmpty = rule.actions.some(a => a.kind === 'succeed-empty' && a.modality === 'SHALL');
  return { kinds, hasReject, hasPositive, hasSucceedEmpty };
}

function actionsConflict(r1, r2) {
  const o1 = classifyRuleOutcome(r1);
  const o2 = classifyRuleOutcome(r2);
  if ((o1.hasPositive && o2.hasReject) || (o2.hasPositive && o1.hasReject)) return true;
  if ((o1.hasPositive && o2.hasSucceedEmpty) || (o2.hasPositive && o1.hasSucceedEmpty)) return true;
  // Direct SHALL X vs SHALL NOT X conflict
  for (const a1 of r1.actions) {
    for (const a2 of r2.actions) {
      if (a1.kind === a2.kind && a1.modality !== a2.modality) {
        const t1 = a1.event ?? a1.target ?? a1.code ?? '';
        const t2 = a2.event ?? a2.target ?? a2.code ?? '';
        if (t1 === t2) return true;
      }
    }
  }
  return false;
}

function buildConflictJobs(command, rules, shared) {
  const { ctx, headerLines, baseDecls, axiomAsserts } = shared;
  const jobs = [];
  for (let i = 0; i < rules.length; i += 1) {
    for (let j = i + 1; j < rules.length; j += 1) {
      if (!actionsConflict(rules[i], rules[j])) continue;
      const g1 = ctx.encodeExpr(rules[i].expandedGuard);
      const g2 = ctx.encodeExpr(rules[j].expandedGuard);
      const smt2 = [
        ...headerLines,
        ...baseDecls,
        ...axiomAsserts,
        '(push 1)',
        `  (assert (! ${g1} :named ${sanitizeId(rules[i].id)}))`,
        `  (assert (! ${g2} :named ${sanitizeId(rules[j].id)}))`,
        '  (check-sat)',
        '  (get-model)',
        '(pop 1)',
      ].join('\n');
      jobs.push({ kind: 'conflict', command, ruleIds: [rules[i].id, rules[j].id], expect: 'unsat', smt2 });
    }
  }
  return jobs;
}

function buildGapJob(command, rules, shared) {
  if (rules.length === 0) return null;
  const { ctx, headerLines, baseDecls, axiomAsserts } = shared;
  const guards = rules.map(r => ctx.encodeExpr(r.expandedGuard));
  const disj = guards.length === 1 ? guards[0] : `(or ${guards.join(' ')})`;
  const smt2 = [
    ...headerLines,
    ...baseDecls,
    ...axiomAsserts,
    '(push 1)',
    `  (assert (not ${disj}))`,
    '  (check-sat)',
    '  (get-model)',
    '(pop 1)',
  ].join('\n');
  return { kind: 'gap', command, ruleIds: rules.map(r => r.id), expect: 'unsat', smt2 };
}

function buildInvariantJobs(command, rules, shared) {
  const { ctx, invariantAxioms, headerLines, nextDecls, axiomAsserts } = shared;
  if (invariantAxioms.length === 0) return [];
  const jobs = [];
  for (const rule of rules) {
    if (rule.post.length === 0) continue;
    const postAsserts = ctx.encodePostTransition(rule.post, '', '__next');
    const nextInvs = invariantAxioms.map(ax => ctx.encodeExpr(ax.expandedExpr, { suffix: '__next' }));
    const nextConj = nextInvs.length === 1 ? nextInvs[0] : `(and ${nextInvs.join(' ')})`;
    const smt2 = [
      ...headerLines,
      ...nextDecls,
      ...axiomAsserts,
      '(push 1)',
      `  (assert (! ${ctx.encodeExpr(rule.expandedGuard)} :named ${sanitizeId(rule.id)}))`,
      ...postAsserts.map(a => `  (assert ${a})`),
      `  (assert (not ${nextConj}))`,
      '  (check-sat)',
      '  (get-model)',
      '(pop 1)',
    ].join('\n');
    jobs.push({
      kind: 'invariant',
      command,
      ruleIds: [rule.id],
      axiomIds: invariantAxioms.map(a => a.id),
      expect: 'unsat',
      smt2,
    });
  }
  return jobs;
}

function buildReachabilityJobs(command, rules, shared) {
  const { ctx, headerLines, baseDecls, axiomAsserts } = shared;
  return rules.map(rule => {
    const g = ctx.encodeExpr(rule.expandedGuard);
    const smt2 = [
      ...headerLines,
      ...baseDecls,
      ...axiomAsserts,
      '(push 1)',
      `  (assert (! ${g} :named ${sanitizeId(rule.id)}))`,
      '  (check-sat)',
      '  (get-model)',
      '  (get-unsat-core)',
      '(pop 1)',
    ].join('\n');
    return { kind: 'reachability-and-witness', command, ruleIds: [rule.id], expect: 'sat', smt2 };
  });
}

export function buildVerificationScripts(spec) {
  const ctx = createSmtContext(spec);
  const logic = spec.theory?.logic ?? 'QF_AUFLIA';
  const invariantAxioms = spec.axioms.filter(a => a.kind === 'invariant');

  // Group rules by command
  const commandGroups = new Map();
  for (const rule of spec.rules) {
    const cmd = rule.command ?? '*';
    if (!commandGroups.has(cmd)) commandGroups.set(cmd, []);
    commandGroups.get(cmd).push(rule);
  }

  const headerLines = [
    `; co-arising EARS 1.0 -> SMT-LIB 2 (${spec.target})`,
    '(set-option :produce-models true)',
    '(set-option :produce-unsat-cores true)',
    `(set-logic ${logic})`,
  ];
  const baseDecls = ctx.emitDeclarations({ suffixes: [''] });
  const nextDecls = ctx.emitDeclarations({ suffixes: ['', '__next'] });
  const axiomAsserts = invariantAxioms.map(ax => `(assert (! ${ctx.encodeExpr(ax.expandedExpr)} :named ${sanitizeId(ax.id)}))`);
  const shared = { ctx, invariantAxioms, headerLines, baseDecls, nextDecls, axiomAsserts };

  const jobs = [];
  for (const [command, rules] of commandGroups) {
    jobs.push(...buildConflictJobs(command, rules, shared));
    const gapJob = buildGapJob(command, rules, shared);
    if (gapJob) jobs.push(gapJob);
    jobs.push(...buildInvariantJobs(command, rules, shared));
    jobs.push(...buildReachabilityJobs(command, rules, shared));
  }

  // Combined reference .smt2 script for inspection & bilingual equivalence checking
  const combinedSmt2 = [
    ...headerLines,
    ...nextDecls,
    ...axiomAsserts,
    ...spec.rules.map(r => `; rule [${r.id}] (${r.command ?? '*'}): ${ctx.encodeExpr(r.expandedGuard)}`),
  ].join('\n');

  return { ctx, logic, jobs, combinedSmt2 };
}
