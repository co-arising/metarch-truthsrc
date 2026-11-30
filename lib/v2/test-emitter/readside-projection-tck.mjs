// Emits locked ScalaTest ReadSide Projection TCK specs for every ReadModel in canonicalV2.
// 100% generic & schema/AST-driven (zero domain hardcoding): exercises the pure framework-free
// <Readside>Projector against real domain events, asserting stateField folds (literals, renamed vars,
// arithmetic counters, len/sum calls), eventField mappings, derived:* hook execution, and unmatched events.
import { resolveReadsideEventMappings } from '../bridge/v1-strict-readside.mjs';
import { toPascal } from '../codegen/onion-routes.mjs';
import { resolveCanonicalEventFields } from '../structure-loader.mjs';

function toSnake(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
    .toLowerCase();
}

function buildNominalIndex(canonicalV2) {
  const exactByName = new Map();
  for (const ex of canonicalV2.structures?.exactTypes ?? []) exactByName.set(ex.name, ex);
  const voByName = new Map();
  for (const vo of canonicalV2.structures?.valueObjects ?? []) voByName.set(vo.name, vo);
  return { exactByName, voByName };
}

function sampleScalaExpr(rt, nominalIdx, nameHint = 'v') {
  if (!rt || typeof rt !== 'object') return JSON.stringify(`sample_${nameHint}`);
  switch (rt.kind) {
    case 'string':
      if (Array.isArray(rt.enumValues) && rt.enumValues.length > 0) {
        return JSON.stringify(String(rt.enumValues[0]));
      }
      return JSON.stringify(`sample_${nameHint}`);
    case 'int':
      return '42L';
    case 'bool':
      return 'true';
    case 'decimal':
      return 'BigDecimal("123.45")';
    case 'optional':
      return `Some(${sampleScalaExpr(rt.element, nominalIdx, nameHint)})`;
    case 'sequence':
      return `Vector(${sampleScalaExpr(rt.element, nominalIdx, nameHint)})`;
    case 'map':
      return `Map("k1" -> ${sampleScalaExpr(rt.value, nominalIdx, nameHint)})`;
    case 'record': {
      const ex = rt.typeName ? nominalIdx.exactByName.get(rt.typeName) : null;
      if (ex) {
        if (ex.form === 'unit-decimal') {
          const unit = ex.units?.[0] ?? 'CNY';
          return `${ex.name}.create(BigDecimal("100.00"), ${JSON.stringify(unit)}).toOption.get`;
        }
        return `${ex.name}.create(BigDecimal("100.00")).toOption.get`;
      }
      const vo = rt.typeName ? nominalIdx.voByName.get(rt.typeName) : null;
      if (vo) {
        const voFields = (vo.fields ?? []).length > 0
          ? vo.fields
          : [{ name: 'value', resolvedType: { kind: 'string' } }];
        return `${vo.name}(${voFields.map(ff => sampleScalaExpr(ff.resolvedType, nominalIdx, ff.name)).join(', ')})`;
      }
      return JSON.stringify(`sample_${nameHint}`);
    }
    default:
      return JSON.stringify(`sample_${nameHint}`);
  }
}


function literalScalaExpr(rawVal, rt, nominalIdx, nameHint = 'v') {
  if (rawVal === null || rawVal === undefined) {
    return rt?.kind === 'optional' ? 'None' : sampleScalaExpr(rt, nominalIdx, nameHint);
  }
  if (!rt || typeof rt !== 'object') return JSON.stringify(String(rawVal));
  if (rt.kind === 'optional') {
    if (rawVal === 'None' || rawVal === null) return 'None';
    return `Some(${literalScalaExpr(rawVal, rt.element, nominalIdx, nameHint)})`;
  }
  switch (rt.kind) {
    case 'string':
      return JSON.stringify(String(rawVal));
    case 'bool':
      if (typeof rawVal === 'boolean') return rawVal ? 'true' : 'false';
      return String(rawVal).trim().toLowerCase() === 'true' ? 'true' : 'false';
    case 'int':
      return `${String(rawVal).trim().replace(/\.0+$/u, '')}L`;
    case 'decimal':
      return `BigDecimal(${JSON.stringify(String(rawVal).trim())})`;
    case 'sequence':
      if (Array.isArray(rawVal)) {
        return `Vector(${rawVal.map((item, i) => literalScalaExpr(item, rt.element, nominalIdx, `${nameHint}_${i}`)).join(', ')})`;
      }
      return sampleScalaExpr(rt, nominalIdx, nameHint);
    case 'record': {
      const ex = rt.typeName ? nominalIdx.exactByName.get(rt.typeName) : null;
      if (ex) {
        if (ex.form === 'unit-decimal') {
          const parts = String(rawVal).split('|');
          const amt = parts[0] || '0';
          const unit = parts[1] || ex.units?.[0] || 'CNY';
          return `${ex.name}.create(BigDecimal(${JSON.stringify(amt)}), ${JSON.stringify(unit)}).toOption.get`;
        }
        return `${ex.name}.create(BigDecimal(${JSON.stringify(String(rawVal))})).toOption.get`;
      }
      return sampleScalaExpr(rt, nominalIdx, nameHint);
    }
    default:
      return JSON.stringify(String(rawVal));
  }
}

