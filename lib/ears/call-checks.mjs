// Call-expression typing for the EARS binder: aggregate calls
// (sum/count/len, fail-closed shapes) and state derived-function
// calls (arity/argument types); unknown calls fail closed inside
// invariant axioms. Split from binder.mjs (module-shape ratchet).
import { formatType, isTypeCompatible } from './type-compat.mjs';
import { AGGREGATE_CALLS, checkAggregateCall } from './state-functions.mjs';

export function inferCallExprType(expr, lookupChainType, externDefs, ctx = null) {
  if (AGGREGATE_CALLS.has(expr.name)) {
    // No silent decimal fallback: a malformed sum() is unknown-typed
    // here and reported by checkExprKindSpecific.
    return checkAggregateCall(expr, lookupChainType, () => {});
  }
  const fn = ctx?.stateFunctions?.get(expr.name);
  if (fn) return fn.returnsResolvedType ?? { kind: 'unknown' };
  return { kind: 'unknown' };
}


export function checkCallExprTypes(expr, lookupChainType, diagnostics, span, ctx) {
  const report = message => diagnostics.push({
    severity: 'error', code: 'EARS_TYPE_MISMATCH', span, message,
  });
  if (AGGREGATE_CALLS.has(expr.name)) {
    checkAggregateCall(expr, lookupChainType, report, (pred, fieldType) => {
      const rhsType = ctx.inferExprType(pred.rhs, lookupChainType, ctx.externDefs ?? null, ctx);
      if (rhsType.kind !== 'unknown'
        && !isTypeCompatible(rhsType, fieldType, { allowNumericPromotion: true, exactScale: false })
        && !isTypeCompatible(fieldType, rhsType, { allowNumericPromotion: true, exactScale: false })) {
        report(`sum() where field "${pred.field}" (${formatType(fieldType)}) compared `
          + `against incompatible ${formatType(rhsType)}`);
      }
    });
    return;
  }
  const fn = ctx.stateFunctions?.get(expr.name);
  if (fn) {
    if (expr.where) report(`state function call "${expr.name}()" does not take a where clause`);
    const expected = fn.params ?? [];
    if ((expr.args ?? []).length !== expected.length) {
      report(`state function "${expr.name}()" takes ${expected.length} argument(s), `
        + `got ${(expr.args ?? []).length}`);
    }
    (expr.args ?? []).forEach((arg, i) => {
      const argType = ctx.inferExprType(arg, lookupChainType, ctx.externDefs ?? null, ctx);
      const paramType = expected[i]?.resolvedType;
      if (paramType && argType.kind !== 'unknown'
        && !isTypeCompatible(argType, paramType, { allowNumericPromotion: true, exactScale: false })) {
        report(`state function "${expr.name}()" argument ${expected[i].name} expects `
          + `${formatType(paramType)}, got ${formatType(argType)}`);
      }
    });
    return;
  }
  // Unknown calls fail closed inside invariant axioms (and state
  // function bodies, checked in the loader): an uninterpreted name in
  // an invariant would verify nothing. Other contexts keep the
  // historical leniency (externs are already rewritten to extern-ref
  // by normalize; legacy host(...) call shapes live in guards).
  if (ctx.invariant) {
    diagnostics.push({
      severity: 'error',
      code: 'EARS_UNKNOWN_CALL',
      span,
      message: `unknown call "${expr.name}()" in invariant axiom `
        + '(only sum/count/len and declared stateFunctions may be called)',
    });
  }
}

