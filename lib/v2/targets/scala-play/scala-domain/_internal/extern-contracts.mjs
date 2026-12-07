import { buildNominalIndex } from '../../../../codegen/scala-type-system.mjs';
import {
  collectProcessOriginalNames,
  valueObjectTypeQualifier,
} from '../../../../../derivation/value-object-package.mjs';

export function v1ScalaTypeString(rt, pkg, nominalIdx, processOriginals = null) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${v1ScalaTypeString(rt.element, pkg, nominalIdx, processOriginals)}]`;
    case 'sequence': return `Vector[${v1ScalaTypeString(rt.element, pkg, nominalIdx, processOriginals)}]`;
    case 'map': return `Map[String, ${v1ScalaTypeString(rt.value, pkg, nominalIdx, processOriginals)}]`;
    case 'record':
      if (rt.typeName && nominalIdx.exactByName.has(rt.typeName)) {
        return `${pkg}.domain.values.${rt.typeName}`;
      }
      if (rt.typeName && nominalIdx.voByName.has(rt.typeName)) {
        const vo = nominalIdx.voByName.get(rt.typeName);
        return valueObjectTypeQualifier(pkg, rt.typeName, vo?.subpackage ?? null, processOriginals);
      }
      return 'String';
    default: return 'String';
  }
}

function isTypedExternContract(ec) {
  return Boolean(ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool');
}

export function hasAnyTypedExternContract(canonicalV2) {
  return (canonicalV2?.structures?.externContracts ?? []).some(isTypedExternContract);
}

export function generateExternOutcomeScala(packageName) {
  return [
    `package ${packageName}.application.toolgates`,
    '',
    '/** Tri-state fail-closed outcome for typed external RPC connectors (externContracts[].returns != Bool). */',
    'sealed trait ExternOutcome[+T] {',
    '  def isOk: Boolean = this match {',
    '    case ExternOutcome.Ok(_) => true',
    '    case _ => false',
    '  }',
    '  def toOption: Option[T] = this match {',
    '    case ExternOutcome.Ok(v) => Some(v)',
    '    case _ => None',
    '  }',
    '}',
    '',
    'object ExternOutcome {',
    '  final case class Ok[+T](value: T) extends ExternOutcome[T]',
    '  final case class Rejected(code: String, detail: String = "") extends ExternOutcome[Nothing]',
    '  final case class Unknown(reason: String) extends ExternOutcome[Nothing]',
    '}',
    '',
  ].join('\n');
}

function typeUsesNominalIdx(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return false;
  if (rt.kind === 'optional' || rt.kind === 'sequence') return typeUsesNominalIdx(rt.element, nominalIdx);
  if (rt.kind === 'map') return typeUsesNominalIdx(rt.key, nominalIdx) || typeUsesNominalIdx(rt.value, nominalIdx);
  return rt.kind === 'record' && Boolean(rt.typeName && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)));
}

export function renderStrictExternReturnSig(ext, canonicalV2, packageName) {
  const nominalIdx = buildNominalIndex(canonicalV2);
  const processOriginals = collectProcessOriginalNames((canonicalV2?.structures?.valueObjects ?? []).map(v => v.name));
  const externByName = new Map((canonicalV2?.structures?.externContracts ?? []).map(ec => [ec.name, ec]));
  const ec = externByName.get(ext?.name);
  const rt = ec?.returnsResolvedType ?? ext?.returnsResolvedType ?? null;
  if (!rt || rt.kind === 'bool') {
    return {
      isTyped: false,
      returnScalaType: 'Boolean',
      innerScalaType: 'Boolean',
      resolvedType: { kind: 'bool' },
      usesNominalValue: false,
      contract: ec ?? null,
    };
  }
  const innerScalaType = v1ScalaTypeString(rt, packageName, nominalIdx, processOriginals);
  return {
    isTyped: true,
    returnScalaType: `ExternOutcome[${innerScalaType}]`,
    innerScalaType,
    resolvedType: rt,
    usesNominalValue: typeUsesNominalIdx(rt, nominalIdx),
    contract: ec ?? null,
  };
}

function renderScalaScalarSample(val, rt, fieldHint) {
  if (rt.kind === 'int') {
    const n = val !== undefined && val !== null && Number.isFinite(Number(val)) ? Math.trunc(Number(val)) : 100;
    return `${n}L`;
  }
  if (rt.kind === 'bool') {
    if (val === undefined) return 'true';
    return val ? 'true' : 'false';
  }
  if (rt.kind === 'string') {
    if (val !== undefined && val !== null && String(val).length > 0) return JSON.stringify(String(val));
    if (Array.isArray(rt.enumValues) && rt.enumValues.length > 0) return JSON.stringify(String(rt.enumValues[0]));
    return JSON.stringify(`sample-${fieldHint}`);
  }
  const s = val !== undefined && val !== null ? String(val) : '100.00';
  return `BigDecimal(${JSON.stringify(s)})`;
}

function renderScalaExactSample(val, typeName, ex, packageName) {
  if (ex.form === 'unit-decimal') {
    const amtField = ex.amountField ?? 'amount';
    const unitField = ex.unitField ?? 'currency';
    const isObj = Boolean(val && typeof val === 'object');
    const rawAmt = isObj ? (val[amtField] ?? '100.00') : (val ?? '100.00');
    const defaultUnit = ex.units?.[0] ?? 'CNY';
    const rawUnit = isObj ? (val[unitField] ?? defaultUnit) : defaultUnit;
    return `${packageName}.domain.values.${typeName}.create(BigDecimal(${JSON.stringify(String(rawAmt))}), ${JSON.stringify(String(rawUnit))}).toOption.get`;
  }
  const amtField = ex.amountField ?? 'value';
  const rawAmt = val && typeof val === 'object' ? (val[amtField] ?? '100.00') : (val ?? '100.00');
  return `${packageName}.domain.values.${typeName}.create(BigDecimal(${JSON.stringify(String(rawAmt))})).toOption.get`;
}

function renderScalaRecordSample(val, rt, ctx) {
  if (rt.typeName && ctx.nominalIdx.exactByName.has(rt.typeName)) {
    return renderScalaExactSample(val, rt.typeName, ctx.nominalIdx.exactByName.get(rt.typeName), ctx.packageName);
  }
  if (rt.typeName && ctx.nominalIdx.voByName.has(rt.typeName)) {
    const vo = ctx.nominalIdx.voByName.get(rt.typeName);
    const fqn = valueObjectTypeQualifier(ctx.packageName, rt.typeName, vo?.subpackage ?? null, ctx.processOriginals);
    const args = (vo.fields ?? []).map(f => {
      const fv = val && typeof val === 'object' ? val[f.name] : undefined;
      return renderScalaTypedSampleValue(fv, f.resolvedType, ctx.nominalIdx, ctx.packageName, {
        fieldHint: f.name,
        processOriginals: ctx.processOriginals,
      });
    });
    return `${fqn}(${args.join(', ')})`;
  }
  return 'Map.empty[String, Any]';
}

const SCALA_SCALAR_KINDS = new Set(['int', 'bool', 'string', 'decimal']);

function renderScalaCollectionSample(val, rt, ctx) {
  const { nominalIdx, packageName, fieldHint, processOriginals } = ctx;
  if (rt.kind === 'sequence') {
    const items = Array.isArray(val) ? val : [];
    if (items.length === 0) return `Vector.empty[${v1ScalaTypeString(rt.element, packageName, nominalIdx, processOriginals)}]`;
    return `Vector(${items.map((el, i) => renderScalaTypedSampleValue(el, rt.element, nominalIdx, packageName, { fieldHint: `${fieldHint}${i}`, processOriginals })).join(', ')})`;
  }
  const entries = val && typeof val === 'object' ? Object.entries(val) : [];
  if (entries.length === 0) return `Map.empty[String, ${v1ScalaTypeString(rt.value, packageName, nominalIdx, processOriginals)}]`;
  return `Map(${entries.map(([k, v]) => `${JSON.stringify(k)} -> ${renderScalaTypedSampleValue(v, rt.value, nominalIdx, packageName, { fieldHint: k, processOriginals })}`).join(', ')})`;
}

export function renderScalaTypedSampleValue(val, rt, nominalIdx, packageName, hintOrOpts = 'sample') {
  const fieldHint = typeof hintOrOpts === 'string' ? hintOrOpts : (hintOrOpts?.fieldHint ?? 'sample');
  const processOriginals = typeof hintOrOpts === 'object' && hintOrOpts !== null ? (hintOrOpts.processOriginals ?? null) : null;
  if (!rt || typeof rt !== 'object') return JSON.stringify(String(val ?? `sample-${fieldHint}`));
  if (SCALA_SCALAR_KINDS.has(rt.kind)) return renderScalaScalarSample(val, rt, fieldHint);
  if (rt.kind === 'optional') {
    return val === null || val === undefined
      ? 'None'
      : `Some(${renderScalaTypedSampleValue(val, rt.element, nominalIdx, packageName, { fieldHint, processOriginals })})`;
  }
  if (rt.kind === 'sequence' || rt.kind === 'map') {
    return renderScalaCollectionSample(val, rt, { nominalIdx, packageName, fieldHint, processOriginals });
  }
  if (rt.kind === 'record') {
    return renderScalaRecordSample(val, rt, { nominalIdx, packageName, processOriginals });
  }
  return JSON.stringify(String(val ?? `sample-${fieldHint}`));
}

export function renderScalaExternOutcomeLiteral(witnessVal, resolvedType, canonicalV2, packageName) {
  const nominalIdx = buildNominalIndex(canonicalV2);
  const processOriginals = collectProcessOriginalNames((canonicalV2?.structures?.valueObjects ?? []).map(v => v.name));
  if (witnessVal && typeof witnessVal === 'object' && witnessVal.__externOutcome) {
    const outcome = String(witnessVal.outcome ?? 'ok').toLowerCase();
    if (outcome === 'rejected') {
      const code = String(witnessVal.code ?? 'EXTERN_REJECTED');
      return `ExternOutcome.Rejected(${JSON.stringify(code)}, "witness")`;
    }
    if (outcome === 'unknown') {
      return 'ExternOutcome.Unknown("witness_unknown")';
    }
    const payloadVal = resolvedType?.kind === 'record'
      ? (witnessVal.fields ?? {})
      : witnessVal.value;
    return `ExternOutcome.Ok(${renderScalaTypedSampleValue(payloadVal, resolvedType, nominalIdx, packageName, { fieldHint: 'extern', processOriginals })})`;
  }
  return `ExternOutcome.Ok(${renderScalaTypedSampleValue(undefined, resolvedType, nominalIdx, packageName, { fieldHint: 'extern', processOriginals })})`;
}

export function renderStrictExternParamSig(ext, canonicalV2, packageName) {
  const nominalIdx = buildNominalIndex(canonicalV2);
  const processOriginals = collectProcessOriginalNames((canonicalV2?.structures?.valueObjects ?? []).map(v => v.name));
  const externByName = new Map((canonicalV2.structures?.externContracts ?? []).map(ec => [ec.name, ec]));
  const ec = externByName.get(ext?.name);
  const fallbackParams = [];
  const typedParams = (ext?.params ?? []).map((p, idx) => {
    const ep = (ec?.params ?? []).find(x => x.name === p) || (ec?.params ?? [])[idx];
    if (ep?.resolvedType) {
      const scalaType = v1ScalaTypeString(ep.resolvedType, packageName, nominalIdx, processOriginals);
      return { name: p, scalaType, resolvedType: ep.resolvedType, matched: true };
    }
    fallbackParams.push(p);
    return { name: p, scalaType: 'Any', resolvedType: null, matched: false };
  });
  return {
    signature: typedParams.map(x => `${x.name}: ${x.scalaType}`).join(', '),
    typedParams,
    fallbackParams,
    hasFallback: fallbackParams.length > 0,
    contract: ec ?? null,
  };
}
