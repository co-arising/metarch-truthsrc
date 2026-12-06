// Shared typed witness materializer converting Z3 First-Hit witnesses into exact target structures.

function padDecimal(raw, scale) {
  if (raw === null || raw === undefined) return scale > 0 ? `0.${'0'.repeat(scale)}` : '0';
  const s = String(raw).trim();
  if (scale <= 0) return s.split('.')[0] || '0';
  const neg = s.startsWith('-');
  const unsigned = neg ? s.slice(1) : s;
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const frac = fracPart.padEnd(scale, '0').slice(0, scale);
  return `${neg ? '-' : ''}${intPart}.${frac}`;
}

function coerceBoolValue(raw) {
  if (raw === null || raw === undefined) return false;
  if (typeof raw === 'string') {
    const low = raw.trim().toLowerCase();
    if (low === 'false' || low === '0' || low === '') return false;
    if (low === 'true' || low === '1') return true;
  }
  return Boolean(raw);
}

function coerceRecordValue(raw, resolvedType) {
  const obj = {};
  for (const [fName, fType] of Object.entries(resolvedType.fields ?? {})) {
    const subRaw = raw && typeof raw === 'object' ? raw[fName] : undefined;
    obj[fName] = coerceTypedValue(subRaw, fType);
  }
  return obj;
}

function coerceCollectionValue(raw, resolvedType) {
  if (resolvedType.kind === 'sequence') {
    if (!Array.isArray(raw)) return [];
    return resolvedType.element ? raw.map(e => coerceTypedValue(e, resolvedType.element)) : raw;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return resolvedType.value
    ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, coerceTypedValue(v, resolvedType.value)]))
    : raw;
}

const COERCE_BY_KIND = {
  int: raw => (raw === null || raw === undefined || !Number.isFinite(Number(raw)) ? 0 : Math.trunc(Number(raw))),
  bool: raw => coerceBoolValue(raw),
  decimal: (raw, rt) => padDecimal(raw, rt.scale ?? 2),
  string: (raw, rt) => (raw === null || raw === undefined ? (rt.units?.[0] ?? '') : String(raw)),
  optional: (raw, rt) => (raw === null || raw === undefined ? null : coerceTypedValue(raw, rt.element)),
  sequence: (raw, rt) => coerceCollectionValue(raw, rt),
  map: (raw, rt) => coerceCollectionValue(raw, rt),
  record: (raw, rt) => coerceRecordValue(raw, rt),
};

export function coerceTypedValue(raw, resolvedType) {
  if (!resolvedType) return raw ?? '';
  const fn = COERCE_BY_KIND[resolvedType.kind];
  return fn ? fn(raw, resolvedType) : (raw ?? '');
}

export function normalizeWitnessScalars(rawScalars = {}) {
  const presence = new Map();
  for (const [key, val] of Object.entries(rawScalars)) {
    if (key.endsWith('.__present')) {
      presence.set(key.slice(0, -'.__present'.length), Boolean(val));
    }
  }
  const normalized = {};
  for (const [key, val] of Object.entries(rawScalars)) {
    if (key.endsWith('.__present')) continue;
    if (presence.has(key)) {
      normalized[key] = presence.get(key) ? val : null;
    } else {
      normalized[key] = val;
    }
  }
  for (const [basePath, isPresent] of presence) {
    if (!Object.hasOwn(normalized, basePath)) {
      normalized[basePath] = isPresent ? '' : null;
    }
  }
  return normalized;
}

const SYNTH_VALID_BY_KIND = {
  int: (_rt, fieldName, idx) => (/at$|time$|timestamp$/iu.test(fieldName) ? 1700000000000 : (idx + 1)),
  decimal: (rt, _fieldName, idx) => padDecimal(10 + idx, rt.scale ?? 2),
  bool: () => true,
  string: (rt, _fieldName, _idx, fallback) => rt.enumValues?.[0] ?? rt.units?.[0] ?? fallback,
  optional: () => null,
  sequence: (rt) => [synthSequenceElement(rt.element, 0)],
  map: () => ({}),
  record: (rt, _fieldName, idx) => {
    const obj = {};
    for (const [fName, fType] of Object.entries(rt.fields ?? {})) obj[fName] = synthValidValue(fType, fName, idx);
    return obj;
  },
};

export function synthValidValue(resolvedType, fieldName = '', idx = 0) {
  const fallback = `sample_${fieldName || `v_${idx + 1}`}`;
  if (!resolvedType || typeof resolvedType !== 'object') return fallback;
  const builder = SYNTH_VALID_BY_KIND[resolvedType.kind];
  return builder ? builder(resolvedType, fieldName, idx, fallback) : fallback;
}

export function synthSequenceElement(elementType, idx) {
  if (!elementType || typeof elementType !== 'object') return `item_${idx + 1}`;
  switch (elementType.kind) {
    case 'int':
      return idx + 1;
    case 'decimal':
      return padDecimal(idx + 1, elementType.scale ?? 2);
    case 'bool':
      return true;
    case 'string':
      return elementType.enumValues?.[0] ?? elementType.units?.[0] ?? `item_${idx + 1}`;
    case 'optional':
      return synthSequenceElement(elementType.element, idx);
    case 'record': {
      const obj = {};
      for (const [fName, fType] of Object.entries(elementType.fields ?? {})) {
        obj[fName] = synthValidValue(fType, fName, idx);
      }
      return obj;
    }
    default:
      return `item_${idx + 1}`;
  }
}

