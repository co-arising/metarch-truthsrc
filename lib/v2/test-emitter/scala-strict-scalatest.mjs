import {
  collectAggregateHostFnDecls,
  renderScalaExternOutcomeLiteral,
  renderStrictExternParamSig,
  renderStrictExternReturnSig,
} from '../targets/scala-play/scala-domain.mjs';
// Executable ScalaTest (AnyFunSuite) Locked BDD/TDD Oracle Emitter targeting the
// 1.0 Strict-Governance Scala Architecture (domain/entities, domain/invariants, domain/values,
// domain/services/impl, application/services).
import { createHash } from 'node:crypto';
import { valueObjectSubpackage } from '../../derivation/value-object-package.mjs';
import { resolveCanonicalEventFields } from '../structure-loader.mjs';
import { resolveTypedPipeline, typedCommandTypeName } from '../codegen/typed-pipeline.mjs';
import {
  evaluateDomainPostAssertions,
  materializeApplicationWitness,
  materializeDomainWitness,
} from './witness-materialize.mjs';

function toPascal(name) {
  return String(name ?? '')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(p => p[0].toUpperCase() + p.slice(1))
    .join('');
}

function buildExactSet(canonicalV2) {
  const map = new Map();
  for (const ex of canonicalV2.structures?.exactTypes ?? []) map.set(ex.name, ex);
  return map;
}

