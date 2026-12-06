// Full-chain Data Lineage & Type-Consistency Engine for co-arising 2.0:
//   1. (State, Command) -> List[Event]: field source classification (@PROPAGATED, @FROM_STATE, @CONSTANT, derived/context) + type check across ALL tiers
//   2. (State, Event) -> State: event-typed post:/transition fold verification + multi-event disambiguation
//   3. Application Story -> Domain Command (dispatch): cross-layer parameter lineage & type verification
//   4. System-wide lineage coverage audit (unspecified commands, unemitted events, unused produces, unconsumed event fields, dead state fields)
import { createHash } from 'node:crypto';
import { formatType, isTypeCompatible, validateDefaultValue } from '../ears/type-compat.mjs';
import { inferExprType } from '../ears/binder.mjs';
import { resolveCanonicalEventFields } from './structure-loader.mjs';

export function collectExprPathRoots(expr, out = [], boundVars = new Set()) {
  if (!expr || typeof expr !== 'object') return out;
  if (expr.kind === 'var') {
    if (!boundVars.has(expr.name)) out.push([expr.name]);
    return out;
  }
  if (expr.kind === 'member') {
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
      collectExprPathRoots(cur, out, boundVars);
    }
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
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max']) {
    if (expr[key]) collectExprPathRoots(expr[key], out, boundVars);
  }
  for (const key of ['elements', 'args']) {
    if (Array.isArray(expr[key])) {
      for (const item of expr[key]) collectExprPathRoots(item, out, boundVars);
    }
  }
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
            const sName = src.slice(6).trim();
            const sf = stateMap.get(sName);
            return {
              eventField: f.name,
              source: '@FROM_STATE',
              paramName: null,
              stateField: sName,
              explicitSource: src,
              sourceType: sf?.resolvedType ?? null,
              eventFieldType: f.resolvedType,
              type: f.type,
            };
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

function verifyAssignmentAgainstEvent({
  assign,
  agg,
  aliases,
  evName,
  evFieldMap,
  ruleId,
  behTarget,
  loc,
  diagnostics,
  consumedEventFields,
}) {
  const roots = [];
  if (assign.target?.index) collectExprPathRoots(assign.target.index, roots);
  collectExprPathRoots(assign.value, roots);

  const reportedMissing = new Set();
  for (const chain of roots) {
    if (chain.length === 0) continue;
    if (chain.length > 1 && aliases.has(chain[0])) continue;
    const rootName = chain[0];
    if (!evFieldMap.has(rootName)) {
      if (!reportedMissing.has(rootName)) {
        reportedMissing.add(rootName);
        diagnostics.push({
          severity: 'error',
          code: 'V2_POST_EVENT_FIELD_MISSING',
          ...(loc.file ? { file: loc.file } : {}),
          ...(loc.span ? { span: loc.span } : {}),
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
        diagnostics.push({
          severity: 'error',
          code: 'V2_POST_EVENT_TYPE_MISMATCH',
          ...(loc.file ? { file: loc.file } : {}),
          ...(loc.span ? { span: loc.span } : {}),
          target: behTarget,
          message: `post: assignment in rule [${ruleId}] accesses "${chain.join('.')}", but event "${agg.name}.${evName}" field "${rootName}" (${formatType(evFieldMap.get(rootName))}) has no member "${trav.missingSeg}"`,
        });
      }
    }
  }

  // Re-evaluate RHS type under the EMITTED EVENT's field types (catching cmd vs event type divergence!)
  const eventLookup = chain => {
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

  let targetType = resolveStateFieldTargetType(assign.target?.segments, agg, aliases);
  if (assign.target?.index && targetType?.kind === 'map') {
    const idxType = inferExprType(assign.target.index, eventLookup);
    if (idxType.kind !== 'unknown' && !isTypeCompatible(idxType, targetType.key, { allowNumericPromotion: false })) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_POST_EVENT_TYPE_MISMATCH',
        ...(loc.file ? { file: loc.file } : {}),
        ...(loc.span ? { span: loc.span } : {}),
        target: behTarget,
        message: `post: map index in rule [${ruleId}] evaluates to ${formatType(idxType)} under event "${agg.name}.${evName}", incompatible with key type ${formatType(targetType.key)}`,
      });
    }
    targetType = targetType.value;
  }

  const rhsType = inferExprType(assign.value, eventLookup);
  if (targetType && rhsType.kind !== 'unknown' && !isFoldAssignmentCompatible(rhsType, targetType)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_POST_EVENT_TYPE_MISMATCH',
      ...(loc.file ? { file: loc.file } : {}),
      ...(loc.span ? { span: loc.span } : {}),
      target: behTarget,
      message: `post: assignment to "${assign.target.segments.join('.')}" (${formatType(targetType)}) in rule [${ruleId}] evaluates to ${formatType(rhsType)} under event "${agg.name}.${evName}"`,
    });
  }
}