function collectQuantifierSequenceElements(scalars, pathCandidates, elementType) {
  const activeElements = [];
  let fallbackQuantElement;
  for (const [sk, sv] of Object.entries(scalars)) {
    const qm = sk.match(/^@quant\((forall|exists):([^:]+):(.+)\)$/u);
    if (!qm) continue;
    const [, qKind, qVar, qCol] = qm;
    if (!pathCandidates.includes(qCol)) continue;
    const solvedEl = readWitnessPath(scalars, [qVar], elementType);
    const isActive = (qKind === 'forall' && sv === false) || (qKind === 'exists' && sv === true);
    if (isActive) {
      activeElements.push(solvedEl !== undefined ? solvedEl : synthSequenceElement(elementType, activeElements.length));
    } else if (solvedEl !== undefined && fallbackQuantElement === undefined) {
      fallbackQuantElement = solvedEl;
    }
  }
  const defaultElem = readWitnessPath(scalars, pathCandidates.map(c => `@qdef(${c})`), elementType) ?? fallbackQuantElement;
  return { activeElements, defaultElem };
}

function readAggSequenceConstraints(scalars, pathCandidates) {
  let targetCount = null;
  for (const key of pathCandidates) {
    for (const fnName of ['len', 'count']) {
      const aggKey = `@agg(${fnName}:${key})`;
      if (!Object.hasOwn(scalars, aggKey) || scalars[aggKey] === null || scalars[aggKey] === undefined) continue;
      const n = Number(scalars[aggKey]);
      if (Number.isFinite(n)) { targetCount = Math.min(Math.max(0, Math.trunc(n)), 200); break; }
    }
    if (targetCount !== null) break;
  }
  let targetSum = null;
  for (const key of pathCandidates) {
    const sumKey = `@agg(sum:${key})`;
    if (Object.hasOwn(scalars, sumKey) && scalars[sumKey] !== null && scalars[sumKey] !== undefined) {
      targetSum = scalars[sumKey];
      break;
    }
  }
  return { targetCount, targetSum };
}

function resolveSummedElementCount(activeLen, targetCount, activeSumRaw, goalRaw) {
  if (targetCount !== null) return Math.max(activeLen, targetCount);
  if (activeLen > 0) return activeSumRaw === goalRaw ? activeLen : activeLen + 1;
  return goalRaw === 0n ? 0 : 1;
}

function materializeSummedNumericSequence(activeElements, targetCount, targetSum, elementType) {
  const elKind = elementType?.kind;
  if (targetSum === null || (elKind !== 'int' && elKind !== 'decimal')) return null;
  const scale = elKind === 'decimal' ? (elementType.scale ?? 2) : 0;
  const rescaleRaw = d => {
    if (d.scale === scale) return d.raw;
    return d.scale < scale ? d.raw * pow10BigInt(scale - d.scale) : d.raw / pow10BigInt(d.scale - scale);
  };
  const goalDec = parseExactDec(targetSum, scale);
  if (!goalDec) return null;
  const goalRaw = rescaleRaw(goalDec);
  const toRaw = v => { const d = parseExactDec(v, scale); return d ? rescaleRaw(d) : 0n; };
  const fromRaw = r => (elKind === 'int' ? Number(r) : formatExactDec({ raw: r, scale }, scale));
  const activeSumRaw = activeElements.reduce((acc, el) => acc + toRaw(el), 0n);
  const count = resolveSummedElementCount(activeElements.length, targetCount, activeSumRaw, goalRaw);
  if (count === 0) return [];
  const result = activeElements.slice(0, count);
  const freeCount = count - result.length;
  if (freeCount > 0) {
    const usedRaw = result.reduce((acc, el) => acc + toRaw(el), 0n);
    const remRaw = goalRaw - usedRaw;
    const denom = BigInt(freeCount);
    const base = remRaw / denom;
    const mod = remRaw - base * denom;
    const step = mod >= 0n ? 1n : -1n;
    const extraCount = Number(mod >= 0n ? mod : -mod);
    for (let i = 0; i < freeCount; i += 1) result.push(fromRaw(base + (i < extraCount ? step : 0n)));
  }
  return result;
}

function appendMapEntrySequenceElements(activeElements, scalars, pathCandidates, mapEntries, elementType) {
  if (!mapEntries || typeof mapEntries !== 'object') return;
  for (const key of pathCandidates) {
    const entry = mapEntries[key];
    if (!entry || typeof entry !== 'object') continue;
    for (const rawKey of Object.keys(entry)) {
      const resolvedRaw = Object.hasOwn(scalars, rawKey) ? scalars[rawKey] : rawKey;
      const coerced = coerceTypedValue(resolvedRaw, elementType);
      const sig = JSON.stringify(coerced);
      if (!activeElements.some(el => JSON.stringify(el) === sig)) activeElements.push(coerced);
    }
  }
}

