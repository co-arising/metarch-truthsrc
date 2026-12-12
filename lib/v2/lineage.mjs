import { createHash } from 'node:crypto';
import { formatType, isTypeCompatible, validateDefaultValue } from '../ears/type-compat.mjs';
import { inferExprType } from '../ears/binder.mjs';
import { AGGREGATE_CALLS, parseSumShape, wherePredicates } from '../ears/state-functions.mjs';
import { resolveCanonicalEventFields } from './structure-loader.mjs';
import { participantReservationBindings, RESERVATION_SLOT } from './saga-context-shapes.mjs';
import { createNestedLineageTracker } from './lineage/_internal/nested-field-lineage.mjs';
import { collectReadModelConsumers } from './lineage/_internal/readmodel-consumers.mjs';
import { collectSagaReconciliationConsumers } from './lineage/_internal/saga-reconciliation-consumers.mjs';
import { auditInputAndExternLineage } from './lineage/_internal/input-and-extern-lineage.mjs';

export { buildNestedStateLeafIndex } from './lineage/_internal/nested-field-lineage.mjs';

function collectMemberPathRoot(expr, out, boundVars) {
  const chain = [];
  let cur = expr;
  while (cur.kind === 'member') {
    chain.unshift(cur.field);
    cur = cur.object;
  }
  if (cur.kind !== 'var') {
    collectExprPathRoots(cur, out, boundVars);
    return;
  }
  if (!boundVars.has(cur.name)) {
    chain.unshift(cur.name);
    out.push(chain);
  }
}

function collectExprChildPaths(expr, out, boundVars) {
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max']) {
    if (expr[key]) collectExprPathRoots(expr[key], out, boundVars);
  }
  if (expr.kind === 'call' && AGGREGATE_CALLS.has(expr.name)) {
    const shape = parseSumShape(expr);
    if (shape.collection) collectExprPathRoots(shape.collection, out, boundVars);
    const { predicates } = wherePredicates(expr.where);
    for (const pred of predicates ?? []) collectExprPathRoots(pred.rhs, out, boundVars);
    return;
  }
  for (const key of ['elements', 'args']) {
    if (!Array.isArray(expr[key])) continue;
    for (const item of expr[key]) collectExprPathRoots(item, out, boundVars);
  }
}

export function collectExprPathRoots(expr, out = [], boundVars = new Set()) {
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
    collectExprPathRoots(expr.collection, out, boundVars);
    collectExprPathRoots(expr.index, out, boundVars);
    return out;
  }
  if (expr.kind === 'quantifier') {
    collectExprPathRoots(expr.collection, out, boundVars);
    const innerBound = new Set(boundVars);
    innerBound.add(expr.variable);
    collectExprPathRoots(expr.body, out, innerBound);
    return out;
  }
  collectExprChildPaths(expr, out, boundVars);
  return out;
}

