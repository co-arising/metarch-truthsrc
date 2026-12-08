// ReadModel nested eventField: / stateField: source validator (Ring 0 truth-source check).
import { formatType, isTypeCompatible } from '../../../ears/type-compat.mjs';

function pushRmDiag(diagnostics, file, code, message) {
  diagnostics.push({ severity: 'error', code, ...(file ? { file } : {}), message });
}

function findReadModelEventRef(evRef, sourceAgg, aggByName) {
  if (evRef.includes('.')) {
    const [aName, eName] = evRef.split('.', 2);
    const agg = aggByName.get(aName);
    const ev = agg?.events.find(e => e.name === eName);
    return agg && ev ? { agg, ev } : null;
  }
  if (sourceAgg) {
    const ev = sourceAgg.events.find(e => e.name === evRef);
    if (ev) return { agg: sourceAgg, ev };
  }
  for (const agg of aggByName.values()) {
    const ev = agg.events.find(e => e.name === evRef);
    if (ev) return { agg, ev };
  }
  return null;
}

function traverseNestedFieldType(startType, subSegs) {
  let cur = startType;
  for (const seg of subSegs) {
    const base = cur?.kind === 'optional' ? cur.element : cur;
    if (base?.kind === 'record' && base.fields?.[seg]) {
      cur = base.fields[seg];
    } else {
      return { ok: false, missingSeg: seg, type: null };
    }
  }
  return { ok: true, type: cur };
}

function resolveReadModelEventFieldRef(parts, ctx) {
  if (parts.length >= 3) {
    const qualified = findReadModelEventRef(`${parts[0]}.${parts[1]}`, ctx.sourceAgg, ctx.aggByName);
    if (qualified) return { found: qualified, evRef: `${parts[0]}.${parts[1]}`, fieldPath: parts.slice(2) };
  }
  const simple = findReadModelEventRef(parts[0], ctx.sourceAgg, ctx.aggByName);
  if (simple) return { found: simple, evRef: parts[0], fieldPath: parts.slice(1) };
  const fallbackEvRef = parts.length === 3 ? `${parts[0]}.${parts[1]}` : parts[0];
  return { found: null, evRef: fallbackEvRef, fieldPath: parts.slice(1) };
}

export function validateEventFieldSource(rm, field, src, ctx, resolveCanonicalEventFields) {
  const parts = src.slice('eventField:'.length).trim().split('.');
  if (parts.length < 2 || parts.some(p => !p)) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_INVALID_SOURCE',
      `read model "${rm.name}" field "${field.name}" has invalid eventField source "${src}" (expected eventField:<Event>.<field>[.<subField>] or eventField:<Agg>.<Event>.<field>[.<subField>])`);
    return;
  }
  const { found, evRef, fieldPath } = resolveReadModelEventFieldRef(parts, ctx);
  if (!found) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_UNKNOWN_SOURCE_EVENT',
      `read model "${rm.name}" field "${field.name}" derives from undeclared event "${evRef}"`);
    return;
  }
  const fullFieldPath = fieldPath.join('.');
  const evField = resolveCanonicalEventFields(found.agg, found.ev).find(f => f.name === fieldPath[0]);
  if (!evField) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD',
      `read model "${rm.name}" field "${field.name}" derives from missing field "${fullFieldPath}" on event "${found.agg.name}.${found.ev.name}"`);
    return;
  }
  const trav = traverseNestedFieldType(evField.resolvedType, fieldPath.slice(1));
  if (!trav.ok) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD',
      `read model "${rm.name}" field "${field.name}" derives from missing nested field "${fullFieldPath}" (no member "${trav.missingSeg}") on event "${found.agg.name}.${found.ev.name}"`);
    return;
  }
  if (!isTypeCompatible(trav.type, field.resolvedType, { allowOptionalWrap: true, allowNumericPromotion: false })) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_FIELD_TYPE_MISMATCH',
      `read model "${rm.name}" field "${field.name}" (${formatType(field.resolvedType)}) is incompatible with source "${found.agg.name}.${found.ev.name}.${fullFieldPath}" (${formatType(trav.type)})`);
  }
}

export function validateStateFieldSource(rm, field, src, ctx) {
  const ref = src.slice('stateField:'.length).trim();
  const parts = ref.split('.');
  if (parts.length < 1 || parts.some(p => !p)) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_INVALID_SOURCE',
      `read model "${rm.name}" field "${field.name}" has invalid stateField source "${src}"`);
    return;
  }
  let agg = ctx.sourceAgg;
  let fieldPath = parts;
  if (parts.length >= 2 && ctx.aggByName.has(parts[0])) {
    agg = ctx.aggByName.get(parts[0]);
    fieldPath = parts.slice(1);
  } else if (parts.length === 2 && (!agg || !agg.stateFields.some(f => f.name === parts[0]))) {
    agg = null;
  }
  if (!agg) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_UNKNOWN_SOURCE_AGGREGATE',
      `read model "${rm.name}" field "${field.name}" references stateField "${src}" without a resolved aggregate`);
    return;
  }
  const fullFieldPath = fieldPath.join('.');
  const sf = agg.stateFields.find(f => f.name === fieldPath[0]);
  if (!sf) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD',
      `read model "${rm.name}" field "${field.name}" derives from missing stateField "${fullFieldPath}" on aggregate "${agg.name}"`);
    return;
  }
  const trav = traverseNestedFieldType(sf.resolvedType, fieldPath.slice(1));
  if (!trav.ok) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD',
      `read model "${rm.name}" field "${field.name}" derives from missing nested stateField "${fullFieldPath}" (no member "${trav.missingSeg}") on aggregate "${agg.name}"`);
    return;
  }
  if (!isTypeCompatible(trav.type, field.resolvedType, { allowOptionalWrap: true, allowNumericPromotion: false })) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_FIELD_TYPE_MISMATCH',
      `read model "${rm.name}" field "${field.name}" (${formatType(field.resolvedType)}) is incompatible with source "${agg.name}.${fullFieldPath}" (${formatType(trav.type)})`);
  }
}