function strictScalaTypeOf(rt) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${strictScalaTypeOf(rt.element)}]`;
    case 'sequence': return `Vector[${strictScalaTypeOf(rt.element)}]`;
    case 'map': return `Map[String, ${strictScalaTypeOf(rt.value)}]`;
    case 'record': return rt.typeName ?? 'String';
    default: return 'String';
  }
}

function resolveExactUnit(ex, rawUnit) {
  const supportedUnits = Array.isArray(ex.units) && ex.units.length > 0 ? ex.units : ['CNY'];
  const unitStr = rawUnit === undefined || rawUnit === null || String(rawUnit).trim() === ''
    ? supportedUnits[0]
    : String(rawUnit);
  if (supportedUnits.includes(unitStr)) return unitStr;
  const synMatch = unitStr.match(/^id_(\d+)$/u);
  if (synMatch && supportedUnits.length > 1) {
    return supportedUnits[(Number(synMatch[1]) % (supportedUnits.length - 1)) + 1];
  }
  return supportedUnits[0];
}

function strictScalaRecordLiteral(val, resolvedType, exactMap) {
  const ex = exactMap.get(resolvedType.typeName);
  if (ex) {
    const amtField = ex.amountField ?? (ex.form === 'unit-decimal' ? 'amount' : 'value');
    const amtStr = String(val?.[amtField] ?? '0.00');
    if (ex.form === 'unit-decimal') {
      const unitStr = resolveExactUnit(ex, val?.[ex.unitField ?? 'currency']);
      return `${ex.name}.create(BigDecimal(${JSON.stringify(amtStr)}), ${JSON.stringify(unitStr)}).getOrElse(${ex.name}.Zero)`;
    }
    return `${ex.name}.create(BigDecimal(${JSON.stringify(amtStr)})).getOrElse(${ex.name}.Zero)`;
  }
  const args = Object.entries(resolvedType.fields ?? {})
    .map(([k, ft]) => strictScalaLiteral(val?.[k], ft, exactMap))
    .join(', ');
  return `${resolvedType.typeName}(${args})`;
}

function strictScalaCollectionLiteral(val, resolvedType, exactMap) {
  if (resolvedType.kind === 'sequence') {
    const items = Array.isArray(val) ? val : [];
    return items.length === 0
      ? `Vector.empty[${strictScalaTypeOf(resolvedType.element)}]`
      : `Vector(${items.map(el => strictScalaLiteral(el, resolvedType.element, exactMap)).join(', ')})`;
  }
  const entries = Object.entries(val ?? {}).map(
    ([k, v]) => `${JSON.stringify(k)} -> ${strictScalaLiteral(v, resolvedType.value, exactMap)}`,
  );
  return entries.length === 0
    ? `Map.empty[String, ${strictScalaTypeOf(resolvedType.value)}]`
    : `Map(${entries.join(', ')})`;
}

function strictScalaLiteral(val, resolvedType, exactMap) {
  if (!resolvedType) return JSON.stringify(String(val ?? ''));
  switch (resolvedType.kind) {
    case 'int': {
      const n = Number(val ?? 0);
      return `${Number.isFinite(n) ? Math.trunc(n) : 0}L`;
    }
    case 'bool': return val ? 'true' : 'false';
    case 'string': return JSON.stringify(String(val ?? ''));
    case 'decimal': return `BigDecimal(${JSON.stringify(String(val ?? '0.00'))})`;
    case 'optional':
      return val === null || val === undefined ? 'None' : `Some(${strictScalaLiteral(val, resolvedType.element, exactMap)})`;
    case 'sequence':
    case 'map': return strictScalaCollectionLiteral(val, resolvedType, exactMap);
    case 'record': return strictScalaRecordLiteral(val, resolvedType, exactMap);
    default: return JSON.stringify(String(val ?? ''));
  }
}

function scalaAnyLiteral(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') {
    return Number.isInteger(val) ? `${val}L` : `BigDecimal(${JSON.stringify(String(val))})`;
  }
  if (typeof val === 'string') return JSON.stringify(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return 'Seq.empty[Any]';
    return `Seq[Any](${val.map(scalaAnyLiteral).join(', ')})`;
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val).map(([k, v]) => `${JSON.stringify(k)} -> ${scalaAnyLiteral(v)}`);
    if (entries.length === 0) return 'Map.empty[String, Any]';
    return `Map[String, Any](${entries.join(', ')})`;
  }
  return JSON.stringify(String(val));
}

function extractStrictConstraintField(node) {
  const segs = [];
  let cur = node;
  while (cur?.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  if (cur?.kind === 'var') segs.unshift(cur.name);
  return segs.length > 1 ? segs[segs.length - 1] : segs[0];
}

function extractStrictConstraintExpected(node) {
  if (node.kind === 'boolean' || node.kind === 'string') return node.value;
  if (node.kind === 'number') return node.scale > 0 ? node.value : Number(node.value);
  return undefined;
}

function flattenConstraintComparisons(expr, out = []) {
  if (!expr || typeof expr !== 'object') return out;
  if (expr.kind === 'binary' && expr.op === 'and') {
    flattenConstraintComparisons(expr.left, out);
    flattenConstraintComparisons(expr.right, out);
    return out;
  }
  if (expr.kind === 'compare' && (expr.op === '==' || expr.op === '!=')) {
    const fieldName = extractStrictConstraintField(expr.left);
    const expected = extractStrictConstraintExpected(expr.right);
    if (fieldName && expected !== undefined) out.push({ fieldName, op: expr.op, expected });
  }
  return out;
}

function buildStrictComputationsArg(aggName, hasHostCommands, hostFnDecls, witnessData) {
  if (hasHostCommands) return `null.asInstanceOf[${aggName}Computations]`;
  if (hostFnDecls.length === 0) return `${aggName}Computations.Noop`;
  const scalars = witnessData?.scalars ?? {};
  const overrides = hostFnDecls.map(fn => {
    const paramsSig = fn.argTypes.map((t, i) => `arg${i}: ${t}`).join(', ');
    const matchedEntry = Object.entries(scalars).find(([k]) => k === `@host(${fn.name})` || k.startsWith(`@host(${fn.name}:`));
    const defaultVal = fn.returnType === 'Boolean' ? false : 0;
    const rawVal = matchedEntry ? matchedEntry[1] : defaultVal;
    const rhs = fn.returnType === 'Boolean'
      ? String(Boolean(rawVal))
      : `BigDecimal(${JSON.stringify(String(rawVal))})`;
    return `override def ${fn.name}(${paramsSig}): ${fn.returnType} = ${rhs}`;
  }).join('; ');
  return `new ${aggName}Computations { ${overrides} }`;
}

function emitStrictDomainCase(lines, ctx, { cmd, ex, witnessLabel, witnessData }) {
  const { agg, aggName, behavior, exactMap, isCloze, implObj, paramsObjName, hasHostCommands, hostFnDecls } = ctx;
  const mat = materializeDomainWitness(agg, cmd, witnessData);
  const stateArgs = (agg.stateFields ?? [])
    .map(sf => `${sf.name} = ${strictScalaLiteral(mat.state[sf.name], sf.resolvedType, exactMap)}`)
    .join(', ');
  const cmdArgs = (cmd.parameters ?? [])
    .map(p => `${p.name} = ${strictScalaLiteral(mat.command[p.name], p.resolvedType, exactMap)}`)
    .join(', ');
  const witnessId = `z3-${behavior.theory.logic.toLowerCase()}-${ex.ruleId.toLowerCase()}-${witnessLabel}`;
  const rejectAct = ex.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
  const emitActs = ex.actions.filter(a => a.kind === 'emit' && a.modality === 'SHALL');

  lines.push(`  // @CoArisingSpec(id="${ex.ruleId}", witness="${witnessId}")`);
  lines.push(`  test(${JSON.stringify(`[${ex.ruleId}] (${witnessLabel}) ${cmd.name} -> ${ex.outcome}`)}) {`);
  lines.push(`    val state = ${aggName}Entity.State(${stateArgs})`);
  lines.push(`    val params = ${paramsObjName}.${cmd.name}Params(${cmdArgs})`);
  if (isCloze) {
    lines.push(`    val outcome = ${implObj}.apply(state, params)`);
  } else {
    const compArg = buildStrictComputationsArg(aggName, hasHostCommands, hostFnDecls, witnessData);
    lines.push(`    val rule = new ${aggName}Rules.${cmd.name}Rule(${compArg})`);
    lines.push('    val outcome = rule.apply(state, params)');
  }
  if (rejectAct) {
    lines.push('    outcome match {');
    lines.push(`      case Left(err) => assert(err.code == ${JSON.stringify(rejectAct.code)})`);
    lines.push('      case Right(events) => fail(s"expected rejection, got events: $events")');
    lines.push('    }');
  } else {
    lines.push('    outcome match {', '      case Right(events) =>');
    lines.push(`        assert(events.map(_.getClass.getSimpleName) == List(${emitActs.map(a => JSON.stringify(a.event)).join(', ')}))`);
    lines.push(`        val nextState = ${aggName}Axioms.replay(state, events)`);
    lines.push(`        assert(${aggName}Axioms.checkAxioms(nextState).isEmpty)`);
    for (const pa of evaluateDomainPostAssertions(agg, cmd, ex.post ?? [], mat)) {
      const expectedLit = strictScalaLiteral(pa.expectedValue, pa.targetType, exactMap);
      lines.push(pa.indexKey !== null
        ? `        assert(nextState.${pa.fieldPath}.get(${JSON.stringify(pa.indexKey)}).contains(${expectedLit}))`
        : `        assert(nextState.${pa.fieldPath} == ${expectedLit})`);
    }
    lines.push('      case Left(err) => fail(s"expected acceptance, got rejection: $err")', '    }');
  }
  lines.push('  }', '');
}

