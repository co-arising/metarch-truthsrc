// Read-only symbol table loader & binder connecting co-arising EARS 1.0 AST to truthsrc.
import { readFileSync } from 'node:fs';
import { formatType, isTypeCompatible } from './type-compat.mjs';
import { AGGREGATE_CALLS, parseSumShape, wherePredicates } from './state-functions.mjs';
import { checkCallExprTypes, inferCallExprType } from './call-checks.mjs';

function normalizeAggregateAliases(aggregateName) {
  const parts = aggregateName.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').split(' ').map(s => s.toLowerCase());
  return [...new Set(['state', aggregateName.toLowerCase(), parts[parts.length - 1]])];
}

const PRIMITIVE_VALUE_TYPES = {
  integer: () => ({ kind: 'int' }), decimal: () => ({ kind: 'decimal', scale: 2 }),
  boolean: () => ({ kind: 'bool' }), string: () => ({ kind: 'string' }),
};

function simplifyNominalValueType(typeId, exactMap, typeDecls) {
  const exact = exactMap.get(typeId);
  if (exact) {
    if (exact.form === 'unit-decimal') {
      return {
        kind: 'record',
        typeName: typeId,
        exactForm: 'unit-decimal',
        fields: {
          [exact.amountMember.id]: { kind: 'decimal', scale: exact.scale },
          [exact.unitMember.id]: { kind: 'string', units: exact.units },
        },
      };
    }
    return { kind: 'decimal', typeName: typeId, scale: exact.scale };
  }
  const decl = typeDecls.get(typeId);
  if (decl?.valueType?.form === 'record') {
    const fields = {};
    for (const mRef of decl.valueType.members) {
      const memberDecl = typeDecls.get(`${typeId}.${mRef.id}`);
      fields[mRef.id] = simplifyValueType(memberDecl?.valueType, exactMap, typeDecls);
    }
    return { kind: 'record', typeName: typeId, fields };
  }
  if (decl?.valueType) {
    return { ...simplifyValueType(decl.valueType, exactMap, typeDecls), typeName: typeId };
  }
  return { kind: 'string', typeName: typeId, nominal: true };
}

export function simplifyValueType(vt, exactMap, typeDecls) {
  if (!vt || typeof vt !== 'object') return { kind: 'unknown' };
  if (vt.form === 'primitive') return PRIMITIVE_VALUE_TYPES[vt.name]?.() ?? { kind: 'unknown' };
  if (vt.form === 'nominal') return simplifyNominalValueType(vt.ref.id, exactMap, typeDecls);
  if (vt.form === 'optional') return { kind: 'optional', element: simplifyValueType(vt.element, exactMap, typeDecls) };
  if (vt.form === 'map') {
    return {
      kind: 'map',
      key: simplifyValueType(vt.key, exactMap, typeDecls),
      value: simplifyValueType(vt.value, exactMap, typeDecls),
    };
  }
  if (vt.form === 'sequence') return { kind: 'sequence', element: simplifyValueType(vt.element, exactMap, typeDecls) };
  return { kind: 'unknown' };
}
function indexTypeDecls(declarations) {
  const typeDecls = new Map();
  for (const decl of declarations) {
    if (decl.ref.kind === 'type') typeDecls.set(decl.ref.id, decl);
    if (decl.ref.kind === 'member') typeDecls.set(`${decl.ref.owner[0]}.${decl.ref.id}`, decl);
  }
  return typeDecls;
}

function buildAggregateSymbolEntry(agg) {
  const commands = new Map();
  const events = new Set();
  const ruleRefs = new Map();

  for (const ref of agg.aggregateRuleRefs ?? []) {
    if (ref?.ruleId) ruleRefs.set(ref.ruleId, ref.desc ?? ref.errCode ?? '');
    if (ref?.errCode && !ruleRefs.has(ref.errCode)) ruleRefs.set(ref.errCode, ref.desc ?? '');
  }
  for (const ev of agg.events ?? []) {
    if (ev?.name) events.add(ev.name);
  }
  for (const cmd of agg.commands ?? []) {
    if (cmd?.name) commands.set(cmd.name, { name: cmd.name, params: {}, produces: cmd.produces ?? [] });
  }
  return {
    name: agg.name,
    aliases: normalizeAggregateAliases(agg.name),
    stateFields: {},
    commands,
    events,
    ruleRefs,
  };
}

function applyLayoutDeclarationToAggregates(decl, aggregates, exactMap, typeDecls) {
  const agg = aggregates.get(decl.ref.owner?.[0]);
  if (!agg) return;
  if (decl.ref.kind === 'state-field') {
    agg.stateFields[decl.ref.id] = simplifyValueType(decl.valueType, exactMap, typeDecls);
  } else if (decl.ref.kind === 'parameter') {
    const cmd = agg.commands.get(decl.ref.owner[1]);
    if (cmd) cmd.params[decl.ref.id] = simplifyValueType(decl.valueType, exactMap, typeDecls);
  } else if (decl.ref.kind === 'event') {
    agg.events.add(decl.ref.id);
  }
}

export function buildSymbolTableFromCompiled({ canonical, layout, exactTypes = [] }) {
  const exactMap = new Map();
  for (const ex of exactTypes) {
    if (ex?.domain?.id) exactMap.set(ex.domain.id, ex);
  }

  const typeDecls = indexTypeDecls(layout.declarations);
  const aggregates = new Map();
  for (const agg of canonical.aggregates ?? []) {
    aggregates.set(agg.name, buildAggregateSymbolEntry(agg));
  }
  for (const decl of layout.declarations) {
    applyLayoutDeclarationToAggregates(decl, aggregates, exactMap, typeDecls);
  }

  const stories = new Map();
  for (const story of canonical.stories ?? []) {
    if (story?.name) stories.set(story.name, story);
  }
  const readModels = new Set((canonical.readModels ?? []).map(rm => rm.name || rm.id).filter(Boolean));

  return { aggregates, stories, readModels, exactMap };
}

export function loadSymbolTableFromProject(projectFile) {
  throw new Error(
    `EARS_V1_PROJECT_RETIRED: legacy v1 project manifest "${projectFile}" is archived on branch/tag "v1-legacy-lts". Use v2 compile-v2 or --types <symbols.json> instead.`,
  );
}

export function loadStandaloneSymbolTable(typesFile) {
  const raw = JSON.parse(readFileSync(typesFile, 'utf8'));
  const aggregates = new Map();
  for (const [name, def] of Object.entries(raw.aggregates ?? {})) {
    const commands = new Map();
    for (const [cmdName, cmdDef] of Object.entries(def.commands ?? {})) {
      commands.set(cmdName, {
        name: cmdName,
        params: cmdDef.params ?? {},
        produces: cmdDef.produces ?? [],
      });
    }
    aggregates.set(name, {
      name,
      aliases: Array.isArray(def.aliases) && def.aliases.length > 0
        ? [...new Set([...def.aliases.filter(Boolean), 'state'])]
        : normalizeAggregateAliases(name),
      stateFields: def.stateFields ?? {},
      commands,
      events: new Set(def.events ?? []),
      ruleRefs: new Map(Object.entries(def.ruleRefs ?? {})),
    });
  }
  const stories = new Map(Object.entries(raw.stories ?? {}));
  const readModels = new Set(raw.readModels ?? []);
  return { aggregates, stories, readModels, exactMap: new Map() };
}

function collectMemberPathRoot(expr, out, boundVars) {
  const chain = [];
  let cur = expr;
  while (cur.kind === 'member') {
    chain.unshift(cur.field);
    cur = cur.object;
  }
  if (cur.kind === 'var') {
    if (!boundVars.has(cur.name)) {
      chain.unshift(cur.name);
      out.push(chain);
    }
  } else {
    collectPathRoots(cur, out, boundVars);
  }
}

