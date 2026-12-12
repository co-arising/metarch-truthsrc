// Algebraic Boolean Simplifier (NNF + De Morgan + Comparison Flip) & Clean Scala Renderer
// for bridging co-arising 2.0 EARS AST -> 1.0 strict-governance Scala emitters.
// Eliminates double negations such as `!((!(A) || B))` or `!((x > 0))` into idiomatic Scala:
//   - `not (not X)`            -> `X`
//   - `not (a > b)`            -> `a <= b` (and all 6 comparison operators)
//   - `not (A and B)`          -> `(not A) or (not B)`
//   - `not (A or B)`           -> `(not A) and (not B)` (turns `!(!A || B)` into `A && !B`)
//   - `not (isEmpty)`          -> `nonEmpty` (and vice versa)

import { parseSumShape, wherePredicates } from '../../../ears/state-functions.mjs';

const FLIP_COMPARE_OP = Object.freeze({
  '>': '<=',
  '>=': '<',
  '<': '>=',
  '<=': '>',
  '==': '!=',
  '!=': '==',
});

function simplifyBinaryExpr(expr, negate) {
  let op = expr.op;
  if (negate) op = expr.op === 'and' ? 'or' : 'and';
  const left = simplifyBoolExpr(expr.left, negate);
  const right = simplifyBoolExpr(expr.right, negate);
  const identity = op === 'and';
  if (left.kind === 'boolean') return left.value === identity ? right : { kind: 'boolean', value: !identity };
  if (right.kind === 'boolean') return right.value === identity ? left : { kind: 'boolean', value: !identity };
  return { kind: 'binary', op, left, right };
}

function simplifyInExpr(expr, negate) {
  if (negate && expr.target?.kind === 'interval') {
    const loNeg = {
      kind: 'compare',
      op: expr.target.leftInclusive ? '<' : '<=',
      left: expr.element,
      right: expr.target.min,
    };
    const hiNeg = {
      kind: 'compare',
      op: expr.target.rightInclusive ? '>' : '>=',
      left: expr.element,
      right: expr.target.max,
    };
    return { kind: 'binary', op: 'or', left: loNeg, right: hiNeg };
  }
  return negate ? { kind: 'not', argument: expr } : expr;
}

/**
 * Push negations inward into Negation Normal Form (NNF) and eliminate double negations.
 */
export function simplifyBoolExpr(expr, negate = false) {
  if (!expr || typeof expr !== 'object') return expr;
  switch (expr.kind) {
    case 'boolean':
      return { kind: 'boolean', value: negate ? !expr.value : expr.value };
    case 'not':
      return simplifyBoolExpr(expr.argument, !negate);
    case 'binary':
      return simplifyBinaryExpr(expr, negate);
    case 'compare':
      return negate && Object.hasOwn(FLIP_COMPARE_OP, expr.op)
        ? { ...expr, op: FLIP_COMPARE_OP[expr.op] }
        : expr;
    case 'emptiness':
      return negate ? { ...expr, check: expr.check === 'empty' ? 'nonempty' : 'empty' } : expr;
    case 'quantifier': {
      let quantifier = expr.quantifier;
      if (negate) quantifier = expr.quantifier === 'forall' ? 'exists' : 'forall';
      return { ...expr, quantifier, body: simplifyBoolExpr(expr.body, negate) };
    }
    case 'in':
      return simplifyInExpr(expr, negate);
    default:
      return negate ? { kind: 'not', argument: expr } : expr;
  }
}

function stepFieldType(t, field) {
  if (!t || typeof t !== 'object') return null;
  const rec = t.kind === 'optional' ? t.element : t;
  return rec?.fields?.[field] ?? null;
}

function stepFieldChain(startType, fields) {
  let t = startType;
  for (const f of fields) t = stepFieldType(t, f);
  return t;
}

