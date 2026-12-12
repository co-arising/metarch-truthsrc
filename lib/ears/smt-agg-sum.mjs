// Map-projection aggregate sums in SMT (split from smt-encoder.mjs,
// module-shape ratchet): registration, indexed put/remove encoding,
// and the sum transition relation. Encoder helpers arrive via deps.
import {
  expandStateFunctionCalls, parseSumShape, wherePredicates,
} from './state-functions.mjs';

// Map-projection sums are state quantities with a transition relation
// (put/remove adjusts by the entry contribution); they get their own
// registry instead of the free aggregate scalar.
export function aggSumShape(node) {
  if (node.name !== 'sum') return null;
  const shape = parseSumShape(node);
  return !shape.error && shape.valuesForm ? shape : null;
}


export function registerAggSum(node, shape, state, deps) {
  const key = deps.aggCallKey(node);
  if (state.aggSums.has(key)) return state.aggSums.get(key);
  const mapPath = shape.collectionSegs.join('.');
  const projection = shape.projection?.length ? shape.projection : null;
  const { predicates } = wherePredicates(shape.where);
  deps.registerMap(mapPath, state, { hasPresence: true });
  if (projection) deps.registerMapSubfield(mapPath, projection, state);
  for (const pred of predicates ?? []) deps.registerMapSubfield(mapPath, [pred.field], state);
  const summandType = projection
    ? deps.lookupMapSubfieldType(mapPath, projection, 1, state)
    : deps.lookupMapValueTypeAtDepth(mapPath, 1, state);
  const scale = summandType?.kind === 'decimal' ? (summandType.scale ?? 2) : 0;
  deps.registerScalar(key, state, {
    sort: 'Int', scale, isState: deps.isStatePath(mapPath, state),
  });
  const info = { key, mapPath, projection, predicates: predicates ?? [], scale };
  state.aggSums.set(key, info);
  return info;
}


// The field value a record-valued indexed post stores into a map
// subfield array. Participant semantics: `map'[tx] = reservation`
// stores the payload whole, so reservation.amount is the command
// parameter amount (same-named parameter wins); otherwise the field
// is read off the post value path itself.
export function postFieldExpr(assign, field, state, deps) {
  const value = assign.expandedValue;
  if (!deps.isSimplePath(value)) return null;
  const commands = state.spec.aggregate?.commands;
  if (commands) {
    for (const cmd of commands.values()) {
      if (cmd.params && Object.hasOwn(cmd.params, field)) return { kind: 'var', name: field };
    }
  }
  const segs = deps.pathToString(value).split('.');
  return [...segs, field].reduce(
    (acc, seg) => (acc === null ? { kind: 'var', name: seg } : { kind: 'member', object: acc, field: seg }),
    null,
  );
}


export function encodeIndexedPostAssignment(assign, lhsPath, state, transCtx, deps) {
  const { fromSuffix, toSuffix, paramSuffix, modifiedMaps, assertions } = transCtx;
  modifiedMaps.add(lhsPath);
  const m = state.maps.get(lhsPath);
  const keySmt = deps.encodeExprWithState(assign.expandedIndex, state, { suffix: fromSuffix, paramSuffix });
  if (assign.expandedValue.kind === 'none') {
    // Entry removal: presence flips false; stale value/subfield arrays
    // are governed by presence (contributions and membership read it).
    assertions.push(`(= ${m.smtBase}${toSuffix}__present (store ${m.smtBase}${fromSuffix}__present ${keySmt} false))`);
    assertions.push(`(= ${m.smtBase}${toSuffix}__val ${m.smtBase}${fromSuffix}__val)`);
    for (const fieldName of m.subfields.keys()) {
      const fId = deps.sanitizeId(fieldName);
      assertions.push(`(= ${m.smtBase}${toSuffix}__f_${fId} ${m.smtBase}${fromSuffix}__f_${fId})`);
    }
    return;
  }
  const valSmt = deps.encodeExprWithState(assign.expandedValue, state, { suffix: fromSuffix, paramSuffix });
  assertions.push(`(= ${m.smtBase}${toSuffix}__present (store ${m.smtBase}${fromSuffix}__present ${keySmt} true))`);
  assertions.push(`(= ${m.smtBase}${toSuffix}__val (store ${m.smtBase}${fromSuffix}__val ${keySmt} ${valSmt}))`);
  for (const fieldName of m.subfields.keys()) {
    const fieldExpr = postFieldExpr(assign, fieldName, state, deps);
    if (!fieldExpr) continue;
    const fId = deps.sanitizeId(fieldName);
    const fieldSmt = deps.encodeExprWithState(fieldExpr, state, { suffix: fromSuffix, paramSuffix });
    assertions.push(`(= ${m.smtBase}${toSuffix}__f_${fId} (store ${m.smtBase}${fromSuffix}__f_${fId} ${keySmt} ${fieldSmt}))`);
  }
}


