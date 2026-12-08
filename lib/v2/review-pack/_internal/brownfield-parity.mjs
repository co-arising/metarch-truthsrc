// U03 Brownfield Distill Closure Parity Engine (endpoint, table, table.column,
// endpoint.param, endpoint.responseField, verified fieldAliases, and retiredFields).
import { buildNestedStateLeafIndex } from '../../lineage.mjs';

function normalizeToken(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/gu, '');
}

function collectTruthEndpointIndex(ports) {
  const endpointTokens = new Set();
  const opByToken = new Map();
  for (const p of ports) {
    if (!p.operations) continue;
    for (const op of p.operations) {
      const tokens = [
        ...(op.http?.path ? [normalizeToken(op.http.path)] : []),
        normalizeToken(`${p.name}.${op.name}`),
        normalizeToken(op.name),
      ];
      for (const tok of tokens) {
        endpointTokens.add(tok);
        if (!opByToken.has(tok)) opByToken.set(tok, { port: p, op });
      }
    }
  }
  return { endpointTokens, opByToken };
}

function collectAggregateDataFields(agg, nestedIdx, addField, qualifiedTokens) {
  if (agg.stateFields) {
    for (const sf of agg.stateFields) addField(agg.name, sf.name);
  }
  for (const leaf of nestedIdx.leavesByAgg.get(agg.name)) {
    const leafName = leaf.segments[leaf.segments.length - 1];
    addField(agg.name, leafName);
    qualifiedTokens.add(normalizeToken(leaf.key));
  }
  if (!agg.events) return;
  for (const ev of agg.events) {
    if (!ev.fields) continue;
    for (const ef of ev.fields) addField(`${agg.name}.${ev.name}`, ef.name);
  }
}

function collectTruthDataFieldPools(structs) {
  const bareTokens = new Set();
  const qualifiedTokens = new Set();
  const addField = (owner, name) => {
    bareTokens.add(normalizeToken(name));
    qualifiedTokens.add(normalizeToken(`${owner}.${name}`));
  };
  const aggregates = structs.aggregates || [];
  const nestedIdx = buildNestedStateLeafIndex(aggregates, structs.valueObjects || []);
  for (const agg of aggregates) collectAggregateDataFields(agg, nestedIdx, addField, qualifiedTokens);
  for (const rm of structs.readModels || []) {
    if (!rm.fields) continue;
    for (const f of rm.fields) addField(rm.name, f.name);
  }
  for (const mv of structs.materializedViews || []) {
    if (!mv.columns) continue;
    for (const col of mv.columns) addField(mv.name, typeof col === 'string' ? col : col.name);
  }
  return { bareTokens, qualifiedTokens };
}

function resolveOpReturnFieldNames(op, rmByName, voByName) {
  const rt = op.returnsResolvedType;
  if (rt?.kind === 'record' && rt.fields) return Object.keys(rt.fields);
  const target = rmByName.get(op.returns) || voByName.get(op.returns);
  return target?.fields ? target.fields.map(f => f.name) : [];
}

function collectTruthPortFieldPools(ports, readModels, valueObjects) {
  const rmByName = new Map(readModels.map(r => [r.name, r]));
  const voByName = new Map(valueObjects.map(v => [v.name, v]));
  const allParamsBare = new Set();
  const allParamsQual = new Set();
  const allRespBare = new Set();
  const allRespQual = new Set();
  const paramsByOp = new Map();
  const respByOp = new Map();

  for (const p of ports) {
    if (!p.operations) continue;
    for (const op of p.operations) {
      const opKey = `${p.name}.${op.name}`;
      const pSet = new Set();
      for (const pr of op.parameters || []) {
        const tok = normalizeToken(pr.name);
        pSet.add(tok);
        allParamsBare.add(tok);
        allParamsQual.add(normalizeToken(`${opKey}.${pr.name}`));
      }
      paramsByOp.set(opKey, pSet);

      const rSet = new Set();
      for (const fName of resolveOpReturnFieldNames(op, rmByName, voByName)) {
        const tok = normalizeToken(fName);
        rSet.add(tok);
        allRespBare.add(tok);
        allRespQual.add(normalizeToken(`${opKey}.${fName}`));
      }
      respByOp.set(opKey, rSet);
    }
  }
  return { allParamsBare, allParamsQual, allRespBare, allRespQual, paramsByOp, respByOp };
}