function readSequenceWitnessPath(scalars, pathCandidates, resolvedType, mapEntries) {
  for (const key of pathCandidates) {
    if (Array.isArray(scalars[key]) && scalars[key].length > 0) return coerceTypedValue(scalars[key], resolvedType);
  }
  const { activeElements, defaultElem } = collectQuantifierSequenceElements(scalars, pathCandidates, resolvedType.element);
  const { targetCount, targetSum } = readAggSequenceConstraints(scalars, pathCandidates);
  if (targetCount === 0) return [];
  const summed = materializeSummedNumericSequence(activeElements, targetCount, targetSum, resolvedType.element);
  if (summed) return summed;

  appendMapEntrySequenceElements(activeElements, scalars, pathCandidates, mapEntries, resolvedType.element);
  const mkDefault = idx => defaultElem ?? activeElements[0] ?? synthSequenceElement(resolvedType.element, idx);
  if (targetCount !== null) {
    const count = Math.max(targetCount, activeElements.length);
    const out = activeElements.slice(0, count);
    while (out.length < count) out.push(mkDefault(out.length));
    return out;
  }
  if (activeElements.length > 0) {
    if (defaultElem !== undefined && !activeElements.some(el => JSON.stringify(el) === JSON.stringify(defaultElem))) {
      return [...activeElements, defaultElem];
    }
    return activeElements;
  }
  return defaultElem !== undefined ? [defaultElem] : [];
}

function readOptionalWitnessPath(scalars, pathCandidates, resolvedType) {
  for (const key of pathCandidates) {
    const presKey = `${key}.__present`;
    if (!Object.hasOwn(scalars, presKey)) continue;
    if (!scalars[presKey]) return null;
    const inner = readWitnessPath(scalars, [key], resolvedType.element);
    return inner !== undefined ? inner : coerceTypedValue(undefined, resolvedType.element);
  }
  if (resolvedType.element?.kind === 'record') {
    return readWitnessPath(scalars, pathCandidates, resolvedType.element);
  }
  return undefined;
}

function readOptionalOrRecordWitnessPath(scalars, pathCandidates, resolvedType) {
  if (resolvedType.kind === 'optional') {
    return readOptionalWitnessPath(scalars, pathCandidates, resolvedType);
  }
  for (const key of pathCandidates) {
    if (Object.hasOwn(scalars, key) && scalars[key] && typeof scalars[key] === 'object' && !Array.isArray(scalars[key])) {
      return coerceTypedValue(scalars[key], resolvedType);
    }
  }
  const obj = {};
  let anyFound = false;
  for (const [fName, fType] of Object.entries(resolvedType.fields ?? {})) {
    const subVal = readWitnessPath(scalars, pathCandidates.map(p => `${p}.${fName}`), fType);
    if (subVal !== undefined) anyFound = true;
    obj[fName] = subVal !== undefined ? subVal : coerceTypedValue(undefined, fType);
  }
  return anyFound ? obj : undefined;
}

function readWitnessPath(scalars, pathCandidates, resolvedType, mapEntries = null) {
  if (resolvedType?.kind === 'sequence') {
    return readSequenceWitnessPath(scalars, pathCandidates, resolvedType, mapEntries);
  }
  if (resolvedType?.kind === 'optional' || resolvedType?.kind === 'record') {
    const structured = readOptionalOrRecordWitnessPath(scalars, pathCandidates, resolvedType);
    if (structured !== undefined) return structured;
  }
  for (const key of pathCandidates) {
    if (Object.hasOwn(scalars, key)) return coerceTypedValue(scalars[key], resolvedType);
  }
  return undefined;
}

function resolveMapKeyName(keyPath, cmdData, scalars) {
  if (Object.hasOwn(cmdData, keyPath)) return String(cmdData[keyPath]);
  if (Object.hasOwn(scalars, keyPath)) return String(scalars[keyPath]);
  return keyPath;
}

function hydrateMapObject(entries, valueType, cmdData, scalars) {
  const out = {};
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return out;
  for (const [keyPath, rawMapVal] of Object.entries(entries)) {
    const resolvedKey = resolveMapKeyName(keyPath, cmdData, scalars);
    if (valueType?.kind === 'map') {
      out[resolvedKey] = hydrateMapObject(rawMapVal, valueType.value, cmdData, scalars);
    } else {
      out[resolvedKey] = coerceTypedValue(rawMapVal, valueType);
    }
  }
  return out;
}

function readMaxMapTargetCount(candidates, scalars) {
  let targetCount = null;
  for (const cand of candidates) {
    for (const fn of ['len', 'count']) {
      const n = Number(scalars[`@agg(${fn}:${cand})`]);
      if (scalars[`@agg(${fn}:${cand})`] !== undefined && Number.isFinite(n)) {
        targetCount = targetCount === null ? n : Math.max(targetCount, n);
      }
    }
  }
  return targetCount;
}

function buildMaterializedMap(candidates, mapEntries, valueType, cmdData, scalars) {
  const builtMap = {};
  for (const cand of candidates) {
    const entries = mapEntries[cand];
    if (entries) Object.assign(builtMap, hydrateMapObject(entries, valueType, cmdData, scalars));
  }
  const targetCount = readMaxMapTargetCount(candidates, scalars);
  if (targetCount !== null) {
    const desired = Math.min(Math.max(0, Math.trunc(targetCount)), 8);
    let padIdx = 0;
    while (Object.keys(builtMap).length < desired) {
      const k = `k_${padIdx}`;
      padIdx += 1;
      if (!(k in builtMap)) builtMap[k] = coerceTypedValue(undefined, valueType);
    }
  }
  return builtMap;
}