function collectChildPathRoots(expr, out, boundVars) {
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max']) {
    if (expr[key]) collectPathRoots(expr[key], out, boundVars);
  }
  if (expr.kind === 'call' && AGGREGATE_CALLS.has(expr.name)) {
    // The argument is a collection path with an optional .values
    // projection; only the collection itself is a symbol reference.
    const shape = parseSumShape(expr);
    if (shape.collection) collectPathRoots(shape.collection, out, boundVars);
    else for (const item of expr.args ?? []) collectPathRoots(item, out, boundVars);
    const { predicates } = wherePredicates(expr.where);
    for (const pred of predicates ?? []) collectPathRoots(pred.rhs, out, boundVars);
    return;
  }
  for (const key of ['elements', 'args']) {
    if (!Array.isArray(expr[key])) continue;
    for (const item of expr[key]) collectPathRoots(item, out, boundVars);
  }
}

function collectPathRoots(expr, out = [], boundVars = new Set()) {
  if (!expr || typeof expr !== 'object') return out;
  if (expr.kind === 'var') {
    if (!boundVars.has(expr.name)) out.push([expr.name]);
    return out;
  }
  if (expr.kind === 'member') {
    collectMemberPathRoot(expr, out, boundVars);
    return out;
  }
  if (expr.kind === 'index') {
    collectPathRoots(expr.collection, out, boundVars);
    collectPathRoots(expr.index, out, boundVars);
    return out;
  }
  if (expr.kind === 'quantifier') {
    collectPathRoots(expr.collection, out, boundVars);
    const innerBound = new Set(boundVars);
    innerBound.add(expr.variable);
    collectPathRoots(expr.body, out, innerBound);
    return out;
  }
  collectChildPathRoots(expr, out, boundVars);
  return out;
}

function traverseRecordPath(startType, segs, label) {
  let current = startType;
  for (const seg of segs) {
    if (current?.kind === 'record' && current.fields?.[seg]) {
      current = current.fields[seg];
    } else if (current?.kind === 'optional' && current.element?.kind === 'record' && current.element.fields?.[seg]) {
      current = current.element.fields[seg];
    } else {
      return { resolved: false, reason: `unknown member "${seg}" on ${label}`, type: { kind: 'unknown' } };
    }
  }
  return { resolved: true, type: current };
}

function resolveChainType(chain, agg, cmd, stateAliases) {
  if (chain.length === 0) return { resolved: false, type: { kind: 'unknown' } };
  const [head, ...rest] = chain;

  if (stateAliases.has(head) && rest.length > 0 && agg) {
    const start = agg.stateFields[rest[0]];
    if (!start) return { resolved: false, reason: `unknown state field "${rest[0]}" on ${agg.name}`, type: { kind: 'unknown' } };
    const trav = traverseRecordPath(start, rest.slice(1), `path "${chain.join('.')}"`);
    if (!trav.resolved) return trav;
    return { resolved: true, scope: 'state', canonicalPath: ['state', ...rest], type: trav.type };
  }

  if (cmd && Object.hasOwn(cmd.params, head)) {
    const trav = traverseRecordPath(cmd.params[head], rest, `param "${head}"`);
    if (!trav.resolved) return trav;
    return { resolved: true, scope: 'param', canonicalPath: ['param', ...chain], type: trav.type };
  }

  return { resolved: false, reason: `unresolved symbol "${chain.join('.')}"`, type: { kind: 'unknown' } };
}

function isNumericType(t) {
  return t?.kind === 'int' || t?.kind === 'decimal';
}

function closedVocabularyOf(t) {
  if (!t || typeof t !== 'object') return null;
  if (Array.isArray(t.enumValues) && t.enumValues.length > 0) return t.enumValues;
  if (Array.isArray(t.units) && t.units.length > 0) return t.units;
  if (t.kind === 'optional') return closedVocabularyOf(t.element);
  return null;
}

export function extractExternProjection(expr) {
  if (!expr || expr.kind !== 'member') return null;
  const fields = [];
  let cur = expr;
  while (cur && cur.kind === 'member') {
    fields.unshift(cur.field);
    cur = cur.object;
  }
  if (!cur || cur.kind !== 'extern-ref' || fields.length === 0) return null;
  if (fields.length === 1 && fields[0] === 'outcome') {
    return { externRef: cur, projKind: 'outcome', fieldPath: 'outcome', fields: [] };
  }
  if (fields.length === 1 && fields[0] === 'code') {
    return { externRef: cur, projKind: 'code', fieldPath: 'code', fields: [] };
  }
  if (fields.length === 1 && fields[0] === 'value') {
    return { externRef: cur, projKind: 'value', fieldPath: 'value', fields: [] };
  }
  const valueFields = fields[0] === 'value' ? fields.slice(1) : fields;
  return {
    externRef: cur,
    projKind: 'field',
    fieldPath: valueFields.join('.'),
    fields: valueFields,
  };
}

export function resolveExternProjectionType(proj, externDefs) {
  if (!proj) return { resolved: false, type: { kind: 'unknown' } };
  if (proj.projKind === 'outcome') {
    return { resolved: true, type: { kind: 'string', enumValues: ['ok', 'rejected', 'unknown'] } };
  }
  if (proj.projKind === 'code') {
    return { resolved: true, type: { kind: 'string' } };
  }
  const decl = externDefs?.get(proj.externRef?.name);
  const retType = decl?.returnsResolvedType;
  if (!retType || retType.kind === 'bool') {
    return { resolved: false, type: { kind: 'unknown' }, reason: `extern "${proj.externRef?.name}" returns Bool and does not expose member "${proj.fieldPath}"` };
  }
  if (proj.projKind === 'value') {
    return { resolved: true, type: retType };
  }
  const trav = traverseRecordPath(retType, proj.fields, `extern ${proj.externRef?.name}`);
  return trav.resolved
    ? { resolved: true, type: trav.type }
    : { resolved: false, type: { kind: 'unknown' }, reason: trav.reason };
}

const BOOL_EXPR_KINDS = new Set(['boolean', 'binary', 'not', 'compare', 'in', 'emptiness', 'quantifier']);

function inferArithExprType(expr, lookupChainType, externDefs, ctx = null) {
  const lt = inferExprType(expr.left, lookupChainType, externDefs, ctx);
  const rt = inferExprType(expr.right, lookupChainType, externDefs, ctx);
  if (lt.kind === 'int' && rt.kind === 'int') return { kind: 'int' };
  if (lt.kind === 'decimal' || rt.kind === 'decimal') {
    const maxScale = Math.max(lt.scale ?? 0, rt.scale ?? 0);
    return maxScale > 0 ? { kind: 'decimal', scale: maxScale } : { kind: 'decimal' };
  }
  return { kind: 'decimal' };
}

function inferMemberExprType(expr, lookupChainType, externDefs, ctx = null) {
  const extProj = extractExternProjection(expr);
  if (extProj) {
    return resolveExternProjectionType(extProj, externDefs).type;
  }
  const chain = [];
  let cur = expr;
  while (cur.kind === 'member') {
    chain.unshift(cur.field);
    cur = cur.object;
  }
  if (cur.kind === 'var') {
    chain.unshift(cur.name);
    return lookupChainType(chain) ?? { kind: 'unknown' };
  }
  const baseType = inferExprType(cur, lookupChainType, externDefs, ctx);
  const trav = traverseRecordPath(baseType, chain, 'member');
  return trav.resolved ? trav.type : { kind: 'unknown' };
}

function inferIndexExprType(expr, lookupChainType, externDefs, ctx = null) {
  const colType = inferExprType(expr.collection, lookupChainType, externDefs, ctx);
  if (colType?.kind === 'map') return colType.value;
  if (colType?.kind === 'sequence') return colType.element;
  return { kind: 'unknown' };
}