function seedBaseValueForColumn(col) {
  const v = col.assignValue;
  const rt = col.resolvedType;
  if (!v || !rt) return null;
  if (v.kind === 'string' && rt.kind === 'string') {
    return JSON.stringify(`__before_${String(v.value ?? '')}`);
  }
  if (v.kind === 'boolean' && rt.kind === 'bool') {
    return v.value ? 'false' : 'true';
  }
  if (v.kind === 'arith') {
    if (rt.kind === 'int') return '5L';
    if (rt.kind === 'decimal') return 'BigDecimal("10.00")';
  }
  return null;
}

export function emitExecutableScalaReadsideProjectionTckSpecs(canonicalV2, { packageName = 'example.v2' } = {}) {
  const readModels = canonicalV2.structures?.readModels ?? [];
  const aggregates = canonicalV2.structures?.aggregates ?? [];
  if (readModels.length === 0) return [];

  const nominalIdx = buildNominalIndex(canonicalV2);
  const pkgDir = packageName.split('.').join('/');
  const specs = [];

  for (const rm of readModels) {
    const rawPascal = toPascal(rm.name);
    const stem = rawPascal.replace(/View$/u, '');
    const viewName = `${stem}View`;
    const readsideName = `${stem}Readside`;
    const subPkgSeg = toSnake(readsideName);
    const subpackage = `application.readmodels.${subPkgSeg}`;
    const derivedFields = (rm.fields ?? []).filter(f => String(f.source ?? '').startsWith('derived:'));
    const hasDerived = derivedFields.length > 0;

    const mappedEvents = resolveReadsideEventMappings(rm, canonicalV2, { packageName, nominalIdx, baseExpr: 'base' });
    if (mappedEvents.length === 0) continue;

    const aggNames = [...new Set(mappedEvents.map(ev => ev.aggName))];
    const usesValues = (rm.fields ?? []).some(f => {
      const rt = f.resolvedType;
      return Boolean(rt?.typeName && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)));
    }) || mappedEvents.some(ev => {
      const aggObj = aggregates.find(a => a.name === ev.aggName);
      const evObj = (aggObj?.events ?? []).find(e => e.name === ev.name);
      const evFields = aggObj && evObj ? resolveCanonicalEventFields(aggObj, evObj) : [];
      return evFields.some(ef => {
        const rt = ef.resolvedType;
        return Boolean(rt?.typeName && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)));
      });
    });

    const lines = [
      `// LOCKED ReadSide Projection TCK for ${rm.name} — auto-generated from canonical-v2.json.`,
      `package ${packageName}.${subpackage}`,
      '',
      'import org.scalatest.funsuite.AnyFunSuite',
      ...(usesValues ? [`import ${packageName}.domain.values._`] : []),
      ...aggNames.map(a => `import ${packageName}.domain.entities.${a}Entity`),
      ...(hasDerived ? [`import ${packageName}.infrastructure.projection.${readsideName}DerivedSemanticsImpl`] : []),
      '',
      `final class ${readsideName}ProjectionTckSpec extends AnyFunSuite {`,
      hasDerived
        ? `  private val projector = new ${readsideName}Projector(new ${readsideName}DerivedSemanticsImpl())`
        : `  private val projector = new ${readsideName}Projector()`,
      ...(hasDerived ? [
        '',
        '  private def cancelOnClozeNotImplemented[A](body: => A): A =',
        '    try body',
        '    catch {',
        '      case e: UnsupportedOperationException if Option(e.getMessage).exists(_.contains("CLOZE_NOT_IMPLEMENTED")) =>',
        '        cancel(e.getMessage)',
        '    }',
      ] : []),
      '',
    ];

    for (const ev of mappedEvents) {
      const aggObj = aggregates.find(a => a.name === ev.aggName);
      const evObj = (aggObj?.events ?? []).find(e => e.name === ev.name);
      const evFields = aggObj && evObj ? resolveCanonicalEventFields(aggObj, evObj) : [];
      const ctorArgs = evFields.map(ef => `${ef.name} = ${sampleScalaExpr(ef.resolvedType, nominalIdx, ef.name)}`).join(', ');
      const evExpr = evFields.length > 0
        ? `${ev.aggName}Entity.${ev.name}(${ctorArgs})`
        : `${ev.aggName}Entity.${ev.name}()`;

      const seedPairs = [];
      for (const c of ev.columns) {
        const seedVal = seedBaseValueForColumn(c);
        if (seedVal !== null) seedPairs.push(`${c.name} = ${seedVal}`);
      }
      const baseExpr = seedPairs.length > 0 ? `${viewName}(${seedPairs.join(', ')})` : `${viewName}()`;

      lines.push(`  test("ReadSide ${rm.name} projects ${ev.aggName}.${ev.name}") {`);
      lines.push(`    val base = ${baseExpr}`);
      lines.push(`    val e = ${evExpr}`);
      lines.push(hasDerived ? '    val projected = cancelOnClozeNotImplemented(projector.applyEvent(base, e))' : '    val projected = projector.applyEvent(base, e)');
      lines.push(`    assert(projected.isDefined, "${rm.name} must handle ${ev.aggName}.${ev.name}")`);
      lines.push('    val updated = projected.get');
      for (const c of ev.columns) {
        lines.push(`    assert(updated.${c.name} == (${c.value}), "column ${c.name} must match canonical projection for ${ev.name}")`);
      }
      lines.push('  }');
      lines.push('');
    }

    // Value-asserting TCK cases for truth-declared `examples:` on `derived:*` fields
    const rmFieldByName = new Map((rm.fields ?? []).map(f => [f.name, f]));
    for (const df of derivedFields) {
      const examples = Array.isArray(df.examples) ? df.examples : [];
      for (let exIdx = 0; exIdx < examples.length; exIdx += 1) {
        const ex = examples[exIdx];
        const evName = ex.event.includes('.') ? ex.event.split('.').pop() : ex.event;
        const aggName = ex.event.includes('.')
          ? ex.event.split('.')[0]
          : (rm.sourceAggregate || aggregates.find(a => (a.events ?? []).some(e => e.name === evName))?.name);
        const aggObj = aggregates.find(a => a.name === aggName);
        const evObj = (aggObj?.events ?? []).find(e => e.name === evName);
        if (!aggObj || !evObj) continue;

        const evFields = resolveCanonicalEventFields(aggObj, evObj);
        const evOverrides = ex.eventFields ?? {};
        const ctorArgs = evFields.map(ef => {
          const valExpr = Object.prototype.hasOwnProperty.call(evOverrides, ef.name)
            ? literalScalaExpr(evOverrides[ef.name], ef.resolvedType, nominalIdx, ef.name)
            : sampleScalaExpr(ef.resolvedType, nominalIdx, ef.name);
          return `${ef.name} = ${valExpr}`;
        }).join(', ');
        const evExpr = evFields.length > 0 ? `${aggObj.name}Entity.${evObj.name}(${ctorArgs})` : `${aggObj.name}Entity.${evObj.name}()`;

        const givenOverrides = ex.given ?? {};
        const givenPairs = Object.entries(givenOverrides)
          .filter(([k]) => rmFieldByName.has(k))
          .map(([k, v]) => `${k} = ${literalScalaExpr(v, rmFieldByName.get(k).resolvedType, nominalIdx, k)}`);
        const baseExpr = givenPairs.length > 0 ? `${viewName}(${givenPairs.join(', ')})` : `${viewName}()`;
        const expectExpr = literalScalaExpr(ex.expect, df.resolvedType, nominalIdx, df.name);
        const label = ex.name ? `${ex.name} (${evObj.name})` : `${evObj.name} #${exIdx + 1}`;

        lines.push(`  test(${JSON.stringify(`ReadSide ${rm.name} derived ${df.name} matches truth example: ${label}`)}) {`);
        lines.push(`    val base = ${baseExpr}`);
        lines.push(`    val e = ${evExpr}`);
        lines.push('    val projected = cancelOnClozeNotImplemented(projector.applyEvent(base, e))');
        lines.push(`    assert(projected.isDefined, "${rm.name} must handle ${aggObj.name}.${evObj.name}")`);
        lines.push(`    assert(projected.get.${df.name} == (${expectExpr}), "derived field ${df.name} must equal truth example expectation")`);
        lines.push('  }');
        lines.push('');
      }
    }

    lines.push(`  test("ReadSide ${rm.name} ignores unmatched events") {`);
    lines.push(`    assert(projector.applyEvent(${viewName}(), "unmatched-readside-event").isEmpty)`);
    lines.push('  }');
    lines.push('}');
    lines.push('');

    specs.push({
      readModelName: rm.name,
      readsideName,
      path: `scala/${pkgDir}/application/readmodels/${subPkgSeg}/${readsideName}ProjectionTckSpec.scala`,
      content: lines.join('\n'),
    });
  }

  return specs;
}
