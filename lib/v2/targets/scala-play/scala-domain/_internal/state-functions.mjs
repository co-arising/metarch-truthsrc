// State derived-function Scala emission (split from scala-domain.mjs,
// module-shape ratchet): <Agg>StateFunctions pure functions + the env
// fragment that lets guards/axioms/folds call them.
import { renderValScala } from '../../ears-simplify.mjs';
import { v1ScalaTypeString } from './extern-contracts.mjs';

export function stateFunctionsEnv(agg) {
  const fns = agg.stateFunctions ?? [];
  return fns.length > 0
    ? { stateFunctions: new Map(fns.map(fn => [fn.name, fn])), stateFunctionsObject: `${agg.name}StateFunctions` }
    : {};
}


// State derived functions: pure functions of state declared in truth
// (aggregates[].stateFunctions), rendered from the same AST the SMT
// encoder inlines. Derived quantities are never stored: no journal,
// proto, or state field carries them.
export function generateAggregateStateFunctions(agg, packageName, nominalIdx) {
  const aggName = agg.name;
  const stateTypes = new Map((agg.stateFields ?? []).map(sf => [sf.name, sf.resolvedType]));
  const aliases = new Set(['state', ...(agg.aliases ?? []), aggName.toLowerCase()]);
  const lines = [
    `package ${packageName}.domain.entities`,
    '',
    `import ${packageName}.domain.entities.${aggName}Entity._`,
    '',
    `object ${aggName}StateFunctions {`,
  ];
  for (const fn of agg.stateFunctions ?? []) {
    const env = {
      aliases,
      stateTypes,
      paramTypes: new Map((fn.params ?? []).map(p => [p.name, p.resolvedType])),
      paramPrefix: '',
      ...stateFunctionsEnv(agg),
    };
    const params = (fn.params ?? [])
      .map(p => `${p.name}: ${v1ScalaTypeString(p.resolvedType, packageName, nominalIdx)}`)
      .join(', ');
    const ret = v1ScalaTypeString(fn.returnsResolvedType, packageName, nominalIdx);
    if (fn.desc) lines.push(`  // ${String(fn.desc).replace(/\s+/gu, ' ')}`);
    if (fn.ruleRef) lines.push(`  // @RuleRef(${fn.ruleRef})`);
    lines.push(`  def ${fn.name}(state: State${params ? `, ${params}` : ''}): ${ret} =`);
    lines.push(`    ${renderValScala(fn.expr, env)}`);
    lines.push('');
  }
  lines.push('}', '');
  return lines.join('\n');
}