function inferExternRefType(expr, externDefs) {
  const decl = externDefs?.get(expr.name);
  if (decl?.returnsResolvedType && decl.returnsResolvedType.kind !== 'bool') {
    return { kind: 'extern-outcome', valueType: decl.returnsResolvedType, externName: expr.name };
  }
  return { kind: 'bool' };
}

function inferNegExprType(expr, lookupChainType, externDefs, ctx = null) {
  const argType = inferExprType(expr.argument, lookupChainType, externDefs, ctx);
  return (argType.kind === 'int' || argType.kind === 'decimal') ? argType : { kind: 'decimal' };
}

const EXPR_TYPE_INFERERS = {
  'extern-ref': (expr, _lookup, externDefs) => inferExternRefType(expr, externDefs),
  call: inferCallExprType,
  string: () => ({ kind: 'string' }),
  none: () => ({ kind: 'none' }),
  number: expr => (expr.scale > 0 ? { kind: 'decimal', scale: expr.scale } : { kind: 'int' }),
  arith: inferArithExprType,
  neg: inferNegExprType,
  var: (expr, lookupChainType) => lookupChainType([expr.name]) ?? { kind: 'unknown' },
  member: inferMemberExprType,
  index: inferIndexExprType,
};

export function inferExprType(expr, lookupChainType, externDefs = null, ctx = null) {
  if (!expr || typeof expr !== 'object') return { kind: 'unknown' };
  if (BOOL_EXPR_KINDS.has(expr.kind)) return { kind: 'bool' };
  const infer = EXPR_TYPE_INFERERS[expr.kind];
  return infer ? infer(expr, lookupChainType, externDefs, ctx) : { kind: 'unknown' };
}

function isAssignmentCompatible(valType, targetType) {
  if (!valType || !targetType || valType.kind === 'unknown' || targetType.kind === 'unknown') return true;
  if (isTypeCompatible(valType, targetType, { allowOptionalWrap: true, allowNumericPromotion: false, exactScale: false })) {
    return true;
  }
  // Permit lossless int -> decimal (or Optional[Decimal]) widening in post:/transition assignments (e.g. balance' = 0)
  const unwrappedTarget = targetType.kind === 'optional' ? targetType.element : targetType;
  if (valType.kind === 'int' && unwrappedTarget?.kind === 'decimal') {
    return true;
  }
  return false;
}

function checkClosedEnumOnValue(valueExpr, targetType, diagnostics, span, label = 'literal') {
  if (valueExpr?.kind !== 'string') return;
  const vocab = closedVocabularyOf(targetType);
  if (vocab && !vocab.includes(valueExpr.value)) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_UNKNOWN_ENUM_LITERAL',
      span,
      message: `${label} ${JSON.stringify(valueExpr.value)} is outside declared closed vocabulary [${vocab.join(', ')}]`,
    });
  }
}

function chainOfExpr(expr) {
  if (!expr || typeof expr !== 'object') return null;
  if (expr.kind === 'var') return [expr.name];
  if (expr.kind === 'member') {
    const segs = [];
    let cur = expr;
    while (cur.kind === 'member') {
      segs.unshift(cur.field);
      cur = cur.object;
    }
    if (cur.kind === 'var') {
      segs.unshift(cur.name);
      return segs;
    }
  }
  return null;
}

function recordEmptinessFact(chain, isEmpty, negated, facts) {
  if (!chain) return;
  const effectiveEmpty = negated ? !isEmpty : isEmpty;
  const bucket = effectiveEmpty ? facts.none : facts.some;
  bucket.add(chain.join('.'));
}

function mergeEmptinessFacts(target, source) {
  for (const p of source.some) target.some.add(p);
  for (const p of source.none) target.none.add(p);
}

function extractNoneCompareTarget(expr) {
  if (expr.left?.kind === 'none') return expr.right;
  if (expr.right?.kind === 'none') return expr.left;
  return null;
}

function extractEmptinessFacts(expr, negated = false) {
  const facts = { some: new Set(), none: new Set() };
  if (!expr || typeof expr !== 'object') return facts;
  if (expr.kind === 'not') return extractEmptinessFacts(expr.argument, !negated);
  if (expr.kind === 'emptiness') {
    recordEmptinessFact(chainOfExpr(expr.target), expr.check === 'empty', negated, facts);
    return facts;
  }
  if (expr.kind === 'compare' && (expr.op === '==' || expr.op === '!=')) {
    const other = extractNoneCompareTarget(expr);
    recordEmptinessFact(chainOfExpr(other), expr.op === '==', negated, facts);
    return facts;
  }
  const mergesChildren = expr.kind === 'binary' && ((!negated && expr.op === 'and') || (negated && expr.op === 'or'));
  if (mergesChildren) {
    mergeEmptinessFacts(facts, extractEmptinessFacts(expr.left, negated));
    mergeEmptinessFacts(facts, extractEmptinessFacts(expr.right, negated));
  }
  return facts;
}

function narrowLookupWithSomePaths(lookupChainType, extraSomePaths) {
  if (!extraSomePaths || extraSomePaths.size === 0) return lookupChainType;
  return chain => {
    const t = lookupChainType(chain);
    if (t?.kind === 'optional' && extraSomePaths.has(chain.join('.'))) {
      return t.element;
    }
    return t;
  };
}

function checkTypedExternAsBool(node, extDefs, diagnostics, span, useNotHint = false) {
  if (node?.kind !== 'extern-ref' || !extDefs) return;
  const decl = extDefs.get(node.name);
  if (!decl?.returnsResolvedType || decl.returnsResolvedType.kind === 'bool') return;
  const guidance = useNotHint
    ? `use ${node.name}(...).outcome != "ok" instead of NOT`
    : `check ${node.name}(...).outcome == "ok" or project a field`;
  diagnostics.push({
    severity: 'error',
    code: 'EARS_TYPED_EXTERN_AS_BOOL',
    span,
    message: `typed extern "${node.name}" returns ${formatType(decl.returnsResolvedType)} (ExternOutcome), not Bool; ${guidance}`,
  });
}

function checkBinaryExprTypes(expr, lookupChainType, diagnostics, span, ctx) {
  const extDefs = ctx.externDefs ?? null;
  const leftFacts = extractEmptinessFacts(expr.left, false);
  const rightFacts = extractEmptinessFacts(expr.right, false);
  checkTypedExternAsBool(expr.left, extDefs, diagnostics, span);
  checkTypedExternAsBool(expr.right, extDefs, diagnostics, span);
  const narrowKey = expr.op === 'and' ? 'some' : 'none';
  // For `A and B`, A narrows B's `some` paths; for `A is none OR B`, A narrows B's `none` paths.
  checkExprTypesAndEnums(expr.left, narrowLookupWithSomePaths(lookupChainType, rightFacts[narrowKey]), diagnostics, span, ctx);
  checkExprTypesAndEnums(expr.right, narrowLookupWithSomePaths(lookupChainType, leftFacts[narrowKey]), diagnostics, span, ctx);
}

function checkQuantifierExprTypes(expr, lookupChainType, diagnostics, span, ctx) {
  const colType = inferExprType(expr.collection, lookupChainType, ctx.externDefs ?? null);
  let elemType = { kind: 'unknown' };
  if (colType?.kind === 'sequence') elemType = colType.element;
  else if (colType?.kind === 'map') elemType = colType.value;
  const innerLookup = chain => {
    if (chain[0] !== expr.variable) return lookupChainType(chain);
    let cur = elemType;
    for (const seg of chain.slice(1)) {
      if (cur?.kind === 'record' && cur.fields?.[seg]) cur = cur.fields[seg];
      else return null;
    }
    return cur;
  };
  checkExprTypesAndEnums(expr.collection, lookupChainType, diagnostics, span, ctx);
  checkExprTypesAndEnums(expr.body, innerLookup, diagnostics, span, ctx);
}

