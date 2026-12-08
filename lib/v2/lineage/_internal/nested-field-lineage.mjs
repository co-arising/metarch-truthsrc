// Nested Record / ValueObject field-level lineage engine (Ring 0 truth-source completeness).
// Expands nested record/optional/list/set/map fields into dot-path leaves, tracks exact vs
// whole-object reads & writes (including quantifier bindings and map indices), and audits
// dead / write-only / unwritten nested state leaves & unconsumed nested event record leaves.
import { formatType } from '../../../ears/type-compat.mjs';
import { resolveCanonicalEventFields } from '../../structure-loader.mjs';

const MAX_NESTED_DEPTH = 6;
const COLLECTION_META_FUNCS = new Set(['len', 'size', 'count', 'isEmpty', 'nonEmpty', 'containsKey', 'keys', 'values']);

function isAtomicRecordType(rt) {
  return Boolean(rt && rt.kind === 'record' && rt.exactForm === 'unit-decimal');
}

function isExpandableRecord(rt) {
  return Boolean(rt && rt.kind === 'record' && !isAtomicRecordType(rt) && rt.fields && Object.keys(rt.fields).length > 0);
}

function unwrapOptional(rt) {
  let cur = rt;
  while (cur?.kind === 'optional' && cur.element) cur = cur.element;
  return cur;
}

function buildVoFieldWaiverIndex(valueObjects) {
  const index = new Map();
  for (const vo of valueObjects ?? []) {
    const fMap = new Map();
    for (const f of vo.fields ?? []) {
      if (f.waiveLineage) fMap.set(f.name, f.waiveLineage);
    }
    if (fMap.size > 0) index.set(vo.name, fMap);
  }
  return index;
}

function formatNestedSegments(ownerPrefix, relSegs) {
  let out = ownerPrefix;
  for (const seg of relSegs) {
    if (seg === '[]' || seg === '{}') out += seg;
    else out += `.${seg}`;
  }
  return out;
}

function makeLeafEntry(fType, nextSegs, fieldWaiver, ctx) {
  const { ownerPrefix, rootField, depth, rootWaiver, viaCollection } = ctx;
  return {
    key: formatNestedSegments(ownerPrefix, nextSegs),
    ownerPrefix,
    rootField,
    segments: nextSegs,
    relativePath: formatNestedSegments(rootField, nextSegs.slice(1)),
    depth: depth + 1,
    type: formatType(fType),
    resolvedType: fType,
    viaCollection,
    fieldWaiver,
    rootWaiver,
    waiver: fieldWaiver ?? rootWaiver ?? null,
    inheritedFromRoot: !fieldWaiver && Boolean(rootWaiver),
  };
}

function expandRecordFields(unwrapped, ctx) {
  const typeName = unwrapped.typeName || null;
  if (typeName && ctx.visited.has(typeName)) return false;
  const nextVisited = new Set(ctx.visited);
  if (typeName) nextVisited.add(typeName);
  const voMap = typeName ? ctx.voWaivers.get(typeName) : null;
  let added = false;

  for (const [fName, fType] of Object.entries(unwrapped.fields)) {
    const nextSegs = [...ctx.relSegs, fName];
    const fieldWaiver = voMap?.get(fName) ?? ctx.inheritedFieldWaiver ?? null;
    const expandedChild = expandTypeLeaves(fType, {
      ...ctx,
      relSegs: nextSegs,
      depth: ctx.depth + 1,
      visited: nextVisited,
      inheritedFieldWaiver: fieldWaiver,
    });
    if (!expandedChild) ctx.out.push(makeLeafEntry(fType, nextSegs, fieldWaiver, ctx));
    added = true;
  }
  return added;
}

function expandTypeLeaves(rt, ctx) {
  const unwrapped = unwrapOptional(rt);
  if (!unwrapped || ctx.depth >= MAX_NESTED_DEPTH) return false;
  if (isExpandableRecord(unwrapped)) return expandRecordFields(unwrapped, ctx);
  if (!ctx.includeCollections) return false;
  if (unwrapped.kind === 'sequence' || unwrapped.kind === 'list' || unwrapped.kind === 'set') {
    return expandTypeLeaves(unwrapped.element, { ...ctx, relSegs: [...ctx.relSegs, '[]'], viaCollection: true });
  }
  if (unwrapped.kind === 'map') {
    return expandTypeLeaves(unwrapped.value, { ...ctx, relSegs: [...ctx.relSegs, '{}'], viaCollection: true });
  }
  return false;
}