export function materializeDomainWitness(agg, cmd, witness) {
  const scalars = witness?.scalars ?? {};
  const mapEntries = witness?.mapEntries ?? {};
  const aliases = [...new Set(['state', ...(agg.aliases ?? []), agg.name.toLowerCase()])];

  // Materialize scalar command parameters first so map keys referencing command params resolve cleanly
  const cmdData = { type: cmd.name };
  for (const p of cmd.parameters) {
    if (p.resolvedType?.kind === 'map') continue;
    const val = readWitnessPath(scalars, [p.name], p.resolvedType, mapEntries);
    cmdData[p.name] = val !== undefined ? val : coerceTypedValue(p.defaultValue, p.resolvedType);
  }
  for (const p of cmd.parameters) {
    if (p.resolvedType?.kind !== 'map') continue;
    cmdData[p.name] = buildMaterializedMap([p.name], mapEntries, p.resolvedType.value, cmdData, scalars);
  }

  // Materialize aggregate state fields
  const stateData = {};
  for (const sf of agg.stateFields) {
    const candidates = aliases.map(a => `${a}.${sf.name}`);
    if (sf.resolvedType?.kind === 'map') {
      stateData[sf.name] = buildMaterializedMap(candidates, mapEntries, sf.resolvedType.value, cmdData, scalars);
      continue;
    }

    const val = readWitnessPath(scalars, candidates, sf.resolvedType, mapEntries);
    stateData[sf.name] = val !== undefined ? val : coerceTypedValue(sf.defaultValue, sf.resolvedType);
  }

  return { state: stateData, command: cmdData };
}

function matchesTypeKind(val, resolvedType) {
  if (!resolvedType || typeof resolvedType !== 'object') return val !== undefined && val !== null;
  switch (resolvedType.kind) {
    case 'int':
      return typeof val === 'number' && Number.isFinite(val);
    case 'decimal':
      return (typeof val === 'string' && /^-?\d+(?:\.\d+)?$/u.test(val.trim()))
        || (typeof val === 'number' && Number.isFinite(val));
    case 'bool':
      return typeof val === 'boolean';
    case 'string':
      return typeof val === 'string';
    case 'optional':
      return val === null || val === undefined || matchesTypeKind(val, resolvedType.element);
    case 'sequence':
      return Array.isArray(val);
    case 'map':
    case 'record':
      return Boolean(val && typeof val === 'object' && !Array.isArray(val));
    default:
      return val !== undefined;
  }
}

function fillSequenceValue(existingVal, resolvedType, fieldName, scalars, allowEmptySeq) {
  if (Array.isArray(existingVal)) {
    if (existingVal.length === 0 && allowEmptySeq) return [];
    if (existingVal.length > 0) {
      return existingVal.map((el, idx) => {
        if (resolvedType.element?.kind === 'record') return fillTypedValue(el, resolvedType.element, fieldName, {});
        return matchesTypeKind(el, resolvedType.element) ? el : synthSequenceElement(resolvedType.element, idx);
      });
    }
  }
  const fromWitness = readWitnessPath(scalars, [fieldName], resolvedType);
  if (Array.isArray(fromWitness)) {
    if (fromWitness.length > 0) return fromWitness;
    if (allowEmptySeq) return [];
  }
  return [synthSequenceElement(resolvedType.element, 0)];
}

function fillRecordValue(existingVal, resolvedType, allowEmptySeq) {
  const base = existingVal && typeof existingVal === 'object' && !Array.isArray(existingVal)
    ? { ...existingVal }
    : {};
  for (const [fName, fType] of Object.entries(resolvedType.fields ?? {})) {
    if (fType?.kind === 'optional') {
      if (!Object.hasOwn(base, fName)) base[fName] = null;
      continue;
    }
    if (base[fName] === undefined || !matchesTypeKind(base[fName], fType)) {
      base[fName] = fillTypedValue(base[fName], fType, fName, {}, { allowEmptySeq });
    }
  }
  return base;
}

function fillTypedValue(existingVal, resolvedType, fieldName, scalars, { allowEmptySeq = false } = {}) {
  if (resolvedType?.kind === 'sequence') return fillSequenceValue(existingVal, resolvedType, fieldName, scalars, allowEmptySeq);
  if (resolvedType?.kind === 'record') return fillRecordValue(existingVal, resolvedType, allowEmptySeq);
  if (existingVal !== undefined && matchesTypeKind(existingVal, resolvedType)) return existingVal;
  return synthValidValue(resolvedType, fieldName);
}