function checkCompareExprTypes(expr, lookupChainType, diagnostics, span, extDefs) {
  const lt = inferExprType(expr.left, lookupChainType, extDefs);
  const rt = inferExprType(expr.right, lookupChainType, extDefs);
  if (['<', '<=', '>', '>='].includes(expr.op)) {
    if ((lt.kind !== 'unknown' && !isNumericType(lt)) || (rt.kind !== 'unknown' && !isNumericType(rt))) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_TYPE_MISMATCH',
        span,
        message: `ordering comparison "${expr.op}" requires numeric operands, got ${formatType(lt)} and ${formatType(rt)}`,
      });
    }
  } else if (lt.kind !== 'unknown' && rt.kind !== 'unknown') {
    const compat = isTypeCompatible(lt, rt, { allowNumericPromotion: true, exactScale: false })
      || isTypeCompatible(rt, lt, { allowNumericPromotion: true, exactScale: false });
    if (!compat) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_TYPE_MISMATCH',
        span,
        message: `incompatible comparison "${expr.op}" between ${formatType(lt)} and ${formatType(rt)}`,
      });
    }
  }
  checkClosedEnumOnValue(expr.right, lt, diagnostics, span, 'literal');
  checkClosedEnumOnValue(expr.left, rt, diagnostics, span, 'literal');
}

function checkIndexExprTypes(expr, lookupChainType, diagnostics, span, extDefs) {
  const colType = inferExprType(expr.collection, lookupChainType, extDefs);
  const idxType = inferExprType(expr.index, lookupChainType, extDefs);
  if (colType.kind !== 'unknown' && colType.kind !== 'map' && colType.kind !== 'sequence') {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `indexing requires a Map or Seq collection, got ${formatType(colType)}`,
    });
  } else if (colType.kind === 'map' && idxType.kind !== 'unknown' && !isTypeCompatible(idxType, colType.key, { allowNumericPromotion: false })) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `map index type ${formatType(idxType)} is incompatible with map key type ${formatType(colType.key)}`,
    });
  } else if (colType.kind === 'sequence' && idxType.kind !== 'unknown' && idxType.kind !== 'int') {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `sequence index must be Int, got ${formatType(idxType)}`,
    });
  }
}

function checkInSetExprTypes(et, elements, lookupChainType, diagnostics, { span, extDefs }) {
  const vocab = closedVocabularyOf(et);
  for (const item of elements) {
    const it = inferExprType(item, lookupChainType, extDefs);
    if (et.kind !== 'unknown' && it.kind !== 'unknown') {
      const compat = isTypeCompatible(it, et, { allowNumericPromotion: true, exactScale: false })
        || isTypeCompatible(et, it, { allowNumericPromotion: true, exactScale: false });
      if (!compat) {
        diagnostics.push({
          severity: 'error',
          code: 'EARS_TYPE_MISMATCH',
          span,
          message: `set member of type ${formatType(it)} is incompatible with element type ${formatType(et)}`,
        });
      }
    }
    if (vocab && item.kind === 'string' && !vocab.includes(item.value)) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_UNKNOWN_ENUM_LITERAL',
        span,
        message: `set member ${JSON.stringify(item.value)} is outside declared closed vocabulary [${vocab.join(', ')}]`,
      });
    }
  }
}

function checkInExprTypes(expr, lookupChainType, diagnostics, span, extDefs) {
  const et = inferExprType(expr.element, lookupChainType, extDefs);
  if (expr.target?.kind === 'set') {
    checkInSetExprTypes(et, expr.target.elements, lookupChainType, diagnostics, { span, extDefs });
    return;
  }
  if (expr.target?.kind === 'interval') {
    const minT = inferExprType(expr.target.min, lookupChainType);
    const maxT = inferExprType(expr.target.max, lookupChainType);
    if ((et.kind !== 'unknown' && !isNumericType(et))
      || (minT.kind !== 'unknown' && !isNumericType(minT))
      || (maxT.kind !== 'unknown' && !isNumericType(maxT))) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_TYPE_MISMATCH',
        span,
        message: `interval membership requires numeric element and bounds, got ${formatType(et)} in [${formatType(minT)}..${formatType(maxT)}]`,
      });
    }
    return;
  }
  if (!expr.target) return;
  const colT = inferExprType(expr.target, lookupChainType);
  if (colT.kind === 'map' && et.kind !== 'unknown' && !isTypeCompatible(et, colT.key, { allowNumericPromotion: false })) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `membership check element type ${formatType(et)} is incompatible with map key type ${formatType(colT.key)}`,
    });
  } else if (colT.kind === 'sequence' && et.kind !== 'unknown' && !isTypeCompatible(et, colT.element, { allowNumericPromotion: false })) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `membership check element type ${formatType(et)} is incompatible with sequence element type ${formatType(colT.element)}`,
    });
  }
}

function checkExternRefArgsTypes(expr, lookupChainType, diagnostics, span, externDefs) {
  const decl = externDefs?.get(expr.name);
  if (!decl) return;
  const expectedParams = decl.params ?? [];
  const actualArgs = expr.args ?? [];
  if (actualArgs.length !== expectedParams.length) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_EXTERN_ARITY_MISMATCH',
      span,
      message: `extern call "${expr.name}" passes ${actualArgs.length} argument(s), expected ${expectedParams.length}`,
    });
    return;
  }
  for (let i = 0; i < expectedParams.length; i += 1) {
    const argType = inferExprType(actualArgs[i], lookupChainType);
    const paramType = expectedParams[i].resolvedType;
    if (argType.kind !== 'unknown' && paramType && !isTypeCompatible(argType, paramType, { allowNumericPromotion: false })) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_EXTERN_ARG_TYPE_MISMATCH',
        span,
        message: `extern call "${expr.name}" argument #${i + 1} (${expectedParams[i].name}) has type ${formatType(argType)}, expected ${formatType(paramType)}`,
      });
    }
  }
}

function checkArithExprTypes(expr, lookupChainType, diagnostics, span, extDefs) {
  const lt = inferExprType(expr.left, lookupChainType, extDefs);
  const rt = inferExprType(expr.right, lookupChainType, extDefs);
  if ((lt.kind !== 'unknown' && !isNumericType(lt)) || (rt.kind !== 'unknown' && !isNumericType(rt))) {
    diagnostics.push({
      severity: 'error', code: 'EARS_TYPE_MISMATCH', span,
      message: `arithmetic operator "${expr.op}" requires numeric operands, got ${formatType(lt)} and ${formatType(rt)}`,
    });
  }
}

function checkHostInAxiom(expr, diagnostics, span) {
  diagnostics.push({
    severity: 'error', code: 'EARS_HOST_IN_AXIOM', span,
    message: `host computation "@host(${expr.name})" may not appear in an invariant axiom `
      + '(a black box in an invariant verifies nothing; declare a stateFunction instead)',
  });
}

const EXPR_KIND_CHECKS = {
  compare: (e, l, d, s, ctx) => checkCompareExprTypes(e, l, d, s, ctx.externDefs ?? null),
  arith: (e, l, d, s, ctx) => checkArithExprTypes(e, l, d, s, ctx.externDefs ?? null),
  index: (e, l, d, s, ctx) => checkIndexExprTypes(e, l, d, s, ctx.externDefs ?? null),
  in: (e, l, d, s, ctx) => checkInExprTypes(e, l, d, s, ctx.externDefs ?? null),
  call: (e, l, d, s, ctx) => checkCallExprTypes(e, l, d, s, { ...ctx, inferExprType }),
  host: (e, l, d, s, ctx) => { if (ctx.invariant) checkHostInAxiom(e, d, s); },
  'extern-ref': (e, l, d, s, ctx) => {
    if (ctx.externDefs) checkExternRefArgsTypes(e, l, d, s, ctx.externDefs);
  },
};