function registerLeafPrefixes(leaf, leavesByPrefix) {
  for (let i = 1; i < leaf.segments.length; i += 1) {
    const prefixKey = formatNestedSegments(leaf.ownerPrefix, leaf.segments.slice(0, i));
    if (!leavesByPrefix.has(prefixKey)) leavesByPrefix.set(prefixKey, []);
    leavesByPrefix.get(prefixKey).push(leaf);
  }
}

export function buildNestedStateLeafIndex(aggregates, valueObjects) {
  const voWaivers = buildVoFieldWaiverIndex(valueObjects);
  const leavesByAgg = new Map();
  const leafByKey = new Map();
  const leavesByPrefix = new Map();

  for (const agg of aggregates ?? []) {
    const aggLeaves = [];
    for (const sf of agg.stateFields ?? []) {
      const sfLeaves = [];
      expandTypeLeaves(sf.resolvedType, {
        ownerPrefix: agg.name,
        rootField: sf.name,
        relSegs: [sf.name],
        depth: 1,
        visited: new Set(),
        voWaivers,
        rootWaiver: sf.waiveLineage ?? null,
        inheritedFieldWaiver: null,
        viaCollection: false,
        includeCollections: true,
        out: sfLeaves,
      });
      for (const leaf of sfLeaves) {
        leaf.aggregate = agg.name;
        aggLeaves.push(leaf);
        leafByKey.set(leaf.key, leaf);
        registerLeafPrefixes(leaf, leavesByPrefix);
      }
    }
    leavesByAgg.set(agg.name, aggLeaves);
  }
  return { leavesByAgg, leafByKey, leavesByPrefix };
}

function buildNestedEventLeafIndex(aggregates, valueObjects) {
  const voWaivers = buildVoFieldWaiverIndex(valueObjects);
  const leavesByEvent = new Map();
  const leafByKey = new Map();
  const leavesByPrefix = new Map();

  for (const agg of aggregates ?? []) {
    for (const ev of agg.events ?? []) {
      const evKey = `${agg.name}.${ev.name}`;
      const evFields = (ev.fields ?? []).length > 0 ? ev.fields : resolveCanonicalEventFields(agg, ev);
      const evLeaves = [];
      for (const f of evFields) {
        const fLeaves = [];
        expandTypeLeaves(f.resolvedType, {
          ownerPrefix: evKey,
          rootField: f.name,
          relSegs: [f.name],
          depth: 1,
          visited: new Set(),
          voWaivers,
          rootWaiver: f.waiveLineage ?? ev.waiveLineage ?? null,
          inheritedFieldWaiver: null,
          viaCollection: false,
          includeCollections: false,
          out: fLeaves,
        });
        for (const leaf of fLeaves) {
          leaf.aggregate = agg.name;
          leaf.event = ev.name;
          leaf.eventKey = evKey;
          evLeaves.push(leaf);
          leafByKey.set(leaf.key, leaf);
          registerLeafPrefixes(leaf, leavesByPrefix);
        }
      }
      if (evLeaves.length > 0) leavesByEvent.set(evKey, evLeaves);
    }
  }
  return { leavesByEvent, leafByKey, leavesByPrefix };
}

function extractExprPathChain(expr, boundVarPaths) {
  const suffix = [];
  let cur = expr;
  while (cur) {
    if (cur.kind === 'member') {
      suffix.unshift(cur.field);
      cur = cur.object;
    } else if (cur.kind === 'index') {
      suffix.unshift('{}');
      cur = cur.collection;
    } else {
      break;
    }
  }
  if (!cur || cur.kind !== 'var') return null;
  if (boundVarPaths.has(cur.name)) {
    const base = boundVarPaths.get(cur.name);
    return base ? [...base, ...suffix] : null;
  }
  return [cur.name, ...suffix];
}

function collectIndexKeyPaths(expr, out, boundVarPaths) {
  let cur = expr;
  while (cur) {
    if (cur.kind === 'member') {
      cur = cur.object;
    } else if (cur.kind === 'index') {
      collectDeepExprPaths(cur.index, out, boundVarPaths, false);
      cur = cur.collection;
    } else {
      break;
    }
  }
}

function collectQuantifierPaths(expr, out, boundVarPaths) {
  const colChain = extractExprPathChain(expr.collection, boundVarPaths);
  if (colChain) {
    out.push({ chain: colChain, metaOnly: true });
    collectIndexKeyPaths(expr.collection, out, boundVarPaths);
  } else {
    collectDeepExprPaths(expr.collection, out, boundVarPaths, true);
  }
  const innerBound = new Map(boundVarPaths);
  innerBound.set(expr.variable, colChain ? [...colChain, '[]'] : null);
  collectDeepExprPaths(expr.body, out, innerBound, false);
}