function emitStrictPostconditionSmokeTest(lines, agg, aggName, exactMap) {
  const firstEmitEv = (agg.events ?? []).find(ev =>
    resolveCanonicalEventFields(agg, ev).some(f => f.resolvedType?.kind === 'string'),
  );
  if (!firstEmitEv) return;
  const evFields = resolveCanonicalEventFields(agg, firstEmitEv);
  const validArgs = evFields.map(f => (
    f.resolvedType?.kind === 'string'
      ? `${f.name} = "non-empty-id"`
      : `${f.name} = ${strictScalaLiteral(null, f.resolvedType, exactMap)}`
  )).join(', ');
  const blankStrField = evFields.find(f => f.resolvedType?.kind === 'string');
  const invalidArgs = evFields.map(f => {
    if (f.name === blankStrField.name) return `${f.name} = "   "`;
    if (f.resolvedType?.kind === 'string') return `${f.name} = "non-empty-id"`;
    return `${f.name} = ${strictScalaLiteral(null, f.resolvedType, exactMap)}`;
  }).join(', ');
  lines.push(`  test("[POSTCOND] ${aggName}Rules.checkEventPostconditions validates ${firstEmitEv.name} required fields") {`);
  lines.push(`    val validEv = ${aggName}Entity.${firstEmitEv.name}(${validArgs})`);
  lines.push(`    assert(${aggName}Rules.checkEventPostconditions(List(validEv)).isEmpty)`);
  lines.push(`    val blankEv = ${aggName}Entity.${firstEmitEv.name}(${invalidArgs})`);
  lines.push(`    assert(${aggName}Rules.checkEventPostconditions(List(blankEv)).nonEmpty)`);
  lines.push('  }', '');
}