function checkExprKindSpecific(expr, lookupChainType, diagnostics, span, ctx) {
  EXPR_KIND_CHECKS[expr.kind]?.(expr, lookupChainType, diagnostics, span, ctx);
}

function checkExternProjectionMember(expr, lookupChainType, diagnostics, span, ctx) {
  const extDefs = ctx.externDefs;
  if (!extDefs) return false;
  const extProj = extractExternProjection(expr);
  if (!extProj) return false;
  const res = resolveExternProjectionType(extProj, extDefs);
  if (!res.resolved && extDefs.has(extProj.externRef.name)) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_UNKNOWN_EXTERN_FIELD',
      span,
      message: res.reason ?? `extern "${extProj.externRef.name}" has no member "${extProj.fieldPath}"`,
    });
  }
  // Validate arguments of the underlying extern-ref without recursing through intermediate member nodes
  checkExprTypesAndEnums(extProj.externRef, lookupChainType, diagnostics, span, ctx);
  return true;
}

function checkChildExprTypes(expr, lookupChainType, diagnostics, span, ctx) {
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index']) {
    if (expr[key]) checkExprTypesAndEnums(expr[key], lookupChainType, diagnostics, span, ctx);
  }
  for (const key of ['elements', 'args']) {
    if (!Array.isArray(expr[key])) continue;
    for (const item of expr[key]) checkExprTypesAndEnums(item, lookupChainType, diagnostics, span, ctx);
  }
}

function checkExprTypesAndEnums(expr, lookupChainType, diagnostics, span = null, ctx = {}) {
  if (!expr || typeof expr !== 'object') return;
  const extDefs = ctx.externDefs ?? null;
  if (expr.kind === 'binary') {
    checkBinaryExprTypes(expr, lookupChainType, diagnostics, span, ctx);
    return;
  }
  if (expr.kind === 'not') checkTypedExternAsBool(expr.argument, extDefs, diagnostics, span, true);
  if (expr.kind === 'member' && checkExternProjectionMember(expr, lookupChainType, diagnostics, span, ctx)) {
    return;
  }
  if (expr.kind === 'quantifier') {
    checkQuantifierExprTypes(expr, lookupChainType, diagnostics, span, ctx);
    return;
  }

  checkExprKindSpecific(expr, lookupChainType, diagnostics, span, ctx);
  checkChildExprTypes(expr, lookupChainType, diagnostics, span, ctx);
}

function checkExternContracts(normalizedSpec, symbolTable, diagnostics) {
  const externDefs = symbolTable.externDefs;
  if (!externDefs || externDefs.size === 0) {
    if (normalizedSpec.externs.length > 0) {
      for (const ext of normalizedSpec.externs) {
        diagnostics.push({
          severity: 'error',
          code: 'EARS_UNDECLARED_EXTERN',
          span: ext.span,
          message: `extern "${ext.name}" is not registered in structure externContracts (anti-escape boundary gate)`,
        });
      }
    }
    return;
  }
  for (const ext of normalizedSpec.externs) {
    const decl = externDefs.get(ext.name);
    if (!decl) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_UNDECLARED_EXTERN',
        span: ext.span,
        message: `extern "${ext.name}" is not registered in structure externContracts (anti-escape boundary gate)`,
      });
      continue;
    }
    const actualArity = (ext.params ?? []).length;
    const expectedArity = (decl.params ?? []).length;
    if (actualArity !== expectedArity) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_EXTERN_ARITY_MISMATCH',
        span: ext.span,
        message: `extern "${ext.name}" declares ${actualArity} parameter(s), expected ${expectedArity}`,
      });
    }
  }
}

function extractConstraintFieldName(lhs) {
  if (lhs?.kind === 'member') return lhs.field;
  if (lhs?.kind === 'var') return lhs.name;
  return null;
}

function validateCompareActionConstraint(opts) {
  const { expr, fieldMap, resolveRuleChain, ruleLookupType, diagnostics, span, missingFieldCode, targetLabel } = opts;
  const fieldName = extractConstraintFieldName(expr.left);
  const fieldDef = fieldName ? fieldMap.get(fieldName) : null;
  if (fieldName && !fieldDef) {
    diagnostics.push({
      severity: 'error',
      code: missingFieldCode,
      span,
      message: `${targetLabel} has no declared field "${fieldName}"`,
    });
  }

  // Validate RHS symbol references in the rule scope
  for (const chain of collectPathRoots(expr.right)) {
    const res = resolveRuleChain(chain);
    if (!res.resolved) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_UNKNOWN_SYMBOL',
        span,
        message: `${targetLabel} constraint RHS: ${res.reason}`,
      });
    }
  }

  if (fieldDef?.resolvedType) {
    const rhsType = inferExprType(expr.right, ruleLookupType);
    if (rhsType.kind !== 'unknown' && !isAssignmentCompatible(rhsType, fieldDef.resolvedType)) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_TYPE_MISMATCH',
        span,
        message: `${targetLabel} field "${fieldName}" expects ${formatType(fieldDef.resolvedType)}, got ${formatType(rhsType)}`,
      });
    }
    checkClosedEnumOnValue(expr.right, fieldDef.resolvedType, diagnostics, span, `${targetLabel}.${fieldName} literal`);
  }
}

function validateActionConstraint(opts) {
  const { expr } = opts;
  if (!expr || typeof expr !== 'object') return;
  if (expr.kind === 'binary') {
    validateActionConstraint({ ...opts, expr: expr.left });
    validateActionConstraint({ ...opts, expr: expr.right });
    return;
  }
  if (expr.kind === 'not') {
    validateActionConstraint({ ...opts, expr: expr.argument });
    return;
  }
  if (expr.kind === 'compare') {
    validateCompareActionConstraint(opts);
  }
}

function collectPortOperationParams(op, fallbackPortParams) {
  const paramMap = new Map();
  for (const p of op.parameters ?? []) {
    if (!p?.name || !p.resolvedType) continue;
    paramMap.set(p.name, p.resolvedType);
    if (!fallbackPortParams.has(p.name)) fallbackPortParams.set(p.name, p.resolvedType);
  }
  return paramMap;
}

function buildStoryPortParamTables(portDefs) {
  const portOpParams = new Map();
  const fallbackPortParams = new Map();
  const portOpSet = new Set();
  for (const [portName, portDef] of portDefs) {
    for (const op of portDef.operations ?? []) {
      const opKey = `${portName}.${op.name}`;
      portOpSet.add(opKey);
      portOpParams.set(opKey, collectPortOperationParams(op, fallbackPortParams));
    }
  }
  return { portOpParams, fallbackPortParams, portOpSet };
}