function splitWitnessScalars(scalars) {
  const payload = {};
  const stateSnapshot = {};
  const nestedRoots = new Set();
  for (const rawKey of Object.keys(scalars)) {
    const dot = rawKey.indexOf('.');
    if (dot > 0) nestedRoots.add(rawKey.slice(0, dot));
  }
  for (const [rawKey, rawVal] of Object.entries(scalars)) {
    const parts = rawKey.split('.');
    if (parts.length === 1) {
      if (!nestedRoots.has(parts[0])) payload[parts[0]] = rawVal;
      continue;
    }
    const root = parts[0];
    const subKey = parts.slice(1).join('.');
    if (!stateSnapshot[root] || typeof stateSnapshot[root] !== 'object') stateSnapshot[root] = {};
    stateSnapshot[root][subKey] = rawVal;
    if (!payload[root] || typeof payload[root] !== 'object') payload[root] = {};
    payload[root][subKey] = rawVal;
  }
  return { payload, stateSnapshot };
}

function findPortOperation(canonicalV2, command) {
  if (!canonicalV2 || !command) return null;
  for (const port of canonicalV2.structures?.ports ?? []) {
    for (const op of port.operations ?? []) {
      if (`${port.name}.${op.name}` === command) return op;
    }
  }
  return null;
}

function collectForbiddenSupplyFields(behavior, storyStruct) {
  const forbiddenFields = new Set();
  for (const ax of behavior?.axioms ?? []) {
    for (const act of ax.actions ?? []) {
      if (act.kind === 'supply' && act.modality === 'SHALL_NOT') {
        for (const f of act.fields ?? []) forbiddenFields.add(f);
      }
    }
  }
  for (const f of storyStruct?.callerContract?.forbiddenUntrustedFields ?? []) forbiddenFields.add(f);
  return forbiddenFields;
}

function resolvePrincipalAttrVal(principal, from) {
  if (!principal) return 'principal-1';
  if (from === 'id' || from === 'principal.id') return principal.id;
  if (from === 'tenantId' || from === 'principal.tenantId') return principal.tenantId ?? 'tenant-1';
  if (from === 'roles' || from === 'principal.roles') return principal.roles;
  if (from.startsWith('principal.attributes.')) return principal.attributes?.[from.slice('principal.attributes.'.length)] ?? principal.id;
  if (from.startsWith('attributes.')) return principal.attributes?.[from.slice('attributes.'.length)] ?? principal.id;
  return principal.attributes?.[from] ?? principal.id;
}

function synthesizeWitnessPrincipal(authz, payload, bindPrincipal) {
  if (!authz || authz.mode === 'public') return null;
  const allowedRole = (authz.allowedRoles ?? [])[0] ?? 'member';
  const principalId = (typeof payload.principal === 'string' && payload.principal.trim()) ? payload.principal : 'principal-1';
  const attributes = {};
  const builtinKeys = new Set(['id', 'principal.id', 'tenantId', 'principal.tenantId', 'roles', 'principal.roles']);
  for (const bp of bindPrincipal) {
    if (bp.from.startsWith('principal.attributes.')) attributes[bp.from.slice('principal.attributes.'.length)] = principalId;
    else if (bp.from.startsWith('attributes.')) attributes[bp.from.slice('attributes.'.length)] = principalId;
    else if (!builtinKeys.has(bp.from)) attributes[bp.from] = principalId;
  }
  const ownerPKey = authz.resource?.ownerPrincipalKey;
  if (ownerPKey && !['id', 'tenantId'].includes(ownerPKey)) attributes[ownerPKey] = principalId;
  for (const cp of authz.contextParams ?? []) {
    if (cp.from?.startsWith('token.') && cp.from !== 'token.tenantId') attributes[cp.from.slice('token.'.length)] = 'sample-scope';
  }
  const entitlements = (authz.requiresEntitlement ?? []).map(ent => (ent.matchParam ? `${ent.code}:sample-scope` : ent.code));
  return { id: principalId, roles: [allowedRole], tenantId: 'tenant-1', attributes, entitlements };
}

function collectTypedExternWitnessOutputs(canonicalV2, behavior, witness, scalars) {
  const externOutputFieldValues = new Map();
  if (!canonicalV2) return externOutputFieldValues;
  const externByName = new Map((canonicalV2.structures?.externContracts ?? []).map(ec => [ec.name, ec]));
  for (const ext of behavior?.externs ?? []) {
    const ec = externByName.get(ext.name);
    const rt = ec?.returnsResolvedType;
    if (!rt || rt.kind !== 'record' || !rt.fields) continue;
    const witExt = witness?.externs?.[ext.name];
    const witFields = (witExt && typeof witExt === 'object' && witExt.__externOutcome) ? (witExt.fields ?? {}) : {};
    for (const [fName, fType] of Object.entries(rt.fields)) {
      if (!externOutputFieldValues.has(fName)) {
        externOutputFieldValues.set(fName, { value: fillTypedValue(witFields[fName], fType, fName, scalars), type: fType, externName: ec.name });
      }
    }
  }
  return externOutputFieldValues;
}

