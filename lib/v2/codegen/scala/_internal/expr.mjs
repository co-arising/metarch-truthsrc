// Scala expression & type lowering helpers extracted from codegen/scala.mjs (#19, OPT-C2).
import { EMPTY_NOMINAL_INDEX, scalaTypeOf as canonicalScalaTypeOf } from '../../scala-type-system.mjs';

export function scalaTypeOf(rt) {
  return canonicalScalaTypeOf(rt, EMPTY_NOMINAL_INDEX, {
    seqType: 'Seq',
    unknownFallback: 'Any',
    uncheckedRecord: true,
  });
}

function scalaExplicitDefault(rt, defaultValue) {
  if (rt?.kind === 'optional') {
    if (defaultValue === null || defaultValue === 'null' || defaultValue === 'none') return 'None';
    return `Some(${scalaDefaultOf({ resolvedType: rt.element, defaultValue })})`;
  }
  if (rt?.kind === 'map') return `Map.empty[String, ${scalaTypeOf(rt.value)}]`;
  if (rt?.kind === 'decimal') return `BigDecimal(${JSON.stringify(String(defaultValue))})`;
  if (rt?.kind === 'int') return `${Number(defaultValue)}L`;
  return JSON.stringify(defaultValue);
}

export function scalaDefaultOf(field) {
  const rt = field.resolvedType;
  if (field.defaultValue !== undefined) return scalaExplicitDefault(rt, field.defaultValue);
  switch (rt?.kind) {
    case 'int': return '0L';
    case 'bool': return 'false';
    case 'string': return '""';
    case 'decimal': return 'BigDecimal("0.00")';
    case 'map': return `Map.empty[String, ${scalaTypeOf(rt.value)}]`;
    case 'optional': return 'None';
    case 'sequence': return 'Seq.empty';
    case 'record': {
      const args = Object.values(rt.fields ?? {}).map(v => scalaDefaultOf({ resolvedType: v })).join(', ');
      return `${rt.typeName}(${args})`;
    }
    default: return '""';
  }
}

function walkRecordFields(startType, fields) {
  let t = startType;
  for (const f of fields) t = t?.fields?.[f] ?? null;
  return t;
}

function resolveMemberExprType(expr, env) {
  const segs = [];
  let cur = expr;
  while (cur.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  if (cur.kind !== 'var') return null;
  segs.unshift(cur.name);
  if (env.aliases.has(segs[0]) && segs.length > 1) {
    return walkRecordFields(env.stateTypes.get(segs[1]) ?? null, segs.slice(2));
  }
  return walkRecordFields(env.paramTypes.get(segs[0]) ?? null, segs.slice(1));
}

function resolveExprType(expr, env) {
  if (!expr) return null;
  if (expr.kind === 'var') return env.paramTypes.get(expr.name) ?? null;
  if (expr.kind === 'member') return resolveMemberExprType(expr, env);
  if (expr.kind === 'index') {
    const colType = resolveExprType(expr.collection, env);
    return colType?.kind === 'map' ? colType.value : null;
  }
  return null;
}

function isNumericExpr(expr, env) {
  if (!expr) return false;
  if (expr.kind === 'number' || expr.kind === 'arith' || expr.kind === 'neg') return true;
  const t = resolveExprType(expr, env);
  const base = t?.kind === 'optional' ? t.element : t;
  return base?.kind === 'int' || base?.kind === 'decimal';
}

export function defaultScalaFallbackForType(rt) {
  if (!rt || typeof rt !== 'object') return '""';
  switch (rt.kind) {
    case 'int': return '0L';
    case 'decimal': return 'BigDecimal("0")';
    case 'bool': return 'false';
    case 'string': return '""';
    case 'optional': return 'None';
    case 'sequence': return 'Seq.empty';
    case 'map': return 'Map.empty';
    default: return '""';
  }
}

function unwrapOptionalValScala(expr, env) {
  const val = compileValScala(expr, env);
  const t = resolveExprType(expr, env);
  if (t?.kind === 'optional' && expr?.kind !== 'none' && !/\.getOrElse\([^)]*\)$/u.test(val)) {
    return `${val}.getOrElse(${defaultScalaFallbackForType(t.element)})`;
  }
  return val;
}

