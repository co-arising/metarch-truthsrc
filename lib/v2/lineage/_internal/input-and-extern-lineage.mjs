// Reverse dead-input & typed-extern output field lineage audit (Ring 0 truth-source completeness).
// Catches:
//   1. Unused aggregate command input parameters (never referenced in domain guard/post/actions/eventPropagation)
//   2. Unused inbound port operation parameters (never referenced in story guard/actions/dispatch/authz/idempotency/query)
//   3. Unused typed externContract record output fields (never consumed by story guard/actions/dispatch)

function addExprRootSymbols(expr, collectRoots, used) {
  for (const chain of collectRoots(expr)) used.add(chain[0]);
}

function addNonAliasExprRoots(expr, aliases, collectRoots, used) {
  for (const chain of collectRoots(expr)) {
    if (!(chain.length > 1 && aliases.has(chain[0]))) used.add(chain[0]);
  }
}

function collectActionSymbols(actions, collectRoots, used) {
  if (!actions) return;
  for (const act of actions) {
    if (act.expr) addExprRootSymbols(act.expr, collectRoots, used);
    if (act.value) addExprRootSymbols(act.value, collectRoots, used);
    if (act.constraint) addExprRootSymbols(act.constraint, collectRoots, used);
    if (act.inputs) {
      for (const name of act.inputs) used.add(name);
    }
    if (act.fields) {
      for (const name of act.fields) used.add(name);
    }
  }
}

function addIdempotencyTokens(keyStr, used) {
  if (!keyStr) return;
  const matches = String(keyStr).match(/[A-Za-z_][A-Za-z0-9_]*/gu);
  if (matches) {
    for (const tok of matches) used.add(tok);
  }
}

function collectPropagatedCmdParams(eventPropagations, cmdName, used) {
  if (!eventPropagations) return;
  for (const prop of eventPropagations) {
    if (prop.command !== cmdName) continue;
    for (const b of prop.bindings) {
      if (b.paramName) used.add(b.paramName);
    }
  }
}

function collectRuleCmdParams(rule, aliases, collectRoots, used) {
  addNonAliasExprRoots(rule.guard, aliases, collectRoots, used);
  if (rule.post) {
    for (const assign of rule.post) {
      addNonAliasExprRoots(assign.value, aliases, collectRoots, used);
      if (assign.target?.index) addExprRootSymbols(assign.target.index, collectRoots, used);
    }
  }
  collectActionSymbols(rule.actions, collectRoots, used);
}

function collectCommandUsedParams(agg, cmd, domainSlices, collectRoots) {
  const used = new Set();
  const aliases = new Set(agg.aliases || ['state']);
  let hasRules = false;
  for (const beh of domainSlices) {
    if (beh.target.split('.')[0] !== agg.name) continue;
    collectPropagatedCmdParams(beh.eventPropagations, cmd.name, used);
    for (const rule of beh.rules) {
      if (rule.command !== cmd.name) continue;
      hasRules = true;
      collectRuleCmdParams(rule, aliases, collectRoots, used);
    }
  }
  return { hasRules, used };
}

function auditSingleCommandParams(agg, cmd, domainSlices, ctx) {
  if (!cmd.parameters || cmd.parameters.length === 0) return;
  const { hasRules, used } = collectCommandUsedParams(agg, cmd, domainSlices, ctx.collectRoots);
  if (!hasRules) return;
  for (const p of cmd.parameters) {
    if (used.has(p.name)) continue;
    const key = `${agg.name}.${cmd.name}.${p.name}`;
    if (p.waiveLineage) {
      ctx.audit.waivers.push({ target: key, kind: 'command-param', reason: p.waiveLineage.reason, ...(p.waiveLineage.note ? { note: p.waiveLineage.note } : {}) });
      continue;
    }
    ctx.audit.unusedCommandParameters.push(key);
    ctx.pushDiag(ctx.audit.diagnostics, {
      severity: 'warning',
      code: 'V2_LINEAGE_UNUSED_COMMAND_PARAM',
      target: `${agg.name}.${cmd.name}`,
      message: `command parameter "${key}" is never referenced by any domain rule guard, post: fold, or event propagation (remove unused parameter or declare waiveLineage: transient-input | routing-id | external-compat)`,
    });
  }
}