function materializeDispatchParam(cp, aggKey, dctx) {
  const { bindParamMap, principal, portParamMap, forbiddenFields, externOutputFieldValues, payload, clientPayload, stateSnapshot, scalars } = dctx;
  if (bindParamMap.has(cp.name)) {
    const val = resolvePrincipalAttrVal(principal, bindParamMap.get(cp.name));
    payload[cp.name] = val;
    stateSnapshot[cp.name] = val;
    return { name: cp.name, value: val, source: 'principal', type: cp.resolvedType };
  }
  if (portParamMap.has(cp.name) && !forbiddenFields.has(cp.name)) {
    const val = fillTypedValue(payload[cp.name], cp.resolvedType, cp.name, scalars);
    payload[cp.name] = val;
    clientPayload[cp.name] = val;
    return { name: cp.name, value: val, source: 'payload', type: cp.resolvedType };
  }
  if (externOutputFieldValues.has(cp.name)) {
    return { name: cp.name, value: externOutputFieldValues.get(cp.name).value, source: 'extern', type: cp.resolvedType };
  }
  const existingSnap = stateSnapshot[cp.name] ?? stateSnapshot[aggKey]?.[cp.name];
  const val = fillTypedValue(existingSnap, cp.resolvedType, cp.name, scalars);
  stateSnapshot[cp.name] = val;
  if (!stateSnapshot[aggKey] || typeof stateSnapshot[aggKey] !== 'object') stateSnapshot[aggKey] = {};
  stateSnapshot[aggKey][cp.name] = val;
  delete clientPayload[cp.name];
  return { name: cp.name, value: val, source: 'stateSnapshot', type: cp.resolvedType };
}

function materializeExpectedDispatches(isRejected, canonicalV2, example, dctx) {
  const expectedDispatches = [];
  if (isRejected || !canonicalV2) return expectedDispatches;
  const aggMap = new Map((canonicalV2.structures?.aggregates ?? []).map(a => [a.name, a]));
  const mustDispatches = (example?.actions ?? []).filter(a => a.kind === 'dispatch' && a.modality === 'SHALL');
  for (const act of mustDispatches) {
    const target = String(act.target ?? '');
    const dot = target.indexOf('.');
    const aggName = dot >= 0 ? target.slice(0, dot) : '';
    const cmdName = dot >= 0 ? target.slice(dot + 1) : target;
    const cmdDef = aggMap.get(aggName)?.commands?.find(c => c.name === cmdName) ?? null;
    const requiredFields = [];
    if (cmdDef) {
      const aggKey = aggName ? `${aggName[0].toLowerCase()}${aggName.slice(1)}` : 'aggregate';
      for (const cp of cmdDef.parameters ?? []) {
        if (cp.resolvedType?.kind === 'optional') continue;
        requiredFields.push(materializeDispatchParam(cp, aggKey, dctx));
      }
    }
    expectedDispatches.push({ target, requiredFields });
  }
  return expectedDispatches;
}

function populateClientPortParams(portOp, payload, scalars, isRejected) {
  const portParamMap = new Map();
  for (const p of portOp?.parameters ?? []) {
    portParamMap.set(p.name, p);
    const kind = p.resolvedType?.kind;
    if (kind === 'optional') continue;
    const needsFill = payload[p.name] === undefined || !matchesTypeKind(payload[p.name], p.resolvedType)
      || kind === 'record' || kind === 'sequence';
    if (needsFill) payload[p.name] = fillTypedValue(payload[p.name], p.resolvedType, p.name, scalars, { allowEmptySeq: isRejected });
  }
  return portParamMap;
}

function buildBoundClientPayload(payload, principal, bindParamMap, forbiddenFields) {
  for (const [param, from] of bindParamMap) payload[param] = resolvePrincipalAttrVal(principal, from);
  const clientPayload = { ...payload };
  delete clientPayload.stateSnapshot;
  for (const f of forbiddenFields) { delete clientPayload[f]; delete payload[f]; }
  for (const param of bindParamMap.keys()) delete clientPayload[param];
  return clientPayload;
}

function resolveWitnessAuthzContext(ctx) {
  const canonicalV2 = ctx.canonicalV2 ?? null;
  const behavior = ctx.behavior ?? null;
  const command = ctx.command ?? null;
  const example = ctx.example ?? null;
  const route = ctx.route ?? null;
  const portOp = findPortOperation(canonicalV2, command);
  const stories = canonicalV2?.structures?.stories ?? [];
  const storyStruct = behavior ? (stories.find(s => s.name === behavior.target) ?? null) : null;
  const authz = route?.authz ?? portOp?.authz ?? null;
  const isRejected = Boolean((example?.actions ?? []).some(a => a.kind === 'reject' && a.modality === 'SHALL'));
  const bindPrincipal = authz?.bindPrincipal ?? [];
  return { canonicalV2, behavior, example, portOp, storyStruct, authz, isRejected, bindPrincipal };
}