function collectCallPaths(expr, out, boundVarPaths, metaOnly) {
  const fnName = expr.callee ?? expr.name ?? '';
  const argMeta = metaOnly || COLLECTION_META_FUNCS.has(fnName);
  for (const arg of expr.args ?? []) {
    collectDeepExprPaths(arg, out, boundVarPaths, argMeta);
  }
}

export function collectDeepExprPaths(expr, out = [], boundVarPaths = new Map(), metaOnly = false) {
  if (!expr || typeof expr !== 'object') return out;
  if (expr.kind === 'var') {
    const chain = extractExprPathChain(expr, boundVarPaths);
    if (chain) out.push({ chain, metaOnly });
    return out;
  }
  if (expr.kind === 'member' || expr.kind === 'index') {
    const chain = extractExprPathChain(expr, boundVarPaths);
    collectIndexKeyPaths(expr, out, boundVarPaths);
    if (chain) out.push({ chain, metaOnly });
    else if (expr.kind === 'member') collectDeepExprPaths(expr.object, out, boundVarPaths, metaOnly);
    else collectDeepExprPaths(expr.collection, out, boundVarPaths, metaOnly);
    return out;
  }
  if (expr.kind === 'quantifier') {
    collectQuantifierPaths(expr, out, boundVarPaths);
    return out;
  }
  if (expr.kind === 'call') {
    collectCallPaths(expr, out, boundVarPaths, metaOnly);
    return out;
  }
  for (const key of ['left', 'right', 'argument', 'element', 'target', 'min', 'max']) {
    if (expr[key]) collectDeepExprPaths(expr[key], out, boundVarPaths, metaOnly);
  }
  for (const key of ['elements', 'args']) {
    if (Array.isArray(expr[key])) {
      for (const item of expr[key]) collectDeepExprPaths(item, out, boundVarPaths, metaOnly);
    }
  }
  return out;
}

function resolveMatchingLeafOrPrefix(ownerPrefix, relSegs, index) {
  const exactKey = formatNestedSegments(ownerPrefix, relSegs);
  if (index.leafByKey.has(exactKey)) return { leaf: index.leafByKey.get(exactKey), prefixLeaves: null };
  if (index.leavesByPrefix.has(exactKey)) return { leaf: null, prefixLeaves: index.leavesByPrefix.get(exactKey) };
  // Map vs List index ambiguity: `{}` in AST index may match `[]` on list-typed state fields.
  if (relSegs.includes('{}')) {
    const listSegs = relSegs.map(s => (s === '{}' ? '[]' : s));
    const altKey = formatNestedSegments(ownerPrefix, listSegs);
    if (index.leafByKey.has(altKey)) return { leaf: index.leafByKey.get(altKey), prefixLeaves: null };
    if (index.leavesByPrefix.has(altKey)) return { leaf: null, prefixLeaves: index.leavesByPrefix.get(altKey) };
  }
  return { leaf: null, prefixLeaves: null };
}

export function markNestedPathAccess(ownerPrefix, relSegs, index, sinkSet, { metaOnly = false, excludeKey = null } = {}) {
  if (!relSegs || relSegs.length === 0) return;
  const { leaf, prefixLeaves } = resolveMatchingLeafOrPrefix(ownerPrefix, relSegs, index);
  if (leaf) {
    if (leaf.key !== excludeKey) sinkSet.add(leaf.key);
    return;
  }
  if (prefixLeaves && !metaOnly) {
    for (const child of prefixLeaves) {
      if (child.key !== excludeKey) sinkSet.add(child.key);
    }
  }
}

function recordNestedExprStateReads(expr, ctx) {
  if (!expr) return;
  const aggLeaves = ctx.index.leavesByAgg.get(ctx.aggName);
  if (!aggLeaves || aggLeaves.length === 0) return;
  for (const { chain, metaOnly } of collectDeepExprPaths(expr)) {
    if (chain.length > 1 && ctx.aliases.has(chain[0])) {
      markNestedPathAccess(ctx.aggName, chain.slice(1), ctx.index, ctx.readSet, { metaOnly, excludeKey: ctx.excludeKey ?? null });
    }
  }
}