function validateStoryMetadataDeclarations(story, symbolTable, ctx) {
  const { portDefs, portOpSet, span, diagnostics } = ctx;
  if (story.entryPort && portDefs.size > 0 && !portDefs.has(story.entryPort)) { diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_PORT_OP', span, message: `story "${story.name}" declares undeclared entryPort "${story.entryPort}"` }); }
  if (story.entryPort && story.entryOperation && portDefs.size > 0 && !portOpSet.has(`${story.entryPort}.${story.entryOperation}`)) {
    diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_PORT_OP', span, message: `story "${story.name}" declares undeclared entryOperation "${story.entryPort}.${story.entryOperation}"` });
  }
  if (story.queryPort && portDefs.size > 0 && !portDefs.has(story.queryPort)) { diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_PORT_OP', span, message: `story "${story.name}" declares undeclared queryPort "${story.queryPort}"` }); }
  for (const disp of story.dispatches ?? []) {
    if (typeof disp !== 'string' || !disp.includes('.')) continue;
    const [aggName, cmdName] = disp.split('.');
    const agg = symbolTable.aggregates.get(aggName);
    if (!agg || !cmdName || !agg.commands.has(cmdName)) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_DISPATCH_TARGET', span, message: `story "${story.name}" metadata dispatches undeclared target "${disp}"` });
    }
  }
}

function buildStoryAggregateAliases(aggregates) {
  const aggByAlias = new Map();
  for (const agg of aggregates.values()) {
    for (const al of agg.aliases ?? []) {
      if (al !== 'state') aggByAlias.set(al, agg);
    }
  }
  return aggByAlias;
}

function resolveStoryRuleTriggerParams(rule, story, ctx) {
  const { symbolTable, portOpSet, portOpParams, triggeredPortOps, diagnostics } = ctx;
  const isEventTrigger = rule.triggerKind === 'event' || rule.clauses?.whenTriggerKind === 'event';
  const ruleLocalParams = new Map();
  if (!rule.command) return { isEventTrigger, ruleLocalParams };

  if (isEventTrigger) {
    const [evAggName, evName] = rule.command.split('.');
    const evAgg = symbolTable.aggregates.get(evAggName);
    if (!evAgg || !evName || !evAgg.events.has(evName)) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_TRIGGER_EVENT', span: rule.span, message: `story "${story.name}" rule [${rule.id}] triggers on undeclared event "${rule.command}"` });
    } else {
      for (const [fn, ft] of Object.entries(evAgg.eventFields?.get(evName) ?? {})) ruleLocalParams.set(fn, ft);
    }
    return { isEventTrigger, ruleLocalParams };
  }

  if (portOpSet.size > 0 && !portOpSet.has(rule.command)) {
    diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_PORT_OP', span: rule.span, message: `story "${story.name}" rule [${rule.id}] references undeclared port operation "${rule.command}"` });
  } else if (portOpParams.has(rule.command)) {
    triggeredPortOps.add(rule.command);
    for (const [fn, ft] of portOpParams.get(rule.command)) ruleLocalParams.set(fn, ft);
  }
  return { isEventTrigger, ruleLocalParams };
}

function makeStoryRuleResolvers(rule, story, ctx) {
  const { isEventTrigger, ruleLocalParams, storyOwnParams, aggByAlias, portOpSet, fallbackPortParams } = ctx;
  const resolveRuleChain = chain => {
    if (chain.length === 0) return { resolved: false, reason: 'empty path', type: { kind: 'unknown' } };
    const [head, ...rest] = chain;
    if (ruleLocalParams.has(head)) {
      const trav = traverseRecordPath(ruleLocalParams.get(head), rest, `trigger parameter "${head}"`);
      return trav.resolved ? { resolved: true, scope: 'param', canonicalPath: ['param', ...chain], type: trav.type } : trav;
    }
    if (storyOwnParams.has(head)) {
      const trav = traverseRecordPath(storyOwnParams.get(head), rest, `story param "${head}"`);
      return trav.resolved ? { resolved: true, scope: 'param', canonicalPath: ['param', ...chain], type: trav.type } : trav;
    }
    if (aggByAlias.has(head) && rest.length > 0) {
      const agg = aggByAlias.get(head);
      const start = agg.stateFields[rest[0]];
      if (!start) return { resolved: false, reason: `unknown state field "${rest[0]}" on aggregate "${agg.name}"`, type: { kind: 'unknown' } };
      const trav = traverseRecordPath(start, rest.slice(1), `"${chain.join('.')}"`);
      return trav.resolved ? { resolved: true, scope: 'state', canonicalPath: ['state', ...rest], type: trav.type } : trav;
    }
    return { resolved: false, reason: `unresolved story symbol "${chain.join('.')}" in scope of "${rule.command ?? story.name}"`, type: { kind: 'unknown' } };
  };
  const hasUnknownPortOp = !isEventTrigger && Boolean(rule.command) && portOpSet.size > 0 && !portOpSet.has(rule.command);
  const ruleLookupType = chain => {
    const r = resolveRuleChain(chain);
    if (r.resolved) return r.type;
    // When WHEN Port.op is undeclared, still infer secondary type/enum diagnostics against known port parameters.
    if (hasUnknownPortOp && chain.length > 0 && fallbackPortParams.has(chain[0])) {
      const trav = traverseRecordPath(fallbackPortParams.get(chain[0]), chain.slice(1), chain[0]);
      return trav.resolved ? trav.type : null;
    }
    return null;
  };
  return { resolveRuleChain, ruleLookupType };
}

function validateStoryRespondOrExposeAction(act, rule, story, ctx) {
  const { symbolTable, responsesSet, readModelDefs, valueObjectDefs, resolveRuleChain, ruleLookupType, diagnostics } = ctx;
  if (act.kind === 'respond') {
    if (responsesSet.size > 0 && !responsesSet.has(act.response)) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_RESPONSE', span: rule.span, message: `story "${story.name}" rule [${rule.id}] responds with undeclared type "${act.response}"` });
    }
    const vo = valueObjectDefs.get(act.response);
    if (!vo && act.constraint && valueObjectDefs.size > 0) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_RESPONSE', span: rule.span, message: `story "${story.name}" rule [${rule.id}] constrains undeclared response valueObject "${act.response}"` });
    } else if (vo && act.constraint) {
      validateActionConstraint({
        expr: act.constraint, fieldMap: new Map((vo.fields ?? []).map(f => [f.name, f])),
        resolveRuleChain, ruleLookupType, diagnostics, span: rule.span,
        missingFieldCode: 'EARS_UNKNOWN_RESPONSE_FIELD', targetLabel: `response "${act.response}"`,
      });
    }
    return;
  }
  const rm = readModelDefs.get(act.view);
  if (!rm && !symbolTable.readModels.has(act.view)) {
    diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_READ_MODEL', span: rule.span, message: `story "${story.name}" rule [${rule.id}] exposes undeclared read model "${act.view}"` });
  } else if (rm && act.constraint) {
    validateActionConstraint({
      expr: act.constraint, fieldMap: new Map((rm.fields ?? []).map(f => [f.name, f])),
      resolveRuleChain, ruleLookupType, diagnostics, span: rule.span,
      missingFieldCode: 'EARS_UNKNOWN_VIEW_FIELD', targetLabel: `read model "${act.view}"`,
    });
  }
}

function validateStoryRuleAction(act, rule, story, ctx) {
  const { symbolTable, pinsSet, resolveRuleChain, diagnostics } = ctx;
  if (act.kind === 'dispatch' && act.target) {
    const [aggName, cmdName] = act.target.split('.');
    const agg = symbolTable.aggregates.get(aggName);
    if (!agg || !cmdName || !agg.commands.has(cmdName)) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_DISPATCH_TARGET', span: rule.span, message: `story "${story.name}" rule [${rule.id}] dispatches undeclared target "${act.target}"` });
    }
    return;
  }
  if (act.kind === 'pin') {
    if (pinsSet.size === 0) diagnostics.push({ severity: 'warning', code: 'EARS_PIN_UNDECLARED', span: rule.span, message: `story "${story.name}" rule [${rule.id}] pins "${act.artifact}" but the story declares no pins; pin is unreconciled` }); // H-15
    else if (!pinsSet.has(act.artifact)) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_PIN_ARTIFACT', span: rule.span, message: `story "${story.name}" rule [${rule.id}] pins undeclared artifact "${act.artifact}"` });
    }
    for (const inputName of act.inputs ?? []) {
      if (!resolveRuleChain([inputName]).resolved) {
        diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_PIN_INPUT', span: rule.span, message: `story "${story.name}" rule [${rule.id}] pin "${act.artifact}" references undeclared input "${inputName}"` });
      }
    }
    return;
  }
  if (act.kind === 'respond' || act.kind === 'expose') {
    validateStoryRespondOrExposeAction(act, rule, story, ctx);
  }
}