function verifyDispatchLineage(behaviors, structures, ruleLocMap, diagnostics, coverageSeverity, consumedEventFields = null) {
  const aggMap = new Map((structures.aggregates ?? []).map(a => [a.name, a]));
  const storyMap = new Map((structures.stories ?? []).map(s => [s.name, s]));
  const externByName = new Map((structures.externContracts ?? []).map(ec => [ec.name, ec]));
  const portOpParams = new Map();
  for (const port of structures.ports ?? []) {
    for (const op of port.operations ?? []) {
      const pMap = new Map();
      for (const p of op.parameters ?? []) pMap.set(p.name, p.resolvedType);
      portOpParams.set(`${port.name}.${op.name}`, pMap);
    }
  }

  const dispatches = [];
  for (const beh of behaviors) {
    if (beh.layer !== 'application') continue;
    const story = storyMap.get(beh.target);
    const storyOwnParams = new Map((story?.parameters ?? []).map(p => [p.name, p.resolvedType]));

    // Collect fields returned by typed extern contracts referenced in this story
    const externOutputMap = new Map();
    for (const ext of beh.externs ?? []) {
      const ec = externByName.get(ext.name);
      const rt = ec?.returnsResolvedType;
      if (!rt || rt.kind === 'bool') continue;
      if (rt.kind === 'record' && rt.fields) {
        for (const [fName, fType] of Object.entries(rt.fields)) {
          if (!externOutputMap.has(fName)) {
            externOutputMap.set(fName, { type: fType, externName: ec.name, field: fName });
          }
        }
      }
    }

    for (const rule of beh.rules ?? []) {
      const loc = ruleLocMap.get(`${beh.target}#${rule.id}`) ?? {};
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

      for (const act of rule.actions ?? []) {
        if (act.kind !== 'dispatch' || act.modality !== 'SHALL' || !act.target) continue;
        const [aggName, cmdName] = act.target.split('.');
        const agg = aggMap.get(aggName);
        const cmd = agg?.commands.find(c => c.name === cmdName);
        if (!cmd) continue;

        const bindings = [];
        for (const param of cmd.parameters ?? []) {
          if (inputMap.has(param.name)) {
            const srcType = inputMap.get(param.name);
            const compat = isTypeCompatible(srcType, param.resolvedType, {
              allowOptionalWrap: true,
              allowNumericPromotion: false,
              exactScale: true,
              allowUnitDecimalUnwrap: true,
            });
            if (!compat) {
              diagnostics.push({
                severity: 'error',
                code: 'V2_DISPATCH_PARAM_TYPE_MISMATCH',
                ...(loc.file ? { file: loc.file } : {}),
                ...(loc.span ? { span: loc.span } : {}),
                target: beh.target,
                message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" whose parameter "${param.name}" expects ${formatType(param.resolvedType)}, but rule input "${param.name}" has incompatible type ${formatType(srcType)}`,
              });
            }
            if (consumedEventFields && rule.triggerKind === 'event' && rule.command) {
              consumedEventFields.add(`${rule.command}.${param.name}`);
            }
            bindings.push({
              param: param.name,
              source: '@PROPAGATED',
              sourceType: formatType(srcType),
              targetType: formatType(param.resolvedType),
            });
          } else if (externOutputMap.has(param.name)) {
            const extOut = externOutputMap.get(param.name);
            const compat = isTypeCompatible(extOut.type, param.resolvedType, {
              allowOptionalWrap: true,
              allowNumericPromotion: false,
              exactScale: true,
              allowUnitDecimalUnwrap: true,
            });
            if (!compat) {
              diagnostics.push({
                severity: 'error',
                code: 'V2_DISPATCH_PARAM_TYPE_MISMATCH',
                ...(loc.file ? { file: loc.file } : {}),
                ...(loc.span ? { span: loc.span } : {}),
                target: beh.target,
                message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" whose parameter "${param.name}" expects ${formatType(param.resolvedType)}, but typed extern "${extOut.externName}.${extOut.field}" returns incompatible type ${formatType(extOut.type)}`,
              });
            }
            bindings.push({
              param: param.name,
              source: '@FROM_EXTERN',
              extern: `${extOut.externName}.${extOut.field}`,
              sourceType: formatType(extOut.type),
              targetType: formatType(param.resolvedType),
            });
          } else {
            bindings.push({
              param: param.name,
              source: 'unbound',
              targetType: formatType(param.resolvedType),
            });
            diagnostics.push({
              severity: coverageSeverity,
              code: 'V2_LINEAGE_DISPATCH_UNBOUND_PARAM',
              ...(loc.file ? { file: loc.file } : {}),
              ...(loc.span ? { span: loc.span } : {}),
              target: beh.target,
              message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" requiring parameter "${param.name}: ${formatType(param.resolvedType)}", which is not directly present in trigger "${rule.command}" inputs or typed extern outputs (must be synthesized in @cloze or added to port/event/extern schema)`,
            });
          }
        }
        const aggIdField = agg.idField || 'id';
        const idAlreadyInParams = (cmd.parameters ?? []).some(param => param.name === aggIdField);
        let entityIdBinding;
        if (inputMap.has(aggIdField)) {
          const srcType = inputMap.get(aggIdField);
          if (consumedEventFields && rule.triggerKind === 'event' && rule.command) {
            consumedEventFields.add(`${rule.command}.${aggIdField}`);
          }
          entityIdBinding = {
            field: aggIdField,
            source: '@PROPAGATED',
            sourceType: formatType(srcType),
          };
        } else if (inputMap.has('entityId') || inputMap.has('id')) {
          const matchedInput = inputMap.has('entityId') ? 'entityId' : 'id';
          entityIdBinding = {
            field: aggIdField,
            source: '@ALIAS',
            matchedInput,
            sourceType: formatType(inputMap.get(matchedInput)),
          };
        } else {
          entityIdBinding = {
            field: aggIdField,
            source: 'unbound',
          };
          if (!idAlreadyInParams) {
            diagnostics.push({
              severity: 'warning',
              code: 'V2_LINEAGE_DISPATCH_UNBOUND_PARAM',
              ...(loc.file ? { file: loc.file } : {}),
              ...(loc.span ? { span: loc.span } : {}),
              target: beh.target,
              message: `story "${beh.target}" rule [${rule.id}] dispatches "${act.target}" targeting aggregate "${agg.name}" whose identity field "${aggIdField}" is not present in trigger "${rule.command}" inputs (will rely on DispatchContext / principal or @cloze synthesis)`,
            });
          }
        }
        dispatches.push({
          story: beh.target,
          ruleId: rule.id,
          trigger: rule.command,
          target: act.target,
          entityIdBinding,
          bindings,
        });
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

function resolveReadModelEventRef(rm, evRef, aggMap, aggregates) {
  if (!evRef) return null;
  if (evRef.includes('.')) {
    const [aName, eName] = evRef.split('.', 2);
    const agg = aggMap.get(aName);
    const ev = agg?.events?.find(e => e.name === eName) ?? null;
    return agg && ev ? { agg, ev } : null;
  }
  if (rm.sourceAggregate) {
    const agg = aggMap.get(rm.sourceAggregate);
    const ev = agg?.events?.find(e => e.name === evRef) ?? null;
    if (agg && ev) return { agg, ev };
  }
  for (const agg of aggregates) {
    const ev = agg.events?.find(e => e.name === evRef) ?? null;
    if (ev) return { agg, ev };
  }
  return null;
}

function recordReadModelEventFieldConsumption(rm, src, subscribedEvObjs, aggregates, consumedEventFields) {
  const parts = src.slice('eventField:'.length).trim().split('.');
  const fieldName = parts[parts.length - 1];
  if (parts.length === 3) {
    consumedEventFields.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
  } else if (parts.length === 2 && rm.sourceAggregate) {
    consumedEventFields.add(`${rm.sourceAggregate}.${parts[0]}.${parts[1]}`);
  } else if (parts.length === 2) {
    for (const agg of aggregates) {
      if (agg.events.some(e => e.name === parts[0])) {
        consumedEventFields.add(`${agg.name}.${parts[0]}.${parts[1]}`);
      }
    }
  }
  // Mirror sibling eventField propagation in v1-strict-readside.mjs
  for (const { agg, ev } of subscribedEvObjs) {
    const evFields = resolveCanonicalEventFields(agg, ev);
    if (evFields.some(ef => ef.name === fieldName)) {
      consumedEventFields.add(`${agg.name}.${ev.name}.${fieldName}`);
    }
  }
}

function collectReadModelConsumers(structures, aggMap, consumedEventFields, readStateFields) {
  const aggregates = structures.aggregates ?? [];
  for (const rm of structures.readModels ?? []) {
    const subscribedEvObjs = (rm.sourceEvents ?? [])
      .map(ref => resolveReadModelEventRef(rm, String(ref), aggMap, aggregates))
      .filter(Boolean);
    for (const f of rm.fields ?? []) {
      if (!f.source) continue;
      const src = f.source.trim();
      if (src.startsWith('eventField:')) {
        recordReadModelEventFieldConsumption(rm, src, subscribedEvObjs, aggregates, consumedEventFields);
      } else if (src.startsWith('stateField:')) {
        const parts = src.slice('stateField:'.length).trim().split('.');
        if (parts.length === 2) readStateFields.add(`${parts[0]}.${parts[1]}`);
        else if (parts.length === 1 && rm.sourceAggregate) readStateFields.add(`${rm.sourceAggregate}.${parts[0]}`);
      } else if (src === 'derived' || src.startsWith('derived:')) {
        for (const ex of f.examples ?? []) {
          const resolved = resolveReadModelEventRef(rm, ex.event, aggMap, aggregates);
          if (!resolved) continue;
          for (const k of Object.keys(ex.eventFields ?? {})) {
            consumedEventFields.add(`${resolved.agg.name}.${resolved.ev.name}.${k}`);
          }
        }
      }
    }
  }
}

function collectApplicationGuardConsumers(beh, aggregates, consumedEventFields, readStateFields) {
  for (const rule of beh.rules ?? []) {
    const guardRoots = collectExprPathRoots(rule.guard);
    if (rule.triggerKind === 'event' && rule.command) {
      const [evAggName, evName] = rule.command.split('.');
      for (const chain of guardRoots) {
        if (chain.length > 0) consumedEventFields.add(`${evAggName}.${evName}.${chain[0]}`);
      }
    }
    for (const chain of guardRoots) {
      if (chain.length < 2 || chain[0] === 'state') continue;
      for (const agg of aggregates) {
        if ((agg.aliases ?? []).includes(chain[0])) {
          readStateFields.add(`${agg.name}.${chain[1]}`);
        }
      }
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
      readStateFields.add(`${aggName}.${binding.stateField}`);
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
    const ctx = { beh, aggName, prop, loc, diagnostics: state.diagnostics, readStateFields: state.readStateFields };
    for (const binding of prop.bindings ?? []) {
      verifyEventPropagationBinding(binding, ctx);
    }
  }
}

function trackRuleStateAccess(rule, aggName, aliases, readStateFields, writtenStateFields) {
  for (const chain of collectExprPathRoots(rule.guard)) {
    if (chain.length > 1 && aliases.has(chain[0])) readStateFields.add(`${aggName}.${chain[1]}`);
  }
  for (const assign of rule.post ?? []) {
    const segs = assign.target?.segments ?? [];
    const targetRoot = segs.length > 1 && aliases.has(segs[0]) ? segs[1] : segs[0];
    if (targetRoot) writtenStateFields.add(`${aggName}.${targetRoot}`);
    for (const expr of [assign.value, assign.target?.index]) {
      if (!expr) continue;
      for (const chain of collectExprPathRoots(expr)) {
        if (chain.length > 1 && aliases.has(chain[0]) && chain[1] !== targetRoot) {
          readStateFields.add(`${aggName}.${chain[1]}`);
        }
      }
    }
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
        assign,
        agg,
        aliases,
        evName: info.event,
        evFieldMap: info.evFieldMap,
        ruleId,
        behTarget,
        loc,
        diagnostics: state.diagnostics,
        consumedEventFields: state.consumedEventFields,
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

function verifySliceRules(beh, agg, aliases, evMap, ruleLocMap, state) {
  const aggName = agg.name;
  for (const rule of beh.rules) {
    const loc = ruleLocMap.get(`${beh.target}#${rule.id}`) ?? {};
    if (rule.command) state.specifiedCommands.add(`${aggName}.${rule.command}`);
    trackRuleStateAccess(rule, aggName, aliases, state.readStateFields, state.writtenStateFields);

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
      return { event: act.event, evFieldMap: new Map(evFields.map(f => [f.name, f.resolvedType])), assignments: [] };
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

function auditSingleEventFields(ev, evKey, evFields, isEmitted, producerParamSet, audit) {
  let eventLevelWaivedFields = 0;
  for (const f of evFields) {
    const fKey = `${evKey}.${f.name}`;
    const waiver = f.waiveLineage ?? ev.waiveLineage ?? null;
    if (waiver?.reason === 'redundant-param' && waiver.ref && !producerParamSet.has(waiver.ref)) {
      pushLineageDiag(audit.diagnostics, {
        severity: 'error',
        code: 'V2_INVALID_LINEAGE_WAIVER',
        target: evKey,
        message: `event field "${fKey}" waiveLineage "redundant-param:${waiver.ref}" references parameter "${waiver.ref}" not present on any producer command of "${evKey}"`,
      });
      continue;
    }
    if (audit.consumedEventFields.has(fKey)) continue;
    if (waiver) {
      if (!f.waiveLineage && ev.waiveLineage) eventLevelWaivedFields += 1;
      audit.waivers.push({
        target: fKey,
        kind: 'event-field',
        reason: waiver.reason,
        ...(waiver.ref ? { ref: waiver.ref } : {}),
        ...(waiver.note ? { note: waiver.note } : {}),
      });
      continue;
    }
    audit.unconsumedEventFields.push(fKey);
    if (isEmitted && isNumericOrExactType(f.resolvedType)) {
      audit.unconsumedNumericEventFields.push(fKey);
      pushLineageDiag(audit.diagnostics, {
        severity: audit.failClosedNumeric ? 'error' : audit.coverageSeverity,
        code: 'V2_LINEAGE_UNCONSUMED_NUMERIC_FIELD',
        target: evKey,
        message: `numeric event field "${fKey}: ${formatType(f.resolvedType)}" is never consumed by any post:/applyEvent fold, event-triggered story, or readModel projection (fold it into state, consume it in a readModel/story, or add explicit waiveLineage)`,
      });
    } else {
      pushLineageDiag(audit.diagnostics, {
        severity: audit.coverageSeverity,
        code: 'V2_LINEAGE_UNCONSUMED_EVENT_FIELD',
        target: evKey,
        message: `event field "${fKey}" is never consumed by any post:/applyEvent fold, event-triggered story, or readModel projection`,
      });
    }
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
    auditSingleEventFields(ev, evKey, evFields, isEmitted, producerParamSet, audit);
  }
}

function auditAggregateStateFields(agg, audit) {
  const recordWaiver = (sfKey, waiver) => {
    audit.waivers.push({ target: sfKey, kind: 'state-field', reason: waiver.reason, ...(waiver.note ? { note: waiver.note } : {}) });
  };
  for (const sf of agg.stateFields ?? []) {
    const sfKey = `${agg.name}.${sf.name}`;
    const isRead = audit.readStateFields.has(sfKey);
    const isWritten = audit.writtenStateFields.has(sfKey);
    const waiver = sf.waiveLineage ?? null;
    if (!isRead && !isWritten) {
      if (waiver) recordWaiver(sfKey, waiver);
      else {
        audit.deadStateFields.push(sfKey);
        pushLineageDiag(audit.diagnostics, {
          severity: audit.coverageSeverity,
          code: 'V2_LINEAGE_DEAD_STATE_FIELD',
          target: agg.name,
          message: `state field "${sfKey}" is neither read nor written by any behavioral rule, axiom, or readModel`,
        });
      }
    } else if (isWritten && !isRead) {
      if (waiver && (waiver.reason === 'audit-log' || waiver.reason === 'external-read')) recordWaiver(sfKey, waiver);
      else {
        audit.writeOnlyStateFields.push(sfKey);
        pushLineageDiag(audit.diagnostics, {
          severity: audit.coverageSeverity,
          code: 'V2_LINEAGE_WRITE_ONLY_STATE_FIELD',
          target: agg.name,
          message: `state field "${sfKey}" is written by fold(s) but never machine-read by any guard, fold RHS, axiom, or readModel stateField: source (consume it or declare waiveLineage: audit-log | external-read)`,
        });
      }
    } else if (isRead && !isWritten) {
      if (waiver && (waiver.reason === 'immutable-config' || waiver.reason === 'seed-only')) recordWaiver(sfKey, waiver);
      else {
        audit.unwrittenStateFields.push(sfKey);
        pushLineageDiag(audit.diagnostics, {
          severity: audit.coverageSeverity,
          code: 'V2_LINEAGE_UNWRITTEN_STATE_FIELD',
          target: agg.name,
          message: `state field "${sfKey}" is read by guards/readModels but never written by any event fold (add a fold writer or declare waiveLineage: immutable-config | seed-only)`,
        });
      }
    }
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

function buildAuthzLineageMatrix(structures, strictLineage, coverageSeverity, diagnostics) {
  const authzMatrix = [];
  const undeclaredAuthzOperations = [];
  const enforceAuthzCoverage = strictLineage || (structures.roles ?? []).length > 0;
  for (const port of structures.ports ?? []) {
    for (const op of port.operations ?? []) {
      const opKey = `${port.name}.${op.name}`;
      if (op.authz) {
        authzMatrix.push({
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
        });
      } else {
        authzMatrix.push({
          operation: opKey,
          callerKind: op.callerKind ?? null,
          mode: null,
          action: null,
          scope: null,
          allowedRoles: [],
          policyRef: null,
          contextParams: [],
        });
        if (enforceAuthzCoverage) {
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

function verifyBehaviorLineages(behaviors, aggregates, aggMap, ruleLocMap, state) {
  for (const beh of behaviors) {
    if (beh.layer === 'application') {
      collectApplicationGuardConsumers(beh, aggregates, state.consumedEventFields, state.readStateFields);
      continue;
    }
    if (beh.kind !== 'slice') continue;
    const agg = aggMap.get(beh.target.split('.')[0]);
    if (!agg) continue;
    const aliases = new Set(agg.aliases ?? ['state']);
    const cmdMap = new Map((agg.commands ?? []).map(c => [c.name, c]));
    const evMap = new Map((agg.events ?? []).map(e => [e.name, e]));
    for (const ax of beh.axioms ?? []) {
      if (ax.kind !== 'invariant') continue;
      for (const chain of collectExprPathRoots(ax.expr)) {
        if (chain.length > 1 && aliases.has(chain[0])) state.readStateFields.add(`${agg.name}.${chain[1]}`);
      }
    }
    verifySliceEventPropagations(beh, agg.name, cmdMap, ruleLocMap, state);
    verifySliceRules(beh, agg, aliases, evMap, ruleLocMap, state);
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
  };

  collectReadModelConsumers(structures, aggMap, state.consumedEventFields, state.readStateFields);
  verifyBehaviorLineages(behaviors, aggregates, aggMap, ruleLocMap, state);

  const dispatches = verifyDispatchLineage(behaviors, structures, ruleLocMap, state.diagnostics, coverageSeverity, state.consumedEventFields);
  const audit = {
    ...state,
    coverageSeverity,
    failClosedNumeric,
    unspecifiedCommands: [],
    unemittedEvents: [],
    unusedProduces: [],
    unconsumedEventFields: [],
    unconsumedNumericEventFields: [],
    deadStateFields: [],
    writeOnlyStateFields: [],
    unwrittenStateFields: [],
    unsourcedReadModelFields: [],
    waivers: [],
  };

  const eventProducerParams = buildEventProducerParams(aggregates);
  for (const agg of aggregates) {
    auditAggregateCommands(agg, audit);
    auditAggregateEvents(agg, eventProducerParams, audit);
    auditAggregateStateFields(agg, audit);
  }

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
        deadStateFields: audit.deadStateFields,
        writeOnlyStateFields: audit.writeOnlyStateFields,
        unwrittenStateFields: audit.unwrittenStateFields,
        unsourcedReadModelFields: audit.unsourcedReadModelFields,
        undeclaredAuthzOperations,
      },
      waivers: audit.waivers,
    },
    diagnostics: state.diagnostics,
  };
}
