// V1 default-literal derivation (split from scala-domain.mjs,
// module-shape ratchet). Map/sequence defaults carry their entries.

function toV1RecordDefaultLiteral(rt, context, nominalIdx) {
  const ex = nominalIdx.exactByName.get(rt.typeName);
  if (ex) {
    const scale = ex.scale ?? 2;
    const zeroStr = scale > 0 ? `0.${'0'.repeat(scale)}` : '0';
    if (ex.form === 'unit-decimal') {
      const unit = ex.units?.[0] ? String(ex.units[0]) : 'CNY';
      return { kind: 'nominal-exact-unit-decimal', context, name: ex.name, amount: zeroStr, unit };
    }
    return { kind: 'nominal-exact-decimal', context, name: ex.name, amount: zeroStr };
  }
  const vo = nominalIdx.voByName.get(rt.typeName);
  if (vo) {
    const args = (vo.fields ?? []).map(f => toV1DefaultLiteral(f, context, nominalIdx));
    return { kind: 'nominal-record', context, name: vo.name, args };
  }
  return { kind: 'string', value: '' };
}

function toV1DecimalDefaultLiteral(rt, def) {
  const scale = rt.scale ?? 2;
  const fallback = scale > 0 ? `0.${'0'.repeat(scale)}` : '0';
  const raw = def !== undefined ? String(def) : fallback;
  return { kind: 'decimal', value: /^-?\d+(?:\.\d+)?$/u.test(raw) ? raw : fallback };
}

function toV1OptionalDefaultLiteral(rt, def, context, nominalIdx) {
  if (def === undefined || def === null || def === 'null' || def === 'none') {
    return { kind: 'optional', present: false };
  }
  return {
    kind: 'optional',
    present: true,
    value: toV1DefaultLiteral({ resolvedType: rt.element, defaultValue: def }, context, nominalIdx),
  };
}

export function toV1DefaultLiteral(field, context, nominalIdx) {
  const rt = field.resolvedType;
  const def = field.defaultValue;
  if (!rt || typeof rt !== 'object') return { kind: 'string', value: '' };
  switch (rt.kind) {
    case 'int': {
      const n = def !== undefined ? Math.trunc(Number(def)) : 0;
      return { kind: 'integer', value: String(Number.isFinite(n) ? n : 0) };
    }
    case 'bool':
      return { kind: 'boolean', value: def !== undefined ? Boolean(def) : false };
    case 'string':
      return { kind: 'string', value: def !== undefined ? String(def) : '' };
    case 'decimal':
      return toV1DecimalDefaultLiteral(rt, def);
    case 'optional':
      return toV1OptionalDefaultLiteral(rt, def, context, nominalIdx);
    case 'sequence':
      return {
        kind: 'sequence',
        elements: Array.isArray(def)
          ? def.map(v => toV1DefaultLiteral({ resolvedType: rt.element, defaultValue: v }, context, nominalIdx))
          : [],
      };
    case 'map':
      return {
        kind: 'map',
        entries: def && typeof def === 'object' && !Array.isArray(def)
          ? Object.entries(def).map(([k, v]) => ({
              key: toV1DefaultLiteral({ resolvedType: rt.key ?? { kind: 'string' }, defaultValue: k }, context, nominalIdx),
              value: toV1DefaultLiteral({ resolvedType: rt.value, defaultValue: v }, context, nominalIdx),
            }))
          : [],
      };
    case 'record':
      return toV1RecordDefaultLiteral(rt, context, nominalIdx);
    default:
      return { kind: 'string', value: '' };
  }
}