export function materializeApplicationWitness(witness, ctx = {}) {
  const scalars = normalizeWitnessScalars(witness?.scalars ?? {});
  const { payload, stateSnapshot } = splitWitnessScalars(scalars);
  const { canonicalV2, behavior, example, portOp, storyStruct, authz, isRejected, bindPrincipal } = resolveWitnessAuthzContext(ctx);

  const forbiddenFields = collectForbiddenSupplyFields(behavior, storyStruct);
  const bindParamMap = new Map(bindPrincipal.map(b => [b.param, b.from]));
  const principal = synthesizeWitnessPrincipal(authz, payload, bindPrincipal);
  const portParamMap = populateClientPortParams(portOp, payload, scalars, isRejected);
  const clientPayload = buildBoundClientPayload(payload, principal, bindParamMap, forbiddenFields);

  const externOutputFieldValues = collectTypedExternWitnessOutputs(canonicalV2, behavior, witness, scalars);
  const expectedDispatches = materializeExpectedDispatches(isRejected, canonicalV2, example, {
    bindParamMap, principal, portParamMap, forbiddenFields, externOutputFieldValues,
    payload, clientPayload, stateSnapshot, scalars,
  });

  const ownerField = authz?.resource?.ownerField;
  if (ownerField && stateSnapshot[ownerField] === undefined) {
    stateSnapshot[ownerField] = principal?.id ?? 'principal-1';
  }
  return { payload, clientPayload, stateSnapshot, principal, externs: { ...(witness?.externs ?? {}) }, expectedDispatches };
}

function pow10BigInt(n) {
  return 10n ** BigInt(Math.max(0, n));
}

function parseExactDec(val, defaultScale = 0) {
  if (typeof val === 'bigint') return { raw: val * pow10BigInt(defaultScale), scale: defaultScale };
  const rawText = String(val ?? '0').trim();
  const neg = rawText.startsWith('-');
  const unsigned = neg ? rawText.slice(1) : rawText;
  const parts = unsigned.split('.');
  const intPart = parts[0] || '0';
  const fracPart = parts[1] ?? '';
  if (!/^\d+$/u.test(intPart) || (fracPart && !/^\d+$/u.test(fracPart))) return null;
  const scale = Math.max(defaultScale, fracPart.length);
  const padded = fracPart.padEnd(scale, '0');
  const combined = BigInt(intPart + padded);
  return { raw: neg ? -combined : combined, scale };
}