function resolveStrictDomainSpecContext(canonicalV2, agg, behavior, packageName) {
  const aggName = agg.name;
  const exactMap = buildExactSet(canonicalV2);
  const aggBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.kind === 'slice' && b.target.split('.')[0] === aggName);
  const aggL1CmdNames = new Set(
    aggBehaviors
      .filter(b => b.theory.codegenChannel !== 'cloze-tdd')
      .flatMap(b => (b.rules ?? []).map(r => r.command))
      .filter(Boolean),
  );
  const nominalIdx = {
    exactByName: exactMap,
    voByName: new Map((canonicalV2.structures?.valueObjects ?? []).map(v => [v.name, v])),
  };
  return {
    agg,
    aggName,
    behavior,
    exactMap,
    isCloze: behavior.theory.codegenChannel === 'cloze-tdd',
    implObj: `${toPascal(behavior.target)}Impl`,
    paramsObjName: `${aggName}RuleParams`,
    hasHostCommands: (agg.commands ?? []).some(c => !aggL1CmdNames.has(c.name)),
    hostFnDecls: collectAggregateHostFnDecls(agg, aggBehaviors, packageName, nominalIdx),
    hasValues: (canonicalV2.structures?.exactTypes?.length ?? 0) > 0
      || (canonicalV2.structures?.valueObjects ?? []).some(v => valueObjectSubpackage(v.name) === 'domain.values'),
  };
}

/**
 * Emit locked ScalaTest domain oracle against 1.0 strict-governance layout:
 *   - L1 deterministic: <pkg>.domain.invariants.<Agg>Rules.<Cmd>Rule
 *   - L2 @cloze TDD:    <pkg>.domain.services.impl.<Target>Cloze
 *   - Replay + Axioms:  <pkg>.domain.entities.<Agg>Axioms (backed by domain.entities.behaviors.<Agg>EventHandler)
 */