function collectAuthzUsedParams(authz, used) {
  if (!authz) return;
  if (authz.contextParams) {
    for (const p of authz.contextParams) used.add(p);
  }
  if (authz.bindPrincipal) {
    for (const bp of authz.bindPrincipal) used.add(typeof bp === 'string' ? bp : bp.param);
  }
  if (authz.resource?.ownerField) used.add(authz.resource.ownerField);
  if (authz.resource?.idParam) used.add(authz.resource.idParam);
  if (authz.resource?.tenantField) used.add(authz.resource.tenantField);
}

function collectReadModelQueryKeys(rm, aggMap, used) {
  if (!rm) return;
  if (rm.fields) {
    for (const f of rm.fields) used.add(f.name);
  }
  used.add('id');
  used.add('entityId');
  if (!rm.sourceAggregate) return;
  const agg = aggMap.get(rm.sourceAggregate);
  if (agg?.idField) used.add(agg.idField);
  const lower = rm.sourceAggregate.charAt(0).toLowerCase() + rm.sourceAggregate.slice(1);
  used.add(`${lower}Id`);
  const tailWord = rm.sourceAggregate.match(/([A-Z][a-z0-9]+)$/u)?.[1];
  if (tailWord) used.add(`${tailWord.toLowerCase()}Id`);
}

function collectStoryPortRuleParams(beh, portName, opKey, ctx, used) {
  const st = ctx.storyStructMap.get(beh.target);
  addIdempotencyTokens(st?.callerContract?.idempotencyKey, used);
  if (st?.queryPort === portName && st.views) {
    for (const v of st.views) collectReadModelQueryKeys(ctx.rmByName.get(v), ctx.aggMap, used);
  }
  for (const rule of beh.rules) {
    if (rule.command !== opKey) continue;
    addExprRootSymbols(rule.guard, ctx.collectRoots, used);
    collectActionSymbols(rule.actions, ctx.collectRoots, used);
  }
}

function collectDispatchUsedParams(dispatches, opKey, used) {
  for (const d of dispatches) {
    if (d.trigger !== opKey) continue;
    if (d.entityIdBinding && d.entityIdBinding.source !== 'unbound') {
      used.add(d.entityIdBinding.matchedInput || d.entityIdBinding.field);
    }
    for (const b of d.bindings) {
      if (b.source === '@PROPAGATED') used.add(b.param);
    }
  }
}

function collectPortOpUsedParams(port, op, matchedStories, ctx) {
  const opKey = `${port.name}.${op.name}`;
  const used = new Set();
  collectAuthzUsedParams(op.authz, used);
  addIdempotencyTokens(port.callerContract?.idempotencyKey, used);
  if (ctx.rmByName.has(op.returns)) {
    collectReadModelQueryKeys(ctx.rmByName.get(op.returns), ctx.aggMap, used);
  }
  for (const beh of matchedStories) collectStoryPortRuleParams(beh, port.name, opKey, ctx, used);
  collectDispatchUsedParams(ctx.dispatches, opKey, used);
  return used;
}

function auditSinglePortOpParams(port, op, appStories, ctx) {
  if (!op.parameters || op.parameters.length === 0) return;
  const opKey = `${port.name}.${op.name}`;
  const matchedStories = appStories.filter(s => s.rules.some(r => r.command === opKey));
  if (matchedStories.length === 0) return;
  const used = collectPortOpUsedParams(port, op, matchedStories, ctx);
  for (const p of op.parameters) {
    if (used.has(p.name)) continue;
    const key = `${opKey}.${p.name}`;
    if (p.waiveLineage) {
      ctx.audit.waivers.push({ target: key, kind: 'port-param', reason: p.waiveLineage.reason, ...(p.waiveLineage.note ? { note: p.waiveLineage.note } : {}) });
      continue;
    }
    ctx.audit.unusedPortParameters.push(key);
    ctx.pushDiag(ctx.audit.diagnostics, {
      severity: 'warning',
      code: 'V2_LINEAGE_UNUSED_PORT_PARAM',
      target: opKey,
      message: `inbound port parameter "${key}" is never consumed by story guards, dispatches, actions, authz, or idempotencyKey (remove unused parameter or declare waiveLineage: cloze-consumed | routing-id | external-compat)`,
    });
  }
}

function isMatchingExternObject(obj, ecName, ecIdx) {
  if (obj.kind === 'extern-ref') return obj.name === ecName || obj.index === ecIdx;
  if (obj.kind === 'call') return obj.name === ecName;
  return false;
}