function parseExplicitConstValue(raw) {
  const trimmed = raw.trim();
  if (trimmed === 'none' || trimmed === 'null') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (/^-?\d+$/u.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function resolveExplicitStateFieldSource(f, src, stateMap) {
  const sName = src.slice(6).trim();
  const segs = sName.split('.');
  const sf = stateMap.get(segs[0]);
  let resolvedSrcType = sf?.resolvedType ?? null;
  if (resolvedSrcType && segs.length > 1) {
    const trav = traverseType(resolvedSrcType, segs.slice(1));
    resolvedSrcType = trav.ok ? trav.type : null;
  }
  return {
    eventField: f.name,
    source: '@FROM_STATE',
    paramName: null,
    stateField: sName,
    explicitSource: src,
    sourceType: resolvedSrcType,
    eventFieldType: f.resolvedType,
    type: f.type,
  };
}

export function buildEventPropagations(spec, aggregateStruct) {
  if (!aggregateStruct) return [];
  const cmdMap = new Map(aggregateStruct.commands.map(c => [c.name, c]));
  const evMap = new Map(aggregateStruct.events.map(e => [e.name, e]));
  const stateMap = new Map(aggregateStruct.stateFields.map(s => [s.name, s]));
  const propagations = [];

  for (const rule of spec.rules) {
    const cmd = cmdMap.get(rule.command);
    if (!cmd) continue;
    const paramMap = new Map(cmd.parameters.map(p => [p.name, p]));
    for (const act of rule.actions) {
      if (act.kind !== 'emit' || act.modality !== 'SHALL') continue;
      const ev = evMap.get(act.event);
      const fields = resolveCanonicalEventFields(aggregateStruct, ev);
      const bindings = fields.map(f => {
        if (f.source) {
          const src = f.source.trim();
          if (src.startsWith('cmd.')) {
            const pName = src.slice(4).trim();
            const param = paramMap.get(pName);
            return {
              eventField: f.name,
              source: '@PROPAGATED',
              paramName: pName,
              stateField: null,
              explicitSource: src,
              sourceType: param?.resolvedType ?? null,
              eventFieldType: f.resolvedType,
              type: f.type,
            };
          }
          if (src.startsWith('state.')) {
            return resolveExplicitStateFieldSource(f, src, stateMap);
          }
          if (src.startsWith('const:')) {
            const constValue = parseExplicitConstValue(src.slice(6));
            return {
              eventField: f.name,
              source: '@CONSTANT',
              paramName: null,
              stateField: null,
              constValue,
              explicitSource: src,
              sourceType: null,
              eventFieldType: f.resolvedType,
              type: f.type,
            };
          }
          if (src === 'derived' || src === 'context') {
            return {
              eventField: f.name,
              source: src === 'context' ? '@CONTEXT' : 'derived',
              paramName: null,
              stateField: null,
              explicitSource: src,
              sourceType: null,
              eventFieldType: f.resolvedType,
              type: f.type,
            };
          }
          return {
            eventField: f.name,
            source: '@INVALID_SOURCE',
            paramName: null,
            stateField: null,
            explicitSource: src,
            sourceType: null,
            eventFieldType: f.resolvedType,
            type: f.type,
          };
        }

        if (paramMap.has(f.name)) {
          return {
            eventField: f.name,
            source: '@PROPAGATED',
            paramName: f.name,
            stateField: null,
            sourceType: paramMap.get(f.name).resolvedType,
            eventFieldType: f.resolvedType,
            type: f.type,
          };
        }
        if (stateMap.has(f.name)) {
          return {
            eventField: f.name,
            source: '@FROM_STATE',
            paramName: null,
            stateField: f.name,
            sourceType: stateMap.get(f.name).resolvedType,
            eventFieldType: f.resolvedType,
            type: f.type,
          };
        }
        return {
          eventField: f.name,
          source: 'derived',
          paramName: null,
          stateField: null,
          sourceType: null,
          eventFieldType: f.resolvedType,
          type: f.type,
        };
      });

      propagations.push({
        ruleId: rule.id,
        command: cmd.name,
        event: act.event,
        bindings,
      });
    }
  }
  return propagations;
}

function traverseType(startType, segs) {
  let cur = startType;
  for (const seg of segs) {
    if (cur?.kind === 'record' && cur.fields?.[seg]) {
      cur = cur.fields[seg];
    } else if (cur?.kind === 'optional' && cur.element?.kind === 'record' && cur.element.fields?.[seg]) {
      cur = cur.element.fields[seg];
    } else {
      return { ok: false, missingSeg: seg, type: { kind: 'unknown' } };
    }
  }
  return { ok: true, type: cur };
}

function resolveStateFieldTargetType(targetSegments, agg, aliases) {
  if (!agg || !Array.isArray(targetSegments) || targetSegments.length === 0) return null;
  const startIdx = aliases.has(targetSegments[0]) && targetSegments.length > 1 ? 1 : 0;
  const rootName = targetSegments[startIdx];
  const sf = agg.stateFields.find(f => f.name === rootName);
  if (!sf) return null;
  const trav = traverseType(sf.resolvedType, targetSegments.slice(startIdx + 1));
  return trav.ok ? trav.type : null;
}

function isFoldAssignmentCompatible(valType, targetType) {
  if (!valType || !targetType || valType.kind === 'unknown' || targetType.kind === 'unknown') return true;
  if (isTypeCompatible(valType, targetType, { allowOptionalWrap: true, allowNumericPromotion: false, exactScale: false })) {
    return true;
  }
  const unwrapped = targetType.kind === 'optional' ? targetType.element : targetType;
  return valType.kind === 'int' && unwrapped?.kind === 'decimal';
}

function verifyAssignmentEventFieldRefs(roots, ctx) {
  const { agg, aliases, evName, evFieldMap, ruleId, behTarget, loc, diagnostics, consumedEventFields } = ctx;
  const reportedMissing = new Set();
  for (const chain of roots) {
    if (chain.length === 0 || (chain.length > 1 && aliases.has(chain[0]))) continue;
    const rootName = chain[0];
    // Participant fold: `reservation` is the domain payload whole
    // carried by the event; referencing it consumes every payload
    // field (Barry 2026-12-11 18:28 boundary).
    if (rootName === RESERVATION_SLOT && ctx.reservation) {
      for (const f of ctx.reservation.payloadFields) {
        consumedEventFields.add(`${agg.name}.${evName}.${f.name}`);
      }
      continue;
    }
    if (!evFieldMap.has(rootName)) {
      if (!reportedMissing.has(rootName)) {
        reportedMissing.add(rootName);
        pushLineageDiag(diagnostics, {
          severity: 'error',
          code: 'V2_POST_EVENT_FIELD_MISSING',
          loc,
          target: behTarget,
          message: `post: assignment in rule [${ruleId}] references "${rootName}", which is not carried by emitted event "${agg.name}.${evName}" (add "${rootName}" to event "${evName}" fields so applyEvent can replay it)`,
        });
      }
      continue;
    }

    consumedEventFields.add(`${agg.name}.${evName}.${rootName}`);

    if (chain.length > 1) {
      const trav = traverseType(evFieldMap.get(rootName), chain.slice(1));
      if (!trav.ok) {
        pushLineageDiag(diagnostics, {
          severity: 'error',
          code: 'V2_POST_EVENT_TYPE_MISMATCH',
          loc,
          target: behTarget,
          message: `post: assignment in rule [${ruleId}] accesses "${chain.join('.')}", but event "${agg.name}.${evName}" field "${rootName}" (${formatType(evFieldMap.get(rootName))}) has no member "${trav.missingSeg}"`,
        });
      }
    }
  }
}

function createEventFieldLookup(agg, aliases, evFieldMap) {
  return chain => {
    if (chain.length === 0) return null;
    if (chain.length > 1 && aliases.has(chain[0])) {
      return resolveStateFieldTargetType(chain, agg, aliases);
    }
    if (evFieldMap.has(chain[0])) {
      const trav = traverseType(evFieldMap.get(chain[0]), chain.slice(1));
      return trav.ok ? trav.type : null;
    }
    return null;
  };
}

function verifyAssignmentAgainstEvent(ctx) {
  const { assign, agg, aliases, evName, evFieldMap, ruleId, behTarget, loc, diagnostics } = ctx;
  const roots = [];
  if (assign.target?.index) collectExprPathRoots(assign.target.index, roots);
  collectExprPathRoots(assign.value, roots);

  verifyAssignmentEventFieldRefs(roots, ctx);
  if (ctx.nested) {
    const evKey = `${agg.name}.${evName}`;
    ctx.nested.recordEventExpr(assign.target?.index, evKey, aliases);
    ctx.nested.recordEventExpr(assign.value, evKey, aliases);
  }

  // Re-evaluate RHS type under the EMITTED EVENT's field types (catching cmd vs event type divergence!)
  const eventLookup = createEventFieldLookup(agg, aliases, evFieldMap);

  let targetType = resolveStateFieldTargetType(assign.target?.segments, agg, aliases);
  if (assign.target?.index && targetType?.kind === 'map') {
    const idxType = inferExprType(assign.target.index, eventLookup);
    if (idxType.kind !== 'unknown' && !isTypeCompatible(idxType, targetType.key, { allowNumericPromotion: false })) {
      pushLineageDiag(diagnostics, {
        severity: 'error',
        code: 'V2_POST_EVENT_TYPE_MISMATCH',
        loc,
        target: behTarget,
        message: `post: map index in rule [${ruleId}] evaluates to ${formatType(idxType)} under event "${agg.name}.${evName}", incompatible with key type ${formatType(targetType.key)}`,
      });
    }
    targetType = targetType.value;
  }

  const rhsType = inferExprType(assign.value, eventLookup);
  // Indexed map removal: `map'[key] = none` removes the entry; the
  // value type is the entry type, none is the removal marker, not a
  // value of that type.
  const isEntryRemoval = Boolean(assign.target?.index) && assign.value?.kind === 'none';
  if (!isEntryRemoval && targetType && rhsType.kind !== 'unknown' && !isFoldAssignmentCompatible(rhsType, targetType)) {
    pushLineageDiag(diagnostics, {
      severity: 'error',
      code: 'V2_POST_EVENT_TYPE_MISMATCH',
      loc,
      target: behTarget,
      message: `post: assignment to "${assign.target.segments.join('.')}" (${formatType(targetType)}) in rule [${ruleId}] evaluates to ${formatType(rhsType)} under event "${agg.name}.${evName}"`,
    });
  }
}

const DISPATCH_TYPE_COMPAT_OPTS = {
  allowOptionalWrap: true,
  allowNumericPromotion: false,
  exactScale: true,
  allowUnitDecimalUnwrap: true,
};

function buildPortOpParamsMap(ports) {
  const portOpParams = new Map();
  for (const port of ports ?? []) {
    for (const op of port.operations ?? []) {
      const pMap = new Map();
      for (const p of op.parameters ?? []) pMap.set(p.name, p.resolvedType);
      portOpParams.set(`${port.name}.${op.name}`, pMap);
    }
  }
  return portOpParams;
}

function collectStoryExternOutputs(beh, externByName) {
  const externOutputMap = new Map();
  for (const ext of beh.externs ?? []) {
    const ec = externByName.get(ext.name);
    const rt = ec?.returnsResolvedType;
    if (!rt || rt.kind !== 'record' || !rt.fields) continue;
    for (const [fName, fType] of Object.entries(rt.fields)) {
      if (!externOutputMap.has(fName)) {
        externOutputMap.set(fName, { type: fType, externName: ec.name, field: fName });
      }
    }
  }
  return externOutputMap;
}

function buildRuleDispatchInputMap(rule, storyOwnParams, aggMap, portOpParams) {
  const inputMap = new Map(storyOwnParams);
  if (rule.triggerKind === 'event' && rule.command) {
    const [evAggName, evName] = rule.command.split('.');
    const evAgg = aggMap.get(evAggName);
    const ev = evAgg?.events.find(e => e.name === evName);
    for (const f of resolveCanonicalEventFields(evAgg, ev)) {
      inputMap.set(f.name, f.resolvedType);
    }
  } else if (rule.command && portOpParams.has(rule.command)) {
    for (const [k, v] of portOpParams.get(rule.command)) {
      inputMap.set(k, v);
    }
  }
  return inputMap;
}

function resolveDispatchParamBinding(param, inputMap, externOutputMap, ctx) {
  const { beh, rule, act, loc, diagnostics, coverageSeverity, consumedEventFields } = ctx;
  if (inputMap.has(param.name)) {
    const srcType = inputMap.get(param.name);
    if (!isTypeCompatible(srcType, param.resolvedType, DISPATCH_TYPE_COMPAT_OPTS)) {
      pushLineageDiag(diagnostics, {
        severity: 'error',
        code: 'V2_DISPATCH_PARAM_TYPE_MISMATCH',
        loc,
        target: beh.target,
        message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" whose parameter "${param.name}" expects ${formatType(param.resolvedType)}, but rule input "${param.name}" has incompatible type ${formatType(srcType)}`,
      });
    }
    if (consumedEventFields && rule.triggerKind === 'event' && rule.command) {
      consumedEventFields.add(`${rule.command}.${param.name}`);
      ctx.nested?.recordEventPathConsumed(rule.command, [param.name]);
    }
    return {
      param: param.name,
      source: '@PROPAGATED',
      sourceType: formatType(srcType),
      targetType: formatType(param.resolvedType),
    };
  }
  if (externOutputMap.has(param.name)) {
    const extOut = externOutputMap.get(param.name);
    if (!isTypeCompatible(extOut.type, param.resolvedType, DISPATCH_TYPE_COMPAT_OPTS)) {
      pushLineageDiag(diagnostics, {
        severity: 'error',
        code: 'V2_DISPATCH_PARAM_TYPE_MISMATCH',
        loc,
        target: beh.target,
        message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" whose parameter "${param.name}" expects ${formatType(param.resolvedType)}, but typed extern "${extOut.externName}.${extOut.field}" returns incompatible type ${formatType(extOut.type)}`,
      });
    }
    return {
      param: param.name,
      source: '@FROM_EXTERN',
      extern: `${extOut.externName}.${extOut.field}`,
      sourceType: formatType(extOut.type),
      targetType: formatType(param.resolvedType),
    };
  }
  pushLineageDiag(diagnostics, {
    severity: coverageSeverity,
    code: 'V2_LINEAGE_DISPATCH_UNBOUND_PARAM',
    loc,
    target: beh.target,
    message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" requiring parameter "${param.name}: ${formatType(param.resolvedType)}", which is not directly present in trigger "${rule.command}" inputs or typed extern outputs (must be synthesized in @cloze or added to port/event/extern schema)`,
  });
  return {
    param: param.name,
    source: 'unbound',
    targetType: formatType(param.resolvedType),
  };
}

function resolveDispatchEntityIdBinding(agg, cmd, inputMap, ctx) {
  const { beh, rule, act, loc, diagnostics, consumedEventFields } = ctx;
  const aggIdField = agg.idField || 'id';
  if (inputMap.has(aggIdField)) {
    const srcType = inputMap.get(aggIdField);
    if (consumedEventFields && rule.triggerKind === 'event' && rule.command) {
      consumedEventFields.add(`${rule.command}.${aggIdField}`);
    }
    return {
      field: aggIdField,
      source: '@PROPAGATED',
      sourceType: formatType(srcType),
    };
  }
  if (inputMap.has('entityId') || inputMap.has('id')) {
    const matchedInput = inputMap.has('entityId') ? 'entityId' : 'id';
    return {
      field: aggIdField,
      source: '@ALIAS',
      matchedInput,
      sourceType: formatType(inputMap.get(matchedInput)),
    };
  }
  const idAlreadyInParams = (cmd.parameters ?? []).some(param => param.name === aggIdField);
  if (!idAlreadyInParams) {
    pushLineageDiag(diagnostics, {
      severity: 'warning',
      code: 'V2_LINEAGE_DISPATCH_UNBOUND_PARAM',
      loc,
      target: beh.target,
      message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" targeting aggregate "${agg.name}" whose identity field "${aggIdField}" is not present in trigger "${rule.command}" inputs (will rely on DispatchContext / principal or @cloze synthesis)`,
    });
  }
  return {
    field: aggIdField,
    source: 'unbound',
  };
}

function verifyRuleDispatchAction(act, inputMap, externOutputMap, ctx) {
  if (act.kind !== 'dispatch' || act.modality !== 'SHALL' || !act.target) return null;
  const [aggName, cmdName] = act.target.split('.');
  const agg = ctx.aggMap.get(aggName);
  const cmd = agg?.commands.find(c => c.name === cmdName);
  if (!cmd) return null;

  const actionCtx = { ...ctx, act };
  const bindings = (cmd.parameters ?? []).map(param => resolveDispatchParamBinding(param, inputMap, externOutputMap, actionCtx));
  const entityIdBinding = resolveDispatchEntityIdBinding(agg, cmd, inputMap, actionCtx);
  return {
    story: ctx.beh.target,
    ruleId: ctx.rule.id,
    trigger: ctx.rule.command,
    target: act.target,
    entityIdBinding,
    bindings,
  };
}

function verifyDispatchLineage(behaviors, structures, ruleLocMap, { diagnostics, coverageSeverity, consumedEventFields = null, nested = null }) {
  const aggMap = new Map((structures.aggregates ?? []).map(a => [a.name, a]));
  const storyMap = new Map((structures.stories ?? []).map(s => [s.name, s]));
  const externByName = new Map((structures.externContracts ?? []).map(ec => [ec.name, ec]));
  const portOpParams = buildPortOpParamsMap(structures.ports);

  const dispatches = [];
  for (const beh of behaviors) {
    if (beh.layer !== 'application') continue;
    const story = storyMap.get(beh.target);
    const storyOwnParams = new Map((story?.parameters ?? []).map(p => [p.name, p.resolvedType]));
    const externOutputMap = collectStoryExternOutputs(beh, externByName);

    for (const rule of beh.rules ?? []) {
      const loc = ruleLocMap.get(`${beh.target}#${rule.id}`) ?? {};
      const inputMap = buildRuleDispatchInputMap(rule, storyOwnParams, aggMap, portOpParams);
      const ruleCtx = { beh, rule, loc, aggMap, diagnostics, coverageSeverity, consumedEventFields, nested };
      for (const act of rule.actions ?? []) {
        const record = verifyRuleDispatchAction(act, inputMap, externOutputMap, ruleCtx);
        if (record) dispatches.push(record);
      }
    }
  }
  return dispatches;
}

export function isNumericOrExactType(rt) {
  if (!rt || typeof rt !== 'object') return false;
  if (rt.kind === 'optional') return isNumericOrExactType(rt.element);
  return rt.kind === 'int'
    || rt.kind === 'decimal'
    || (rt.kind === 'record' && rt.exactForm === 'unit-decimal');
}

function pushLineageDiag(diagnostics, { severity, code, loc, target, message }) {
  diagnostics.push({
    severity,
    code,
    ...(loc?.file ? { file: loc.file } : {}),
    ...(loc?.span ? { span: loc.span } : {}),
    ...(target ? { target } : {}),
    message,
  });
}

function recordGuardAggregateStateReads(guardRoots, aggregates, readStateFields) {
  for (const chain of guardRoots) {
    if (chain.length < 2 || chain[0] === 'state') continue;
    for (const agg of aggregates) {
      if ((agg.aliases ?? []).includes(chain[0])) readStateFields.add(`${agg.name}.${chain[1]}`);
    }
  }
}

function collectApplicationGuardConsumers(beh, aggregates, state) {
  for (const rule of beh.rules ?? []) {
    const guardRoots = collectExprPathRoots(rule.guard);
    if (rule.triggerKind === 'event' && rule.command) {
      const [evAggName, evName] = rule.command.split('.');
      for (const chain of guardRoots) if (chain.length > 0) state.consumedEventFields.add(`${evAggName}.${evName}.${chain[0]}`);
      state.nested.recordEventExpr(rule.guard, rule.command, new Set());
    }
    recordGuardAggregateStateReads(guardRoots, aggregates, state.readStateFields);
    for (const agg of aggregates) {
      const nonStateAliases = new Set((agg.aliases ?? []).filter(a => a !== 'state'));
      if (nonStateAliases.size > 0) state.nested.recordStateExprRead(rule.guard, agg.name, nonStateAliases);
    }
  }
}

function verifyEventPropagationBinding(binding, ctx) {
  const { beh, aggName, prop, loc, diagnostics, readStateFields } = ctx;
  const compatOpts = { allowOptionalWrap: true, allowNumericPromotion: false, exactScale: true };
  if (binding.source === '@INVALID_SOURCE') {
    pushLineageDiag(diagnostics, {
      severity: 'error',
      code: 'V2_INVALID_EVENT_FIELD_SOURCE',
      loc,
      target: beh.target,
      message: `event "${aggName}.${prop.event}" field "${binding.eventField}" has invalid source "${binding.explicitSource}" (use cmd.<p>, state.<s>, const:<v>, derived, or context)`,
    });
    return;
  }
  if (binding.source === '@PROPAGATED') {
    if (!binding.sourceType) {
      pushLineageDiag(diagnostics, {
        severity: 'error',
        code: 'V2_UNPROPAGATED_EVENT_FIELD',
        loc,
        target: beh.target,
        message: `event "${aggName}.${prop.event}" field "${binding.eventField}" references missing command parameter "${binding.paramName}" on "${prop.command}"`,
      });
    } else if (!isTypeCompatible(binding.sourceType, binding.eventFieldType, compatOpts)) {
      pushLineageDiag(diagnostics, {
        severity: 'error',
        code: 'V2_EVENT_FIELD_TYPE_MISMATCH',
        loc,
        target: beh.target,
        message: `event "${aggName}.${prop.event}" field "${binding.eventField}" (${formatType(binding.eventFieldType)}) is incompatible with command "${prop.command}" parameter "${binding.paramName}" (${formatType(binding.sourceType)})`,
      });
    }
    return;
  }
  if (binding.source === '@FROM_STATE') {
    if (!binding.sourceType) {
      pushLineageDiag(diagnostics, {
        severity: 'error',
        code: 'V2_UNPROPAGATED_EVENT_FIELD',
        loc,
        target: beh.target,
        message: `event "${aggName}.${prop.event}" field "${binding.eventField}" references missing state field "${binding.stateField}" on "${aggName}"`,
      });
    } else {
      const stateSegs = String(binding.stateField).split('.');
      readStateFields.add(`${aggName}.${stateSegs[0]}`);
      ctx.nested?.recordStatePathRead(aggName, stateSegs);
      if (!isTypeCompatible(binding.sourceType, binding.eventFieldType, compatOpts)) {
        pushLineageDiag(diagnostics, {
          severity: 'error',
          code: 'V2_EVENT_FIELD_TYPE_MISMATCH',
          loc,
          target: beh.target,
          message: `event "${aggName}.${prop.event}" field "${binding.eventField}" (${formatType(binding.eventFieldType)}) is incompatible with state field "${aggName}.${binding.stateField}" (${formatType(binding.sourceType)})`,
        });
      }
    }
    return;
  }
  if (binding.source === '@CONSTANT') {
    const err = validateDefaultValue(binding.constValue, binding.eventFieldType);
    if (err) {
      pushLineageDiag(diagnostics, {
        severity: 'error',
        code: 'V2_EVENT_FIELD_TYPE_MISMATCH',
        loc,
        target: beh.target,
        message: `event "${aggName}.${prop.event}" field "${binding.eventField}" constant source "${binding.explicitSource}": ${err}`,
      });
    }
    return;
  }
  if (beh.theory.codegenChannel === 'deterministic') {
    pushLineageDiag(diagnostics, {
      severity: 'error',
      code: 'V2_UNPROPAGATED_EVENT_FIELD',
      loc,
      target: beh.target,
      message: `event "${aggName}.${prop.event}" emitted by rule [${prop.ruleId}] on command "${prop.command}" requires field "${binding.eventField}", which is not declared in "${prop.command}" parameters or "${aggName}" stateFields (add "${binding.eventField}" to command parameters, declare source: state.<f>/const:<v>, or align field names)`,
    });
  }
}

function verifySliceEventPropagations(beh, aggName, cmdMap, ruleLocMap, state) {
  for (const prop of beh.eventPropagations ?? []) {
    const loc = ruleLocMap.get(`${beh.target}#${prop.ruleId}`) ?? {};
    const cmd = cmdMap.get(prop.command);
    if (cmd && Array.isArray(cmd.produces) && cmd.produces.length > 0 && !cmd.produces.includes(prop.event)) {
      pushLineageDiag(state.diagnostics, {
        severity: 'error',
        code: 'V2_UNDECLARED_EMIT_IN_PRODUCES',
        loc,
        target: beh.target,
        message: `rule [${prop.ruleId}] on command "${aggName}.${prop.command}" emits "${prop.event}", which is not listed in command.produces [${cmd.produces.join(', ')}]`,
      });
    }
    const ctx = { beh, aggName, prop, loc, diagnostics: state.diagnostics, readStateFields: state.readStateFields, nested: state.nested };
    for (const binding of prop.bindings ?? []) {
      verifyEventPropagationBinding(binding, ctx);
    }
  }
}

function recordExprStateReads(expr, aggName, aliases, excludeField, readStateFields) {
  if (!expr) return;
  for (const chain of collectExprPathRoots(expr)) {
    if (chain.length > 1 && aliases.has(chain[0]) && chain[1] !== excludeField) {
      readStateFields.add(`${aggName}.${chain[1]}`);
    }
  }
}

function trackRuleStateAccess(rule, aggName, aliases, state) {
  recordExprStateReads(rule.guard, aggName, aliases, null, state.readStateFields);
  state.nested.recordStateExprRead(rule.guard, aggName, aliases);
  for (const assign of rule.post ?? []) {
    const segs = assign.target?.segments ?? [];
    const targetRoot = segs.length > 1 && aliases.has(segs[0]) ? segs[1] : segs[0];
    if (targetRoot) state.writtenStateFields.add(`${aggName}.${targetRoot}`);
    recordExprStateReads(assign.value, aggName, aliases, targetRoot, state.readStateFields);
    recordExprStateReads(assign.target?.index, aggName, aliases, targetRoot, state.readStateFields);
    state.nested.recordAssignment(assign, aggName, aliases);
  }
}

function attributeRuleAssignmentsToEvents(rawAssignments, emitted, emittedInfos, ctx) {
  if (emittedInfos.length === 1) {
    emittedInfos[0].assignments = rawAssignments;
    return;
  }
  for (const assign of rawAssignments) {
    const roots = [];
    if (assign.target?.index) collectExprPathRoots(assign.target.index, roots);
    collectExprPathRoots(assign.value, roots);
    const nonStateRoots = [...new Set(roots.filter(c => c.length > 0 && !(c.length > 1 && ctx.aliases.has(c[0]))).map(c => c[0]))];
    const matching = emittedInfos.filter(info => nonStateRoots.every(r => info.evFieldMap.has(r)));
    if (matching.length === 1) {
      matching[0].assignments.push(assign);
    } else if (matching.length > 1) {
      pushLineageDiag(ctx.diagnostics, {
        severity: 'error',
        code: 'V2_AMBIGUOUS_MULTI_EVENT_FOLD',
        loc: ctx.loc,
        target: ctx.behTarget,
        message: `rule [${ctx.ruleId}] emits multiple events (${emitted.map(e => e.event).join(', ')}) with ambiguous post: assignment to "${assign.target.segments.join('.')}" that cannot be uniquely attributed to a single event (split into separate events/rules or bind distinct event fields to avoid double-replay)`,
      });
    } else {
      emittedInfos[0].assignments.push(assign);
    }
  }
}

function verifyAndRecordEventFolds(emittedInfos, ctx) {
  const { agg, aggName, aliases, behTarget, ruleId, loc, state } = ctx;
  const canonicalize = assigns => assigns.map(a => {
    const segs = [...a.target.segments];
    if (segs.length > 1 && aliases.has(segs[0])) segs[0] = 'state';
    return { target: { segments: segs, index: a.target.index }, value: a.value, source: a.source };
  });

  for (const info of emittedInfos) {
    for (const assign of info.assignments) {
      verifyAssignmentAgainstEvent({
        assign, agg, aliases, evName: info.event, evFieldMap: info.evFieldMap,
        ruleId, behTarget, loc, diagnostics: state.diagnostics,
        consumedEventFields: state.consumedEventFields, nested: state.nested,
        reservation: state.reservationByEvent?.get(`${aggName}.${info.event}`) ?? null,
      });
    }
    const canonicalAssignments = canonicalize(info.assignments);
    const foldSha256 = createHash('sha256').update(JSON.stringify(canonicalAssignments)).digest('hex');
    const key = `${aggName}.${info.event}`;
    const existing = state.foldMap.get(key);
    if (!existing) {
      state.foldMap.set(key, {
        aggregate: aggName,
        event: info.event,
        assignments: canonicalAssignments,
        foldSha256,
        sourceRuleIds: [ruleId],
      });
    } else if (existing.foldSha256 !== foldSha256) {
      pushLineageDiag(state.diagnostics, {
        severity: 'error',
        code: 'V2_INCONSISTENT_EVENT_FOLD',
        loc,
        target: behTarget,
        message: `event "${key}" has conflicting post:/transition folds across rules [${existing.sourceRuleIds.join(', ')}] and [${ruleId}]`,
      });
    } else {
      existing.sourceRuleIds.push(ruleId);
    }
  }
}

function verifySliceRules(beh, { agg, aliases, evMap, ruleLocMap }, state) {
  const aggName = agg.name;
  for (const rule of beh.rules) {
    const loc = ruleLocMap.get(`${beh.target}#${rule.id}`) ?? {};
    if (rule.command) state.specifiedCommands.add(`${aggName}.${rule.command}`);
    trackRuleStateAccess(rule, aggName, aliases, state);

    const emitted = rule.actions.filter(a => a.kind === 'emit' && a.modality === 'SHALL');
    const hasReject = rule.actions.some(a => a.kind === 'reject' && a.modality === 'SHALL');
    const rawAssignments = rule.post ?? [];
    if (!hasReject && rawAssignments.length > 0 && emitted.length === 0) {
      pushLineageDiag(state.diagnostics, {
        severity: 'error',
        code: 'V2_STATE_CHANGE_WITHOUT_EVENT',
        loc,
        target: beh.target,
        message: `domain rule [${rule.id}] on "${beh.target}" mutates state via transition/post: without emitting an event; in Event Sourcing every state change must SHALL emit <Event>`,
      });
      continue;
    }
    if (emitted.length === 0) continue;

    for (const act of emitted) {
      state.emittedEvents.add(`${aggName}.${act.event}`);
      if (rule.command) {
        const cmdKey = `${aggName}.${rule.command}`;
        if (!state.commandEmittedEvents.has(cmdKey)) state.commandEmittedEvents.set(cmdKey, new Set());
        state.commandEmittedEvents.get(cmdKey).add(act.event);
      }
    }

    const emittedInfos = emitted.map(act => {
      const ev = evMap.get(act.event);
      const evFields = resolveCanonicalEventFields(agg, ev);
      const evFieldMap = new Map(evFields.map(f => [f.name, f.resolvedType]));
      const reservation = state.reservationByEvent?.get(`${aggName}.${act.event}`);
      if (reservation) {
        evFieldMap.set(RESERVATION_SLOT, {
          kind: 'record',
          typeName: reservation.context,
          fields: Object.fromEntries(reservation.payloadFields.map(f => [f.name, f.resolvedType])),
        });
      }
      return { event: act.event, evFieldMap, assignments: [] };
    });

    if (rawAssignments.length > 0) {
      attributeRuleAssignmentsToEvents(rawAssignments, emitted, emittedInfos, {
        aliases,
        loc,
        behTarget: beh.target,
        ruleId: rule.id,
        diagnostics: state.diagnostics,
      });
    }
    verifyAndRecordEventFolds(emittedInfos, { agg, aggName, aliases, behTarget: beh.target, ruleId: rule.id, loc, state });
  }
}

function buildEventProducerParams(aggregates) {
  const eventProducerParams = new Map();
  for (const agg of aggregates) {
    for (const cmd of agg.commands ?? []) {
      const pSet = new Set((cmd.parameters ?? []).map(p => p.name));
      for (const prodEv of cmd.produces ?? []) {
        const evKey = `${agg.name}.${prodEv}`;
        if (!eventProducerParams.has(evKey)) eventProducerParams.set(evKey, new Set());
        for (const pName of pSet) eventProducerParams.get(evKey).add(pName);
      }
    }
  }
  return eventProducerParams;
}

function auditAggregateCommands(agg, audit) {
  for (const cmd of agg.commands ?? []) {
    const cmdKey = `${agg.name}.${cmd.name}`;
    if (!audit.specifiedCommands.has(cmdKey)) {
      audit.unspecifiedCommands.push(cmdKey);
      pushLineageDiag(audit.diagnostics, {
        severity: audit.coverageSeverity,
        code: 'V2_LINEAGE_UNSPECIFIED_COMMAND',
        target: cmdKey,
        message: `declared command "${cmdKey}" has no behavioral rules in any *.ears file`,
      });
      continue;
    }
    const emittedByCmd = audit.commandEmittedEvents.get(cmdKey) ?? new Set();
    for (const prodEv of cmd.produces ?? []) {
      if (!emittedByCmd.has(prodEv)) {
        audit.unusedProduces.push(`${cmdKey}->${prodEv}`);
        pushLineageDiag(audit.diagnostics, {
          severity: audit.coverageSeverity,
          code: 'V2_LINEAGE_UNUSED_PRODUCES',
          target: cmdKey,
          message: `command "${cmdKey}" declares produces "${prodEv}", but no rule on "${cmd.name}" emits it`,
        });
      }
    }
  }
}

function auditSingleEventField(f, ev, evKey, meta, audit) {
  const fKey = `${evKey}.${f.name}`;
  const waiver = f.waiveLineage ?? ev.waiveLineage ?? null;
  if (waiver?.reason === 'redundant-param' && waiver.ref && !meta.producerParamSet.has(waiver.ref)) {
    pushLineageDiag(audit.diagnostics, {
      severity: 'error',
      code: 'V2_INVALID_LINEAGE_WAIVER',
      target: evKey,
      message: `event field "${fKey}" waiveLineage "redundant-param:${waiver.ref}" references parameter "${waiver.ref}" not present on any producer command of "${evKey}"`,
    });
    return false;
  }
  if (audit.consumedEventFields.has(fKey)) return false;
  if (waiver) {
    audit.waivers.push({
      target: fKey,
      kind: 'event-field',
      reason: waiver.reason,
      ...(waiver.ref ? { ref: waiver.ref } : {}),
      ...(waiver.note ? { note: waiver.note } : {}),
    });
    return !f.waiveLineage && Boolean(ev.waiveLineage);
  }
  audit.unconsumedEventFields.push(fKey);
  if (meta.isEmitted && isNumericOrExactType(f.resolvedType)) {
    audit.unconsumedNumericEventFields.push(fKey);
    pushLineageDiag(audit.diagnostics, {
      severity: audit.failClosedNumeric ? 'error' : audit.coverageSeverity,
      code: 'V2_LINEAGE_UNCONSUMED_NUMERIC_FIELD',
      target: evKey,
      message: `numeric event field "${fKey}: ${formatType(f.resolvedType)}" is never consumed by any post:/applyEvent fold, event-triggered story, or readModel projection (fold it into state, consume it in a readModel/story, or add explicit waiveLineage)`,
    });
    return false;
  }
  pushLineageDiag(audit.diagnostics, {
    severity: audit.coverageSeverity,
    code: 'V2_LINEAGE_UNCONSUMED_EVENT_FIELD',
    target: evKey,
    message: `event field "${fKey}" is never consumed by any post:/applyEvent fold, event-triggered story, or readModel projection`,
  });
  return false;
}

function auditSingleEventFields(ev, evKey, evFields, meta, audit) {
  let eventLevelWaivedFields = 0;
  for (const f of evFields) {
    if (auditSingleEventField(f, ev, evKey, meta, audit)) eventLevelWaivedFields += 1;
  }
  if (eventLevelWaivedFields >= 3 && ev.waiveLineage) {
    pushLineageDiag(audit.diagnostics, {
      severity: 'warning',
      code: 'V2_LINEAGE_BLANKET_WAIVER',
      target: evKey,
      message: `event "${evKey}" uses one event-level waiveLineage ("${ev.waiveLineage.reason}") to waive ${eventLevelWaivedFields} unconsumed fields at once; audit each field individually to ensure no business consumers or readModel projections were accidentally hidden`,
    });
  }
}

function auditAggregateEvents(agg, eventProducerParams, audit) {
  for (const ev of agg.events ?? []) {
    const evKey = `${agg.name}.${ev.name}`;
    if (/(?:LoggedIn|LoginSucceeded|UserAuthenticated|CandidateAuthenticated|SessionCreated|TokenIssued)/iu.test(ev.name)) {
      pushLineageDiag(audit.diagnostics, {
        severity: 'warning',
        code: 'V2_DDD_AUTHN_EVENT_IN_AGGREGATE',
        target: evKey,
        message: `aggregate event "${evKey}" looks like a stateless authentication/login action; handle ordinary login at the inbound auth boundary (JWT/session) and emit an aggregate event only for first-time account creation (e.g. AccountRegistered)`,
      });
    }
    const isEmitted = audit.emittedEvents.has(evKey);
    if (!isEmitted) {
      audit.unemittedEvents.push(evKey);
      pushLineageDiag(audit.diagnostics, {
        severity: audit.coverageSeverity,
        code: 'V2_LINEAGE_UNEMITTED_EVENT',
        target: evKey,
        message: `declared event "${evKey}" is never emitted by any behavioral rule`,
      });
    }
    let evFields = [];
    if ((ev.fields ?? []).length > 0) evFields = ev.fields;
    else if (isEmitted) evFields = resolveCanonicalEventFields(agg, ev);
    const producerParamSet = eventProducerParams.get(evKey) ?? new Set();
    auditSingleEventFields(ev, evKey, evFields, { isEmitted, producerParamSet }, audit);
  }
}

function recordStateFieldWaiver(audit, sfKey, waiver) {
  audit.waivers.push({ target: sfKey, kind: 'state-field', reason: waiver.reason, ...(waiver.note ? { note: waiver.note } : {}) });
}

function auditSingleStateField(sf, aggName, audit) {
  const sfKey = `${aggName}.${sf.name}`;
  const isRead = audit.readStateFields.has(sfKey);
  const isWritten = audit.writtenStateFields.has(sfKey);
  const waiver = sf.waiveLineage ?? null;
  if (!isRead && !isWritten) {
    if (waiver) { recordStateFieldWaiver(audit, sfKey, waiver); return; }
    audit.deadStateFields.push(sfKey);
    pushLineageDiag(audit.diagnostics, {
      severity: audit.coverageSeverity,
      code: 'V2_LINEAGE_DEAD_STATE_FIELD',
      target: aggName,
      message: `state field "${sfKey}" is neither read nor written by any behavioral rule, axiom, or readModel`,
    });
    return;
  }
  if (isWritten && !isRead) {
    if (waiver && (waiver.reason === 'audit-log' || waiver.reason === 'external-read')) {
      recordStateFieldWaiver(audit, sfKey, waiver);
      return;
    }
    audit.writeOnlyStateFields.push(sfKey);
    pushLineageDiag(audit.diagnostics, {
      severity: audit.coverageSeverity,
      code: 'V2_LINEAGE_WRITE_ONLY_STATE_FIELD',
      target: aggName,
      message: `state field "${sfKey}" is written by fold(s) but never machine-read by any guard, fold RHS, axiom, or readModel stateField: source (consume it or declare waiveLineage: audit-log | external-read)`,
    });
    return;
  }
  if (isRead && !isWritten) {
    if (waiver && (waiver.reason === 'immutable-config' || waiver.reason === 'seed-only')) {
      recordStateFieldWaiver(audit, sfKey, waiver);
      return;
    }
    audit.unwrittenStateFields.push(sfKey);
    pushLineageDiag(audit.diagnostics, {
      severity: audit.coverageSeverity,
      code: 'V2_LINEAGE_UNWRITTEN_STATE_FIELD',
      target: aggName,
      message: `state field "${sfKey}" is read by guards/readModels but never written by any event fold (add a fold writer or declare waiveLineage: immutable-config | seed-only)`,
    });
  }
}

function auditAggregateStateFields(agg, audit) {
  for (const sf of agg.stateFields ?? []) {
    auditSingleStateField(sf, agg.name, audit);
  }
}

function auditReadModelSourcesAndBuildSummary(readModels, audit) {
  for (const rm of readModels) {
    for (const f of rm.fields ?? []) {
      if (f.source) continue;
      const rmKey = `${rm.name}.${f.name}`;
      if (f.waiveLineage) {
        audit.waivers.push({
          target: rmKey,
          kind: 'read-model-field',
          reason: f.waiveLineage.reason,
          ...(f.waiveLineage.note ? { note: f.waiveLineage.note } : {}),
        });
        continue;
      }
      audit.unsourcedReadModelFields.push(rmKey);
      pushLineageDiag(audit.diagnostics, {
        severity: audit.coverageSeverity,
        code: 'V2_LINEAGE_UNSOURCED_READMODEL_FIELD',
        target: rm.name,
        message: `read model field "${rmKey}" has no machine-checkable source: (declare source: eventField:<Ev>.<f>, stateField:<Agg>.<f>, aggregateIdentity, derived, or waiveLineage)`,
      });
    }
  }
  return readModels.map(rm => ({
    name: rm.name,
    sourceAggregate: rm.sourceAggregate ?? null,
    sourceEvents: rm.sourceEvents ?? [],
    fields: (rm.fields ?? []).map(f => ({
      name: f.name,
      type: formatType(f.resolvedType),
      source: f.source ?? (f.waiveLineage ? `waived:${f.waiveLineage.reason}` : 'unspecified'),
    })),
  }));
}

function buildAuthzMatrixEntry(opKey, op) {
  if (!op.authz) {
    return {
      operation: opKey,
      callerKind: op.callerKind ?? null,
      mode: null,
      action: null,
      scope: null,
      allowedRoles: [],
      policyRef: null,
      contextParams: [],
    };
  }
  return {
    operation: opKey,
    callerKind: op.callerKind ?? null,
    mode: op.authz.mode,
    action: op.authz.action,
    scope: op.authz.scope ?? null,
    allowedRoles: op.authz.allowedRoles ?? [],
    policyRef: op.authz.policyRef ?? null,
    contextParams: op.authz.contextParams ?? [],
    ...(op.authz.resource ? { resource: op.authz.resource } : {}),
    ...(op.authz.bindPrincipal?.length ? { bindPrincipal: op.authz.bindPrincipal } : {}),
    ...(op.authz.requiresEntitlement?.length ? { requiresEntitlement: op.authz.requiresEntitlement } : {}),
  };
}

function buildAuthzLineageMatrix(structures, strictLineage, coverageSeverity, diagnostics) {
  const authzMatrix = [];
  const undeclaredAuthzOperations = [];
  const enforceAuthzCoverage = strictLineage || (structures.roles ?? []).length > 0;
  for (const port of structures.ports ?? []) {
    for (const op of port.operations ?? []) {
      const opKey = `${port.name}.${op.name}`;
      authzMatrix.push(buildAuthzMatrixEntry(opKey, op));
      if (!op.authz && enforceAuthzCoverage) {
        undeclaredAuthzOperations.push(opKey);
        pushLineageDiag(diagnostics, {
          severity: coverageSeverity,
          code: 'V2_AUTHZ_UNDECLARED_OPERATION',
          target: opKey,
          message: `inbound port operation "${opKey}" declares no authz PEP contract (add authz: { mode: auth-core | static-roles | external-pdp | public | internal-only })`,
        });
      }
    }
  }
  return { authzMatrix, undeclaredAuthzOperations };
}

function computeUseCaseCoverage(structures) {
  if ((structures.useCases ?? []).length === 0) return null;
  const coveredCommands = new Set();
  const coveredReadModels = new Set();
  for (const uc of structures.useCases) {
    for (const rm of uc.readEvidence ?? []) coveredReadModels.add(rm);
    for (const st of uc.steps ?? []) {
      if (st.aggregate && st.command) coveredCommands.add(`${st.aggregate}.${st.command}`);
      if (st.readsView) coveredReadModels.add(st.readsView);
      for (const v of st.updatesViews ?? []) coveredReadModels.add(v);
    }
  }
  const allCommands = [];
  for (const agg of structures.aggregates ?? []) {
    for (const cmd of agg.commands ?? []) allCommands.push(`${agg.name}.${cmd.name}`);
  }
  const allReadModels = (structures.readModels ?? []).map(r => r.name);
  return {
    useCaseCount: structures.useCases.length,
    coveredCommands: [...coveredCommands],
    uncoveredCommands: allCommands.filter(c => !coveredCommands.has(c)),
    coveredReadModels: [...coveredReadModels],
    uncoveredReadModels: allReadModels.filter(r => !coveredReadModels.has(r)),
  };
}

function auditUnspecifiedStoriesAndWaiverInflation(behaviors, structures, waivers, diagnostics) {
  const specifiedStories = new Set(behaviors.filter(b => b.kind === 'story').map(b => b.target));
  const unspecifiedStories = [];
  for (const st of structures.stories ?? []) {
    if (st.status === 'deferred' || st.waiveBehavior) continue;
    if (!specifiedStories.has(st.name)) {
      unspecifiedStories.push(st.name);
      pushLineageDiag(diagnostics, {
        severity: 'warning',
        code: 'V2_LINEAGE_UNSPECIFIED_STORY',
        target: st.name,
        message: `declared story "${st.name}" has no behavioral rules in any *.ears file (author behaviors/application/*.ears or mark status: deferred)`,
      });
    }
  }

  const totalAuditedFields = (structures.aggregates ?? []).reduce((sum, a) => {
    const sfCount = (a.stateFields ?? []).length;
    const evFieldCount = (a.events ?? []).reduce((s2, e) => s2 + ((e.fields ?? []).length || 0), 0);
    return sum + sfCount + evFieldCount;
  }, 0) + (structures.readModels ?? []).reduce((sum, rm) => sum + (rm.fields ?? []).length, 0);

  if (waivers.length >= 10 || (totalAuditedFields >= 15 && waivers.length / totalAuditedFields > 0.2)) {
    const byReason = new Map();
    for (const w of waivers) byReason.set(w.reason, (byReason.get(w.reason) ?? 0) + 1);
    const breakdown = [...byReason.entries()].map(([k, v]) => `${k}=${v}`).join(', ');
    pushLineageDiag(diagnostics, {
      severity: 'warning',
      code: 'V2_LINEAGE_WAIVER_INFLATION',
      target: 'lineage',
      message: `${waivers.length} lineage waivers declared (${breakdown}) across ${totalAuditedFields} audited fields; review signoff/lineage.md §2 before signoff to ensure waivers do not mask missing business dataflows`,
    });
  }
  return unspecifiedStories;
}

function recordAxiomAndStateFunctionReads(beh, agg, aliases, state) {
  for (const ax of beh.axioms ?? []) {
    if (ax.kind !== 'invariant') continue;
    for (const chain of collectExprPathRoots(ax.expr)) {
      if (chain.length > 1 && aliases.has(chain[0])) state.readStateFields.add(`${agg.name}.${chain[1]}`);
    }
    state.nested.recordStateExprRead(ax.expr, agg.name, aliases);
  }
  const stateFieldNames = new Set(agg.stateFields.map(sf => sf.name));
  for (const fn of agg.stateFunctions ?? []) {
    for (const chain of collectExprPathRoots(fn.expr)) {
      if (chain.length > 1 && aliases.has(chain[0])) state.readStateFields.add(`${agg.name}.${chain[1]}`);
      else if (chain.length === 1 && stateFieldNames.has(chain[0])) {
        state.readStateFields.add(`${agg.name}.${chain[0]}`);
      }
    }
  }
}

function verifyBehaviorLineages(behaviors, aggregates, aggMap, ruleLocMap, state) {
  for (const beh of behaviors) {
    if (beh.layer === 'application') {
      collectApplicationGuardConsumers(beh, aggregates, state);
      continue;
    }
    if (beh.kind !== 'slice') continue;
    const agg = aggMap.get(beh.target.split('.')[0]);
    if (!agg) continue;
    const aliases = new Set(agg.aliases ?? ['state']);
    const cmdMap = new Map((agg.commands ?? []).map(c => [c.name, c]));
    const evMap = new Map((agg.events ?? []).map(e => [e.name, e]));
    recordAxiomAndStateFunctionReads(beh, agg, aliases, state);
    verifySliceEventPropagations(beh, agg.name, cmdMap, ruleLocMap, state);
    verifySliceRules(beh, { agg, aliases, evMap, ruleLocMap }, state);
  }
}

export function verifyV2DataLineage(
  behaviors,
  structures,
  ruleLocMap = new Map(),
  { strictLineage = false, failClosedNumeric = true } = {},
) {
  const aggregates = structures.aggregates ?? [];
  const aggMap = new Map(aggregates.map(a => [a.name, a]));
  const coverageSeverity = strictLineage ? 'error' : 'warning';
  const state = {
    foldMap: new Map(),
    diagnostics: [],
    specifiedCommands: new Set(),
    emittedEvents: new Set(),
    commandEmittedEvents: new Map(),
    consumedEventFields: new Set(),
    readStateFields: new Set(),
    writtenStateFields: new Set(),
    nested: createNestedLineageTracker(aggregates, structures.valueObjects),
    reservationByEvent: new Map(
      participantReservationBindings(structures).flatMap(b =>
        b.events.map(ev => [`${b.aggregate}.${ev}`, b])),
    ),
  };

  collectReadModelConsumers(structures, aggMap, state);
  collectSagaReconciliationConsumers(structures, state);
  verifyBehaviorLineages(behaviors, aggregates, aggMap, ruleLocMap, state);

  const dispatches = verifyDispatchLineage(behaviors, structures, ruleLocMap, {
    diagnostics: state.diagnostics,
    coverageSeverity,
    consumedEventFields: state.consumedEventFields,
    nested: state.nested,
  });
  const audit = {
    ...state,
    coverageSeverity,
    failClosedNumeric,
    unspecifiedCommands: [],
    unemittedEvents: [],
    unusedProduces: [],
    unconsumedEventFields: [],
    unconsumedNumericEventFields: [],
    unconsumedNestedEventFields: [],
    deadStateFields: [],
    writeOnlyStateFields: [],
    unwrittenStateFields: [],
    deadNestedStateFields: [],
    writeOnlyNestedStateFields: [],
    unwrittenNestedStateFields: [],
    unusedCommandParameters: [],
    unusedPortParameters: [],
    unusedExternOutputs: [],
    unsourcedReadModelFields: [],
    waivers: [],
  };

  const eventProducerParams = buildEventProducerParams(aggregates);
  for (const agg of aggregates) {
    auditAggregateCommands(agg, audit);
    auditAggregateEvents(agg, eventProducerParams, audit);
    auditAggregateStateFields(agg, audit);
  }
  state.nested.audit(aggregates, audit, pushLineageDiag);
  auditInputAndExternLineage({ behaviors, structures, dispatches, audit, collectRoots: collectExprPathRoots, pushDiag: pushLineageDiag });

  const readModelLineage = auditReadModelSourcesAndBuildSummary(structures.readModels ?? [], audit);
  const { authzMatrix, undeclaredAuthzOperations } = buildAuthzLineageMatrix(structures, strictLineage, coverageSeverity, state.diagnostics);
  const useCaseCoverage = computeUseCaseCoverage(structures);
  const unspecifiedStories = auditUnspecifiedStoriesAndWaiverInflation(behaviors, structures, audit.waivers, state.diagnostics);

  return {
    eventFolds: [...state.foldMap.values()],
    lineage: {
      schemaVersion: 'co-arising.lineage/v2',
      dispatches,
      readModels: readModelLineage,
      authzMatrix,
      ...(useCaseCoverage ? { useCaseCoverage } : {}),
      coverage: {
        unspecifiedCommands: audit.unspecifiedCommands,
        ...(unspecifiedStories.length > 0 ? { unspecifiedStories } : {}),
        unemittedEvents: audit.unemittedEvents,
        unusedProduces: audit.unusedProduces,
        unconsumedEventFields: audit.unconsumedEventFields,
        unconsumedNumericEventFields: audit.unconsumedNumericEventFields,
        unconsumedNestedEventFields: audit.unconsumedNestedEventFields,
        deadStateFields: audit.deadStateFields,
        writeOnlyStateFields: audit.writeOnlyStateFields,
        unwrittenStateFields: audit.unwrittenStateFields,
        deadNestedStateFields: audit.deadNestedStateFields,
        writeOnlyNestedStateFields: audit.writeOnlyNestedStateFields,
        unwrittenNestedStateFields: audit.unwrittenNestedStateFields,
        unusedCommandParameters: audit.unusedCommandParameters,
        unusedPortParameters: audit.unusedPortParameters,
        unusedExternOutputs: audit.unusedExternOutputs,
        unsourcedReadModelFields: audit.unsourcedReadModelFields,
        undeclaredAuthzOperations,
      },
      waivers: audit.waivers,
    },
    diagnostics: state.diagnostics,
  };
}
