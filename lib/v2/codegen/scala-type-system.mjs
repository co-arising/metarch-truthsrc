// Authoritative Scala type-system & nominal resolution utilities for co-arising 2.0 (T01 single source of truth).
// Consolidates buildNominalIndex, isNominalRecord, typeUsesNominal, toV1TypeTree,
// scalaTypeOf, and defaultScalaExpr so bridge, codegen, and test-emitter layers never drift.

export function buildNominalIndex(canonicalV2) {
  const exactByName = new Map();
  for (const ex of canonicalV2?.structures?.exactTypes ?? []) {
    if (ex?.name) exactByName.set(ex.name, ex);
  }
  const voByName = new Map();
  for (const vo of canonicalV2?.structures?.valueObjects ?? []) {
    if (vo?.name) voByName.set(vo.name, vo);
  }
  return { exactByName, voByName };
}

export const EMPTY_NOMINAL_INDEX = Object.freeze({
  exactByName: new Map(),
  voByName: new Map(),
});

export function isNominalRecord(rt, nominalIdx = EMPTY_NOMINAL_INDEX) {
  return Boolean(
    rt?.kind === 'record'
    && rt.typeName
    && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)),
  );
}

export function typeUsesNominal(rt, nominalIdx = EMPTY_NOMINAL_INDEX) {
  if (!rt || typeof rt !== 'object') return false;
  if (isNominalRecord(rt, nominalIdx)) return true;
  if (rt.kind === 'optional' || rt.kind === 'sequence') return typeUsesNominal(rt.element, nominalIdx);
  if (rt.kind === 'map') return typeUsesNominal(rt.value, nominalIdx);
  return false;
}

export function toV1TypeTree(rt, context, nominalIdx = EMPTY_NOMINAL_INDEX) {
  if (!rt || typeof rt !== 'object') return { form: 'primitive', name: 'string' };
  switch (rt.kind) {
    case 'int': return { form: 'primitive', name: 'integer' };
    case 'bool': return { form: 'primitive', name: 'boolean' };
    case 'string': return { form: 'primitive', name: 'string' };
    case 'decimal': return { form: 'primitive', name: 'decimal' };
    case 'optional': return { form: 'optional', element: toV1TypeTree(rt.element, context, nominalIdx) };
    case 'sequence': return { form: 'sequence', element: toV1TypeTree(rt.element, context, nominalIdx) };
    case 'map':
      return {
        form: 'map',
        key: { form: 'primitive', name: 'string' },
        value: toV1TypeTree(rt.value, context, nominalIdx),
      };
    case 'record':
      if (isNominalRecord(rt, nominalIdx)) {
        return { form: 'nominal', context, name: rt.typeName };
      }
      return { form: 'primitive', name: 'string' };
    default:
      return { form: 'primitive', name: 'string' };
  }
}

export function scalaTypeOf(rt, nominalIdx = EMPTY_NOMINAL_INDEX, opts = {}) {
  const {
    seqType = 'Vector',
    unknownFallback = 'String',
    uncheckedRecord = false,
  } = opts;
  if (!rt || typeof rt !== 'object') return unknownFallback;
  switch (rt.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${scalaTypeOf(rt.element, nominalIdx, opts)}]`;
    case 'sequence': return `${seqType}[${scalaTypeOf(rt.element, nominalIdx, opts)}]`;
    case 'map': return `Map[String, ${scalaTypeOf(rt.value, nominalIdx, opts)}]`;
    case 'record':
      if (uncheckedRecord) return rt.typeName ?? 'Map[String, Any]';
      if (isNominalRecord(rt, nominalIdx)) return rt.typeName;
      return 'String';
    default:
      return 'String';
  }
}

export function defaultScalaExpr(rt, nominalIdx = EMPTY_NOMINAL_INDEX) {
  if (!rt || typeof rt !== 'object') return '""';
  switch (rt.kind) {
    case 'int': return '0L';
    case 'bool': return 'false';
    case 'string': return '""';
    case 'decimal': return 'BigDecimal(0)';
    case 'optional': return 'None';
    case 'sequence': return `Vector.empty[${scalaTypeOf(rt.element, nominalIdx)}]`;
    case 'map': return `Map.empty[String, ${scalaTypeOf(rt.value, nominalIdx)}]`;
    case 'record': {
      if (rt.typeName && nominalIdx.exactByName.has(rt.typeName)) {
        return `${rt.typeName}.Zero`;
      }
      const vo = rt.typeName ? nominalIdx.voByName.get(rt.typeName) : null;
      if (vo) {
        const voFields = (vo.fields ?? []).length > 0
          ? vo.fields
          : [{ name: 'value', resolvedType: { kind: 'string' } }];
        return `${vo.name}(${voFields.map(ff => defaultScalaExpr(ff.resolvedType, nominalIdx)).join(', ')})`;
      }
      return '""';
    }
    default:
      return '""';
  }
}