function collectExternMemberFields(expr, ecName, ecIdx, consumed) {
  if (!expr) return;
  if (expr.kind === 'member' && expr.object && isMatchingExternObject(expr.object, ecName, ecIdx)) {
    consumed.add(expr.field);
  }
  for (const key of ['object', 'left', 'right', 'argument', 'element', 'target', 'collection', 'index', 'body', 'min', 'max']) {
    if (expr[key]) collectExternMemberFields(expr[key], ecName, ecIdx, consumed);
  }
  for (const key of ['args', 'elements']) {
    if (Array.isArray(expr[key])) {
      for (const item of expr[key]) collectExternMemberFields(item, ecName, ecIdx, consumed);
    }
  }
}

function collectStoryExternRuleOutputs(beh, ecName, consumed) {
  const ecIdx = beh.externs.findIndex(e => e.name === ecName);
  for (const rule of beh.rules) {
    collectExternMemberFields(rule.guard, ecName, ecIdx, consumed);
    if (!rule.actions) continue;
    for (const act of rule.actions) {
      if (act.constraint) collectExternMemberFields(act.constraint, ecName, ecIdx, consumed);
      if (act.expr) collectExternMemberFields(act.expr, ecName, ecIdx, consumed);
    }
  }
}

function collectExternConsumedOutputs(ecName, usingStories, dispatches) {
  const consumed = new Set();
  for (const d of dispatches) {
    for (const b of d.bindings) {
      if (b.source === '@FROM_EXTERN' && b.extern.startsWith(`${ecName}.`)) {
        consumed.add(b.extern.slice(ecName.length + 1));
      }
    }
  }
  for (const beh of usingStories) collectStoryExternRuleOutputs(beh, ecName, consumed);
  return consumed;
}

function buildVoWaiverMap(valueObjects) {
  const voFieldWaivers = new Map();
  for (const vo of valueObjects) {
    if (!vo.fields) continue;
    const fMap = new Map();
    for (const f of vo.fields) if (f.waiveLineage) fMap.set(f.name, f.waiveLineage);
    if (fMap.size > 0) voFieldWaivers.set(vo.name, fMap);
  }
  return voFieldWaivers;
}

function auditSingleExternContract(ec, appStories, voFieldWaivers, ctx) {
  const rt = ec.returnsResolvedType;
  if (!rt || rt.kind !== 'record' || rt.exactForm === 'unit-decimal') return;
  const usingStories = appStories.filter(b => b.externs && b.externs.some(e => e.name === ec.name));
  if (usingStories.length === 0) return;
  const consumed = collectExternConsumedOutputs(ec.name, usingStories, ctx.dispatches);
  const fWaivers = voFieldWaivers.get(rt.typeName);
  for (const fName of Object.keys(rt.fields)) {
    if (consumed.has(fName)) continue;
    const key = `${ec.name}.${fName}`;
    const w = fWaivers?.get(fName);
    if (w) {
      ctx.audit.waivers.push({ target: key, kind: 'extern-output', reason: w.reason, ...(w.note ? { note: w.note } : {}) });
      continue;
    }
    ctx.audit.unusedExternOutputs.push(key);
    ctx.pushDiag(ctx.audit.diagnostics, {
      severity: 'warning',
      code: 'V2_LINEAGE_UNUSED_EXTERN_OUTPUT',
      target: ec.name,
      message: `typed externContract output field "${key}" is never consumed by any referencing story guard, action, or dispatch binding`,
    });
  }
}

export function auditInputAndExternLineage({ behaviors, structures, dispatches, audit, collectRoots, pushDiag }) {
  const aggregates = structures.aggregates || [];
  const domainSlices = behaviors.filter(b => b.kind === 'slice');
  const appStories = behaviors.filter(b => b.layer === 'application');
  const ctx = {
    audit,
    collectRoots,
    pushDiag,
    dispatches,
    aggMap: new Map(aggregates.map(a => [a.name, a])),
    rmByName: new Map((structures.readModels || []).map(r => [r.name, r])),
    storyStructMap: new Map((structures.stories || []).map(s => [s.name, s])),
  };
  for (const agg of aggregates) {
    for (const cmd of agg.commands || []) auditSingleCommandParams(agg, cmd, domainSlices, ctx);
  }
  for (const port of structures.ports || []) {
    for (const op of port.operations || []) auditSinglePortOpParams(port, op, appStories, ctx);
  }
  const voFieldWaivers = buildVoWaiverMap(structures.valueObjects || []);
  for (const ec of structures.externContracts || []) auditSingleExternContract(ec, appStories, voFieldWaivers, ctx);
}