function recordNestedAssignmentAccess(assign, ctx) {
  const { aggName, aliases, index, readSet, writtenSet } = ctx;
  const aggLeaves = index.leavesByAgg.get(aggName);
  if (!aggLeaves || aggLeaves.length === 0) return;
  const rawSegs = assign.target?.segments ?? [];
  const relSegs = rawSegs.length > 1 && aliases.has(rawSegs[0]) ? rawSegs.slice(1) : [...rawSegs];
  if (assign.target?.index && relSegs.length > 0) {
    const indexedRel = [relSegs[0], '{}', ...relSegs.slice(1)];
    markNestedPathAccess(aggName, indexedRel, index, writtenSet);
    const excludeKey = formatNestedSegments(aggName, indexedRel);
    recordNestedExprStateReads(assign.value, { aggName, aliases, index, readSet, excludeKey });
    recordNestedExprStateReads(assign.target.index, { aggName, aliases, index, readSet });
    return;
  }
  markNestedPathAccess(aggName, relSegs, index, writtenSet);
  const exactTarget = relSegs.length > 0 ? formatNestedSegments(aggName, relSegs) : null;
  const excludeKey = exactTarget && index.leafByKey.has(exactTarget) ? exactTarget : null;
  recordNestedExprStateReads(assign.value, { aggName, aliases, index, readSet, excludeKey });
}

function recordNestedEventExprConsumption(expr, evKey, aliases, index, consumedSet) {
  if (!expr) return;
  const evLeaves = index.leavesByEvent.get(evKey);
  if (!evLeaves || evLeaves.length === 0) return;
  for (const { chain, metaOnly } of collectDeepExprPaths(expr)) {
    if (chain.length === 0 || (chain.length > 1 && aliases.has(chain[0]))) continue;
    markNestedPathAccess(evKey, chain, index, consumedSet, { metaOnly });
  }
}

function classifyNestedStateWaiver(leaf, status) {
  const w = leaf.waiver;
  if (!w) return null;
  if (status === 'dead') return w;
  if (status === 'write-only' && (w.reason === 'audit-log' || w.reason === 'external-read')) return w;
  if (status === 'unwritten' && (w.reason === 'immutable-config' || w.reason === 'seed-only')) return w;
  return null;
}

function resolveNestedStateStatus(isRead, isWritten) {
  if (!isRead && !isWritten) return 'dead';
  if (isWritten && !isRead) return 'write-only';
  return 'unwritten';
}

function emitNestedStateDiag(leaf, status, audit, pushDiag) {
  if (status === 'dead') {
    audit.deadNestedStateFields.push(leaf.key);
    pushDiag(audit.diagnostics, {
      severity: audit.coverageSeverity,
      code: 'V2_LINEAGE_DEAD_STATE_FIELD',
      target: leaf.aggregate,
      message: `nested state field "${leaf.key}" is neither read nor written by any behavioral rule, axiom, or readModel`,
    });
    return;
  }
  if (status === 'write-only') {
    audit.writeOnlyNestedStateFields.push(leaf.key);
    pushDiag(audit.diagnostics, {
      severity: audit.coverageSeverity,
      code: 'V2_LINEAGE_WRITE_ONLY_STATE_FIELD',
      target: leaf.aggregate,
      message: `nested state field "${leaf.key}" is written by fold(s) but never machine-read by any guard, fold RHS, axiom, or readModel stateField: source (consume it or declare waiveLineage: audit-log | external-read)`,
    });
    return;
  }
  audit.unwrittenNestedStateFields.push(leaf.key);
  pushDiag(audit.diagnostics, {
    severity: audit.coverageSeverity,
    code: 'V2_LINEAGE_UNWRITTEN_STATE_FIELD',
    target: leaf.aggregate,
    message: `nested state field "${leaf.key}" is read by guards/readModels but never written by any event fold (add a fold writer or declare waiveLineage: immutable-config | seed-only)`,
  });
}

function recordBlanketRootCount(rootBlanketCounts, leaf, reason) {
  if (!leaf.inheritedFromRoot) return;
  const rKey = `${leaf.aggregate}.${leaf.rootField}`;
  rootBlanketCounts.set(rKey, {
    agg: leaf.aggregate,
    reason,
    count: (rootBlanketCounts.get(rKey)?.count ?? 0) + 1,
  });
}