function collectForbiddenSupplyFields(axioms) {
  const forbiddenSupplyFields = new Map();
  for (const ax of axioms ?? []) {
    if (ax.kind !== 'action') continue;
    for (const act of ax.actions ?? []) {
      if (act.kind !== 'supply' || act.modality !== 'SHALL_NOT') continue;
      for (const fn of act.fields ?? []) forbiddenSupplyFields.set(fn, ax);
    }
  }
  return forbiddenSupplyFields;
}

function checkStoryForbiddenSupplyAxioms(normalizedSpec, story, ctx) {
  const { storyOwnParams, triggeredPortOps, portOpParams, diagnostics } = ctx;
  const forbiddenSupplyFields = collectForbiddenSupplyFields(normalizedSpec.axioms);
  for (const [fn, ax] of forbiddenSupplyFields) {
    if (storyOwnParams.has(fn)) {
      diagnostics.push({ severity: 'error', code: 'EARS_FORBIDDEN_SUPPLY_DECLARED', span: ax.span, message: `axiom [${ax.id}] forbids untrusted supply of "${fn}", but story "${story.name}" declares "${fn}" as an input parameter` });
    }
    for (const opKey of triggeredPortOps) {
      if (portOpParams.get(opKey)?.has(fn)) {
        diagnostics.push({ severity: 'error', code: 'EARS_FORBIDDEN_SUPPLY_DECLARED', span: ax.span, message: `axiom [${ax.id}] forbids untrusted supply of "${fn}", but inbound port operation "${opKey}" declares "${fn}" as a parameter` });
      }
    }
  }
}

function bindApplicationStory(normalizedSpec, symbolTable, { strictDomainBoundary = false } = {}) {
  const diagnostics = [...normalizedSpec.diagnostics];
  const resolvedSymbols = new Map();
  const story = symbolTable.stories.get(normalizedSpec.target) ?? null;

  if (!story) {
    diagnostics.push({ severity: strictDomainBoundary ? 'error' : 'warning', code: 'EARS_UNKNOWN_STORY', message: `story "${normalizedSpec.target}" not found in symbol table` });
    return { ...normalizedSpec, bound: false, story: null, aggregate: null, resolvedSymbols, diagnostics };
  }
  if (!strictDomainBoundary) {
    return { ...normalizedSpec, bound: true, story, aggregate: null, resolvedSymbols, diagnostics };
  }

  checkExternContracts(normalizedSpec, symbolTable, diagnostics);
  const storyOwnParams = new Map((story.parameters ?? []).filter(p => p?.name && p.resolvedType).map(p => [p.name, p.resolvedType]));
  const portDefs = symbolTable.portDefs ?? new Map();
  const { portOpParams, fallbackPortParams, portOpSet } = buildStoryPortParamTables(portDefs);
  validateStoryMetadataDeclarations(story, symbolTable, { portDefs, portOpSet, span: normalizedSpec.span, diagnostics });

  const aggByAlias = buildStoryAggregateAliases(symbolTable.aggregates);
  const pinsSet = new Set(story.pins ?? []);
  const responsesSet = new Set(story.responses ?? []);
  const readModelDefs = symbolTable.readModelDefs ?? new Map();
  const valueObjectDefs = symbolTable.valueObjectDefs ?? new Map();
  const externDefs = symbolTable.externDefs ?? new Map();
  const triggeredPortOps = new Set();

  for (const rule of normalizedSpec.rules) {
    const { isEventTrigger, ruleLocalParams } = resolveStoryRuleTriggerParams(rule, story, { symbolTable, portOpSet, portOpParams, triggeredPortOps, diagnostics });
    const { resolveRuleChain, ruleLookupType } = makeStoryRuleResolvers(rule, story, {
      isEventTrigger, ruleLocalParams, storyOwnParams, aggByAlias, portOpSet, fallbackPortParams,
    });
    for (const chain of collectPathRoots(rule.expandedGuard)) {
      const res = resolveRuleChain(chain);
      const key = `${rule.command ?? '*'}::${chain.join('.')}`;
      if (res.resolved) resolvedSymbols.set(key, res);
      else diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_SYMBOL', span: rule.span, message: res.reason });
    }
    checkTypedExternAsBool(rule.expandedGuard, externDefs, diagnostics, rule.span);
    checkExprTypesAndEnums(rule.expandedGuard, ruleLookupType, diagnostics, rule.span, { externDefs });
    for (const act of rule.actions) {
      validateStoryRuleAction(act, rule, story, {
        symbolTable, pinsSet, responsesSet, readModelDefs, valueObjectDefs, resolveRuleChain, ruleLookupType, diagnostics,
      });
    }
  }

  checkStoryForbiddenSupplyAxioms(normalizedSpec, story, { storyOwnParams, triggeredPortOps, portOpParams, diagnostics });
  return { ...normalizedSpec, bound: true, story, aggregate: null, resolvedSymbols, externDefs, diagnostics };
}

function collectFreeIndexVars(node, indexVars) {
  if (!node || typeof node !== 'object') return;
  if (node.kind === 'index' && node.index?.kind === 'var') indexVars.add(node.index.name);
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index']) {
    if (node[key]) collectFreeIndexVars(node[key], indexVars);
  }
  for (const key of ['elements', 'args']) {
    if (Array.isArray(node[key])) node[key].forEach(item => collectFreeIndexVars(item, indexVars));
  }
}

function checkAggregateExprSymbols(expr, cmd, opts, ctx) {
  const { allowFreeIndexVar = false, span = null, invariant = false } = opts;
  const { agg, stateAliases, resolvedSymbols, diagnostics, strictDomainBoundary, externDefs, makeLookup } = ctx;
  const indexVars = new Set();
  if (allowFreeIndexVar) collectFreeIndexVars(expr, indexVars);
  for (const chain of collectPathRoots(expr)) {
    if (chain.length === 1 && indexVars.has(chain[0])) continue;
    const key = `${cmd?.name ?? '*'}::${chain.join('.')}`;
    if (resolvedSymbols.has(key)) continue;
    const res = resolveChainType(chain, agg, cmd, stateAliases);
    if (res.resolved) {
      resolvedSymbols.set(key, res);
    } else {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_SYMBOL', span, message: res.reason });
    }
  }
  if (strictDomainBoundary) {
    checkExprTypesAndEnums(expr, makeLookup(cmd), diagnostics, span, {
      externDefs, stateFunctions: agg.stateFunctions ?? new Map(), invariant,
    });
  }
}

function validateTransitionAction(action, rule, cmd, lookupType, ctx) {
  const { agg, stateAliases, diagnostics } = ctx;
  const segs = chainOfExpr(action.path) ?? [];
  const targetRes = resolveChainType(segs, agg, cmd, stateAliases);
  if (!targetRes.resolved) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_UNKNOWN_SYMBOL',
      span: rule.span,
      message: `transition target ${targetRes.reason}`,
    });
    return;
  }
  if (!action.value) return;
  checkAggregateExprSymbols(action.value, cmd, { span: rule.span }, ctx);
  const valType = inferExprType(action.value, lookupType);
  if (!isAssignmentCompatible(valType, targetRes.type)) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span: rule.span,
      message: `cannot transition "${segs.join('.')}" (${formatType(targetRes.type)}) to value of type ${formatType(valType)}`,
    });
  }
  checkClosedEnumOnValue(action.value, targetRes.type, diagnostics, rule.span, 'transition literal');
}

