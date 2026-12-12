// State derived functions (Barry 2026-12-12): pure named expressions over
// aggregate state, declared in truth as aggregates[].stateFunctions[].
// One expression, three consumers that must not drift: Z3 (inline beta
// expansion, never an uninterpreted function), the runtime axiom check,
// and the generated Scala pure function. This module owns the shared
// facts: sum() shape, the expression subset, body type checking, and
// call expansion. Consumers (binder, SMT encoder, Scala renderer)
// import from here instead of re-deriving the shape.
import { formatType, isTypeCompatible } from './type-compat.mjs';

export const AGGREGATE_CALLS = new Set(['sum', 'count', 'len']);

const UNKNOWN = Object.freeze({ kind: 'unknown' });

function isNumericType(t) {
  return t?.kind === 'int' || t?.kind === 'decimal';
}

// Path segments of a var/member chain, or null for any other shape.
function pathSegments(expr) {
  const segs = [];
  let cur = expr;
  while (cur?.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  if (cur?.kind !== 'var') return null;
  segs.unshift(cur.name);
  return segs;
}

function pathExprFromSegments(segs) {
  return segs.reduce(
    (acc, seg) => (acc === null ? { kind: 'var', name: seg } : { kind: 'member', object: acc, field: seg }),
    null,
  );
}

// Syntactic shape of a sum() argument:
//   sum(seqField)                                plain collection
//   sum(mapField.values)                         map values (numeric)
//   sum(mapField.values.amount)                  projected field
//   sum(mapField.values.amount where cur == ccy) filtered projection
// Whether ".values" is the map-values form or a record field named
// values is decided by the collection type at check time; the shape
// only splits at the first "values" segment.
export function parseSumShape(call) {
  const arg = call.args?.[0] ?? null;
  const segs = arg ? pathSegments(arg) : null;
  if (!segs) return { error: 'sum() argument must be a collection path (e.g. sum(items) or sum(reservations.values.amount))' };
  const valuesAt = segs.indexOf('values', 1);
  if (valuesAt < 0) {
    return { collection: arg, collectionSegs: segs, valuesForm: false, projection: null, where: call.where ?? null };
  }
  return {
    collection: pathExprFromSegments(segs.slice(0, valuesAt)),
    collectionSegs: segs.slice(0, valuesAt),
    valuesForm: true,
    projection: segs.slice(valuesAt + 1),
    where: call.where ?? null,
  };
}

// The where subset: element-field equality predicates joined by `and`.
// Left side is a bare element field name; right side is an outer
// expression. Anything richer is a ledger entry, not a silent extension.
const WHERE_ERROR = {
  error: 'sum() where clause must be element-field equality predicates '
    + '(e.g. where currency == ccy), joined by "and"',
};

export function wherePredicates(where) {
  if (!where) return { predicates: [] };
  if (where.kind === 'binary' && where.op === 'and') {
    const left = wherePredicates(where.left);
    const right = left.error ? left : wherePredicates(where.right);
    return right.error ? right : { predicates: [...left.predicates, ...right.predicates] };
  }
  const isEquality = where.kind === 'compare' && ['==', '!='].includes(where.op)
    && where.left?.kind === 'var';
  return isEquality
    ? { predicates: [{ field: where.left.name, op: where.op, rhs: where.right }] }
    : WHERE_ERROR;
}

function traverseRecordType(baseType, fields) {
  let cur = baseType?.kind === 'optional' ? baseType.element : baseType;
  for (const field of fields ?? []) {
    if (cur?.kind === 'record' && cur.fields?.[field]) cur = cur.fields[field];
    else if (cur?.kind === 'optional' && cur.element?.kind === 'record' && cur.element.fields?.[field]) {
      cur = cur.element.fields[field];
    } else return null;
  }
  return cur;
}

function elementTypeOf(collectionType) {
  if (collectionType?.kind === 'map') return collectionType.value;
  if (collectionType?.kind === 'sequence') return collectionType.element;
  return null;
}

// Validate a sum/count/len call against a chain-type lookup and return
// its result type. `report(message)` collects a diagnostic; unknown
// collection types stay silent here (the unresolved symbol is reported
// by the caller's own symbol check), known-but-wrong shapes fail closed
// — the old silent decimal fallback is gone.
function checkCountLenCall(call, lookupChainType, report) {
  if (call.where) report(`${call.name}() does not take a where clause; only sum() filters`);
  const segs = pathSegments(call.args[0]);
  const colType = segs ? lookupChainType(segs) : null;
  if (colType && colType.kind !== 'unknown' && !elementTypeOf(colType)) {
    // len(mapField.values) arrives as a member chain the lookup may
    // resolve to the value type; only flag plainly non-collections.
    const shape = parseSumShape(call);
    const baseType = shape.collectionSegs ? lookupChainType(shape.collectionSegs) : null;
    if (!shape.valuesForm || !elementTypeOf(baseType)) {
      report(`${call.name}() expects a Map or Seq collection, got ${formatType(colType)}`);
    }
  }
  return { kind: 'int' };
}

function checkSumWhere(shape, elemType, report, checkWhereRhs) {
  if (!shape.valuesForm) {
    report('sum() where filtering needs the map values projection form '
      + '(sum(mapField.values.<numericField> where <field> == <expr>))');
    return;
  }
  const { predicates, error } = wherePredicates(shape.where);
  if (error) { report(error); return; }
  for (const pred of predicates) {
    const fieldType = traverseRecordType(elemType, [pred.field]);
    if (!fieldType) {
      report(`sum() where field "${pred.field}" does not exist on element type ${formatType(elemType)}`);
    } else if (checkWhereRhs) {
      checkWhereRhs(pred, fieldType);
    }
  }
}

function sumSummandType(shape, elemType, report) {
  if (!shape.projection?.length) return elemType;
  const summandType = traverseRecordType(elemType, shape.projection);
  if (!summandType) {
    report(`sum() projection ".${shape.projection.join('.')}" does not exist on `
      + `element type ${formatType(elemType)}`);
  }
  return summandType;
}

export function checkAggregateCall(call, lookupChainType, report, checkWhereRhs = null) {
  if ((call.args ?? []).length !== 1) {
    report(`${call.name}() expects exactly 1 argument, got ${(call.args ?? []).length}`);
    return UNKNOWN;
  }
  if (call.name !== 'sum') return checkCountLenCall(call, lookupChainType, report);
  const shape = parseSumShape(call);
  if (shape.error) { report(shape.error); return UNKNOWN; }
  const colType = lookupChainType(shape.collectionSegs);
  if (!colType || colType.kind === 'unknown') return UNKNOWN;
  const elemType = elementTypeOf(colType);
  if (!elemType) {
    report(`sum() expects a Map or Seq collection, got ${formatType(colType)}`);
    return UNKNOWN;
  }
  if (colType.kind === 'map' && !shape.valuesForm) {
    report('sum() over a Map needs the values projection '
      + '(sum(mapField.values.<numericField>)); summing the whole map is not a number');
    return UNKNOWN;
  }
  if (colType.kind === 'sequence' && shape.valuesForm) {
    report('sum() over a Seq takes the sequence itself (sum(seqField)); '
      + 'the .values projection is for Maps');
    return UNKNOWN;
  }
  const summandType = sumSummandType(shape, elemType, report);
  if (!summandType) return UNKNOWN;
  if (!isNumericType(summandType)) {
    report(`sum() summand must be numeric, got ${formatType(summandType)}`
      + (shape.projection?.length ? '' : ' (project a numeric field: sum(mapField.values.<numericField>))'));
    return UNKNOWN;
  }
  if (shape.where) checkSumWhere(shape, elemType, report, checkWhereRhs);
  return summandType;
}

// Deep-clone an expression substituting parameter variables. Inside a
// sum() where clause only predicate right-hand sides are outer scope;
// the left bare name is the element field and is never substituted.
function substituteParams(expr, paramExprs) {
  if (!expr || typeof expr !== 'object') return expr;
  if (expr.kind === 'var') return paramExprs.get(expr.name) ?? expr;
  if (expr.kind === 'call') {
    const out = { ...expr, args: (expr.args ?? []).map(a => substituteParams(a, paramExprs)) };
    if (expr.where) {
      const { predicates, error } = wherePredicates(expr.where);
      out.where = error
        ? substituteParams(expr.where, paramExprs)
        : predicates
          .map(p => ({
            kind: 'compare', op: p.op,
            left: { kind: 'var', name: p.field },
            right: substituteParams(p.rhs, paramExprs),
          }))
          .reduce((acc, node) => (acc === null ? node : { kind: 'binary', op: 'and', left: acc, right: node }), null);
    }
    return out;
  }
  const out = { ...expr };
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index', 'body']) {
    if (expr[key]) out[key] = substituteParams(expr[key], paramExprs);
  }
  for (const key of ['elements', 'args']) {
    if (Array.isArray(expr[key])) out[key] = expr[key].map(item => substituteParams(item, paramExprs));
  }
  return out;
}

