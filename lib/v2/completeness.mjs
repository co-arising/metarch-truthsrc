// Layer 1 Read-Only Completeness Report ("No Silent Gaps") for co-arising 2.0.
// Surfaces structural coverage & named gaps across Commands, Events, State Fields,
// Stories/Journeys, ReadModels/HTTP Routes, Waivers, and Open Debt without blocking.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { deriveStateApiRoutes, deriveStoryHttpRoutes } from './codegen/onion-routes.mjs';

function pct(part, total) {
  if (total <= 0) return 100;
  return Number(((part / total) * 100).toFixed(2));
}

function uniqueSorted(items) {
  return [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function extractRuleCommandName(beh, rule) {
  if (rule.command) return rule.command;
  const parts = String(beh.target ?? '').split('.');
  return parts.length > 1 ? parts[1] : null;
}

function collectDomainBehaviorStats(behaviors) {
  const commandSlices = new Map();
  const commandFiles = new Map();
  const commandRuleCounts = new Map();
  const commandEmitted = new Map();
  const eventEmittedBy = new Map();

  for (const beh of behaviors ?? []) {
    if (beh.layer !== 'domain' && beh.kind !== 'slice') continue;
    const aggName = String(beh.target ?? '').split('.')[0];
    if (!aggName) continue;
    for (const rule of beh.rules ?? []) {
      const cmdName = extractRuleCommandName(beh, rule);
      if (!cmdName) continue;
      const cmdKey = `${aggName}.${cmdName}`;
      addMapSet(commandSlices, cmdKey, beh.target);
      if (beh.sourceFile) addMapSet(commandFiles, cmdKey, beh.sourceFile);
      commandRuleCounts.set(cmdKey, (commandRuleCounts.get(cmdKey) ?? 0) + 1);
      collectRuleEmissions(rule, aggName, cmdKey, cmdName, { commandEmitted, eventEmittedBy });
    }
  }
  return { commandSlices, commandFiles, commandRuleCounts, commandEmitted, eventEmittedBy };
}

function addMapSet(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

function collectRuleEmissions(rule, aggName, cmdKey, cmdName, sinks) {
  for (const act of rule.actions ?? []) {
    if (act.kind !== 'emit' || act.modality !== 'SHALL' || !act.event) continue;
    addMapSet(sinks.commandEmitted, cmdKey, act.event);
    addMapSet(sinks.eventEmittedBy, `${aggName}.${act.event}`, cmdName);
  }
}

function buildCommandMatrix(aggregates, domainStats, gaps) {
  const rows = [];
  for (const agg of aggregates) {
    for (const cmd of agg.commands ?? []) {
      const key = `${agg.name}.${cmd.name}`;
      const slices = uniqueSorted([...(domainStats.commandSlices.get(key) ?? [])]);
      const sourceFiles = uniqueSorted([...(domainStats.commandFiles.get(key) ?? [])]);
      const ruleCount = domainStats.commandRuleCounts.get(key) ?? 0;
      const produces = uniqueSorted(cmd.produces ?? []);
      const emittedEvents = uniqueSorted([...(domainStats.commandEmitted.get(key) ?? [])]);
      const specified = ruleCount > 0;
      const unusedProduces = specified
        ? produces.filter(ev => !emittedEvents.includes(ev) && !emittedEvents.includes(ev.replace(`${agg.name}.`, '')))
        : [];
      rows.push({
        key,
        aggregate: agg.name,
        command: cmd.name,
        slices,
        sourceFiles,
        ruleCount,
        produces,
        emittedEvents,
        unusedProduces,
        specified,
        status: specified ? 'specified' : 'unspecified',
      });
      if (!specified) {
        gaps.push({
          category: 'command',
          severity: 'gap',
          target: key,
          detail: 'declared command has no domain behavioral rules',
          owner: agg.name,
        });
      }
      for (const ev of unusedProduces) {
        gaps.push({
          category: 'command',
          severity: 'warning',
          target: `${key}->${ev}`,
          detail: 'command declares produces event that is never emitted by any rule',
          owner: agg.name,
        });
      }
    }
  }
  return rows;
}

function buildFoldIndex(eventFolds) {
  const foldMap = new Map();
  for (const ef of eventFolds ?? []) {
    const key = `${ef.aggregate}.${ef.event}`;
    foldMap.set(key, {
      assignments: (ef.assignments ?? []).length,
      sourceRuleIds: uniqueSorted(ef.sourceRuleIds ?? []),
    });
  }
  return foldMap;
}

function qualifyEventRef(evRef, sourceAggregate) {
  if (evRef.includes('.')) return evRef;
  return sourceAggregate ? `${sourceAggregate}.${evRef}` : evRef;
}

function collectReadModelEventSubscribers(readModels) {
  const map = new Map();
  for (const rm of readModels ?? []) {
    for (const evRef of rm.sourceEvents ?? []) {
      addMapSet(map, qualifyEventRef(evRef, rm.sourceAggregate), rm.name);
    }
    for (const f of rm.fields ?? []) {
      const m = String(f.source ?? '').match(/^eventField:([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)?)\./u);
      if (m) addMapSet(map, qualifyEventRef(m[1], rm.sourceAggregate), rm.name);
    }
  }
  return map;
}

function collectPolicyEventSubscribers(behaviors) {
  const map = new Map();
  for (const beh of behaviors ?? []) {
    if (beh.layer !== 'application') continue;
    for (const rule of beh.rules ?? []) {
      if (rule.triggerKind !== 'event') continue;
      const trigger = rule.when || rule.command || rule.event;
      if (trigger) addMapSet(map, trigger, beh.target);
    }
  }
  return map;
}

function collectSagaEventSubscribers(sagas) {
  const map = new Map();
  for (const saga of sagas ?? []) {
    const refs = [
      saga.triggerEvent,
      ...(saga.triggers ?? []),
      ...(saga.events ?? []),
      ...(saga.steps ?? []).flatMap(s => [s.onEvent, s.triggerEvent, s.compensateOn]),
    ].filter(Boolean);
    for (const ref of refs) addMapSet(map, ref, saga.name || saga.id);
  }
  return map;
}

function collectDeclaredEventProducers(aggregates) {
  const map = new Map();
  for (const agg of aggregates) {
    for (const cmd of agg.commands ?? []) {
      for (const evRef of cmd.produces ?? []) {
        const key = evRef.includes('.') ? evRef : `${agg.name}.${evRef}`;
        addMapSet(map, key, cmd.name);
      }
    }
  }
  return map;
}

function classifyEventStatus(emitted, folded, subscribed) {
  if (!emitted) return 'unemitted';
  if (folded && subscribed) return 'complete';
  if (folded) return 'fold-only';
  if (subscribed) return 'subscriber-only';
  return 'orphan';
}

function buildSingleEventRow(aggName, evName, ctx) {
  const key = `${aggName}.${evName}`;
  const producedBy = uniqueSorted([...(ctx.declaredProducers.get(key) ?? [])]);
  const emittedBy = uniqueSorted([...(ctx.eventEmittedBy.get(key) ?? [])]);
  const fold = ctx.foldIndex.get(key) ?? null;
  const readModelSubscribers = uniqueSorted([...(ctx.rmSubs.get(key) ?? [])]);
  const policySubscribers = uniqueSorted([...(ctx.policySubs.get(key) ?? []), ...(ctx.policySubs.get(evName) ?? [])]);
  const sagaSubscribers = uniqueSorted([...(ctx.sagaSubs.get(key) ?? []), ...(ctx.sagaSubs.get(evName) ?? [])]);
  const emitted = emittedBy.length > 0;
  const folded = Boolean(fold && fold.assignments > 0);
  const subscribed = (readModelSubscribers.length + policySubscribers.length + sagaSubscribers.length) > 0;
  return {
    key,
    aggregate: aggName,
    event: evName,
    producedBy,
    emittedBy,
    foldAssignments: fold?.assignments ?? 0,
    foldedByRules: fold?.sourceRuleIds ?? [],
    readModelSubscribers,
    policySubscribers,
    sagaSubscribers,
    emitted,
    folded,
    subscribed,
    status: classifyEventStatus(emitted, folded, subscribed),
  };
}

function pushEventRowGap(row, gaps) {
  if (!row.emitted) {
    gaps.push({
      category: 'event',
      severity: 'gap',
      target: row.key,
      detail: 'declared event is never emitted by any command rule',
      owner: row.aggregate,
    });
  } else if (!row.folded && !row.subscribed) {
    gaps.push({
      category: 'event',
      severity: 'warning',
      target: row.key,
      detail: 'emitted event has neither state fold nor readModel/policy/saga subscriber',
      owner: row.aggregate,
    });
  }
}

function buildEventMatrix(aggregates, canonical, domainStats, gaps) {
  const ctx = {
    foldIndex: buildFoldIndex(canonical.eventFolds),
    declaredProducers: collectDeclaredEventProducers(aggregates),
    eventEmittedBy: domainStats.eventEmittedBy,
    rmSubs: collectReadModelEventSubscribers(canonical.structures?.readModels),
    policySubs: collectPolicyEventSubscribers(canonical.behaviors),
    sagaSubs: collectSagaEventSubscribers(canonical.structures?.sagas),
  };
  const rows = [];
  for (const agg of aggregates) {
    for (const ev of agg.events ?? []) {
      const row = buildSingleEventRow(agg.name, ev.name, ctx);
      rows.push(row);
      pushEventRowGap(row, gaps);
    }
  }
  for (const ef of canonical.lineage?.coverage?.unconsumedEventFields ?? []) {
    gaps.push({
      category: 'event-field',
      severity: 'warning',
      target: ef,
      detail: 'event field is never consumed by any fold, guard, or readModel',
      owner: ef.split('.')[0] || 'domain',
    });
  }
  return rows;
}

function collectWrittenStateFieldsFromFolds(eventFolds) {
  const written = new Set();
  for (const ef of eventFolds ?? []) {
    for (const a of ef.assignments ?? []) {
      const segs = a.target?.segments ?? [];
      if (segs.length === 0) continue;
      const fieldName = segs.length > 1 && segs[0] === 'state' ? segs[1] : segs[0];
      if (fieldName) written.add(`${ef.aggregate}.${fieldName}`);
    }
  }
  return written;
}

function classifyStateField(key, sets, waiver) {
  if (sets.dead.has(key)) return { read: false, written: false, status: 'dead' };
  if (sets.writeOnly.has(key)) return { read: false, written: true, status: 'write-only' };
  if (sets.unwritten.has(key)) return { read: true, written: false, status: 'unwritten' };
  if (waiver) return { read: true, written: sets.writtenByFolds.has(key), status: 'waived' };
  if (!sets.hasCoverage && !sets.writtenByFolds.has(key)) {
    return { read: true, written: false, status: 'unwritten' };
  }
  return { read: true, written: true, status: 'active' };
}

function buildStateFieldMatrix(aggregates, canonical, waiverByKey, gaps) {
  const cov = canonical.lineage?.coverage ?? null;
  const sets = {
    hasCoverage: Boolean(cov),
    dead: new Set(cov?.deadStateFields ?? []),
    writeOnly: new Set(cov?.writeOnlyStateFields ?? []),
    unwritten: new Set(cov?.unwrittenStateFields ?? []),
    writtenByFolds: collectWrittenStateFieldsFromFolds(canonical.eventFolds),
  };
  const rows = [];
  for (const agg of aggregates) {
    for (const sf of agg.stateFields ?? []) {
      const key = `${agg.name}.${sf.name}`;
      const waiver = waiverByKey.get(`state-field:${key}`) ?? null;
      const info = classifyStateField(key, sets, waiver);
      rows.push({
        key,
        aggregate: agg.name,
        field: sf.name,
        type: sf.type ?? sf.resolvedType?.typeName ?? 'unknown',
        read: info.read,
        written: info.written,
        waived: Boolean(waiver),
        waiverReason: waiver?.reason ?? null,
        status: info.status,
      });
      pushStateFieldGap(key, agg.name, info.status, gaps);
    }
  }
  return rows;
}

function pushStateFieldGap(key, owner, status, gaps) {
  if (status === 'dead') {
    gaps.push({
      category: 'state-field',
      severity: 'gap',
      target: key,
      detail: 'state field is neither read nor written (dead state island)',
      owner,
    });
  } else if (status === 'write-only') {
    gaps.push({
      category: 'state-field',
      severity: 'warning',
      target: key,
      detail: 'state field is written by folds but never read by guards, invariants, or readModels',
      owner,
    });
  } else if (status === 'unwritten') {
    gaps.push({
      category: 'state-field',
      severity: 'warning',
      target: key,
      detail: 'state field is never written by any event fold (unwritten / read-only)',
      owner,
    });
  }
}

function buildJourneyPlacementMap(journeys) {
  const map = new Map();
  for (const j of journeys ?? []) {
    const jId = j.id || j.name || 'journey';
    for (const st of j.stages ?? []) {
      const stageLabel = `${jId}/${st.name || 'stage'}`;
      for (const storyName of st.stories ?? []) {
        if (!map.has(storyName)) map.set(storyName, []);
        map.get(storyName).push({ journeyId: jId, stageLabel });
      }
    }
  }
  return map;
}

function classifyStoryStatus({ deferred, narrativeOnly, unplaced, waived, hasBehaviorSlice }) {
  if (deferred) return 'deferred';
  if (narrativeOnly) return 'narrative-only';
  if (unplaced) return 'unplaced';
  if (waived && !hasBehaviorSlice) return 'waived';
  return 'complete';
}

function buildSingleStoryRow(story, beh, placed) {
  const hasBehaviorSlice = Boolean(beh);
  const deferred = story.status === 'deferred';
  const waived = Boolean(story.waiveBehavior);
  const narrativeOnly = !deferred && !waived && !hasBehaviorSlice;
  const unplaced = !deferred && placed.length === 0;
  return {
    name: story.name,
    role: story.role ?? null,
    hasBehaviorSlice,
    behaviorFile: beh?.sourceFile ?? null,
    ruleCount: beh?.rules?.length ?? 0,
    journeys: uniqueSorted(placed.map(p => p.journeyId)),
    stages: uniqueSorted(placed.map(p => p.stageLabel)),
    deferred,
    waived,
    narrativeOnly,
    unplaced,
    status: classifyStoryStatus({ deferred, narrativeOnly, unplaced, waived, hasBehaviorSlice }),
  };
}

function pushStoryRowGaps(story, row, gaps) {
  const owner = story.role || story.entryPort || 'application';
  if (row.narrativeOnly) {
    gaps.push({
      category: 'story',
      severity: 'gap',
      target: story.name,
      detail: 'declared story has no executable application behavior (*.ears)',
      owner,
    });
  }
  if (row.unplaced) {
    gaps.push({
      category: 'story',
      severity: 'warning',
      target: story.name,
      detail: 'declared story is not placed on any user journey stage',
      owner,
    });
  }
}

function buildStoryMatrix(canonical, gaps) {
  const placements = buildJourneyPlacementMap(canonical.structures?.journeys ?? []);
  const appBehMap = new Map();
  for (const beh of canonical.behaviors ?? []) {
    if (beh.layer === 'application' || beh.kind === 'story') {
      appBehMap.set(beh.target, beh);
    }
  }
  const rows = [];
  for (const story of canonical.structures?.stories ?? []) {
    const row = buildSingleStoryRow(story, appBehMap.get(story.name) ?? null, placements.get(story.name) ?? []);
    rows.push(row);
    pushStoryRowGaps(story, row, gaps);
  }
  return rows;
}

function isQueryLikeStoryRoute(route, story) {
  if (route.method === 'GET') return true;
  if (story?.queryPort && route.portName === story.queryPort) return true;
  if (/query/iu.test(route.storyName)) return true;
  return /^(?:get|list|find|query|read|fetch|describe|lookup|check|limit)/iu.test(route.opName);
}

function collectReadModelHttpRoutes(rm, ctx) {
  const matched = new Map();
  for (const route of ctx.storyRoutes) {
    const opDef = ctx.portOpMap.get(route.operation);
    const returnsRm = opDef?.returns === rm.name || opDef?.returnsResolvedType?.typeName === rm.name;
    if (returnsRm) {
      matched.set(`${route.method} ${route.path}`, {
        method: route.method,
        path: route.path,
        operation: route.operation,
        story: route.storyName,
        via: 'op-return',
      });
    }
  }
  for (const story of ctx.storiesByView.get(rm.name) ?? []) {
    for (const route of ctx.routesByStory.get(story.name) ?? []) {
      const routeKey = `${route.method} ${route.path}`;
      if (matched.has(routeKey)) continue;
      if (!isQueryLikeStoryRoute(route, story)) continue;
      matched.set(routeKey, {
        method: route.method,
        path: route.path,
        operation: route.operation,
        story: route.storyName,
        via: 'story-view',
      });
    }
  }
  return [...matched.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

function indexPortOperations(ports) {
  const map = new Map();
  for (const port of ports ?? []) {
    for (const op of port.operations ?? []) map.set(`${port.name}.${op.name}`, op);
  }
  return map;
}

function indexStoriesByView(stories) {
  const map = new Map();
  for (const st of stories ?? []) {
    for (const v of st.views ?? []) {
      if (!map.has(v)) map.set(v, []);
      map.get(v).push(st);
    }
  }
  return map;
}

function indexRoutesByStory(storyRoutes) {
  const map = new Map();
  for (const r of storyRoutes) {
    if (!map.has(r.storyName)) map.set(r.storyName, []);
    map.get(r.storyName).push(r);
  }
  return map;
}

function indexMaterializedViews(mvs) {
  const map = new Map();
  for (const mv of mvs ?? []) {
    for (const rmName of mv.servesReadModels ?? []) addMapSet(map, rmName, mv.name);
  }
  return map;
}

function buildReadModelContext(canonical) {
  const storyRoutes = deriveStoryHttpRoutes(canonical);
  const stateApiRoutes = deriveStateApiRoutes(canonical);
  const unsourcedByRm = new Map();
  for (const item of canonical.lineage?.coverage?.unsourcedReadModelFields ?? []) {
    addMapSet(unsourcedByRm, item.split('.')[0], item);
  }
  return {
    storyRoutes,
    portOpMap: indexPortOperations(canonical.structures?.ports),
    storiesByView: indexStoriesByView(canonical.structures?.stories),
    routesByStory: indexRoutesByStory(storyRoutes),
    mvsByReadModel: indexMaterializedViews(canonical.readside?.materializedViews),
    stateApiByAgg: new Map(stateApiRoutes.map(r => [r.aggregate, `${r.method} ${r.path}`])),
    unsourcedByRm,
  };
}

function classifyReadModelStatus(unsourcedCount, hasHttpRoute) {
  if (unsourcedCount > 0) return 'unsourced-fields';
  return hasHttpRoute ? 'complete' : 'no-http-route';
}

function buildReadModelMatrix(canonical, gaps) {
  const ctx = buildReadModelContext(canonical);
  const rows = [];
  for (const rm of canonical.structures?.readModels ?? []) {
    const reachableHttpRoutes = collectReadModelHttpRoutes(rm, ctx);
    const hasHttpRoute = reachableHttpRoutes.length > 0;
    const materializedViews = uniqueSorted([...(ctx.mvsByReadModel.get(rm.name) ?? [])]);
    const unsourcedFields = uniqueSorted([...(ctx.unsourcedByRm.get(rm.name) ?? [])]);
    const referencedByStories = uniqueSorted((ctx.storiesByView.get(rm.name) ?? []).map(s => s.name));
    const stateApiRoute = rm.sourceAggregate ? (ctx.stateApiByAgg.get(rm.sourceAggregate) ?? null) : null;
    const status = classifyReadModelStatus(unsourcedFields.length, hasHttpRoute);
    rows.push({
      name: rm.name,
      sourceAggregate: rm.sourceAggregate ?? null,
      sourceEvents: uniqueSorted(rm.sourceEvents ?? []),
      visibleTo: uniqueSorted(rm.visibleTo ?? []),
      fieldCount: (rm.fields ?? []).length,
      referencedByStories,
      materializedViews,
      reachableHttpRoutes,
      hasHttpRoute,
      hasRationale: Boolean(rm.rationale),
      rationale: rm.rationale ?? null,
      stateApiRoute,
      unsourcedFields,
      status,
    });
    if (!hasHttpRoute) {
      gaps.push({
        category: 'read-model',
        severity: 'warning',
        target: rm.name,
        detail: 'readModel has zero reachable HTTP query routes (internal-only or missing query endpoint)',
        owner: rm.sourceAggregate || 'readside',
      });
    }
    for (const uf of unsourcedFields) {
      gaps.push({
        category: 'read-model',
        severity: 'gap',
        target: uf,
        detail: 'readModel field has no declared lineage source',
        owner: rm.name,
      });
    }
  }
  return rows;
}

const HIGH_RISK_WAIVER_REASONS = new Set(['', 'other', 'todo', 'temp', 'temporary', 'tbd', 'unknown']);
const LOW_RISK_STATE_REASONS = new Set(['immutable-config', 'audit-log']);
const CROSS_BOUNDARY_REASONS = new Set(['saga-trigger', 'external-consumer']);

function classifyWaiverRisk(waiver) {
  const reason = String(waiver.reason ?? '').trim().toLowerCase();
  const target = String(waiver.target ?? '');
  if (target.includes('*') || HIGH_RISK_WAIVER_REASONS.has(reason)) {
    return { risk: 'high', riskReason: 'blanket target or unspecified/temporary waiver reason' };
  }
  if ((waiver.kind === 'command' || waiver.kind === 'event' || waiver.kind === 'story') && !waiver.ref) {
    return { risk: 'high', riskReason: `coarse-grained ${waiver.kind} waiver without tracking ref` };
  }
  if (waiver.kind === 'read-model-field') {
    return { risk: 'medium', riskReason: 'readModel field lineage waived' };
  }
  if (waiver.kind === 'state-field' && !LOW_RISK_STATE_REASONS.has(reason)) {
    return { risk: 'medium', riskReason: `state-field waiver with non-standard reason "${reason}"` };
  }
  if (CROSS_BOUNDARY_REASONS.has(reason) && !waiver.ref) {
    return { risk: 'medium', riskReason: `cross-boundary reason "${reason}" lacks tracking ref` };
  }
  if ((reason === 'legacy-compat' || reason === 'deferred') && !waiver.ref) {
    return { risk: 'medium', riskReason: `${reason} waiver lacks tracking ref` };
  }
  return { risk: 'low', riskReason: 'scoped field-level waiver with standard reason' };
}

function buildWaiverMatrix(waivers, gaps) {
  const rows = [];
  for (const w of waivers ?? []) {
    const { risk, riskReason } = classifyWaiverRisk(w);
    const owner = String(w.target ?? '').split('.')[0] || 'lineage';
    rows.push({
      target: w.target,
      kind: w.kind ?? 'unknown',
      reason: w.reason ?? '',
      ref: w.ref ?? null,
      note: w.note ?? null,
      risk,
      riskReason,
      owner,
    });
    if (risk === 'high') {
      gaps.push({
        category: 'waiver',
        severity: 'warning',
        target: w.target,
        detail: `high-risk waiver (${riskReason})`,
        owner,
      });
    }
  }
  return rows;
}

function buildOpenDebt(canonical, storyRows, gaps) {
  const openHotspots = (canonical.structures?.eventFlow?.hotspots ?? [])
    .filter(h => h.status === 'open')
    .map(h => ({
      id: h.id,
      question: h.question ?? '',
      blocking: Boolean(h.blocking),
      linkedEvents: uniqueSorted(h.linkedEvents ?? []),
    }));
  const unverifiedExterns = (canonical.structures?.externContracts ?? [])
    .filter(ec => ec.protocol && (!ec.protocol.verification || ec.protocol.verification.tier === 'unverified'))
    .map(ec => ({
      name: ec.name,
      ownerPort: ec.ownerPort ?? null,
      transport: ec.protocol.transport ?? 'unknown',
      tier: ec.protocol.verification?.tier ?? 'unverified',
    }));
  const narrativeOnlyStories = storyRows.filter(s => s.narrativeOnly).map(s => s.name);
  const unplacedStories = storyRows.filter(s => s.unplaced).map(s => s.name);
  const undeclaredAuthzOperations = uniqueSorted(canonical.lineage?.coverage?.undeclaredAuthzOperations ?? []);
  const unmappedPrdRequirements = uniqueSorted(
    canonical.prdCoverage?.uncoveredIds ?? canonical.prdCoverage?.unmappedRequirements ?? [],
  );

  appendOpenDebtGaps(openHotspots, unverifiedExterns, undeclaredAuthzOperations, unmappedPrdRequirements, gaps);

  return {
    openHotspots,
    unverifiedExterns,
    narrativeOnlyStories,
    unplacedStories,
    undeclaredAuthzOperations,
    unmappedPrdRequirements,
  };
}

function appendOpenDebtGaps(openHotspots, unverifiedExterns, undeclaredAuthzOperations, unmappedPrdRequirements, gaps) {
  for (const h of openHotspots) {
    gaps.push({
      category: 'hotspot',
      severity: h.blocking ? 'gap' : 'warning',
      target: h.id,
      detail: h.question || 'open EventStorming hotspot',
      owner: h.linkedEvents[0]?.split('.')[0] || 'discovery',
    });
  }
  for (const ext of unverifiedExterns) {
    gaps.push({
      category: 'extern',
      severity: 'warning',
      target: ext.name,
      detail: `extern contract (${ext.transport}) verification tier is "${ext.tier}"`,
      owner: ext.ownerPort || 'integration',
    });
  }
  for (const op of undeclaredAuthzOperations) {
    gaps.push({
      category: 'authz',
      severity: 'gap',
      target: op,
      detail: 'inbound port operation has no declared authz PEP contract',
      owner: op.split('.')[0] || 'security',
    });
  }
  for (const req of unmappedPrdRequirements) {
    gaps.push({
      category: 'prd',
      severity: 'warning',
      target: req,
      detail: 'PRD requirement is not mapped to any story or behavior',
      owner: 'product',
    });
  }
}

function buildSummary(matrices, openDebt, gaps) {
  const { commands, events, stateFields, stories, readModels, waivers } = matrices;
  const specCmds = commands.filter(c => c.specified).length;
  const unusedProduces = commands.reduce((sum, c) => sum + c.unusedProduces.length, 0);
  const emittedEvs = events.filter(e => e.emitted).length;
  const foldedEvs = events.filter(e => e.folded).length;
  const subEvs = events.filter(e => e.subscribed).length;
  const activeSf = stateFields.filter(s => s.status === 'active').length;
  const waivedSf = stateFields.filter(s => s.status === 'waived').length;
  const nonDeferredStories = stories.filter(s => !s.deferred);
  const specStories = nonDeferredStories.filter(s => s.hasBehaviorSlice).length;
  const placedStories = nonDeferredStories.filter(s => !s.unplaced).length;
  const rmWithHttp = readModels.filter(r => r.hasHttpRoute).length;
  const byReason = {};
  for (const w of waivers) byReason[w.reason || 'unspecified'] = (byReason[w.reason || 'unspecified'] ?? 0) + 1;

  return {
    commands: {
      total: commands.length,
      specified: specCmds,
      unspecified: commands.length - specCmds,
      unusedProduces,
      coveragePct: pct(specCmds, commands.length),
    },
    events: {
      total: events.length,
      produced: events.filter(e => e.producedBy.length > 0).length,
      emitted: emittedEvs,
      folded: foldedEvs,
      subscribed: subEvs,
      unemitted: events.length - emittedEvs,
      unfolded: events.length - foldedEvs,
      unsubscribed: events.length - subEvs,
      orphan: events.filter(e => e.status === 'orphan').length,
      coveragePct: pct(emittedEvs, events.length),
    },
    stateFields: {
      total: stateFields.length,
      active: activeSf,
      writeOnly: stateFields.filter(s => s.status === 'write-only').length,
      unwritten: stateFields.filter(s => s.status === 'unwritten').length,
      dead: stateFields.filter(s => s.status === 'dead').length,
      waived: waivedSf,
      coveragePct: pct(activeSf + waivedSf, stateFields.length),
    },
    stories: {
      total: stories.length,
      specified: specStories,
      narrativeOnly: openDebt.narrativeOnlyStories.length,
      deferred: stories.filter(s => s.deferred).length,
      waived: stories.filter(s => s.waived).length,
      placedOnJourney: placedStories,
      unplaced: openDebt.unplacedStories.length,
      coveragePct: pct(specStories, nonDeferredStories.length),
    },
    readModels: {
      total: readModels.length,
      withHttpRoute: rmWithHttp,
      withoutHttpRoute: readModels.length - rmWithHttp,
      materialized: readModels.filter(r => r.materializedViews.length > 0).length,
      withRationale: readModels.filter(r => r.hasRationale).length,
      withUnsourcedFields: readModels.filter(r => r.unsourcedFields.length > 0).length,
      coveragePct: pct(rmWithHttp, readModels.length),
    },
    waivers: {
      total: waivers.length,
      highRisk: waivers.filter(w => w.risk === 'high').length,
      mediumRisk: waivers.filter(w => w.risk === 'medium').length,
      lowRisk: waivers.filter(w => w.risk === 'low').length,
      byReason,
    },
    openDebt: {
      openHotspots: openDebt.openHotspots.length,
      blockingHotspots: openDebt.openHotspots.filter(h => h.blocking).length,
      unverifiedExterns: openDebt.unverifiedExterns.length,
      undeclaredAuthzOperations: openDebt.undeclaredAuthzOperations.length,
      unmappedPrdRequirements: openDebt.unmappedPrdRequirements.length,
      total: openDebt.openHotspots.length
        + openDebt.unverifiedExterns.length
        + openDebt.narrativeOnlyStories.length
        + openDebt.unplacedStories.length
        + openDebt.undeclaredAuthzOperations.length
        + openDebt.unmappedPrdRequirements.length,
    },
    totalNamedGaps: gaps.length,
  };
}

function sortGaps(gaps) {
  const rank = { gap: 0, warning: 1, info: 2 };
  return [...gaps].sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9)
    || a.category.localeCompare(b.category)
    || a.target.localeCompare(b.target));
}

export function buildCompletenessReportV2(canonical) {
  const model = canonical ?? {};
  const aggregates = model.structures?.aggregates ?? [];
  const gaps = [];
  const waiverByKey = new Map();
  for (const w of model.lineage?.waivers ?? []) {
    waiverByKey.set(`${w.kind}:${w.target}`, w);
  }

  const domainStats = collectDomainBehaviorStats(model.behaviors);
  const commands = buildCommandMatrix(aggregates, domainStats, gaps);
  const events = buildEventMatrix(aggregates, model, domainStats, gaps);
  const stateFields = buildStateFieldMatrix(aggregates, model, waiverByKey, gaps);
  const stories = buildStoryMatrix(model, gaps);
  const readModels = buildReadModelMatrix(model, gaps);
  const waivers = buildWaiverMatrix(model.lineage?.waivers ?? [], gaps);
  const openDebt = buildOpenDebt(model, stories, gaps);
  const sortedGaps = sortGaps(gaps);
  const matrices = { commands, events, stateFields, stories, readModels, waivers };
  const summary = buildSummary(matrices, openDebt, sortedGaps);

  return {
    schemaVersion: 'co-arising.completeness-report/v1',
    system: model.system ?? 'unknown',
    subdomain: model.subdomain ?? null,
    context: model.context ?? 'core',
    canonicalSha256: model.canonicalSha256 ?? null,
    readOnly: true,
    summary,
    matrices,
    openDebt,
    gaps: sortedGaps,
  };
}

function renderSummaryTableMd(s) {
  return [
    '## 1. Executive Completeness Summary',
    '',
    '| Dimension | Covered / Total | Coverage | Named Gaps / Highlights |',
    '| :--- | :---: | :---: | :--- |',
    `| Commands ↔ Slices | ${s.commands.specified} / ${s.commands.total} | ${s.commands.coveragePct}% | unspecified=${s.commands.unspecified}, unusedProduces=${s.commands.unusedProduces} |`,
    `| Events ↔ Emit / Fold / Subscribe | ${s.events.emitted} / ${s.events.total} | ${s.events.coveragePct}% | unemitted=${s.events.unemitted}, unfolded=${s.events.unfolded}, unsubscribed=${s.events.unsubscribed}, orphan=${s.events.orphan} |`,
    `| State Fields (Active + Waived) | ${s.stateFields.active + s.stateFields.waived} / ${s.stateFields.total} | ${s.stateFields.coveragePct}% | dead=${s.stateFields.dead}, writeOnly=${s.stateFields.writeOnly}, unwritten=${s.stateFields.unwritten}, waived=${s.stateFields.waived} |`,
    `| Stories ↔ Slices ↔ Journeys | ${s.stories.specified} / ${s.stories.total - s.stories.deferred} | ${s.stories.coveragePct}% | narrativeOnly=${s.stories.narrativeOnly}, unplaced=${s.stories.unplaced}, waived=${s.stories.waived}, deferred=${s.stories.deferred} |`,
    `| ReadModels ↔ HTTP Routes | ${s.readModels.withHttpRoute} / ${s.readModels.total} | ${s.readModels.coveragePct}% | noHttpRoute=${s.readModels.withoutHttpRoute}, materialized=${s.readModels.materialized}, unsourced=${s.readModels.withUnsourcedFields} |`,
    `| Waivers (Risk Breakdown) | ${s.waivers.total} total | — | high=${s.waivers.highRisk}, medium=${s.waivers.mediumRisk}, low=${s.waivers.lowRisk} |`,
    `| Open Debt | ${s.openDebt.total} items | — | openHotspots=${s.openDebt.openHotspots} (blocking=${s.openDebt.blockingHotspots}), unverifiedExterns=${s.openDebt.unverifiedExterns}, undeclaredAuthz=${s.openDebt.undeclaredAuthzOperations} |`,
    '',
  ];
}

function renderNamedGapsMd(gaps) {
  const lines = [`## 2. Named Gaps Inventory (${gaps.length})`, ''];
  if (gaps.length === 0) {
    lines.push('_No structural gaps detected._', '');
    return lines;
  }
  lines.push('| Severity | Category | Target | Owner | Detail |');
  lines.push('| :---: | :--- | :--- | :--- | :--- |');
  for (const g of gaps) {
    lines.push(`| \`${g.severity}\` | \`${g.category}\` | \`${g.target}\` | ${g.owner} | ${g.detail} |`);
  }
  lines.push('');
  return lines;
}

function renderCommandsMatrixMd(rows) {
  const lines = ['## 3. Command ↔ Slice Matrix', ''];
  if (rows.length === 0) return [...lines, '_No commands declared._', ''];
  lines.push('| Command | Status | Rules | Slices | Produces | Unused Produces |');
  lines.push('| :--- | :---: | :---: | :--- | :--- | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.key}\` | \`${r.status}\` | ${r.ruleCount} | ${r.slices.join(', ') || '—'} | ${r.produces.join(', ') || '—'} | ${r.unusedProduces.join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderEventsMatrixMd(rows) {
  const lines = ['## 4. Event ↔ Produces ↔ Fold ↔ Subscriber Matrix', ''];
  if (rows.length === 0) return [...lines, '_No events declared._', ''];
  lines.push('| Event | Status | Emitted By | Fold Assigns | ReadModels | Policies / Sagas |');
  lines.push('| :--- | :---: | :--- | :---: | :--- | :--- |');
  for (const r of rows) {
    const reactive = [...r.policySubscribers, ...r.sagaSubscribers].join(', ') || '—';
    lines.push(`| \`${r.key}\` | \`${r.status}\` | ${r.emittedBy.join(', ') || '—'} | ${r.foldAssignments} | ${r.readModelSubscribers.join(', ') || '—'} | ${reactive} |`);
  }
  lines.push('');
  return lines;
}

function renderStateFieldsMatrixMd(rows) {
  const lines = ['## 5. State Field Read / Write / Island Matrix', ''];
  if (rows.length === 0) return [...lines, '_No state fields declared._', ''];
  lines.push('| State Field | Type | Read | Written | Status | Waiver Reason |');
  lines.push('| :--- | :--- | :---: | :---: | :---: | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.key}\` | \`${r.type}\` | ${r.read ? 'yes' : 'no'} | ${r.written ? 'yes' : 'no'} | \`${r.status}\` | ${r.waiverReason || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderStoriesMatrixMd(rows) {
  const lines = ['## 6. Story ↔ Slice ↔ Journey Matrix', ''];
  if (rows.length === 0) return [...lines, '_No stories declared._', ''];
  lines.push('| Story | Status | Rules | Behavior File | Journey Stages |');
  lines.push('| :--- | :---: | :---: | :--- | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.name}\` | \`${r.status}\` | ${r.ruleCount} | ${r.behaviorFile || '—'} | ${r.stages.join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderReadModelsMatrixMd(rows) {
  const lines = ['## 7. ReadModel ↔ Reachable HTTP Routes Matrix', ''];
  if (rows.length === 0) return [...lines, '_No readModels declared._', ''];
  lines.push('| ReadModel | Aggregate | Status | Materialized Views | Reachable HTTP Routes |');
  lines.push('| :--- | :--- | :---: | :--- | :--- |');
  for (const r of rows) {
    const routes = r.reachableHttpRoutes.map(rt => `\`${rt.method} ${rt.path}\` (${rt.via})`).join('<br>') || '—';
    lines.push(`| \`${r.name}\` | ${r.sourceAggregate || '—'} | \`${r.status}\` | ${r.materializedViews.join(', ') || '—'} | ${routes} |`);
  }
  lines.push('');
  return lines;
}

function renderWaiversMatrixMd(rows) {
  const lines = ['## 8. Waiver Details & Risk Classification', ''];
  if (rows.length === 0) return [...lines, '_No waivers declared._', ''];
  lines.push('| Target | Kind | Reason | Risk | Ref | Risk Basis |');
  lines.push('| :--- | :--- | :--- | :---: | :--- | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.target}\` | ${r.kind} | \`${r.reason}\` | \`${r.risk}\` | ${r.ref || '—'} | ${r.riskReason} |`);
  }
  lines.push('');
  return lines;
}

export function renderCompletenessMarkdownV2(report) {
  const sha = report.canonicalSha256 ? report.canonicalSha256.slice(0, 12) : 'n/a';
  return [
    `# Layer 1 Completeness Report — No Silent Gaps (${report.system}/${report.context})`,
    '',
    `> Read-only structural completeness report generated from Canonical Model v2 (\`canonicalSha256: ${sha}\`). Non-blocking (exit 0).`,
    '',
    ...renderSummaryTableMd(report.summary),
    ...renderNamedGapsMd(report.gaps),
    ...renderCommandsMatrixMd(report.matrices.commands),
    ...renderEventsMatrixMd(report.matrices.events),
    ...renderStateFieldsMatrixMd(report.matrices.stateFields),
    ...renderStoriesMatrixMd(report.matrices.stories),
    ...renderReadModelsMatrixMd(report.matrices.readModels),
    ...renderWaiversMatrixMd(report.matrices.waivers),
  ].join('\n');
}

export function renderCompletenessHumanV2(report) {
  const s = report.summary;
  const lines = [
    `[COMPLETENESS] ${report.system}/${report.context} (read-only, ${s.totalNamedGaps} named gap(s))`,
    `  commands    : ${s.commands.specified}/${s.commands.total} specified (${s.commands.coveragePct}%) | unspecified=${s.commands.unspecified}, unusedProduces=${s.commands.unusedProduces}`,
    `  events      : ${s.events.emitted}/${s.events.total} emitted (${s.events.coveragePct}%) | folded=${s.events.folded}, subscribed=${s.events.subscribed}, orphan=${s.events.orphan}`,
    `  stateFields : ${s.stateFields.active + s.stateFields.waived}/${s.stateFields.total} active/waived (${s.stateFields.coveragePct}%) | dead=${s.stateFields.dead}, writeOnly=${s.stateFields.writeOnly}, unwritten=${s.stateFields.unwritten}, waived=${s.stateFields.waived}`,
    `  stories     : ${s.stories.specified}/${s.stories.total - s.stories.deferred} specified (${s.stories.coveragePct}%) | narrativeOnly=${s.stories.narrativeOnly}, unplaced=${s.stories.unplaced}, waived=${s.stories.waived}, deferred=${s.stories.deferred}`,
    `  readModels  : ${s.readModels.withHttpRoute}/${s.readModels.total} with HTTP route (${s.readModels.coveragePct}%) | noHttpRoute=${s.readModels.withoutHttpRoute}, materialized=${s.readModels.materialized}`,
    `  waivers     : ${s.waivers.total} total (high=${s.waivers.highRisk}, medium=${s.waivers.mediumRisk}, low=${s.waivers.lowRisk})`,
    `  openDebt    : ${s.openDebt.total} total (openHotspots=${s.openDebt.openHotspots}, unverifiedExterns=${s.openDebt.unverifiedExterns}, undeclaredAuthz=${s.openDebt.undeclaredAuthzOperations})`,
  ];
  if (report.gaps.length > 0) {
    lines.push('  top gaps:');
    for (const g of report.gaps.slice(0, 15)) {
      lines.push(`    - [${g.severity}] (${g.category}) ${g.target} [owner: ${g.owner}]: ${g.detail}`);
    }
    if (report.gaps.length > 15) {
      lines.push(`    ... and ${report.gaps.length - 15} more (see JSON/Markdown output for full inventory)`);
    }
  }
  return lines.join('\n');
}

export function writeCompletenessReportFiles(report, { outJson = null, outMd = null } = {}) {
  const written = {};
  if (outJson) {
    const absJson = resolve(outJson);
    mkdirSync(dirname(absJson), { recursive: true });
    writeFileSync(absJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    written.outJson = absJson;
  }
  if (outMd) {
    const absMd = resolve(outMd);
    mkdirSync(dirname(absMd), { recursive: true });
    writeFileSync(absMd, renderCompletenessMarkdownV2(report), 'utf8');
    written.outMd = absMd;
  }
  return written;
}