function validateAggregateRuleActions(rule, cmd, lookupType, ctx) {
  const { agg, diagnostics, strictDomainBoundary, strictRuleRefs } = ctx;
  for (const action of rule.actions) {
    if (action.kind === 'emit' && agg.events.size > 0 && !agg.events.has(action.event)) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_EVENT', span: rule.span, message: `event "${action.event}" not declared on aggregate "${agg.name}"` });
    }
    if (strictDomainBoundary && action.kind === 'transition' && action.path) {
      validateTransitionAction(action, rule, cmd, lookupType, ctx);
    }
    if (action.kind === 'reject' && agg.ruleRefs.size > 0 && !agg.ruleRefs.has(action.code)) {
      diagnostics.push({
        severity: strictRuleRefs ? 'error' : 'warning',
        code: 'EARS_UNANCHORED_RULE_ID',
        span: rule.span,
        message: `reject code "${action.code}" is not registered in ${agg.name}.aggregateRuleRefs`,
      });
    }
  }
}

function resolvePostEffectiveTargetType(assign, res, lookupType, span, diagnostics) {
  if (!assign.expandedIndex) return res.type;
  if (res.type?.kind !== 'unknown' && res.type?.kind !== 'map') {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `indexed post target "${assign.target.segments.join('.')}" must be a Map, got ${formatType(res.type)}`,
    });
    return res.type;
  }
  if (res.type?.kind !== 'map') return res.type;
  const idxType = inferExprType(assign.expandedIndex, lookupType);
  if (idxType.kind !== 'unknown' && !isTypeCompatible(idxType, res.type.key, { allowNumericPromotion: false })) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `post map index type ${formatType(idxType)} is incompatible with key type ${formatType(res.type.key)} of "${assign.target.segments.join('.')}"`,
    });
  }
  return res.type.value;
}

function validatePostAssignmentValueType(assign, res, lookupType, span, diagnostics) {
  const effectiveTargetType = resolvePostEffectiveTargetType(assign, res, lookupType, span, diagnostics);
  const valType = inferExprType(assign.expandedValue, lookupType);
  if (assign.expandedValue?.kind === 'none') {
    // Indexed map target: `map'[key] = none` is entry removal, the
    // honest post for confirm/cancel folds (Barry 2026-12-12).
    if (!assign.expandedIndex && effectiveTargetType && effectiveTargetType.kind !== 'unknown' && effectiveTargetType.kind !== 'optional') {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_TYPE_MISMATCH',
        span,
        message: `cannot assign none to non-optional field "${assign.target.segments.join('.')}" (type: ${formatType(effectiveTargetType)})`,
      });
    }
  } else if (!isAssignmentCompatible(valType, effectiveTargetType)) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_TYPE_MISMATCH',
      span,
      message: `cannot assign value of type ${formatType(valType)} to "${assign.target.segments.join('.')}" (${formatType(effectiveTargetType)})`,
    });
  }
  checkClosedEnumOnValue(assign.expandedValue, effectiveTargetType, diagnostics, span, 'post assignment literal');
}

function validateAggregateRulePost(rule, cmd, lookupType, ctx) {
  const { agg, stateAliases, resolvedSymbols, diagnostics, strictDomainBoundary } = ctx;
  const seenPostTargets = new Set();
  for (const assign of rule.post) {
    const span = assign.target.span ?? rule.span;
    const targetPath = assign.target.segments.join('.');
    const targetKey = targetPath + (assign.index ? `[${JSON.stringify(assign.index)}]` : '');
    if (seenPostTargets.has(targetKey)) {
      diagnostics.push({
        severity: 'error',
        code: 'EARS_DUPLICATE_POST_ASSIGNMENT',
        span,
        message: `duplicate post: assignment to "${targetPath}" in rule [${rule.id}]`,
      });
    } else {
      seenPostTargets.add(targetKey);
    }
    const res = resolveChainType(assign.target.segments, agg, cmd, stateAliases);
    if (!res.resolved) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_SYMBOL', span, message: `post target ${res.reason}` });
    } else {
      resolvedSymbols.set(`${cmd?.name ?? '*'}::${targetPath}`, res);
    }

    if (assign.expandedIndex) checkAggregateExprSymbols(assign.expandedIndex, cmd, { span }, ctx);
    checkAggregateExprSymbols(assign.expandedValue, cmd, { span }, ctx);

    if (strictDomainBoundary && res.resolved) {
      validatePostAssignmentValueType(assign, res, lookupType, span, diagnostics);
    }
  }
}

function checkSliceHeaderCommand(normalizedSpec, agg, defaultCmdName, defaultCmd, diagnostics) {
  if (defaultCmdName && !defaultCmd) { diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_COMMAND', span: normalizedSpec.span, message: `slice header target "${normalizedSpec.target}" references undeclared command "${defaultCmdName}" on aggregate "${agg.name}"` }); }
}
export function bindEarsSpec(normalizedSpec, symbolTable, { strictRuleRefs = false, strictDomainBoundary = false } = {}) {
  const diagnostics = [...normalizedSpec.diagnostics];
  const resolvedSymbols = new Map();

  if (!symbolTable) {
    return { ...normalizedSpec, bound: false, aggregate: null, resolvedSymbols, diagnostics };
  }
  if (normalizedSpec.kind === 'story') {
    return bindApplicationStory(normalizedSpec, symbolTable, { strictDomainBoundary });
  }

  const aggName = normalizedSpec.target.split('.')[0];
  const agg = symbolTable.aggregates.get(aggName) ?? null;
  if (!agg) {
    diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_AGGREGATE', message: `aggregate "${aggName}" not found in symbol table` });
    return { ...normalizedSpec, bound: false, aggregate: null, resolvedSymbols, diagnostics };
  }
  if (strictDomainBoundary) {
    checkExternContracts(normalizedSpec, symbolTable, diagnostics);
  }

  const stateAliases = new Set(agg.aliases);
  const externDefs = symbolTable.externDefs ?? new Map();
  const defaultCmdName = normalizedSpec.target.includes('.') ? normalizedSpec.target.split('.').slice(1).join('.') : null;
  const defaultCmd = defaultCmdName ? agg.commands.get(defaultCmdName) ?? null : null;
  checkSliceHeaderCommand(normalizedSpec, agg, defaultCmdName, defaultCmd, diagnostics); // H-15
  const makeLookup = cmd => chain => {
    const res = resolveChainType(chain, agg, cmd, stateAliases);
    return res.resolved ? res.type : null;
  };
  const ctx = { agg, stateAliases, resolvedSymbols, diagnostics, strictDomainBoundary, strictRuleRefs, externDefs, makeLookup };

  for (const ax of normalizedSpec.axioms) {
    if (ax.kind === 'invariant') checkAggregateExprSymbols(ax.expandedExpr, defaultCmd, { allowFreeIndexVar: true, span: ax.span, invariant: true }, ctx);
  }

  for (const rule of normalizedSpec.rules) {
    const cmd = rule.command ? agg.commands.get(rule.command) ?? null : null;
    if (rule.command && !cmd) {
      diagnostics.push({ severity: 'error', code: 'EARS_UNKNOWN_COMMAND', span: rule.span, message: `command "${rule.command}" not declared on aggregate "${agg.name}"` });
    }
    const lookupType = makeLookup(cmd);
    checkAggregateExprSymbols(rule.expandedGuard, cmd, { span: rule.span }, ctx);
    validateAggregateRuleActions(rule, cmd, lookupType, ctx);
    validateAggregateRulePost(rule, cmd, lookupType, ctx);
  }

  return {
    ...normalizedSpec,
    bound: true,
    aggregate: agg,
    stateAliases: [...stateAliases],
    resolvedSymbols,
    externDefs,
    diagnostics,
  };
}