// Beta-expand every state-function call in an expression. The call
// graph is a DAG (loader-checked); the depth guard is a backstop so a
// hand-edited canonical cannot loop the encoder.
export function expandStateFunctionCalls(expr, functions, depth = 0) {
  if (!expr || typeof expr !== 'object' || !functions || functions.size === 0) return expr;
  if (depth > 64) throw new Error('state function expansion exceeded depth 64 (call cycle in canonical?)');
  if (expr.kind === 'call' && functions.has(expr.name)) {
    const fn = functions.get(expr.name);
    const paramExprs = new Map((fn.params ?? []).map((p, i) => [
      p.name,
      expandStateFunctionCalls(expr.args?.[i] ?? { kind: 'none' }, functions, depth + 1),
    ]));
    return expandStateFunctionCalls(substituteParams(fn.expr, paramExprs), functions, depth + 1);
  }
  const out = { ...expr };
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index', 'body']) {
    if (expr[key]) out[key] = expandStateFunctionCalls(expr[key], functions, depth);
  }
  for (const key of ['elements', 'args']) {
    if (Array.isArray(expr[key])) out[key] = expr[key].map(item => expandStateFunctionCalls(item, functions, depth));
  }
  if (expr.where) {
    const { predicates, error } = wherePredicates(expr.where);
    out.where = error
      ? expandStateFunctionCalls(expr.where, functions, depth)
      : predicates
        .map(p => ({ ...p, rhs: expandStateFunctionCalls(p.rhs, functions, depth) }))
        .map(p => ({ kind: 'compare', op: p.op, left: { kind: 'var', name: p.field }, right: p.rhs }))
        .reduce((acc, node) => (acc === null ? node : { kind: 'binary', op: 'and', left: acc, right: node }), null);
  }
  return out;
}