function resolveMemberExprType(expr, env) {
  const segs = [];
  let cur = expr;
  while (cur.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  if (cur.kind === 'index') return stepFieldChain(resolveExprType(cur, env), segs);
  if (cur.kind !== 'var') return null;
  segs.unshift(cur.name);
  if (env.boundVars?.has(segs[0])) {
    return stepFieldChain(env.boundVarTypes?.get(segs[0]) ?? null, segs.slice(1));
  }
  if (env.aliases.has(segs[0]) && segs.length > 1) {
    return stepFieldChain(env.stateTypes.get(segs[1]) ?? null, segs.slice(2));
  }
  if (!env.paramTypes.has(segs[0]) && env.stateTypes.has(segs[0])) {
    return stepFieldChain(env.stateTypes.get(segs[0]) ?? null, segs.slice(1));
  }
  return stepFieldChain(env.paramTypes.get(segs[0]) ?? null, segs.slice(1));
}

// Summand type of a sum(...) call: sequence element, map value, or the
// projected record field for sum(map.values.field [where ...]).
function sumSummandType(expr, env) {
  const shape = parseSumShape(expr);
  if (shape.error || !shape.collection) return null;
  const colType = resolveExprType(shape.collection, env);
  if (!colType) return null;
  if (shape.valuesForm) {
    if (colType.kind !== 'map') return null;
    return shape.projection?.length
      ? stepFieldChain(colType.value, shape.projection)
      : colType.value;
  }
  return colType.kind === 'sequence' ? colType.element : null;
}

function resolveExprType(expr, env) {
  if (!expr) return null;
  switch (expr.kind) {
    case 'var':
      if (env.boundVarTypes?.has(expr.name)) return env.boundVarTypes.get(expr.name);
      return env.paramTypes.get(expr.name) ?? env.stateTypes.get(expr.name) ?? null;
    case 'member':
      return resolveMemberExprType(expr, env);
    case 'call': {
      if (expr.name === 'count' || expr.name === 'len') return { kind: 'int' };
      if (expr.name === 'sum') return sumSummandType(expr, env);
      const fn = env.stateFunctions?.get(expr.name);
      return fn ? (fn.returnsResolvedType ?? null) : null;
    }
    case 'index': {
      const colType = resolveExprType(expr.collection, env);
      return colType?.kind === 'map' ? colType.value : null;
    }
    default:
      return null;
  }
}

function isNumericExpr(expr, env) {
  if (!expr) return false;
  if (expr.kind === 'number' || expr.kind === 'arith' || expr.kind === 'neg') return true;
  const t = resolveExprType(expr, env);
  const base = t?.kind === 'optional' ? t.element : t;
  return base?.kind === 'int' || base?.kind === 'decimal';
}

function isIntExpr(expr, env) {
  if (!expr) return false;
  if (expr.kind === 'number') return !expr.scale || expr.scale === 0;
  if (expr.kind === 'neg') return isIntExpr(expr.argument, env);
  if (expr.kind === 'arith') return isIntExpr(expr.left, env) && isIntExpr(expr.right, env);
  const t = resolveExprType(expr, env);
  const base = t?.kind === 'optional' ? t.element : t;
  return base?.kind === 'int';
}

function unwrapOptionalValScala(expr, env) {
  const val = renderValScala(expr, env);
  const t = resolveExprType(expr, env);
  if (t?.kind === 'optional' && expr?.kind !== 'none' && !val.endsWith(')')) {
    return `${val}.getOrElse(${defaultScalaFallbackForType(t.element)})`;
  }
  if (t?.kind === 'optional' && expr?.kind !== 'none' && !/\.getOrElse\([^)]*\)$/u.test(val)) {
    return `${val}.getOrElse(${defaultScalaFallbackForType(t.element)})`;
  }
  return val;
}

function defaultScalaFallbackForType(rt) {
  if (!rt || typeof rt !== 'object') return '""';
  switch (rt.kind) {
    case 'int': return '0L';
    case 'decimal': return 'BigDecimal("0")';
    case 'bool': return 'false';
    case 'string': return '""';
    case 'optional': return 'None';
    case 'sequence': return 'Vector.empty';
    case 'map': return 'Map.empty';
    default: return '""';
  }
}

function chainMemberAccessScala(baseExpr, baseType, fields, startInOption = false) {
  let acc = baseExpr;
  let curType = baseType;
  let inOption = startInOption;
  for (const f of fields) {
    const nextType = stepFieldType(curType, f);
    if (inOption || curType?.kind === 'optional') {
      const op = nextType?.kind === 'optional' ? 'flatMap' : 'map';
      acc = `${acc}.${op}(_.${f})`;
      inOption = true;
    } else {
      acc = `${acc}.${f}`;
    }
    curType = nextType;
  }
  if (inOption) {
    const fallback = defaultScalaFallbackForType(curType);
    return `${acc}.getOrElse(${fallback})`;
  }
  return acc;
}

