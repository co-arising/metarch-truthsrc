// Proto3 field specs & ScalaPB converter helpers extracted from block-c-persistence.mjs (#19, OPT-C2).
import { isNominalRecord as isNominalRecordType } from '../../../../codegen/scala-type-system.mjs';

export function toSnake(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
    .toLowerCase();
}

export function toProtoOneofSnake(name) {
  return String(name ?? '')
    .replace(/([A-Z])/gu, '_$1')
    .replace(/^_/u, '')
    .replace(/[^A-Za-z0-9_]+/gu, '_')
    .replace(/_+/gu, '_')
    .toLowerCase();
}

const upperDigitFollowers = s =>
  s.replace(/([0-9])([a-z])/gu, (m, digit, lower) => digit + lower.toUpperCase());

export function toProtoScalaName(name, pascal = false) {
  const segs = toSnake(name).split('_').filter(Boolean);
  if (segs.length === 0) return String(name ?? '');
  return segs.map((seg, i) => {
    const head = (pascal || i > 0)
      ? seg.charAt(0).toUpperCase()
      : seg.charAt(0).toLowerCase();
    return upperDigitFollowers(head + seg.slice(1));
  }).join('');
}

function protoScalarType(kind) {
  switch (kind) {
    case 'int': return 'int64';
    case 'bool': return 'bool';
    case 'decimal': return 'string';
    case 'string':
    default: return 'string';
  }
}

function isContainerKind(kind) {
  return kind === 'optional' || kind === 'sequence' || kind === 'map';
}

function boxSlugForType(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Int';
    case 'bool': return 'Bool';
    case 'string': return 'String';
    case 'decimal': return 'Decimal';
    case 'optional': return `Opt${boxSlugForType(rt.element, nominalIdx)}`;
    case 'sequence': return `Seq${boxSlugForType(rt.element, nominalIdx)}`;
    case 'map': return `Map${boxSlugForType(rt.value, nominalIdx)}`;
    case 'record':
      return isNominalRecordType(rt, nominalIdx) ? rt.typeName : 'String';
    default:
      return 'String';
  }
}