// Contribution of one map entry to an aggregate sum, pre-transition:
// present and matching every where predicate, else zero.
function aggSumOldContribution(info, assign, state, transCtx, deps) {
  const { fromSuffix, paramSuffix } = transCtx;
  const m = state.maps.get(info.mapPath);
  const keySmt = deps.encodeExprWithState(assign.expandedIndex, state, { suffix: fromSuffix, paramSuffix });
  const conds = [`(select ${m.smtBase}${fromSuffix}__present ${keySmt})`];
  for (const pred of info.predicates) {
    const fieldSmt = `(select ${m.smtBase}${fromSuffix}__f_${deps.sanitizeId(pred.field)} ${keySmt})`;
    const rhsSmt = deps.encodeExprWithState(pred.rhs, state, { suffix: fromSuffix, paramSuffix });
    conds.push(pred.op === '==' ? `(= ${fieldSmt} ${rhsSmt})` : `(not (= ${fieldSmt} ${rhsSmt}))`);
  }
  const valueSmt = info.projection
    ? `(select ${m.smtBase}${fromSuffix}__f_${deps.sanitizeId(info.projection.join('.'))} ${keySmt})`
    : `(select ${m.smtBase}${fromSuffix}__val ${keySmt})`;
  const cond = conds.length === 1 ? conds[0] : `(and ${conds.join(' ')})`;
  return `(ite ${cond} ${valueSmt} 0)`;
}

// Contribution of the entry a put writes; null when the post value
// cannot be decomposed into fields (then no relation is asserted and
// the post sum stays free — sound, never invented).
function aggSumNewContribution(info, assign, state, transCtx, deps) {
  if (assign.expandedValue.kind === 'none') return '0';
  const { fromSuffix, paramSuffix } = transCtx;
  const enc = expr => deps.encodeExprWithState(expr, state, { suffix: fromSuffix, paramSuffix });
  const conds = [];
  for (const pred of info.predicates) {
    const fieldExpr = postFieldExpr(assign, pred.field, state, deps);
    if (!fieldExpr) return null;
    const fieldSmt = enc(fieldExpr);
    const rhsSmt = enc(pred.rhs);
    conds.push(pred.op === '==' ? `(= ${fieldSmt} ${rhsSmt})` : `(not (= ${fieldSmt} ${rhsSmt}))`);
  }
  let valueSmt;
  if (info.projection) {
    const fieldExpr = postFieldExpr(assign, info.projection.join('.'), state, deps);
    if (!fieldExpr) return null;
    valueSmt = enc(fieldExpr);
  } else {
    valueSmt = enc(assign.expandedValue);
  }
  if (conds.length === 0) return valueSmt;
  const cond = conds.length === 1 ? conds[0] : `(and ${conds.join(' ')})`;
  return `(ite ${cond} ${valueSmt} 0)`;
}

export function encodeAggSumTransitions(postAssignments, state, transCtx, deps) {
  const { fromSuffix, toSuffix, modifiedMaps, assertions } = transCtx;
  for (const info of state.aggSums.values()) {
    const varInfo = state.vars.get(`v__${deps.sanitizeId(info.key)}`);
    if (!varInfo?.isState) continue;
    const fromSym = `${varInfo.smtName}${fromSuffix}`;
    const toSym = `${varInfo.smtName}${toSuffix}`;
    if (!modifiedMaps.has(info.mapPath)) {
      assertions.push(`(= ${toSym} ${fromSym})`);
      continue;
    }
    const indexed = postAssignments.filter(
      a => a.expandedIndex && a.target.segments.join('.') === info.mapPath,
    );
    const wholeMapWrite = postAssignments.some(
      a => !a.expandedIndex && a.target.segments.join('.') === info.mapPath,
    );
    if (wholeMapWrite || indexed.length === 0) continue;
    let relation = fromSym;
    let decomposable = true;
    for (const assign of indexed) {
      const added = aggSumNewContribution(info, assign, state, transCtx, deps);
      if (added === null) { decomposable = false; break; }
      relation = `(+ (- ${relation} ${aggSumOldContribution(info, assign, state, transCtx, deps)}) ${added})`;
    }
    if (decomposable) assertions.push(`(= ${toSym} ${relation})`);
  }
}


// Inline-expand state derived functions everywhere the encoder scans,
// so declarations cover the body (maps, subfields, aggregate sums).
export function expandSpecStateFunctions(spec, stateFunctions) {
  if (!stateFunctions || stateFunctions.size === 0) return spec;
  const expand = expr => expandStateFunctionCalls(expr, stateFunctions);
  return {
    ...spec,
    axioms: (spec.axioms ?? []).map(ax => (
      ax.kind === 'invariant' ? { ...ax, expandedExpr: expand(ax.expandedExpr) } : ax
    )),
    rules: (spec.rules ?? []).map(rule => ({
      ...rule,
      expandedGuard: expand(rule.expandedGuard),
      post: (rule.post ?? []).map(assign => ({
        ...assign,
        expandedIndex: assign.expandedIndex ? expand(assign.expandedIndex) : assign.expandedIndex,
        expandedValue: expand(assign.expandedValue),
      })),
    })),
  };
}


export function scanAggCallNode(node, state, deps) {
  const shape = aggSumShape(node);
  if (shape) {
    registerAggSum(node, shape, state, deps);
    return;
  }
  const key = deps.aggCallKey(node);
  const colPath = node.args?.[0] && deps.isSimplePath(node.args[0]) ? deps.pathToString(node.args[0]) : null;
  if (colPath) { state.aggCollections.add(colPath); deps.registerScalar(colPath, state, {}); }
  const colType = colPath ? deps.lookupBoundType(colPath, state) : null;
  const sumScale = colType?.element?.kind === 'decimal' ? (colType.element.scale ?? 2) : 0;
  deps.registerScalar(key, state, {
    sort: 'Int',
    scale: node.name === 'sum' ? sumScale : 0,
    nonNegative: node.name === 'len' || node.name === 'count',
  });
}