function auditSingleNestedStateLeaf(leaf, ctx) {
  const isRead = ctx.readLeaves.has(leaf.key);
  const isWritten = ctx.writtenLeaves.has(leaf.key);
  if (isRead && isWritten) return;
  const status = resolveNestedStateStatus(isRead, isWritten);
  const acceptedWaiver = classifyNestedStateWaiver(leaf, status);
  if (acceptedWaiver) {
    ctx.audit.waivers.push({
      target: leaf.key,
      kind: 'state-field',
      reason: acceptedWaiver.reason,
      ...(acceptedWaiver.note ? { note: acceptedWaiver.note } : {}),
    });
    recordBlanketRootCount(ctx.rootBlanketCounts, leaf, acceptedWaiver.reason);
    return;
  }
  emitNestedStateDiag(leaf, status, ctx.audit, ctx.pushDiag);
}

function auditNestedStateFields(aggregates, ctx) {
  const rootBlanketCounts = new Map();
  const leafCtx = { ...ctx, rootBlanketCounts };
  for (const agg of aggregates ?? []) {
    for (const leaf of ctx.index.leavesByAgg.get(agg.name) ?? []) {
      auditSingleNestedStateLeaf(leaf, leafCtx);
    }
  }
  for (const [rKey, info] of rootBlanketCounts.entries()) {
    if (info.count >= 3) {
      ctx.pushDiag(ctx.audit.diagnostics, {
        severity: 'warning',
        code: 'V2_LINEAGE_BLANKET_WAIVER',
        target: info.agg,
        message: `state field "${rKey}" uses one top-level waiveLineage ("${info.reason}") to waive ${info.count} nested sub-fields at once; audit each nested field individually to ensure no missing domain logic was hidden`,
      });
    }
  }
}

function auditSingleNestedEventLeaf(leaf, evKey, ctx) {
  if (ctx.consumedLeaves.has(leaf.key)) return;
  if (leaf.waiver) {
    ctx.audit.waivers.push({
      target: leaf.key,
      kind: 'event-field',
      reason: leaf.waiver.reason,
      ...(leaf.waiver.ref ? { ref: leaf.waiver.ref } : {}),
      ...(leaf.waiver.note ? { note: leaf.waiver.note } : {}),
    });
    return;
  }
  ctx.audit.unconsumedNestedEventFields.push(leaf.key);
  ctx.pushDiag(ctx.audit.diagnostics, {
    severity: ctx.audit.coverageSeverity,
    code: 'V2_LINEAGE_UNCONSUMED_EVENT_FIELD',
    target: evKey,
    message: `nested event field "${leaf.key}" is never consumed by any post:/applyEvent fold, event-triggered story, or readModel projection`,
  });
}

function auditNestedEventFields(aggregates, ctx) {
  for (const agg of aggregates ?? []) {
    for (const ev of agg.events ?? []) {
      const evKey = `${agg.name}.${ev.name}`;
      if (!ctx.audit.emittedEvents.has(evKey)) continue;
      for (const leaf of ctx.index.leavesByEvent.get(evKey) ?? []) {
        auditSingleNestedEventLeaf(leaf, evKey, ctx);
      }
    }
  }
}

export function createNestedLineageTracker(aggregates, valueObjects) {
  const stateIndex = buildNestedStateLeafIndex(aggregates, valueObjects);
  const eventIndex = buildNestedEventLeafIndex(aggregates, valueObjects);
  const readState = new Set();
  const writtenState = new Set();
  const consumedEvent = new Set();
  return {
    recordStatePathRead(aggName, relSegs) {
      markNestedPathAccess(aggName, relSegs, stateIndex, readState);
    },
    recordEventPathConsumed(evKey, relSegs) {
      markNestedPathAccess(evKey, relSegs, eventIndex, consumedEvent);
    },
    recordStateExprRead(expr, aggName, aliases) {
      recordNestedExprStateReads(expr, { aggName, aliases, index: stateIndex, readSet: readState });
    },
    recordAssignment(assign, aggName, aliases) {
      recordNestedAssignmentAccess(assign, { aggName, aliases, index: stateIndex, readSet: readState, writtenSet: writtenState });
    },
    recordEventExpr(expr, evKey, aliases) {
      recordNestedEventExprConsumption(expr, evKey, aliases, eventIndex, consumedEvent);
    },
    audit(aggs, auditObj, pushDiag) {
      auditNestedStateFields(aggs, { index: stateIndex, readLeaves: readState, writtenLeaves: writtenState, audit: auditObj, pushDiag });
      auditNestedEventFields(aggs, { index: eventIndex, consumedLeaves: consumedEvent, audit: auditObj, pushDiag });
    },
  };
}