function scalaTypeForConverter(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${scalaTypeForConverter(rt.element, nominalIdx)}]`;
    case 'sequence': return `Vector[${scalaTypeForConverter(rt.element, nominalIdx)}]`;
    case 'map': return `Map[String, ${scalaTypeForConverter(rt.value, nominalIdx)}]`;
    case 'record':
      return isNominalRecordType(rt, nominalIdx) ? rt.typeName : 'String';
    default:
      return 'String';
  }
}

function registerNestedContainerBox(rt, nominalIdx, nestedBoxes) {
  const slug = boxSlugForType(rt, nominalIdx);
  const poName = `${slug}BoxPO`;
  if (nestedBoxes.has(poName)) return nestedBoxes.get(poName);
  let fieldName;
  if (rt.kind === 'optional') fieldName = 'value';
  else if (rt.kind === 'sequence') fieldName = 'items';
  else fieldName = 'entries';
  const protoField = toProtoFieldSpec(fieldName, rt, 1, nominalIdx, nestedBoxes);
  const typeInfo = toConverterTypeInfo(rt, nominalIdx, nestedBoxes);
  const box = {
    poName,
    kind: rt.kind,
    fieldName,
    scalaType: scalaTypeForConverter(rt, nominalIdx),
    protoMessage: { name: poName, fields: [protoField] },
    typeInfo,
  };
  nestedBoxes.set(poName, box);
  return box;
}

function resolveProtoInnerType(inner, nominalIdx, nestedBoxes) {
  if (nestedBoxes && isContainerKind(inner?.kind)) {
    return registerNestedContainerBox(inner, nominalIdx, nestedBoxes).poName;
  }
  if (isNominalRecordType(inner, nominalIdx)) {
    return `${inner.typeName}PO`;
  }
  return protoScalarType(inner?.kind);
}

export function toProtoFieldSpec(fieldName, rt, number, nominalIdx, nestedBoxes = null) {
  if (!rt || typeof rt !== 'object') return { modifier: '', type: 'string', name: fieldName, number };
  switch (rt.kind) {
    case 'int':
    case 'bool':
    case 'string':
    case 'decimal':
      return { modifier: '', type: protoScalarType(rt.kind), name: fieldName, number };
    case 'optional':
      return { modifier: 'optional', type: resolveProtoInnerType(rt.element, nominalIdx, nestedBoxes), name: fieldName, number };
    case 'sequence':
      return { modifier: 'repeated', type: resolveProtoInnerType(rt.element, nominalIdx, nestedBoxes), name: fieldName, number };
    case 'map':
      return { modifier: '', type: `map<string, ${resolveProtoInnerType(rt.value, nominalIdx, nestedBoxes)}>`, name: fieldName, number };
    case 'record':
      return { modifier: '', type: isNominalRecordType(rt, nominalIdx) ? `${rt.typeName}PO` : 'string', name: fieldName, number };
    default:
      return { modifier: '', type: 'string', name: fieldName, number };
  }
}

const PRIM_NAME = { int: 'integer', bool: 'boolean', decimal: 'decimal' };
const converterPrimName = k => PRIM_NAME[k] ?? 'string';

function resolveContainerElementTypeInfo(el, prefix, nominalIdx, nestedBoxes) {
  if (nestedBoxes && isContainerKind(el?.kind)) {
    const box = registerNestedContainerBox(el, nominalIdx, nestedBoxes);
    return { kind: `${prefix}nominal`, poName: box.poName, typeId: box.poName };
  }
  if (isNominalRecordType(el, nominalIdx)) {
    return { kind: `${prefix}nominal`, poName: `${el.typeName}PO`, typeId: el.typeName };
  }
  return { kind: `${prefix}primitive`, primitive: converterPrimName(el?.kind) };
}

export function toConverterTypeInfo(rt, nominalIdx, nestedBoxes = null) {
  if (!rt || typeof rt !== 'object') return { kind: 'primitive', primitive: 'string' };
  switch (rt.kind) {
    case 'int':
    case 'bool':
    case 'string':
    case 'decimal':
      return { kind: 'primitive', primitive: converterPrimName(rt.kind) };
    case 'record':
      return isNominalRecordType(rt, nominalIdx)
        ? { kind: 'nominal', poName: `${rt.typeName}PO`, typeId: rt.typeName }
        : { kind: 'primitive', primitive: 'string' };
    case 'optional':
      return resolveContainerElementTypeInfo(rt.element, 'optional-', nominalIdx, nestedBoxes);
    case 'sequence':
      return resolveContainerElementTypeInfo(rt.element, 'repeated-', nominalIdx, nestedBoxes);
    case 'map':
      return {
        kind: 'map',
        keyInfo: { kind: 'primitive', primitive: 'string' },
        valueInfo: resolveContainerElementTypeInfo(rt.value, '', nominalIdx, nestedBoxes),
      };
    default:
      return { kind: 'primitive', primitive: 'string' };
  }
}

function renderConverterFieldEncode(ti, expr) {
  switch (ti.kind) {
    case 'primitive': return ti.primitive === 'decimal' ? `${expr}.bigDecimal.toPlainString` : expr;
    case 'nominal': return `Some(encode${ti.poName}(${expr}))`;
    case 'optional-primitive': return ti.primitive === 'decimal' ? `${expr}.map(_.bigDecimal.toPlainString)` : expr;
    case 'optional-nominal': return `${expr}.map(encode${ti.poName})`;
    case 'repeated-primitive': return ti.primitive === 'decimal' ? `${expr}.map(_.bigDecimal.toPlainString)` : expr;
    case 'repeated-nominal': return `${expr}.map(encode${ti.poName})`;
    case 'map': {
      let vEnc = 'v';
      if (ti.valueInfo?.kind === 'nominal') vEnc = `encode${ti.valueInfo.poName}(v)`;
      else if (ti.valueInfo?.primitive === 'decimal') vEnc = 'v.bigDecimal.toPlainString';
      return vEnc === 'v' ? expr : `${expr}.map { case (k, v) => k -> ${vEnc} }`;
    }
    default: return expr;
  }
}

function renderConverterFieldDecode(ti, expr) {
  switch (ti.kind) {
    case 'primitive': return ti.primitive === 'decimal' ? `BigDecimal(${expr})` : expr;
    case 'nominal': return `decode${ti.poName}(req(${expr}))`;
    case 'optional-primitive': return ti.primitive === 'decimal' ? `${expr}.map(BigDecimal(_))` : expr;
    case 'optional-nominal': return `${expr}.map(decode${ti.poName})`;
    case 'repeated-primitive': return ti.primitive === 'decimal' ? `${expr}.map(BigDecimal(_)).toVector` : `${expr}.toVector`;
    case 'repeated-nominal': return `${expr}.map(decode${ti.poName}).toVector`;
    case 'map': {
      let vDec = 'v';
      if (ti.valueInfo?.kind === 'nominal') vDec = `decode${ti.valueInfo.poName}(v)`;
      else if (ti.valueInfo?.primitive === 'decimal') vDec = 'BigDecimal(v)';
      return vDec === 'v' ? expr : `${expr}.map { case (k, v) => k -> ${vDec} }`;
    }
    default: return expr;
  }
}

export function renderNestedBoxConverterMethods(nestedBoxes) {
  const lines = [];
  for (const box of nestedBoxes.values()) {
    const enc = renderConverterFieldEncode(box.typeInfo, 'value');
    const dec = renderConverterFieldDecode(box.typeInfo, `value.${box.fieldName}`);
    lines.push(`  def encode${box.poName}(value: ${box.scalaType}): pb.${box.poName} = pb.${box.poName}(${box.fieldName} = ${enc})`);
    lines.push(`  def decode${box.poName}(value: pb.${box.poName}): ${box.scalaType} = ${dec}`);
  }
  return lines.join('\n');
}