function extractLegacyEndpoints(legacyManifest) {
  const names = [];
  const paramsMap = { ...(legacyManifest.endpointParams || {}) };
  const respMap = { ...(legacyManifest.endpointResponseFields || {}) };
  for (const entry of legacyManifest.endpoints || []) {
    if (typeof entry === 'string') {
      names.push(entry);
      continue;
    }
    const label = String(entry.path || entry.name);
    names.push(label);
    if (Array.isArray(entry.params)) paramsMap[label] = entry.params;
    if (Array.isArray(entry.responseFields)) respMap[label] = entry.responseFields;
  }
  return { names, paramsMap, respMap };
}

function extractLegacyTables(legacyManifest) {
  const names = [];
  const columnsMap = { ...(legacyManifest.tableColumns || {}) };
  for (const entry of legacyManifest.tables || []) {
    if (typeof entry === 'string') {
      names.push(entry);
      continue;
    }
    const label = String(entry.name);
    names.push(label);
    if (Array.isArray(entry.columns)) columnsMap[label] = entry.columns;
  }
  return { names, columnsMap };
}

function auditSingleFieldItem(owner, rawField, scopedPool, kind, ctx) {
  const fName = String(rawField);
  const itemKey = `${owner}.${fName}`;
  const retiredReason = ctx.retiredFields[itemKey];
  if (typeof retiredReason === 'string' && retiredReason.trim().length > 0) {
    ctx.retiredEntries.push({ target: itemKey, kind, reason: retiredReason.trim() });
    return 'retired';
  }
  const aliasTarget = ctx.fieldAliases[itemKey];
  if (aliasTarget) {
    const tok = normalizeToken(aliasTarget);
    if (ctx.pools.qualifiedTokens.has(tok) || ctx.pools.bareTokens.has(tok)) return 'mapped';
    ctx.invalidAliases.push({ legacy: itemKey, target: aliasTarget });
    return 'unmapped';
  }
  const tok = normalizeToken(fName);
  const matched = scopedPool
    ? scopedPool.has(tok)
    : (ctx.pools.qualifiedTokens.has(normalizeToken(itemKey)) || ctx.pools.bareTokens.has(tok));
  return matched ? 'mapped' : 'unmapped';
}

function auditFieldItems(ownerMap, kind, ctx) {
  let total = 0;
  let mapped = 0;
  let retired = 0;
  const unmapped = [];
  for (const [owner, fields] of Object.entries(ownerMap)) {
    const scopedPool = ctx.resolveScopedPool ? ctx.resolveScopedPool(owner) : null;
    for (const rawField of fields) {
      total += 1;
      const verdict = auditSingleFieldItem(owner, rawField, scopedPool, kind, ctx);
      if (verdict === 'mapped') mapped += 1;
      else if (verdict === 'retired') retired += 1;
      else unmapped.push(`${owner}.${String(rawField)}`);
    }
  }
  return { total, mapped, retired, unmapped };
}

