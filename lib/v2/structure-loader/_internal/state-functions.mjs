// State derived-function normalization (split from structure-loader.mjs,
// module-shape ratchet). Loader helpers arrive via deps to avoid a cycle.
import { parseExpression } from '../../../ears/parser.mjs';
import {
  AGGREGATE_CALLS, checkStateFunctionBody, collectCallNames,
} from '../../../ears/state-functions.mjs';

// State derived functions (Barry 2026-12-12): aggregates[].stateFunctions[]
// declares pure derived quantities over state, beside stateFields. The
// body is an EARS expression string parsed by the same parser; the
// canonical carries the AST so Z3 (inline expansion), the runtime axiom
// check, and the generated Scala function share one source.
function normalizeStateFunctionParams(rawParams, agg, fnName, { file, typeCtx, deps }) {
  return (rawParams ?? []).map(raw => {
    const normalizedRaw = (raw && typeof raw === 'object' && !Array.isArray(raw)
      && raw.name && !raw.type && raw.dataType)
      ? { name: raw.name, type: raw.dataType }
      : raw;
    const parsed = deps.parseTypedFieldWithChecks(normalizedRaw, {
      file,
      typePrefix: `aggregate ${agg.name}.stateFunctions.${fnName}`,
      diagOwner: `aggregate "${agg.name}" stateFunction "${fnName}" parameter`,
    }, typeCtx);
    return { name: parsed.name, type: parsed.type, resolvedType: parsed.resolvedType };
  });
}

function stateFunctionRuleRefRegistry(agg) {
  const registry = new Set(Object.keys(agg.ruleRefs ?? {}));
  for (const ref of agg.aggregateRuleRefs ?? []) {
    if (ref?.ruleId) registry.add(ref.ruleId);
    if (ref?.errCode) registry.add(ref.errCode);
  }
  return registry;
}

function checkStateFunctionName(fn, agg, ctx, deps) {
  const { stateFieldNames, commandNames, aliases, diagnostics, file } = ctx;
  const bad = !fn.name || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(fn.name)
    || AGGREGATE_CALLS.has(fn.name) || aliases.includes(fn.name)
    || stateFieldNames.has(fn.name) || commandNames.has(fn.name);
  if (bad) {
    deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_INVALID',
      `aggregate "${agg.name}" stateFunction "${fn.name}" has an invalid or colliding name `
      + '(must be an identifier distinct from state fields, commands, aliases, and sum/count/len)', file);
  }
  const seenParams = new Set();
  for (const param of fn.params) {
    if (seenParams.has(param.name) || stateFieldNames.has(param.name) || param.name === fn.name) {
      deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_INVALID',
        `aggregate "${agg.name}" stateFunction "${fn.name}" parameter "${param.name}" `
        + 'is duplicated or shadows a state field', file);
    }
    seenParams.add(param.name);
  }
}

function checkStateFunctionCycles(functions, agg, diagnostics, file, deps) {
  const byName = new Map(functions.map(f => [f.name, f]));
  const visiting = new Set();
  const done = new Set();
  const cyclic = new Set();
  const visit = (name, trail) => {
    if (done.has(name)) return;
    if (visiting.has(name)) {
      for (const member of [...trail.slice(trail.indexOf(name)), name]) cyclic.add(member);
      deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_CYCLE',
        `aggregate "${agg.name}" stateFunctions form a call cycle: ${[...trail, name].join(' -> ')} `
        + '(derived functions must be a DAG; recursion is not a derived quantity)', file);
      return;
    }
    visiting.add(name);
    for (const callee of collectCallNames(byName.get(name)?.expr)) {
      if (byName.has(callee)) visit(callee, [...trail, name]);
    }
    visiting.delete(name);
    done.add(name);
  };
  for (const fn of functions) visit(fn.name, []);
  return cyclic;
}

export function normalizeStateFunctions(agg, ctx, deps) {
  const { stateFields, commands, aliases, file, typeCtx } = ctx;
  const { diagnostics } = typeCtx;
  const rawList = agg.stateFunctions ?? [];
  if (!Array.isArray(rawList)) {
    deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_INVALID',
      `aggregate "${agg.name}" stateFunctions must be a list`, file);
    return [];
  }
  const functions = rawList.map(raw => {
    const name = String(raw?.name ?? '').trim();
    const returns = String(raw?.returns ?? raw?.returnType ?? '').trim();
    let expr = null;
    if (typeof raw?.expr !== 'string' || !raw.expr.trim()) {
      deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_INVALID',
        `aggregate "${agg.name}" stateFunction "${name}" must declare expr: "<expression>"`, file);
    } else {
      try {
        expr = parseExpression(raw.expr, { file });
      } catch (err) {
        deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_INVALID',
          `aggregate "${agg.name}" stateFunction "${name}" expr does not parse: ${err.message}`, file);
      }
    }
    if (!returns) {
      deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_INVALID',
        `aggregate "${agg.name}" stateFunction "${name}" must declare returns: <type>`, file);
    }
    return {
      name,
      params: normalizeStateFunctionParams(raw?.params, agg, name, { file, typeCtx, deps }),
      returns,
      returnsResolvedType: returns
        ? deps.parseTypeExpr(returns, typeCtx.exactMap, typeCtx.voMap, {
          diagnostics, file,
          contextLabel: `aggregate ${agg.name}.stateFunctions.${name}.returns`,
          nominalTypes: typeCtx.nominalTypes,
        })
        : { kind: 'unknown' },
      expr,
      ...(raw?.desc ? { desc: String(raw.desc) } : {}),
      ...(raw?.ruleRef ? { ruleRef: String(raw.ruleRef) } : {}),
    };
  });
  deps.checkDuplicates(functions, f => f.name, `aggregate "${agg.name}" stateFunction`, file, diagnostics);
  const nameCtx = {
    stateFieldNames: new Set(stateFields.map(f => f.name)),
    commandNames: new Set(commands.map(c => c.name)),
    aliases, diagnostics, file,
  };
  for (const fn of functions) checkStateFunctionName(fn, agg, nameCtx, deps);
  const registry = stateFunctionRuleRefRegistry(agg);
  for (const fn of functions) {
    if (fn.ruleRef && !registry.has(fn.ruleRef)) {
      deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_UNKNOWN_RULE_REF',
        `aggregate "${agg.name}" stateFunction "${fn.name}" ruleRef "${fn.ruleRef}" `
        + 'is not registered in the aggregate ruleRefs registry', file);
    }
  }
  const cyclic = checkStateFunctionCycles(functions, agg, diagnostics, file, deps);
  const env = {
    aggName: agg.name,
    aliases: new Set(aliases),
    stateFields: new Map(stateFields.map(f => [f.name, f.resolvedType])),
    functions: new Map(functions.map(f => [f.name, f])),
  };
  for (const fn of functions) {
    if (!fn.expr) continue;
    for (const message of checkStateFunctionBody(fn, env)) {
      deps.pushLoaderError(diagnostics, 'V2_STATE_FUNCTION_INVALID',
        `aggregate "${agg.name}" ${message}`, file);
    }
  }
  // Cyclic functions never reach canonical/symbol table: expanding
  // them in the SMT gate would not terminate. The cycle diagnostic
  // above is the failure; callers then also see an unknown call.
  return cyclic.size > 0 ? functions.filter(fn => !cyclic.has(fn.name)) : functions;
}

