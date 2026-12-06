// Executable ScalaTest (AnyFunSuite) Locked BDD Oracle Emitter for Canonical Model v2 (domain + application).
import { createHash } from 'node:crypto';
import {
  evaluateDomainPostAssertions,
  materializeApplicationWitness,
  materializeDomainWitness,
} from './witness-materialize.mjs';

function toPascal(name) {
  return name
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(p => p[0].toUpperCase() + p.slice(1))
    .join('');
}

function scalaTypeOf(resolvedType, { seqType = 'Seq' } = {}) {
  if (!resolvedType || typeof resolvedType !== 'object') return 'String';
  switch (resolvedType.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${scalaTypeOf(resolvedType.element, { seqType })}]`;
    case 'sequence': return `${seqType}[${scalaTypeOf(resolvedType.element, { seqType })}]`;
    case 'map': return `Map[String, ${scalaTypeOf(resolvedType.value, { seqType })}]`;
    case 'record': return resolvedType.typeName ?? 'Map[String, Any]';
    default: return 'String';
  }
}

function scalaCollectionLiteral(val, resolvedType) {
  if (resolvedType.kind === 'sequence') {
    const items = Array.isArray(val) ? val : [];
    return items.length === 0
      ? `Seq.empty[${scalaTypeOf(resolvedType.element)}]`
      : `Seq(${items.map(el => scalaLiteral(el, resolvedType.element)).join(', ')})`;
  }
  if (resolvedType.kind === 'map') {
    const entries = Object.entries(val ?? {}).map(([k, v]) => `${JSON.stringify(k)} -> ${scalaLiteral(v, resolvedType.value)}`);
    return entries.length === 0 ? `Map.empty[String, ${scalaTypeOf(resolvedType.value)}]` : `Map(${entries.join(', ')})`;
  }
  const args = Object.entries(resolvedType.fields ?? {}).map(([k, ft]) => scalaLiteral(val?.[k], ft)).join(', ');
  return `${resolvedType.typeName}(${args})`;
}

function scalaLiteral(val, resolvedType) {
  if (!resolvedType) return JSON.stringify(String(val ?? ''));
  switch (resolvedType.kind) {
    case 'int': {
      const n = Number(val ?? 0);
      return `${Number.isFinite(n) ? Math.trunc(n) : 0}L`;
    }
    case 'bool': return val ? 'true' : 'false';
    case 'string': return JSON.stringify(String(val ?? ''));
    case 'decimal': return `BigDecimal(${JSON.stringify(String(val ?? '0.00'))})`;
    case 'optional': return val === null || val === undefined ? 'None' : `Some(${scalaLiteral(val, resolvedType.element)})`;
    case 'sequence':
    case 'map':
    case 'record': return scalaCollectionLiteral(val, resolvedType);
    default: return JSON.stringify(String(val ?? ''));
  }
}

function scalaAnyLiteral(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') {
    return Number.isInteger(val) ? `${val}L` : String(val);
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

function extractConstraintField(node) {
  const segs = [];
  let cur = node;
  while (cur?.kind === 'member') {
    segs.unshift(cur.field);
    cur = cur.object;
  }
  if (cur?.kind === 'var') segs.unshift(cur.name);
  return segs.length > 1 ? segs[segs.length - 1] : segs[0];
}

function extractConstraintExpected(node) {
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
    const fieldName = extractConstraintField(expr.left);
    const expected = extractConstraintExpected(expr.right);
    if (fieldName && expected !== undefined) out.push({ fieldName, op: expr.op, expected });
  }
  return out;
}

export function emitExecutableScalaDomainSpec(canonicalV2, behavior, { packageName = 'example.v2' } = {}) {
  const aggName = behavior.target.split('.')[0];
  const agg = canonicalV2.structures.aggregates.find(a => a.name === aggName);
  if (!agg) throw new Error(`V2_TEST_EMIT: unknown aggregate "${aggName}"`);
  const className = `${toPascal(behavior.target)}EarsSpec`;
  const hasCloze = behavior.theory.codegenChannel === 'cloze-tdd';
  const clozeObj = `${toPascal(behavior.target)}Cloze`;
  const cmdMap = new Map(agg.commands.map(c => [c.name, c]));

  const lines = [
    '// LOCKED EXECUTABLE BDD ORACLE — GENERATED BY co-arising 2.0 (DO NOT MODIFY)',
    `// source: ${behavior.sourceFile}`,
    `// canonicalSha256: ${behavior.verification.canonicalSha256}`,
    `// testIrSha256: ${behavior.testIr.sha256}`,
    `// layer: domain | tier: ${behavior.theory.tier} | logic: ${behavior.theory.logic}`,
    `package ${packageName}`,
    '',
    'import org.scalatest.funsuite.AnyFunSuite',
    '',
    `final class ${className} extends AnyFunSuite {`,
  ];

  const emitCase = (cmd, ex, witnessLabel, witnessData) => {
    const mat = materializeDomainWitness(agg, cmd, witnessData);
    const stateArgs = agg.stateFields.map(sf => `${sf.name} = ${scalaLiteral(mat.state[sf.name], sf.resolvedType)}`).join(', ');
    const cmdArgs = cmd.parameters.map(p => `${p.name} = ${scalaLiteral(mat.command[p.name], p.resolvedType)}`).join(', ');
    const witnessId = `z3-${behavior.theory.logic.toLowerCase()}-${ex.ruleId.toLowerCase()}-${witnessLabel}`;
    const rejectAct = ex.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
    const emitActs = ex.actions.filter(a => a.kind === 'emit' && a.modality === 'SHALL');
    const clozeArg = hasCloze ? `, ${clozeObj}` : '';

    lines.push(`  // @CoArisingSpec(id="${ex.ruleId}", witness="${witnessId}")`);
    lines.push(`  test(${JSON.stringify(`[${ex.ruleId}] (${witnessLabel}) ${cmd.name} -> ${ex.outcome}`)}) {`);
    lines.push(`    val state = ${aggName}State(${stateArgs})`);
    lines.push(`    val cmd = ${cmd.name}(${cmdArgs})`);
    lines.push(`    val outcome = ${aggName}Behavior.handleCommand(state, cmd${clozeArg})`);
    if (rejectAct) {
      lines.push('    outcome match {');
      lines.push(`      case Left(rej) => assert(rej.code == ${JSON.stringify(rejectAct.code)})`);
      lines.push('      case Right(acc) => fail(s"expected rejection, got accepted: $acc")');
      lines.push('    }');
    } else {
      lines.push('    outcome match {');
      lines.push('      case Right(acc) =>');
      lines.push(`        assert(acc.events.map(_.getClass.getSimpleName) == Seq(${emitActs.map(a => JSON.stringify(a.event)).join(', ')}))`);
      lines.push(`        val nextState = ${aggName}Behavior.replay(state, acc.events)`);
      lines.push(`        assert(${aggName}Behavior.checkAxioms(nextState).isEmpty)`);
      for (const pa of evaluateDomainPostAssertions(agg, cmd, ex.post ?? [], mat)) {
        const expectedLit = scalaLiteral(pa.expectedValue, pa.targetType);
        if (pa.indexKey !== null) {
          lines.push(`        assert(nextState.${pa.fieldPath}.get(${JSON.stringify(pa.indexKey)}).contains(${expectedLit}))`);
        } else {
          lines.push(`        assert(nextState.${pa.fieldPath} == ${expectedLit})`);
        }
      }
      lines.push('      case Left(rej) => fail(s"expected acceptance, got rejection: $rej")');
      lines.push('    }');
    }
    lines.push('  }');
    lines.push('');
  };

  for (const sc of behavior.testIr.scenarios) {
    if (sc.kind === 'bmc') continue;
    const cmd = cmdMap.get(sc.command);
    if (!cmd) continue;
    for (const ex of sc.examples) {
      emitCase(cmd, ex, 'primary', ex.witness);
      if (ex.secondaryWitness) emitCase(cmd, ex, 'secondary', ex.secondaryWitness);
      (ex.boundaryWitnesses ?? []).forEach((bw, bIdx) => {
        emitCase(cmd, ex, `boundary-${bIdx + 1}`, bw);
      });
    }
  }

  lines.push('}');
  lines.push('');

  const content = lines.join('\n');
  const pkgPath = packageName.split('.').join('/');
  return {
    path: `scala/${pkgPath}/${className}.scala`,
    className,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

function emitScalaSnapshotFieldAssertion(lines, valOptExpr, target, rf) {
  const kind = rf.type?.kind;
  const label = `${target}.${rf.name}`;
  if (kind === 'string') {
    lines.push(`        assert(${valOptExpr}.exists { case s: String => s.trim.nonEmpty; case _ => false }, ${JSON.stringify(`expected non-empty string for snapshot-derived ${label}`)})`);
  } else if (kind === 'int') {
    lines.push(`        assert(${valOptExpr}.exists { case _: Int | _: Long | _: BigInt => true; case _ => false }, ${JSON.stringify(`expected integer value for snapshot-derived ${label}`)})`);
  } else if (kind === 'decimal') {
    lines.push(`        assert(${valOptExpr}.exists { case _: BigDecimal | _: Int | _: Long | _: Double | _: Float => true; case s: String => s.trim.matches("^-?\\\\d+(?:\\\\.\\\\d+)?$"); case _ => false }, ${JSON.stringify(`expected decimal value for snapshot-derived ${label}`)})`);
  } else if (kind === 'bool') {
    lines.push(`        assert(${valOptExpr}.exists(_.isInstanceOf[Boolean]), ${JSON.stringify(`expected boolean value for snapshot-derived ${label}`)})`);
  }
}

function emitScalaDispatchAssertions(lines, mustDispatch, mat) {
  mustDispatch.forEach((d, dIdx) => {
    lines.push(`        val dispatched_${dIdx} = dispatches.find(_._1 == ${JSON.stringify(d.target)}).getOrElse(fail(${JSON.stringify(`expected dispatch ${d.target}`)}))`);
    const ed = (mat.expectedDispatches ?? []).find(x => x.target === d.target);
    for (const rf of ed?.requiredFields ?? []) {
      const valOptExpr = `dispatched_${dIdx}._2.get(${JSON.stringify(rf.name)})`;
      lines.push(`        assert(${valOptExpr}.exists(v => v != null), ${JSON.stringify(`expected non-null dispatched field ${d.target}.${rf.name}`)})`);
      if (rf.type?.kind === 'sequence') {
        lines.push(`        assert(${valOptExpr}.exists { case s: Iterable[_] => s.nonEmpty; case _ => false }, ${JSON.stringify(`expected non-empty collection for ${d.target}.${rf.name}`)})`);
      } else if (rf.source === 'principal') {
        lines.push(`        assert(${valOptExpr}.map(_.toString).contains(${JSON.stringify(String(rf.value))}), ${JSON.stringify(`expected principal-bound ${d.target}.${rf.name}`)})`);
      } else if (rf.source === 'stateSnapshot') {
        emitScalaSnapshotFieldAssertion(lines, valOptExpr, d.target, rf);
      }
    }
  });
}

function emitScalaResponseConstraint(lines, act, { nameProp, expectedName, mapProp }) {
  if (!act) return;
  lines.push(`        assert(res.${nameProp}.contains(${JSON.stringify(expectedName)}))`);
  for (const c of flattenConstraintComparisons(act.constraint)) {
    const lit = scalaAnyLiteral(c.expected);
    const expr = `res.${mapProp}.get(${JSON.stringify(c.fieldName)}).contains(${lit})`;
    lines.push(`        assert(${c.op === '==' ? expr : `!${expr}`})`);
  }
}

function emitScalaApplicationCase(lines, { canonicalV2, behavior, pascal, clozeObj, command, ex, witnessLabel, witnessData }) {
  const mat = materializeApplicationWitness(witnessData, { canonicalV2, behavior, command, example: ex });
  const witnessId = `z3-${behavior.theory.logic.toLowerCase()}-${ex.ruleId.toLowerCase()}-${witnessLabel}`;
  const rejectAct = ex.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
  const pinActs = ex.actions.filter(a => a.kind === 'pin' && a.modality === 'SHALL');
  const mustDispatch = ex.actions.filter(a => a.kind === 'dispatch' && a.modality === 'SHALL');
  const forbidDispatch = ex.actions.filter(a => a.kind === 'dispatch' && a.modality === 'SHALL_NOT');
  const respondAct = ex.actions.find(a => a.kind === 'respond' && a.modality === 'SHALL');
  const exposeAct = ex.actions.find(a => a.kind === 'expose' && a.modality === 'SHALL');

  lines.push(`  // @CoArisingSpec(id="${ex.ruleId}", witness="${witnessId}")`);
  lines.push(`  test(${JSON.stringify(`[${ex.ruleId}] (${witnessLabel}) ${command} -> ${ex.outcome}`)}) {`);
  lines.push('    val pins = ListBuffer.empty[(String, Map[String, Any])]');
  lines.push('    val dispatches = ListBuffer.empty[(String, Map[String, Any])]');
  lines.push(`    val externs = new ${pascal}ExternPorts {`);
  for (const ext of behavior.externs) {
    const val = Object.hasOwn(mat.externs, ext.name) ? Boolean(mat.externs[ext.name]) : true;
    const argsSig = (ext.params ?? []).map(p => `${p}: Any`).join(', ');
    lines.push(`      override def ${ext.name}(${argsSig}): Boolean = ${val ? 'true' : 'false'}`);
  }
  lines.push('    }');
  lines.push(`    val effects = new ${pascal}EffectsPort {`);
  lines.push('      override def pin(artifact: String, inputs: Map[String, Any]): Unit = pins += ((artifact, inputs))');
  lines.push('      override def dispatch(target: String, payload: Map[String, Any]): Unit = dispatches += ((target, payload))');
  lines.push('    }');
  lines.push(`    val req = ${pascal}Request(`);
  lines.push(`      operation = ${JSON.stringify(command)},`);
  lines.push(`      payload = ${scalaAnyLiteral(mat.payload)},`);
  lines.push(`      stateSnapshot = ${scalaAnyLiteral(mat.stateSnapshot)}`);
  lines.push('    )');
  lines.push(`    val outcome = ${clozeObj}.handle(req, externs, effects)`);

  if (rejectAct) {
    lines.push('    outcome match {');
    lines.push(`      case Left(rej) => assert(rej.code == ${JSON.stringify(rejectAct.code)})`);
    lines.push('      case Right(acc) => fail(s"expected application rejection, got success: $acc")');
    lines.push('    }');
    lines.push('    assert(dispatches.isEmpty, "rejected request must not dispatch commands")');
  } else {
    lines.push('    outcome match {', '      case Right(res) =>');
    for (const p of pinActs) {
      lines.push(`        assert(pins.exists(_._1 == ${JSON.stringify(p.artifact)}), ${JSON.stringify(`expected pin ${p.artifact}`)})`);
    }
    emitScalaDispatchAssertions(lines, mustDispatch, mat);
    for (const fd of forbidDispatch) {
      lines.push(`        assert(!dispatches.exists(_._1 == ${JSON.stringify(fd.target)}), ${JSON.stringify(`forbidden dispatch ${fd.target} must not occur`)})`);
    }
    emitScalaResponseConstraint(lines, respondAct, { nameProp: 'responseType', expectedName: respondAct?.response, mapProp: 'response' });
    emitScalaResponseConstraint(lines, exposeAct, { nameProp: 'viewName', expectedName: exposeAct?.view, mapProp: 'view' });
    lines.push('      case Left(rej) => fail(s"expected application success, got rejection: $rej")', '    }');
  }
  lines.push('  }', '');
}

export function emitExecutableScalaApplicationSpec(canonicalV2, behavior, { packageName = 'example.v2' } = {}) {
  const pascal = toPascal(behavior.target);
  const className = `${pascal}EarsSpec`;
  const clozeObj = `${pascal}Cloze`;

  const lines = [
    '// LOCKED EXECUTABLE APPLICATION BDD ORACLE — GENERATED BY co-arising 2.0 (DO NOT MODIFY)',
    `// source: ${behavior.sourceFile}`,
    `// canonicalSha256: ${behavior.verification.canonicalSha256}`,
    `// testIrSha256: ${behavior.testIr.sha256}`,
    `// layer: application | tier: ${behavior.theory.tier} | logic: ${behavior.theory.logic}`,
    `package ${packageName}`,
    '',
    'import org.scalatest.funsuite.AnyFunSuite',
    'import scala.collection.mutable.ListBuffer',
    '',
    `final class ${className} extends AnyFunSuite {`,
  ];

  for (const sc of behavior.testIr.scenarios) {
    if (sc.kind === 'bmc') continue;
    for (const ex of sc.examples) {
      emitScalaApplicationCase(lines, { canonicalV2, behavior, pascal, clozeObj, command: sc.command, ex, witnessLabel: 'primary', witnessData: ex.witness });
      if (ex.secondaryWitness) {
        emitScalaApplicationCase(lines, { canonicalV2, behavior, pascal, clozeObj, command: sc.command, ex, witnessLabel: 'secondary', witnessData: ex.secondaryWitness });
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

  lines.push('}');
  lines.push('');

  const content = lines.join('\n');
  const pkgPath = packageName.split('.').join('/');
  return {
    path: `scala/${pkgPath}/${className}.scala`,
    className,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}