export function computeBrownfieldParity(canonical, legacyManifest) {
  if (!legacyManifest || typeof legacyManifest !== 'object') return null;
  const structs = canonical?.structures || {};
  const ports = structs.ports || [];
  const { endpointTokens, opByToken } = collectTruthEndpointIndex(ports);
  const truthModels = new Set([
    ...(structs.aggregates || []).map(a => normalizeToken(a.name)),
    ...(structs.readModels || []).map(rm => normalizeToken(rm.name)),
    ...(structs.materializedViews || []).map(mv => normalizeToken(mv.name)),
  ]);

  const { names: legacyEndpoints, paramsMap, respMap } = extractLegacyEndpoints(legacyManifest);
  const { names: legacyTables, columnsMap } = extractLegacyTables(legacyManifest);
  const mappedEndpoints = legacyEndpoints.filter(ep => endpointTokens.has(normalizeToken(ep)));
  const unmappedEndpoints = legacyEndpoints.filter(ep => !endpointTokens.has(normalizeToken(ep)));
  const mappedTables = legacyTables.filter(tb => truthModels.has(normalizeToken(tb)));
  const unmappedTables = legacyTables.filter(tb => !truthModels.has(normalizeToken(tb)));

  const fieldAliases = legacyManifest.fieldAliases || {};
  const retiredFields = legacyManifest.retiredFields || {};
  const retiredEntries = [];
  const invalidAliases = [];

  const dataPools = collectTruthDataFieldPools(structs);
  const portPools = collectTruthPortFieldPools(ports, structs.readModels || [], structs.valueObjects || []);
  const resolveOpKey = owner => {
    const hit = opByToken.get(normalizeToken(owner));
    return hit ? `${hit.port.name}.${hit.op.name}` : null;
  };

  const colRes = auditFieldItems(columnsMap, 'table-column', {
    fieldAliases, retiredFields, retiredEntries, invalidAliases, pools: dataPools,
  });
  const paramRes = auditFieldItems(paramsMap, 'endpoint-param', {
    fieldAliases, retiredFields, retiredEntries, invalidAliases,
    pools: { bareTokens: portPools.allParamsBare, qualifiedTokens: portPools.allParamsQual },
    resolveScopedPool: owner => {
      const k = resolveOpKey(owner);
      return k ? portPools.paramsByOp.get(k) : null;
    },
  });
  const respRes = auditFieldItems(respMap, 'endpoint-response-field', {
    fieldAliases, retiredFields, retiredEntries, invalidAliases,
    pools: { bareTokens: portPools.allRespBare, qualifiedTokens: portPools.allRespQual },
    resolveScopedPool: owner => {
      const k = resolveOpKey(owner);
      return k ? portPools.respByOp.get(k) : null;
    },
  });

  const totalItems = legacyEndpoints.length + legacyTables.length + colRes.total + paramRes.total + respRes.total;
  const closedItems = mappedEndpoints.length + mappedTables.length
    + colRes.mapped + colRes.retired
    + paramRes.mapped + paramRes.retired
    + respRes.mapped + respRes.retired;
  const parityPct = totalItems === 0 ? 100 : Math.round((closedItems / totalItems) * 10000) / 100;
  const fieldGapCount = colRes.unmapped.length + paramRes.unmapped.length + respRes.unmapped.length + invalidAliases.length;
  const closureReady = unmappedEndpoints.length === 0 && unmappedTables.length === 0 && fieldGapCount === 0;

  return {
    legacyEndpointCount: legacyEndpoints.length,
    mappedEndpointCount: mappedEndpoints.length,
    unmappedEndpoints,
    legacyTableCount: legacyTables.length,
    mappedTableCount: mappedTables.length,
    unmappedTables,
    legacyColumnCount: colRes.total,
    mappedColumnCount: colRes.mapped,
    retiredColumnCount: colRes.retired,
    unmappedColumns: colRes.unmapped,
    legacyEndpointParamCount: paramRes.total,
    mappedEndpointParamCount: paramRes.mapped,
    retiredEndpointParamCount: paramRes.retired,
    unmappedEndpointParams: paramRes.unmapped,
    legacyResponseFieldCount: respRes.total,
    mappedResponseFieldCount: respRes.mapped,
    retiredResponseFieldCount: respRes.retired,
    unmappedResponseFields: respRes.unmapped,
    retiredEntries,
    invalidAliases,
    parityPct,
    closureReady,
  };
}

export function collectBrownfieldFieldGapCard(brownfieldClosure, rawCards) {
  if (!brownfieldClosure) return;
  const parts = [];
  if (brownfieldClosure.unmappedColumns.length > 0) parts.push(`${brownfieldClosure.unmappedColumns.length} unmapped legacy table column(s)`);
  if (brownfieldClosure.unmappedEndpointParams.length > 0) parts.push(`${brownfieldClosure.unmappedEndpointParams.length} unmapped legacy endpoint param(s)`);
  if (brownfieldClosure.unmappedResponseFields.length > 0) parts.push(`${brownfieldClosure.unmappedResponseFields.length} unmapped legacy response field(s)`);
  if (brownfieldClosure.invalidAliases.length > 0) parts.push(`${brownfieldClosure.invalidAliases.length} invalid fieldAlias target(s)`);
  if (parts.length === 0) return;

  const sampleTargets = [
    ...brownfieldClosure.unmappedColumns,
    ...brownfieldClosure.unmappedEndpointParams,
    ...brownfieldClosure.unmappedResponseFields,
  ].slice(0, 6);
  rawCards.push({
    category: 'brownfield-field-distill-gap',
    severity: 'high',
    target: sampleTargets.join(', '),
    strictDddCritique: `U03 brownfield field-level closure detected ${parts.join(', ')}, risking silent data loss or API regression during legacy migration.`,
    pragmaticCqrsRebuttal: 'Some legacy columns/fields are obsolete framework bookkeeping (row_version, soft flags) or intentionally renamed/tokenized in truth/; record them via fieldAliases or retiredFields with explicit rationale.',
    options: [
      { key: 'A', label: 'ACCEPT_REFACTOR', consequence: 'Add missing domain/readModel/port fields into truth/ and re-compile with --strict-lineage.' },
      { key: 'B', label: 'WAIVE_WITH_RATIONALE', consequence: 'Declare verified fieldAliases or explicit retiredFields reasons in legacy-manifest.json.' },
      { key: 'C', label: 'DEFER_TO_BACKLOG', consequence: 'Track unmapped legacy fields in gap-ledger until the target migration slice.' },
    ],
  });
}