function renderIndexedScala(expr, env) {
  const segs = [];
  let cur = expr;
  while (cur?.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  const indices = [];
  const innerIndexNode = cur;
  while (cur?.kind === 'index') {
    indices.unshift(cur.index);
    cur = cur.collection;
  }
  const base = renderPathScala(cur, env);
  let acc = `${base}.get(${renderValScala(indices[0], env)})`;
  for (let i = 1; i < indices.length; i += 1) {
    acc = `${acc}.flatMap(_.get(${renderValScala(indices[i], env)}))`;
  }
  const idxValType = resolveExprType(innerIndexNode, env);
  if (segs.length > 0) {
    return chainMemberAccessScala(acc, idxValType, segs, true);
  }
  const leafType = resolveExprType(expr, env);
  return `${acc}.getOrElse(${defaultScalaFallbackForType(leafType)})`;
}

function renderStateRootScala(segs, env) {
  if (env.aliases.has(segs[0]) && segs.length > 1) {
    const rootType = env.stateTypes.get(segs[1]) ?? null;
    // H-12 sealed phase/status: guards compare the wire value; the sealed
    // type itself never equals a bare string literal.
    if (segs.length === 2 && rootType?.sealedEnum) return `state.${segs[1]}.wire`;
    return chainMemberAccessScala(`state.${segs[1]}`, rootType, segs.slice(2), false);
  }
  if (!env.paramTypes.has(segs[0]) && env.stateTypes.has(segs[0])) {
    return chainMemberAccessScala(`state.${segs[0]}`, env.stateTypes.get(segs[0]) ?? null, segs.slice(1), false);
  }
  return null;
}

export function renderPathScala(expr, env) {
  const segs = [];
  let cur = expr;
  while (cur.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  if (cur.kind === 'index') {
    return renderIndexedScala(expr, env);
  }
  if (cur.kind !== 'var') return '""';
  segs.unshift(cur.name);
  if (env.boundVars?.has(segs[0])) {
    const rootType = env.boundVarTypes?.get(segs[0]) ?? null;
    return chainMemberAccessScala(segs[0], rootType, segs.slice(1), false);
  }
  const stateRoot = renderStateRootScala(segs, env);
  if (stateRoot !== null) return stateRoot;
  const rootExpr = env.paramPrefix
    ? `${env.paramPrefix}.${env.paramPaths?.get(segs[0]) ?? segs[0]}`
    : segs[0];
  const rootType = env.paramTypes.get(segs[0]) ?? null;
  return chainMemberAccessScala(rootExpr, rootType, segs.slice(1), false);
}

function renderIntScala(expr, env) {
  if (expr.kind === 'number') return `${expr.value}L`;
  if (expr.kind === 'neg') return `(-${renderIntScala(expr.argument, env)})`;
  if (expr.kind === 'arith') return `(${renderIntScala(expr.left, env)} ${expr.op} ${renderIntScala(expr.right, env)})`;
  if (expr.kind === 'index') {
    return renderIndexedScala(expr, env);
  }
  return unwrapOptionalValScala(expr, env);
}

function renderNumScala(expr, env) {
  if (expr.kind === 'number') return `BigDecimal(${JSON.stringify(String(expr.value))})`;
  if (expr.kind === 'neg') return `(-${renderNumScala(expr.argument, env)})`;
  if (expr.kind === 'arith') return `(${renderNumScala(expr.left, env)} ${expr.op} ${renderNumScala(expr.right, env)})`;
  if (expr.kind === 'index') {
    const t = resolveExprType(expr, env);
    const val = renderIndexedScala(expr, env);
    return t?.kind === 'int' ? `BigDecimal(${val})` : val;
  }
  const t = resolveExprType(expr, env);
  const base = t?.kind === 'optional' ? t.element : t;
  const val = t?.kind === 'optional' ? unwrapOptionalValScala(expr, env) : renderValScala(expr, env);
  if (base?.kind === 'int') return `BigDecimal(${val})`;
  return val;
}

const BOOL_EXPR_KINDS = new Set(['binary', 'not', 'compare', 'in', 'emptiness', 'quantifier']);

function renderSumScala(expr, env) {
  const shape = parseSumShape(expr);
  const summand = sumSummandType(expr, env);
  const base = summand?.kind === 'optional' ? summand.element : summand;
  const zero = base?.kind === 'int' ? '0L' : 'BigDecimal("0")';
  if (shape.error || !shape.collection) {
    return `${renderValScala(expr.args[0], env)}.foldLeft(${zero})((a, b) => a + b)`;
  }
  const collection = renderValScala(shape.collection, env);
  if (!shape.valuesForm) {
    return `${collection}.foldLeft(${zero})(_ + _)`;
  }
  const colType = resolveExprType(shape.collection, env);
  const valueType = colType?.kind === 'map' ? colType.value : null;
  let acc = `${collection}.values`;
  const { predicates } = wherePredicates(shape.where);
  if (predicates?.length) {
    const cond = predicates
      .map(pred => `${chainMemberAccessScala('v', valueType, [pred.field])} ${pred.op} ${renderValScala(pred.rhs, env)}`)
      .join(' && ');
    acc = `${acc}.filter(v => ${cond})`;
  }
  if (shape.projection?.length) {
    const fieldAccess = chainMemberAccessScala('v', valueType, shape.projection);
    return `${acc}.foldLeft(${zero})((acc, v) => acc + ${fieldAccess})`;
  }
  return `${acc}.foldLeft(${zero})(_ + _)`;
}

function renderCallScala(expr, env) {
  if (expr.name === 'count' || expr.name === 'len') {
    const shape = parseSumShape(expr);
    if (!shape.error && shape.valuesForm && shape.collection) {
      return `${renderValScala(shape.collection, env)}.values.size.toLong`;
    }
    return `${renderValScala(expr.args[0], env)}.size.toLong`;
  }
  if (expr.name === 'sum') return renderSumScala(expr, env);
  const fn = env.stateFunctions?.get(expr.name);
  if (fn) {
    const args = (expr.args ?? []).map(a => renderValScala(a, env)).join(', ');
    const qualifier = env.stateFunctionsObject ? `${env.stateFunctionsObject}.` : '';
    return `${qualifier}${expr.name}(state${args ? `, ${args}` : ''})`;
  }
  return `${expr.name}(${expr.args.map(a => renderValScala(a, env)).join(', ')})`;
}

function renderLiteralValScala(expr) {
  if (expr.kind === 'boolean') return expr.value ? 'true' : 'false';
  if (expr.kind === 'none') return 'None';
  if (expr.kind === 'string') return JSON.stringify(expr.value);
  return expr.scale > 0 ? `BigDecimal(${JSON.stringify(String(expr.value))})` : `${expr.value}L`;
}

function renderVarScala(expr, env) {
  // paramPaths: participant event fields live inside the domain
  // reservation (event.reservation.amount), never flat on the event.
  if (env.paramPrefix && env.paramPaths?.has(expr.name)) return `${env.paramPrefix}.${env.paramPaths.get(expr.name)}`;
  if (env.paramPrefix && env.paramTypes.has(expr.name)) return `${env.paramPrefix}.${expr.name}`;
  if (!env.paramTypes.has(expr.name) && !env.boundVars?.has(expr.name) && env.stateTypes.has(expr.name)) {
    return `state.${expr.name}`;
  }
  return expr.name;
}

export function renderValScala(expr, env) {
  if (!expr) return '""';
  if (BOOL_EXPR_KINDS.has(expr.kind)) return renderCleanBoolScala(expr, env);
  switch (expr.kind) {
    case 'boolean':
    case 'none':
    case 'string':
    case 'number':
      return renderLiteralValScala(expr);
    case 'var': return renderVarScala(expr, env);
    case 'member': return renderPathScala(expr, env);
    case 'index': return renderIndexedScala(expr, env);
    case 'arith':
    case 'neg':
      return isIntExpr(expr, env) ? renderIntScala(expr, env) : renderNumScala(expr, env);
    case 'call': return renderCallScala(expr, env);
    case 'host':
      return `hosts.${expr.name}(${(expr.args ?? []).map(a => renderValScala(a, env)).join(', ')})`;
    default:
      throw new Error(`Unsupported EARS expression kind in renderValScala: ${expr?.kind}`);
  }
}

export function renderAssignValScala(expr, targetType, env, fieldName = null) {
  if (targetType?.sealedEnum && fieldName) {
    const typeName = fieldName[0].toUpperCase() + fieldName.slice(1);
    return `${typeName}.fromWire(${renderValScala(expr, env)}).getOrElse(state.${fieldName})`;
  }
  if (expr?.kind === 'none') return 'None';
  if (!targetType) return renderValScala(expr, env);
  if (targetType.kind === 'optional') {
    const exprType = resolveExprType(expr, env);
    if (exprType?.kind === 'optional') return renderValScala(expr, env);
    return `Some(${renderAssignValScala(expr, targetType.element, env)})`;
  }
  if (targetType.kind === 'int') {
    if (isIntExpr(expr, env)) return renderIntScala(expr, env);
    const exprType = resolveExprType(expr, env);
    if (expr.kind === 'arith' || expr.kind === 'neg' || exprType?.kind === 'decimal') {
      return `(${renderNumScala(expr, env)}).toLong`;
    }
    return renderValScala(expr, env);
  }
  if (targetType.kind === 'decimal') return renderNumScala(expr, env);
  return renderValScala(expr, env);
}

function renderCompareScala(expr, env, parentPrec) {
  let rendered;
  if (expr.left.kind === 'none' || expr.right.kind === 'none') {
    rendered = `${renderValScala(expr.left, env)} ${expr.op} ${renderValScala(expr.right, env)}`;
  } else if (isIntExpr(expr.left, env) && isIntExpr(expr.right, env)) {
    rendered = `${renderIntScala(expr.left, env)} ${expr.op} ${renderIntScala(expr.right, env)}`;
  } else if (isNumericExpr(expr.left, env) || isNumericExpr(expr.right, env)) {
    rendered = `${renderNumScala(expr.left, env)} ${expr.op} ${renderNumScala(expr.right, env)}`;
  } else {
    const lt = resolveExprType(expr.left, env);
    const rt = resolveExprType(expr.right, env);
    const lStr = lt?.kind === 'optional' && rt?.kind !== 'optional' ? unwrapOptionalValScala(expr.left, env) : renderValScala(expr.left, env);
    const rStr = rt?.kind === 'optional' && lt?.kind !== 'optional' ? unwrapOptionalValScala(expr.right, env) : renderValScala(expr.right, env);
    rendered = `${lStr} ${expr.op} ${rStr}`;
  }
  return parentPrec > 2 ? `(${rendered})` : rendered;
}

function renderInScala(expr, env, parentPrec) {
  if (expr.target.kind === 'interval') {
    const el = renderNumScala(expr.element, env);
    const min = renderNumScala(expr.target.min, env);
    const max = renderNumScala(expr.target.max, env);
    const loOp = expr.target.leftInclusive ? '>=' : '>';
    const hiOp = expr.target.rightInclusive ? '<=' : '<';
    const combined = `${el} ${loOp} ${min} && ${el} ${hiOp} ${max}`;
    return parentPrec > 2 ? `(${combined})` : combined;
  }
  if (expr.target.kind === 'set') {
    if ((expr.target.elements ?? []).length === 0) return 'false';
    const el = unwrapOptionalValScala(expr.element, env);
    const items = expr.target.elements.map(e => renderValScala(e, env)).join(', ');
    return `Set(${items}).contains(${el})`;
  }
  return `${renderPathScala(expr.target, env)}.contains(${unwrapOptionalValScala(expr.element, env)})`;
}

function renderQuantifierScala(expr, env) {
  const col = renderValScala(expr.collection, env);
  const colType = resolveExprType(expr.collection, env);
  const boundVars = new Set(env.boundVars ?? []);
  boundVars.add(expr.variable);
  const boundVarTypes = new Map(env.boundVarTypes ?? []);
  if (colType?.element) boundVarTypes.set(expr.variable, colType.element);
  const innerEnv = { ...env, paramTypes: new Map(env.paramTypes), boundVars, boundVarTypes };
  innerEnv.paramTypes.delete(expr.variable);
  const body = renderSimplifiedBool(expr.body, innerEnv, 0);
  const method = expr.quantifier === 'forall' ? 'forall' : 'exists';
  return `${col}.${method}(${expr.variable} => ${body})`;
}

/**
 * Render an already-simplified boolean EARS AST to clean, idiomatic Scala with minimal parentheses.
 */
function renderSimplifiedBool(expr, env, parentPrec = 0) {
  if (!expr) return 'true';
  switch (expr.kind) {
    case 'boolean': return expr.value ? 'true' : 'false';
    case 'not': {
      const inner = renderSimplifiedBool(expr.argument, env, 3);
      return expr.argument.kind === 'binary' || expr.argument.kind === 'compare'
        ? `!(${inner})`
        : `!${inner}`;
    }
    case 'binary': {
      const prec = expr.op === 'and' ? 2 : 1;
      const op = expr.op === 'and' ? '&&' : '||';
      const combined = `${renderSimplifiedBool(expr.left, env, prec)} ${op} ${renderSimplifiedBool(expr.right, env, prec)}`;
      return prec < parentPrec ? `(${combined})` : combined;
    }
    case 'compare':
      return renderCompareScala(expr, env, parentPrec);
    case 'in':
      return renderInScala(expr, env, parentPrec);
    case 'emptiness': {
      const target = renderValScala(expr.target, env);
      return expr.check === 'empty' ? `${target}.isEmpty` : `${target}.nonEmpty`;
    }
    case 'quantifier':
      return renderQuantifierScala(expr, env);
    default:
      return renderValScala(expr, env);
  }
}

export function renderCleanBoolScala(expr, env) {
  return renderSimplifiedBool(simplifyBoolExpr(expr, false), env, 0);
}