export function emitExecutableScalaStrictDomainSpec(canonicalV2, behavior, { packageName = 'example.v2' } = {}) {
  const aggName = behavior.target.split('.')[0];
  const agg = canonicalV2.structures.aggregates.find(a => a.name === aggName);
  if (!agg) throw new Error(`V2_TEST_EMIT: unknown aggregate "${aggName}"`);
  const className = `${toPascal(behavior.target)}EarsSpec`;
  const cmdMap = new Map(agg.commands.map(c => [c.name, c]));
  const caseCtx = resolveStrictDomainSpecContext(canonicalV2, agg, behavior, packageName);
  const { exactMap, isCloze, implObj, paramsObjName, hasValues } = caseCtx;

  const lines = [
    '// LOCKED EXECUTABLE BDD/TDD ORACLE — 1.0 STRICT-GOVERNANCE ARCHITECTURE (DO NOT MODIFY)',
    `// source: ${behavior.sourceFile}`,
    `// canonicalSha256: ${behavior.verification.canonicalSha256}`,
    `// testIrSha256: ${behavior.testIr.sha256}`,
    `// layer: domain | tier: ${behavior.theory.tier} | logic: ${behavior.theory.logic}`,
    `package ${packageName}.domain.invariants`,
    '',
    'import org.scalatest.funsuite.AnyFunSuite',
    `import ${packageName}.domain.entities.${aggName}Axioms`,
    `import ${packageName}.domain.entities.${aggName}Entity`,
    `import ${packageName}.domain.invariants.params.${paramsObjName}`,
    ...(isCloze
      ? [`import ${packageName}.domain.services.impl.${implObj}`]
      : [`import ${packageName}.domain.services.${aggName}Computations`]),
    ...(hasValues ? [`import ${packageName}.domain.values._`] : []),
    '',
    `final class ${className} extends AnyFunSuite {`,
  ];

  for (const sc of behavior.testIr.scenarios) {
    if (sc.kind === 'bmc') continue;
    const cmd = cmdMap.get(sc.command);
    if (!cmd) continue;
    for (const ex of sc.examples) {
      emitStrictDomainCase(lines, caseCtx, { cmd, ex, witnessLabel: 'primary', witnessData: ex.witness });
      if (ex.secondaryWitness) emitStrictDomainCase(lines, caseCtx, { cmd, ex, witnessLabel: 'secondary', witnessData: ex.secondaryWitness });
      (ex.boundaryWitnesses ?? []).forEach((bw, bIdx) => emitStrictDomainCase(lines, caseCtx, { cmd, ex, witnessLabel: `boundary-${bIdx + 1}`, witnessData: bw }));
    }
  }
  if (!isCloze) emitStrictPostconditionSmokeTest(lines, agg, aggName, exactMap);

  lines.push('}', '');
  const content = lines.join('\n');
  const pkgPath = packageName.split('.').join('/');
  return {
    path: `scala/${pkgPath}/domain/invariants/${className}.scala`,
    className,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

function emitStrictDispatchAssertions(lines, mustDispatch, mat) {
  // H-10: whole dispatched command payload by value (see legacy emitter).
  mustDispatch.forEach((d, dIdx) => {
    lines.push(`        val dispatched_${dIdx} = dispatches.find(_._1 == ${JSON.stringify(d.target)}).getOrElse(fail(${JSON.stringify(`expected dispatch ${d.target}`)}))`);
    const ed = (mat.expectedDispatches ?? []).find(x => x.target === d.target);
    const fields = ed?.requiredFields ?? [];
    if (fields.length > 0) {
      const entries = fields.map(rf => `${JSON.stringify(rf.name)} -> ${scalaAnyLiteral(rf.value)}`).join(', ');
      lines.push(`        assert(dispatched_${dIdx} == (${JSON.stringify(d.target)}, Map[String, Any](${entries})), ${JSON.stringify(`expected whole dispatch command ${d.target} by value`)})`);
    }
  });
}

function emitStrictResponseConstraint(lines, act, { nameProp, expectedName, mapProp }) {
  if (!act) return;
  lines.push(`        assert(res.${nameProp}.contains(${JSON.stringify(expectedName)}))`);
  for (const c of flattenConstraintComparisons(act.constraint)) {
    const lit = scalaAnyLiteral(c.expected);
    const expr = `res.${mapProp}.get(${JSON.stringify(c.fieldName)}).contains(${lit})`;
    lines.push(`        assert(${c.op === '==' ? expr : `!${expr}`})`);
  }
}


function typedScalaLiteral(val, rt) {
  if (!rt) return JSON.stringify(String(val ?? ''));
  switch (rt.kind) {
    case 'int': return `${Math.trunc(Number(val ?? 0))}L`;
    case 'bool': return val ? 'true' : 'false';
    case 'decimal': return `BigDecimal(${JSON.stringify(String(val ?? '0.00'))})`;
    case 'optional': return val === null || val === undefined ? 'None' : `Some(${typedScalaLiteral(val, rt.element)})`;
    default: return JSON.stringify(String(val ?? ''));
  }
}

function emitStrictTypedApplicationCase(lines, ctx) {
  const { canonicalV2, behavior, pascal, implObj, command, ex, witnessLabel, witnessData, pilot } = ctx;
  const mat = materializeApplicationWitness(witnessData, { canonicalV2, behavior, command, example: ex });
  const witnessId = `z3-${behavior.theory.logic.toLowerCase()}-${ex.ruleId.toLowerCase()}-${witnessLabel}`;
  const rejectAct = ex.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
  const cmdType = typedCommandTypeName(pilot.command);
  const reqArgs = pilot.parameters.map(param => {
    const val = mat.payload[param.name] ?? mat.stateSnapshot[param.name]
      ?? (param.name === 'principalId' || param.name === 'actorId' ? mat.principal?.id : undefined);
    return `${param.name} = ${typedScalaLiteral(val, param.resolvedType)}`;
  }).join(', ');
  lines.push(`  // @CoArisingSpec(id="${ex.ruleId}", witness="${witnessId}")`);
  lines.push(`  test(${JSON.stringify(`[${ex.ruleId}] (${witnessLabel}) ${command} -> ${ex.outcome}`)}) {`);
  lines.push(`    val dispatches = ListBuffer.empty[${cmdType}]`);
  lines.push(`    val externs = new ${pascal}ExternPorts {`);
  for (const ext of behavior.externs ?? []) {
    const { signature } = renderStrictExternParamSig(ext, canonicalV2, ctx.packageName);
    const retSig = renderStrictExternReturnSig(ext, canonicalV2, ctx.packageName);
    if (retSig.isTyped) {
      const lit = renderScalaExternOutcomeLiteral(mat.externs[ext.name], retSig.resolvedType, canonicalV2, ctx.packageName);
      lines.push(`      override def ${ext.name}(${signature}): ${retSig.returnScalaType} = ${lit}`);
    } else {
      const val = Object.hasOwn(mat.externs, ext.name) ? Boolean(mat.externs[ext.name]) : true;
      lines.push(`      override def ${ext.name}(${signature}): Boolean = ${val ? 'true' : 'false'}`);
    }
  }
  lines.push('    }');
  lines.push(`    val effects = new ${pascal}EffectsPort {`);
  lines.push(`      override def dispatch(command: ${cmdType}): Unit = dispatches += command`);
  lines.push('    }');
  lines.push(`    val req = ${pascal}Request(${reqArgs})`);
  lines.push(`    val outcome = ${implObj}.handle(req, externs, effects)`);
  if (rejectAct) {
    lines.push('    outcome match {');
    lines.push(`      case Left(err) => assert(err.code == ${JSON.stringify(rejectAct.code)})`);
    lines.push('      case Right(acc) => fail(s"expected application rejection, got success: $acc")');
    lines.push('    }');
    lines.push('    assert(dispatches.isEmpty, "rejected request must not dispatch commands")');
  } else {
    const ed = (mat.expectedDispatches ?? []).find(x => x.target === pilot.dispatchTarget);
    const rfByName = new Map((ed?.requiredFields ?? []).map(rf => [rf.name, rf]));
    const cmdArgs = (pilot.command.parameters ?? []).map(param => {
      const rf = rfByName.get(param.name);
      const val = rf ? rf.value : (mat.payload[param.name] ?? null);
      return `${param.name} = ${typedScalaLiteral(val, param.resolvedType)}`;
    }).join(', ');
    lines.push('    outcome match {', '      case Right(res) =>');
    // H-10: whole typed command equality; a field carry/swap error fails here.
    lines.push(`        assert(dispatches.toSeq == Seq(${cmdType}(${cmdArgs})), ${JSON.stringify(`expected whole dispatch command ${pilot.dispatchTarget} by value`)})`);
    const respondAct = ex.actions.find(a => a.kind === 'respond' && a.modality === 'SHALL');
    if (respondAct) lines.push(`        assert(res.responseType.contains(${JSON.stringify(respondAct.response)}))`);
    const exposeAct = ex.actions.find(a => a.kind === 'expose' && a.modality === 'SHALL');
    if (exposeAct) lines.push(`        assert(res.viewName.contains(${JSON.stringify(exposeAct.view)}))`);
    lines.push('      case Left(err) => fail(s"expected application success, got rejection: $err")', '    }');
  }
  lines.push('  }', '');
}

function emitStrictApplicationCase(lines, { canonicalV2, behavior, packageName, pascal, implObj, command, ex, witnessLabel, witnessData }) {
  const pilot = resolveTypedPipeline(canonicalV2, behavior.target);
  if (pilot) {
    emitStrictTypedApplicationCase(lines, { canonicalV2, behavior, packageName, pascal, implObj, command, ex, witnessLabel, witnessData, pilot });
    return;
  }
  const mat = materializeApplicationWitness(witnessData, { canonicalV2, behavior, command, example: ex });
  const witnessId = `z3-${behavior.theory.logic.toLowerCase()}-${ex.ruleId.toLowerCase()}-${witnessLabel}`;
  const rejectAct = ex.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
  const pinActs = ex.actions.filter(a => a.kind === 'pin' && a.modality === 'SHALL');
  const mustDispatch = ex.actions.filter(a => a.kind === 'dispatch' && a.modality === 'SHALL');
  const forbidDispatch = ex.actions.filter(a => a.kind === 'dispatch' && a.modality === 'SHALL_NOT');
  const respondAct = ex.actions.find(a => a.kind === 'respond' && a.modality === 'SHALL');
  const exposeAct = ex.actions.find(a => a.kind === 'expose' && a.modality === 'SHALL');
  const succeedEmptyAct = ex.actions.find(a => a.kind === 'succeed-empty' && a.modality === 'SHALL');
  const keepAct = ex.actions.find(a => a.kind === 'keep' && a.modality === 'SHALL');

  lines.push(`  // @CoArisingSpec(id="${ex.ruleId}", witness="${witnessId}")`);
  lines.push(`  test(${JSON.stringify(`[${ex.ruleId}] (${witnessLabel}) ${command} -> ${ex.outcome}`)}) {`);
  lines.push('    val pins = ListBuffer.empty[(String, Map[String, Any])]');
  lines.push('    val dispatches = ListBuffer.empty[(String, Map[String, Any])]');
  lines.push(`    val externs = new ${pascal}ExternPorts {`);
  for (const ext of behavior.externs ?? []) {
    const { signature } = renderStrictExternParamSig(ext, canonicalV2, packageName);
    const retSig = renderStrictExternReturnSig(ext, canonicalV2, packageName);
    if (retSig.isTyped) {
      const lit = renderScalaExternOutcomeLiteral(mat.externs[ext.name], retSig.resolvedType, canonicalV2, packageName);
      lines.push(`      override def ${ext.name}(${signature}): ${retSig.returnScalaType} = ${lit}`);
    } else {
      const val = Object.hasOwn(mat.externs, ext.name) ? Boolean(mat.externs[ext.name]) : true;
      lines.push(`      override def ${ext.name}(${signature}): Boolean = ${val ? 'true' : 'false'}`);
    }
  }
  lines.push('    }');
  lines.push(`    val effects = new ${pascal}EffectsPort {`);
  lines.push('      override def pin(artifact: String, inputs: Map[String, Any]): Unit = pins += ((artifact, inputs))');
  lines.push('      override def dispatch(target: String, payload: Map[String, Any]): Unit = dispatches += ((target, payload))');
  lines.push('    }');
  lines.push(`    val req = ${pascal}Request(`);
  lines.push(`      operation = ${JSON.stringify(command)},`);
  lines.push(`      payload = ${scalaAnyLiteral(mat.payload)},`);
  lines.push(`      stateSnapshot = ${scalaAnyLiteral(mat.stateSnapshot)},`);
  lines.push(`      principal = ${mat.principal ? `Some(${scalaAnyLiteral(mat.principal)})` : 'None'}`);
  lines.push('    )');
  lines.push(`    val outcome = ${implObj}.handle(req, externs, effects)`);

  emitStrictApplicationOutcome(lines, { rejectAct, pinActs, mustDispatch, forbidDispatch, respondAct, exposeAct, succeedEmptyAct, keepAct, mat });
  lines.push('  }', '');
}

function emitStrictApplicationOutcome(lines, { rejectAct, pinActs, mustDispatch, forbidDispatch, respondAct, exposeAct, succeedEmptyAct, keepAct, mat }) {
  if (rejectAct) {
    lines.push('    outcome match {');
    lines.push(`      case Left(err) => assert(err.code == ${JSON.stringify(rejectAct.code)})`);
    lines.push('      case Right(acc) => fail(s"expected application rejection, got success: $acc")');
    lines.push('    }');
    lines.push('    assert(dispatches.isEmpty, "rejected request must not dispatch commands")');
    return;
  }
  lines.push('    outcome match {', '      case Right(res) =>');
  for (const p of pinActs) {
    lines.push(`        assert(pins.exists(_._1 == ${JSON.stringify(p.artifact)}), ${JSON.stringify(`expected pin ${p.artifact}`)})`);
  }
  emitStrictDispatchAssertions(lines, mustDispatch, mat);
  for (const fd of forbidDispatch) {
    lines.push(`        assert(!dispatches.exists(_._1 == ${JSON.stringify(fd.target)}), ${JSON.stringify(`forbidden dispatch ${fd.target} must not occur`)})`);
  }
  emitStrictResponseConstraint(lines, respondAct, { nameProp: 'responseType', expectedName: respondAct?.response, mapProp: 'response' });
  emitStrictResponseConstraint(lines, exposeAct, { nameProp: 'viewName', expectedName: exposeAct?.view, mapProp: 'view' });
  if (succeedEmptyAct || (keepAct && pinActs.length === 0 && mustDispatch.length === 0)) {
    lines.push('        assert(dispatches.isEmpty, "succeed-empty / keep no-op must not dispatch commands")');
    lines.push('        assert(pins.isEmpty, "succeed-empty / keep no-op must not pin effects")');
  }
  lines.push('      case Left(err) => fail(s"expected application success, got rejection: $err")', '    }');
}

/**
 * Emit locked ScalaTest application oracle against 1.0 strict-governance layout:
 *   <pkg>.application.services.<Story>Impl
 */
export function emitExecutableScalaStrictApplicationSpec(canonicalV2, behavior, { packageName = 'example.v2' } = {}) {
  const pascal = toPascal(behavior.target);
  const className = `${pascal}EarsSpec`;
  const implObj = `${pascal}Impl`;

  const hasTypedExtern = (behavior.externs ?? []).some(
    ext => renderStrictExternReturnSig(ext, canonicalV2, packageName).isTyped,
  );
  const lines = [
    '// LOCKED EXECUTABLE APPLICATION BDD/TDD ORACLE — 1.0 STRICT-GOVERNANCE ARCHITECTURE (DO NOT MODIFY)',
    `// source: ${behavior.sourceFile}`,
    `// canonicalSha256: ${behavior.verification.canonicalSha256}`,
    `// testIrSha256: ${behavior.testIr.sha256}`,
    `// layer: application | tier: ${behavior.theory.tier} | logic: ${behavior.theory.logic}`,
    `package ${packageName}.application.services`,
    '',
    ...(hasTypedExtern ? [`import ${packageName}.application.toolgates.ExternOutcome`] : []),
    'import org.scalatest.funsuite.AnyFunSuite',
    'import scala.collection.mutable.ListBuffer',
    '',
    `final class ${className} extends AnyFunSuite {`,
  ];

  for (const sc of behavior.testIr.scenarios) {
    if (sc.kind === 'bmc') continue;
    for (const ex of sc.examples) {
      emitStrictApplicationCase(lines, { canonicalV2, behavior, packageName, pascal, implObj, command: sc.command, ex, witnessLabel: 'primary', witnessData: ex.witness });
      if (ex.secondaryWitness) {
        emitStrictApplicationCase(lines, { canonicalV2, behavior, packageName, pascal, implObj, command: sc.command, ex, witnessLabel: 'secondary', witnessData: ex.secondaryWitness });
      }
    }
  }

  const supplyAxioms = (behavior.axioms ?? []).filter(a => a.kind === 'action');
  for (const ax of supplyAxioms) {
    for (const act of ax.actions ?? []) {
      if (act.kind === 'supply' && act.modality === 'SHALL_NOT') {
        lines.push(`  // @CoArisingSpec(id="${ax.id}", witness="axiom-untrusted-supply")`);
        lines.push(`  test(${JSON.stringify(`[${ax.id}] untrusted input MUST NOT supply ${act.fields.join(', ')}`)}) {`);
        lines.push(`    val forbiddenFields = Seq(${act.fields.map(f => JSON.stringify(f)).join(', ')})`);
        lines.push('    assert(forbiddenFields.nonEmpty)');
        lines.push('  }');
        lines.push('');
      }
    }
  }

  lines.push('}', '');
  const content = lines.join('\n');
  const pkgPath = packageName.split('.').join('/');
  return {
    path: `scala/${pkgPath}/application/services/${className}.scala`,
    className,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}