export function collectCallNames(expr, out = new Set()) {
  if (!expr || typeof expr !== 'object') return out;
  if (expr.kind === 'call') out.add(expr.name);
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index', 'body', 'where']) {
    if (expr[key]) collectCallNames(expr[key], out);
  }
  for (const key of ['elements', 'args']) {
    if (Array.isArray(expr[key])) expr[key].forEach(item => collectCallNames(item, out));
  }
  return out;
}

const SUBSET_KINDS = new Set([
  'number', 'string', 'boolean', 'none', 'var', 'member', 'index',
  'arith', 'neg', 'compare', 'binary', 'not', 'call',
]);

function typesCompatible(actual, expected) {
  if (!actual || !expected || actual.kind === 'unknown' || expected.kind === 'unknown') return true;
  if (isTypeCompatible(actual, expected, { allowNumericPromotion: true, exactScale: false })) return true;
  return isTypeCompatible(expected, actual, { allowNumericPromotion: true, exactScale: false });
}

// Type-check one state-function body in aggregate scope. env:
// { aggName, aliases:Set, stateFields:Map<name,type>,
//   functions:Map<name,{params:[{name,resolvedType}],returnsResolvedType}> }
// Returns diagnostics as message strings; the loader wraps them with
// the declaration's file/code.
export function checkStateFunctionBody(fn, env) {
  const messages = [];
  const report = msg => messages.push(`stateFunction "${fn.name}": ${msg}`);
  const params = new Map((fn.params ?? []).map(p => [p.name, p.resolvedType]));

  const lookupChainType = segs => {
    if (segs.length === 0) return null;
    const [head, ...rest] = segs;
    if (params.has(head)) return traverseRecordType(params.get(head), rest);
    if (env.aliases.has(head) && rest.length > 0) {
      const start = env.stateFields.get(rest[0]);
      return start ? traverseRecordType(start, rest.slice(1)) : null;
    }
    if (env.stateFields.has(head)) return traverseRecordType(env.stateFields.get(head), rest);
    return null;
  };

  function inferVar(expr) {
    const t = lookupChainType([expr.name]);
    if (!t) {
      report(`unknown symbol "${expr.name}" (only state fields of ${env.aggName}, `
        + 'parameters, and sibling state functions are in scope)');
      return UNKNOWN;
    }
    return t;
  }

  function inferMember(expr) {
    const segs = pathSegments(expr);
    if (segs) {
      const t = lookupChainType(segs);
      if (!t) report(`unresolved path "${segs.join('.')}"`);
      return t ?? UNKNOWN;
    }
    const base = infer(expr.object);
    const t = traverseRecordType(base, [expr.field]);
    if (!t && base.kind !== 'unknown') report(`no member "${expr.field}" on ${formatType(base)}`);
    return t ?? UNKNOWN;
  }

  function inferIndex(expr) {
    const colType = infer(expr.collection);
    const idxType = infer(expr.index);
    const elem = elementTypeOf(colType);
    if (colType.kind !== 'unknown' && !elem) {
      report(`indexing requires a Map or Seq, got ${formatType(colType)}`);
      return UNKNOWN;
    }
    if (colType.kind === 'map' && idxType.kind !== 'unknown'
      && !typesCompatible(idxType, colType.key)) {
      report(`map index type ${formatType(idxType)} is incompatible with key type ${formatType(colType.key)}`);
    }
    return elem ?? UNKNOWN;
  }

  function requireNumeric(expr, lt, rt, what) {
    const bad = (lt.kind !== 'unknown' && !isNumericType(lt))
      || (rt && rt.kind !== 'unknown' && !isNumericType(rt));
    if (bad) report(`${what} requires numeric operands, got ${formatType(lt)}${rt ? ` and ${formatType(rt)}` : ''}`);
    return bad;
  }

  function inferArith(expr) {
    const lt = infer(expr.left);
    const rt = infer(expr.right);
    if (requireNumeric(expr, lt, rt, `arithmetic "${expr.op}"`)) return UNKNOWN;
    if (lt.kind === 'decimal' || rt.kind === 'decimal') {
      return { kind: 'decimal', scale: Math.max(lt.scale ?? 2, rt.scale ?? 2) };
    }
    return { kind: 'int' };
  }

  function inferCompare(expr) {
    const lt = infer(expr.left);
    const rt = infer(expr.right);
    if (['<', '<=', '>', '>='].includes(expr.op)) {
      requireNumeric(expr, lt, rt, `ordering comparison "${expr.op}"`);
    } else if (!typesCompatible(lt, rt)) {
      report(`incompatible comparison "${expr.op}" between ${formatType(lt)} and ${formatType(rt)}`);
    }
    return { kind: 'bool' };
  }

  function requireBool(expr, types, what) {
    if (types.some(t => t.kind !== 'unknown' && t.kind !== 'bool')) {
      report(`${what} requires Bool operand(s), got ${types.map(formatType).join(' and ')}`);
    }
    return { kind: 'bool' };
  }

  const LITERAL_TYPES = {
    string: () => ({ kind: 'string' }),
    boolean: () => ({ kind: 'bool' }),
    none: () => ({ kind: 'none' }),
  };

  function inferNeg(expr) {
    const t = infer(expr.argument);
    requireNumeric(expr, t, null, 'negation');
    return isNumericType(t) ? t : UNKNOWN;
  }

  const INFER_BY_KIND = {
    ...LITERAL_TYPES,
    number: e => (e.scale > 0 ? { kind: 'decimal', scale: e.scale } : { kind: 'int' }),
    var: inferVar, member: inferMember, index: inferIndex, arith: inferArith,
    neg: inferNeg, compare: inferCompare, call: inferCall,
    binary: e => requireBool(e, [infer(e.left), infer(e.right)], `"${e.op}"`),
    not: e => requireBool(e, [infer(e.argument)], '"not"'),
  };

  function infer(expr) {
    if (!expr || typeof expr !== 'object') return UNKNOWN;
    if (!SUBSET_KINDS.has(expr.kind)) {
      report(`expression kind "${expr.kind}" is outside the state-function subset `
        + '(arithmetic, comparison, logic, literals, state fields, parameters, '
        + 'member/index access, sum/count/len, sibling state functions)');
      return UNKNOWN;
    }
    return INFER_BY_KIND[expr.kind]?.(expr) ?? UNKNOWN;
  }

  function inferCall(expr) {
    if (AGGREGATE_CALLS.has(expr.name)) {
      return checkAggregateCall(expr, lookupChainType, report, (pred, fieldType) => {
        const rhsType = infer(pred.rhs);
        if (!typesCompatible(rhsType, fieldType)) {
          report(`sum() where field "${pred.field}" (${formatType(fieldType)}) compared `
            + `against incompatible ${formatType(rhsType)}`);
        }
      });
    }
    const callee = env.functions.get(expr.name);
    if (!callee) {
      report(`unknown call "${expr.name}()" (only sum/count/len and sibling state functions may be called)`);
      (expr.args ?? []).forEach(infer);
      return UNKNOWN;
    }
    if (expr.where) report(`state function call "${expr.name}()" does not take a where clause`);
    const expected = callee.params ?? [];
    if ((expr.args ?? []).length !== expected.length) {
      report(`"${expr.name}()" takes ${expected.length} argument(s), got ${(expr.args ?? []).length}`);
    }
    (expr.args ?? []).forEach((arg, i) => {
      const argType = infer(arg);
      const paramType = expected[i]?.resolvedType;
      if (paramType && !typesCompatible(argType, paramType)) {
        report(`"${expr.name}()" argument ${expected[i].name} expects ${formatType(paramType)}, got ${formatType(argType)}`);
      }
    });
    return callee.returnsResolvedType ?? UNKNOWN;
  }

  const bodyType = infer(fn.expr);
  const declared = fn.returnsResolvedType;
  if (declared && bodyType.kind !== 'unknown' && !typesCompatible(bodyType, declared)) {
    report(`body has type ${formatType(bodyType)} but returns declares ${formatType(declared)}`);
  }
  return messages;
}