function formatExactDec(d, targetScale) {
  const diff = targetScale - d.scale;
  let scaledRaw = d.raw;
  if (diff > 0) scaledRaw = d.raw * pow10BigInt(diff);
  else if (diff < 0) scaledRaw = d.raw / pow10BigInt(-diff);
  if (targetScale <= 0) return scaledRaw.toString();
  const neg = scaledRaw < 0n;
  const abs = neg ? -scaledRaw : scaledRaw;
  const digits = abs.toString().padStart(targetScale + 1, '0');
  const whole = digits.slice(0, digits.length - targetScale);
  const frac = digits.slice(digits.length - targetScale);
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

function evalDecArith(expr, ctx) {
  if (!expr || typeof expr !== 'object') return null;
  if (expr.kind === 'number') return parseExactDec(expr.value, expr.scale ?? 0);
  if (expr.kind === 'neg') {
    const inner = evalDecArith(expr.argument, ctx);
    return inner ? { raw: -inner.raw, scale: inner.scale } : null;
  }
  if (expr.kind === 'arith') {
    const l = evalDecArith(expr.left, ctx);
    const r = evalDecArith(expr.right, ctx);
    if (!l || !r) return null;
    if (expr.op === '*') return { raw: l.raw * r.raw, scale: l.scale + r.scale };
    const scale = Math.max(l.scale, r.scale);
    const ar = l.raw * pow10BigInt(scale - l.scale);
    const br = r.raw * pow10BigInt(scale - r.scale);
    if (expr.op === '+') return { raw: ar + br, scale };
    if (expr.op === '-') return { raw: ar - br, scale };
    return null;
  }
  const ev = evalPostVal(expr, ctx);
  if (!ev.ok) return null;
  const scale = ev.type?.kind === 'decimal' ? (ev.type.scale ?? 2) : 0;
  return parseExactDec(ev.value, scale);
}

function traversePostMemberFields(val, type, fields) {
  let curVal = val;
  let curType = type;
  for (const f of fields) {
    if (curVal === null || curVal === undefined || typeof curVal !== 'object') return { ok: false };
    curVal = curVal[f];
    curType = curType?.fields?.[f] ?? null;
  }
  return { ok: true, value: curVal, type: curType };
}

function evalPostMember(expr, ctx) {
  const { stateData, cmdData, aliases, stateTypes, cmdTypes } = ctx;
  const segs = [];
  let cur = expr;
  while (cur.kind === 'member') { segs.unshift(cur.field); cur = cur.object; }
  if (cur.kind === 'index') {
    const base = evalPostVal(cur, ctx);
    return base.ok ? traversePostMemberFields(base.value, base.type, segs) : { ok: false };
  }
  if (cur.kind !== 'var') return { ok: false };
  segs.unshift(cur.name);
  if (aliases.has(segs[0]) && segs.length > 1) {
    return traversePostMemberFields(stateData[segs[1]], stateTypes.get(segs[1]) ?? null, segs.slice(2));
  }
  if (Object.hasOwn(cmdData, segs[0])) {
    return traversePostMemberFields(cmdData[segs[0]], cmdTypes.get(segs[0]) ?? null, segs.slice(1));
  }
  return { ok: false };
}

function evalPostIndex(expr, ctx) {
  const col = evalPostVal(expr.collection, ctx);
  const key = evalPostVal(expr.index, ctx);
  if (!col.ok || !key.ok || !col.value || typeof col.value !== 'object') return { ok: false };
  const kStr = String(key.value);
  const valType = col.type?.kind === 'map' ? col.type.value : null;
  const value = Object.hasOwn(col.value, kStr) ? col.value[kStr] : coerceTypedValue(undefined, valType);
  return { ok: true, value, type: valType };
}

function evalPostVal(expr, ctx) {
  if (!expr || typeof expr !== 'object') return { ok: false };
  switch (expr.kind) {
    case 'none': return { ok: true, value: null, type: { kind: 'none' } };
    case 'boolean': return { ok: true, value: Boolean(expr.value), type: { kind: 'bool' } };
    case 'string': return { ok: true, value: String(expr.value), type: { kind: 'string' } };
    case 'number':
      return expr.scale > 0
        ? { ok: true, value: String(expr.value), type: { kind: 'decimal', scale: expr.scale } }
        : { ok: true, value: Number(expr.value), type: { kind: 'int' } };
    case 'var':
      return Object.hasOwn(ctx.cmdData, expr.name)
        ? { ok: true, value: ctx.cmdData[expr.name], type: ctx.cmdTypes.get(expr.name) ?? null }
        : { ok: false };
    case 'member': return evalPostMember(expr, ctx);
    case 'index': return evalPostIndex(expr, ctx);
    case 'arith':
    case 'neg': {
      const decRes = evalDecArith(expr, ctx);
      return decRes ? { ok: true, value: decRes, type: { kind: 'exact-dec' } } : { ok: false };
    }
    default: return { ok: false };
  }
}

function finalizeExactDecPostValue(decVal, baseType) {
  if (baseType?.kind === 'int') {
    const num = Number(formatExactDec(decVal, 0));
    return Number.isSafeInteger(num) ? { ok: true, value: num } : { ok: false };
  }
  if (baseType?.kind === 'decimal') {
    return { ok: true, value: formatExactDec(decVal, baseType.scale ?? 2) };
  }
  return { ok: false };
}

function finalizeEvaluatedPostValue(ev, targetType) {
  if (!ev.ok) return { ok: false };
  if (ev.value === null) {
    return targetType?.kind === 'optional' ? { ok: true, value: null } : { ok: false };
  }
  const baseType = targetType?.kind === 'optional' ? targetType.element : targetType;
  if (ev.type?.kind === 'exact-dec') return finalizeExactDecPostValue(ev.value, baseType);
  if (baseType?.kind === 'decimal') {
    const parsed = parseExactDec(ev.value, baseType.scale ?? 2);
    return parsed ? { ok: true, value: formatExactDec(parsed, baseType.scale ?? 2) } : { ok: false };
  }
  if (baseType?.kind === 'int') {
    const num = Math.trunc(Number(ev.value));
    return Number.isSafeInteger(num) ? { ok: true, value: num } : { ok: false };
  }
  return { ok: true, value: coerceTypedValue(ev.value, targetType) };
}

function resolvePostTargetType(pathSegs, stateTypes) {
  let targetType = stateTypes.get(pathSegs[0]) ?? null;
  for (const f of pathSegs.slice(1)) {
    targetType = targetType?.kind === 'record' ? targetType.fields?.[f] ?? null : null;
  }
  return targetType;
}

function evaluateSinglePostAssignment(assign, postCtx) {
  const segs = assign.target?.segments ?? [];
  const pathSegs = segs.length > 1 && postCtx.aliases.has(segs[0]) ? segs.slice(1) : segs;
  if (pathSegs.length === 0) return null;
  const targetType = resolvePostTargetType(pathSegs, postCtx.stateTypes);
  if (!targetType) return null;

  if (assign.target.index) {
    if (targetType.kind !== 'map') return null;
    const keyEv = evalPostVal(assign.target.index, postCtx);
    if (!keyEv.ok) return null;
    const fin = finalizeEvaluatedPostValue(evalPostVal(assign.value, postCtx), targetType.value);
    if (!fin.ok) return null;
    return { fieldPath: pathSegs.join('.'), indexKey: String(keyEv.value), targetType: targetType.value, expectedValue: fin.value };
  }
  const fin = finalizeEvaluatedPostValue(evalPostVal(assign.value, postCtx), targetType);
  if (!fin.ok) return null;
  return { fieldPath: pathSegs.join('.'), indexKey: null, targetType, expectedValue: fin.value };
}

/**
 * Evaluate deterministic `post:` / `transition` assignments against a materialized domain witness
 * so locked ScalaTest & TS node:test oracles assert exact post-replay state fields.
 */
export function evaluateDomainPostAssertions(agg, cmd, postAssignments, mat) {
  if (!Array.isArray(postAssignments) || postAssignments.length === 0) return [];
  const aliases = new Set(['state', ...(agg.aliases ?? []), agg.name.toLowerCase()]);
  const stateTypes = new Map(agg.stateFields.map(sf => [sf.name, sf.resolvedType]));
  const cmdTypes = new Map(cmd.parameters.map(p => [p.name, p.resolvedType]));
  const postCtx = { stateData: mat.state, cmdData: mat.command, aliases, stateTypes, cmdTypes };
  const assertions = [];
  for (const assign of postAssignments) {
    const evaluated = evaluateSinglePostAssignment(assign, postCtx);
    if (evaluated) assertions.push(evaluated);
  }
  return assertions;
}