export function compilePathScala(expr, env) {
  const segs = [];
  let cur = expr;
  while (cur.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  if (cur.kind !== 'var') return '""';
  segs.unshift(cur.name);
  if (env.aliases.has(segs[0]) && segs.length > 1) {
    return `state.${segs.slice(1).join('.')}`;
  }
  if (env.paramPrefix) return `${env.paramPrefix}.${segs.join('.')}`;
  return segs.join('.');
}

function isIntExprScala(expr, env) {
  if (!expr) return false;
  if (expr.kind === 'number') return !expr.scale || expr.scale === 0;
  if (expr.kind === 'neg') return isIntExprScala(expr.argument, env);
  if (expr.kind === 'arith') return isIntExprScala(expr.left, env) && isIntExprScala(expr.right, env);
  if (expr.kind === 'call') return expr.name === 'count' || expr.name === 'len';
  const t = resolveExprType(expr, env);
  const base = t?.kind === 'optional' ? t.element : t;
  return base?.kind === 'int';
}

function compileIntScala(expr, env) {
  if (expr.kind === 'number') {
    return `${expr.value}L`;
  }
  if (expr.kind === 'neg') {
    return `(-(${compileIntScala(expr.argument, env)}))`;
  }
  if (expr.kind === 'arith') {
    return `(${compileIntScala(expr.left, env)} ${expr.op} ${compileIntScala(expr.right, env)})`;
  }
  if (expr.kind === 'index') {
    const col = compilePathScala(expr.collection, env);
    const key = compileValScala(expr.index, env);
    return `${col}.getOrElse(${key}, 0L)`;
  }
  return unwrapOptionalValScala(expr, env);
}

function compileNumScala(expr, env) {
  if (expr.kind === 'number') {
    return `BigDecimal(${JSON.stringify(String(expr.value))})`;
  }
  if (expr.kind === 'neg') {
    return `(-(${compileNumScala(expr.argument, env)}))`;
  }
  if (expr.kind === 'arith') {
    return `(${compileNumScala(expr.left, env)} ${expr.op} ${compileNumScala(expr.right, env)})`;
  }
  if (expr.kind === 'index') {
    const col = compilePathScala(expr.collection, env);
    const key = compileValScala(expr.index, env);
    const colType = resolveExprType(expr.collection, env);
    if (colType?.value?.kind === 'int') {
      return `BigDecimal(${col}.getOrElse(${key}, 0L))`;
    }
    return `${col}.getOrElse(${key}, BigDecimal("0"))`;
  }
  const t = resolveExprType(expr, env);
  const base = t?.kind === 'optional' ? t.element : t;
  const val = t?.kind === 'optional' ? unwrapOptionalValScala(expr, env) : compileValScala(expr, env);
  if (base?.kind === 'int') return `BigDecimal(${val})`;
  return val;
}

function compileIndexValScala(expr, env) {
  const col = compilePathScala(expr.collection, env);
  const key = compileValScala(expr.index, env);
  const valKind = resolveExprType(expr.collection, env)?.value?.kind;
  let fallback = '""';
  if (valKind === 'decimal') fallback = 'BigDecimal("0")';
  else if (valKind === 'int') fallback = '0L';
  return `${col}.getOrElse(${key}, ${fallback})`;
}

function compileCallValScala(expr, env) {
  if (expr.name === 'count' || expr.name === 'len') {
    return `${compileValScala(expr.args[0], env)}.size.toLong`;
  }
  if (expr.name === 'sum') {
    return `${compileValScala(expr.args[0], env)}.foldLeft(BigDecimal("0.00"))((a, b) => a + BigDecimal(b.toString))`;
  }
  return `${expr.name}(${expr.args.map(a => compileValScala(a, env)).join(', ')})`;
}

export function compileValScala(expr, env) {
  if (!expr) return '""';
  switch (expr.kind) {
    case 'boolean': return expr.value ? 'true' : 'false';
    case 'none': return 'None';
    case 'string': return JSON.stringify(expr.value);
    case 'number': return expr.scale > 0 ? `BigDecimal(${JSON.stringify(String(expr.value))})` : `${expr.value}L`;
    case 'var':
      return env.paramPrefix && env.paramTypes.has(expr.name) ? `${env.paramPrefix}.${expr.name}` : expr.name;
    case 'member': return compilePathScala(expr, env);
    case 'index': return compileIndexValScala(expr, env);
    case 'arith':
    case 'neg':
      return isIntExprScala(expr, env) ? compileIntScala(expr, env) : compileNumScala(expr, env);
    case 'call': return compileCallValScala(expr, env);
    default: return compileBoolScala(expr, env);
  }
}

export function compileAssignValScala(expr, targetType, env) {
  if (expr?.kind === 'none') return 'None';
  if (!targetType) return compileValScala(expr, env);
  if (targetType.kind === 'optional') {
    const exprType = resolveExprType(expr, env);
    if (exprType?.kind === 'optional') {
      return compileValScala(expr, env);
    }
    return `Some(${compileAssignValScala(expr, targetType.element, env)})`;
  }
  if (targetType.kind === 'int') {
    if (isIntExprScala(expr, env)) return compileIntScala(expr, env);
    const exprType = resolveExprType(expr, env);
    if (expr.kind === 'arith' || expr.kind === 'neg' || exprType?.kind === 'decimal') {
      return `(${compileNumScala(expr, env)}).toLong`;
    }
    return compileValScala(expr, env);
  }
  if (targetType.kind === 'decimal') {
    return compileNumScala(expr, env);
  }
  return compileValScala(expr, env);
}

function compileCompareScala(expr, env) {
  if (expr.left.kind === 'none' || expr.right.kind === 'none') {
    return `(${compileValScala(expr.left, env)} ${expr.op} ${compileValScala(expr.right, env)})`;
  }
  if (isNumericExpr(expr.left, env) || isNumericExpr(expr.right, env)) {
    return `(${compileNumScala(expr.left, env)} ${expr.op} ${compileNumScala(expr.right, env)})`;
  }
  const lt = resolveExprType(expr.left, env);
  const rt = resolveExprType(expr.right, env);
  const lStr = lt?.kind === 'optional' && rt?.kind !== 'optional' ? unwrapOptionalValScala(expr.left, env) : compileValScala(expr.left, env);
  const rStr = rt?.kind === 'optional' && lt?.kind !== 'optional' ? unwrapOptionalValScala(expr.right, env) : compileValScala(expr.right, env);
  return `(${lStr} ${expr.op} ${rStr})`;
}

function compileInScala(expr, env) {
  if (expr.target.kind === 'interval') {
    const el = compileNumScala(expr.element, env);
    const min = compileNumScala(expr.target.min, env);
    const max = compileNumScala(expr.target.max, env);
    const loOp = expr.target.leftInclusive ? '>=' : '>';
    const hiOp = expr.target.rightInclusive ? '<=' : '<';
    return `((${el} ${loOp} ${min}) && (${el} ${hiOp} ${max}))`;
  }
  if (expr.target.kind === 'set') {
    const el = unwrapOptionalValScala(expr.element, env);
    const items = expr.target.elements.map(e => compileValScala(e, env)).join(', ');
    return `Set(${items}).contains(${el})`;
  }
  const col = compilePathScala(expr.target, env);
  const key = unwrapOptionalValScala(expr.element, env);
  return `${col}.contains(${key})`;
}

export function compileBoolScala(expr, env) {
  if (!expr) return 'true';
  switch (expr.kind) {
    case 'boolean': return expr.value ? 'true' : 'false';
    case 'not': return `!(${compileBoolScala(expr.argument, env)})`;
    case 'binary': {
      const op = expr.op === 'and' ? '&&' : '||';
      return `(${compileBoolScala(expr.left, env)} ${op} ${compileBoolScala(expr.right, env)})`;
    }
    case 'compare': return compileCompareScala(expr, env);
    case 'in': return compileInScala(expr, env);
    case 'emptiness': {
      const target = compileValScala(expr.target, env);
      return expr.check === 'empty' ? `${target}.isEmpty` : `${target}.nonEmpty`;
    }
    case 'quantifier': {
      const col = compileValScala(expr.collection, env);
      const innerEnv = { ...env, paramTypes: new Map(env.paramTypes) };
      innerEnv.paramTypes.delete(expr.variable);
      const body = compileBoolScala(expr.body, innerEnv);
      const method = expr.quantifier === 'forall' ? 'forall' : 'exists';
      return `${col}.${method}(${expr.variable} => ${body})`;
    }
    default:
      return compileValScala(expr, env);
  }
}

export function findMapIndexVar(expr) {
  if (!expr || typeof expr !== 'object') return null;
  if (expr.kind === 'index' && expr.index?.kind === 'var') {
    return { mapExpr: expr.collection, indexVar: expr.index.name };
  }
  for (const k of ['left', 'right', 'argument', 'element', 'target', 'min', 'max']) {
    const found = findMapIndexVar(expr[k]);
    if (found) return found;
  }
  return null;
}
