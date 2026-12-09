// Story relay edge derivation (human / system / notification), standard Feature/Epic grouping,
// lineage expansion, noise filtering, intra-cell causal ordering & non-silent diagnostics (#29).
import { findRationaleSourceEventsMismatch, isBareDerivedReadModelField } from '../../readmodel-rationale.mjs';

function uniqueSorted(items) {
  return [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function edgeSortKey(edge) {
  return [
    edge.fromStory, edge.toStory, edge.kind,
    edge.viaEvent, edge.viaReadModel, edge.channel,
  ].join('|');
}

function formatFilterSummary(filter) {
  if (!filter) return '';
  if (typeof filter === 'string') return filter;
  return Object.entries(filter).map(([k, v]) => `${k}=${v}`).join(', ');
}

function buildQueueChange({ actor, queueLabel, viaReadModel, delta, filter }) {
  if (!queueLabel && !filter && !delta) return null;
  const label = queueLabel || viaReadModel;
  const effDelta = delta || '+1';
  const filterText = formatFilterSummary(filter);
  const ownerPrefix = actor ? `${actor} 的 ` : '';
  const filterSuffix = filterText ? ` [${filterText}]` : '';
  return {
    label,
    actor: actor ?? null,
    delta: effDelta,
    filter: filter ?? null,
    summary: `${ownerPrefix}${label} (${effDelta})${filterSuffix}`,
  };
}

function expandEventKeys(events) {
  const set = new Set();
  for (const ev of events) {
    set.add(ev);
    if (ev.includes('.')) set.add(ev.split('.')[1]);
  }
  return set;
}

function findCommandsEmittingEvents(slice, events, domainCmdMap) {
  const evSet = expandEventKeys(events);
  const candidateCmds = slice.dispatchedCommands;
  const matched = [];
  for (const cmd of candidateCmds) {
    const info = domainCmdMap.get(cmd);
    if (info && [...info.emittedEvents].some(ev => evSet.has(ev))) {
      matched.push(cmd);
    }
  }
  return matched.length > 0 ? uniqueSorted(matched) : uniqueSorted(candidateCmds);
}

function resolveUpdatedFieldDetails(rm, fieldNames) {
  const fieldMap = new Map((rm?.fields ?? []).map(f => [f.name, f]));
  return fieldNames.map(name => ({
    field: name,
    source: fieldMap.get(name)?.source ?? null,
  }));
}

function matchTriggerEvent(trig, emittedEvents) {
  for (const fq of emittedEvents) {
    if (fq === trig || fq.split('.')[1] === trig) return fq;
  }
  return null;
}

function buildFeatureMeta(fromSlice, toSlice) {
  const fromFeature = fromSlice?.feature ?? null;
  const toFeature = toSlice?.feature ?? null;
  const fromEpic = fromSlice?.epic ?? null;
  const toEpic = toSlice?.epic ?? null;
  return {
    fromFeature,
    toFeature,
    fromEpic,
    toEpic,
    sameFeature: Boolean(fromFeature && fromFeature === toFeature),
  };
}

function buildDerivedSystemEdge(from, to, trig, matchedFq, idx) {
  const fromCommands = findCommandsEmittingEvents(from, [matchedFq], idx.domainCmdMap);
  return {
    id: `system:${from.name}->${to.name}:${matchedFq}`,
    kind: 'automated-policy',
    relayType: 'system',
    source: 'derived',
    confirmed: true,
    ...buildFeatureMeta(from, to),
    fromStory: from.name,
    toStory: to.name,
    viaEvent: trig,
    viaEvents: [matchedFq],
    viaReadModel: null,
    viaHttpRoutes: [],
    channel: null,
    actor: to.role,
    decision: null,
    filter: null,
    queueChange: null,
    lineage: {
      fromCommands,
      events: [matchedFq],
      readModel: null,
      updatedFields: [],
      viewer: null,
      decision: null,
      policyChain: {
        triggerEvent: matchedFq,
        policy: to.name,
        targetCommands: to.dispatchedCommands,
        resultingEvents: to.emittedEvents,
        updatedReadModels: to.updatedReadModels.map(u => u.name),
      },
      notification: null,
    },
  };
}

function buildDerivedHumanEdge({ from, to, rv, updated, idx }) {
  const effEvents = updated.events;
  const fromCommands = findCommandsEmittingEvents(from, effEvents, idx.domainCmdMap);
  const rm = idx.rmByName.get(rv.name);
  const actor = rv.actor || to.role || updated.rationale?.actor || null;
  const decision = rv.decision || updated.rationale?.decision || null;
  const confirmed = Boolean(rv.decision) || rv.confirmed === true;
  const queueChange = buildQueueChange({
    actor,
    queueLabel: rv.queueLabel,
    viaReadModel: rv.name,
    delta: rv.queueEffect,
    filter: rv.filter,
  });
  return {
    id: `human:${from.name}->${to.name}:${rv.name}`,
    kind: 'human-decision',
    relayType: 'human',
    source: 'derived',
    confirmed,
    ...buildFeatureMeta(from, to),
    fromStory: from.name,
    toStory: to.name,
    viaEvent: effEvents[0] ?? null,
    viaEvents: effEvents,
    viaReadModel: rv.name,
    viaHttpRoutes: updated.httpRoutes,
    channel: null,
    actor,
    decision,
    filter: rv.filter ?? null,
    queueChange,
    lineage: {
      fromCommands,
      events: effEvents,
      readModel: rv.name,
      updatedFields: resolveUpdatedFieldDetails(rm, updated.fields),
      viewer: {
        actor,
        when: rv.when ?? 'before-command',
        filter: rv.filter ?? null,
        queryOperation: rv.queryOperation ?? null,
        httpRoutes: updated.httpRoutes,
      },
      decision,
      policyChain: null,
      notification: null,
    },
  };
}

function collectPairDerivedEdges(from, to, { updatedRmMap, idx, pushEdge, filteredEdges }) {
  if (from.name === to.name) return;
  for (const trig of to.triggerEvents) {
    const matchedFq = matchTriggerEvent(trig, from.emittedEvents);
    if (matchedFq) pushEdge(buildDerivedSystemEdge(from, to, trig, matchedFq, idx));
  }
  for (const rv of to.readsViews) {
    const updated = updatedRmMap.get(rv.name);
    if (!updated) continue;
    if (rv.excludeFromRelay || rv.purpose === 'reload' || rv.purpose === 'display') {
      const reason = rv.excludeFromRelay ? 'excluded-by-flag' : `excluded-by-purpose:${rv.purpose}`;
      filteredEdges.push({ fromStory: from.name, toStory: to.name, viaReadModel: rv.name, reason });
      continue;
    }
    pushEdge(buildDerivedHumanEdge({ from, to, rv, updated, idx }));
  }
}

function resolveRelayEdgeKind(relKind) {
  if (relKind === 'system') return 'automated-policy';
  if (relKind === 'notification') return 'notification';
  return 'human-decision';
}

function resolveExplicitFromCommands(rel, fromSlice, events, domainCmdMap) {
  if (rel.from?.command) return [rel.from.command];
  return fromSlice ? findCommandsEmittingEvents(fromSlice, events, domainCmdMap) : [];
}

function buildExplicitPolicyChain(rel, toSlice, toStory, viaReadModel) {
  if (rel.kind !== 'system') return null;
  const targetCommands = rel.to?.command ? [rel.to.command] : (toSlice?.dispatchedCommands ?? []);
  const resultingEvents = rel.to?.event ? [rel.to.event] : (toSlice?.emittedEvents ?? []);
  const updatedReadModels = viaReadModel ? [viaReadModel] : (toSlice?.updatedReadModels?.map(u => u.name) ?? []);
  return {
    triggerEvent: rel.event ?? null,
    policy: rel.policy ?? toStory,
    targetCommands,
    resultingEvents,
    updatedReadModels,
  };
}

function buildExplicitNotification(rel, actor, viaReadModel) {
  if (rel.kind !== 'notification') return null;
  return {
    channel: rel.channel ?? null,
    actor,
    refreshMode: rel.refreshMode ?? null,
    reloadsViews: rel.reloadsViews ?? (viaReadModel ? [viaReadModel] : []),
  };
}

function buildExplicitViewer(rel, actor, viaReadModel, viaHttpRoutes) {
  if (!viaReadModel || rel.kind === 'system') return null;
  return {
    actor,
    when: rel.kind === 'notification' ? 'on-notification' : 'before-command',
    filter: rel.filter ?? null,
    queryOperation: null,
    httpRoutes: viaHttpRoutes,
  };
}

function resolveExplicitRelayContext(rel, sliceByName, idx) {
  const fromStory = rel.from?.story ?? null;
  const toStory = rel.to?.story ?? rel.actor ?? fromStory;
  const fromSlice = fromStory ? sliceByName.get(fromStory) ?? null : null;
  const toSlice = rel.to?.story ? sliceByName.get(rel.to.story) ?? null : null;
  const viaReadModel = rel.viaReadModel ?? rel.reloadsViews?.[0] ?? null;
  const viaHttpRoutes = viaReadModel ? (idx.rmRoutesByName.get(viaReadModel) ?? []) : [];
  const rm = viaReadModel ? idx.rmByName.get(viaReadModel) ?? null : null;
  return { fromStory, toStory, fromSlice, toSlice, viaReadModel, viaHttpRoutes, rm };
}

function resolveExplicitActorAndDecision(rel, toSlice, rm) {
  const actor = rel.actor || toSlice?.role || rm?.rationale?.actor || null;
  const fallbackDecision = rel.kind === 'human' ? rm?.rationale?.decision : null;
  const decision = rel.decision || fallbackDecision || null;
  return { actor, decision };
}

function resolveExplicitMatchedFields(rel, viaReadModel, rm, idx) {
  if (!rel.event || !viaReadModel) return [];
  const eventLineage = idx.lookupEventLineage(rel.event);
  const found = eventLineage?.readModels.find(r => r.name === viaReadModel);
  return resolveUpdatedFieldDetails(rm, found ? found.fields : []);
}

function buildExplicitRelayEdge(rel, sliceByName, idx) {
  const kind = resolveRelayEdgeKind(rel.kind);
  const rc = resolveExplicitRelayContext(rel, sliceByName, idx);
  const events = rel.event ? [rel.event] : [];
  const fromCommands = resolveExplicitFromCommands(rel, rc.fromSlice, events, idx.domainCmdMap);
  const { actor, decision } = resolveExplicitActorAndDecision(rel, rc.toSlice, rc.rm);
  const queueChange = buildQueueChange({
    actor, queueLabel: rel.queueLabel, viaReadModel: rc.viaReadModel, delta: rel.queueDelta, filter: rel.filter,
  });

  return {
    id: rel.id,
    kind,
    relayType: rel.kind,
    source: 'explicit-relay',
    confirmed: true,
    ...buildFeatureMeta(rc.fromSlice, rc.toSlice),
    fromStory: rc.fromStory,
    toStory: rc.toStory,
    viaEvent: rel.event ?? null,
    viaEvents: events,
    viaReadModel: rc.viaReadModel,
    viaHttpRoutes: rc.viaHttpRoutes,
    channel: rel.channel ?? null,
    actor,
    decision,
    filter: rel.filter ?? null,
    queueChange,
    lineage: {
      fromCommands,
      events,
      readModel: rc.viaReadModel,
      updatedFields: resolveExplicitMatchedFields(rel, rc.viaReadModel, rc.rm, idx),
      viewer: buildExplicitViewer(rel, actor, rc.viaReadModel, rc.viaHttpRoutes),
      decision,
      policyChain: buildExplicitPolicyChain(rel, rc.toSlice, rc.toStory, rc.viaReadModel),
      notification: buildExplicitNotification(rel, actor, rc.viaReadModel),
    },
  };
}

function detectAutomatedPolicySignals(slices, idx) {
  const signals = [];
  const sagas = idx.structures.sagas ?? [];
  if (sagas.length > 0) {
    signals.push(`sagas declared (${sagas.map(s => s.name).join(', ')})`);
  }
  const internalWriteStories = slices.filter(s => s.triggerKind === 'internal' && s.dispatchedCommands.length > 0);
  if (internalWriteStories.length > 0) {
    signals.push(`headless internal command stories (${internalWriteStories.map(s => s.name).join(', ')})`);
  }
  const crossAggRms = idx.readModels.filter(rm => {
    const aggs = new Set();
    if (rm.sourceAggregate) aggs.add(rm.sourceAggregate);
    for (const ev of rm.sourceEvents ?? []) {
      if (ev.includes('.')) aggs.add(ev.split('.')[0]);
    }
    return aggs.size > 1;
  });
  if (crossAggRms.length > 0) {
    signals.push(`cross-aggregate readModels (${crossAggRms.map(r => r.name).join(', ')})`);
  }
  const crossAggTimelines = (idx.structures.eventFlow?.timelines ?? []).filter(tl => {
    const aggs = new Set((tl.events ?? []).map(e => (e.fq?.includes('.') ? e.fq.split('.')[0] : null)).filter(Boolean));
    return aggs.size > 1;
  });
  if (crossAggTimelines.length > 0) {
    signals.push(`cross-aggregate eventFlow timelines (${crossAggTimelines.map(t => t.id).join(', ')})`);
  }
  return signals;
}

function indexUpdatedReadModelProducers(slices) {
  const updatedByRm = new Map();
  for (const s of slices) {
    for (const u of s.updatedReadModels) {
      if (!updatedByRm.has(u.name)) updatedByRm.set(u.name, []);
      updatedByRm.get(u.name).push(s.name);
    }
  }
  return updatedByRm;
}

function checkStoryMissingReadsViews(s, ctx) {
  const { readModels, coveredPairs, readByAnyStory, updatedByRm, diagnostics } = ctx;
  const storyAggs = new Set(s.dispatchedCommands.map(c => c.split('.')[0]));
  const declaredViews = new Set(s.readsViews.map(rv => rv.name));
  for (const rm of readModels) {
    if (rm.rationale?.actor !== s.role) continue;
    if (declaredViews.has(rm.name) || coveredPairs.has(`${s.name}|${rm.name}`)) continue;
    const sameAgg = Boolean(rm.sourceAggregate && storyAggs.has(rm.sourceAggregate));
    if (!sameAgg && readByAnyStory.has(rm.name)) continue;
    const producers = (updatedByRm.get(rm.name) ?? []).filter(p => p !== s.name);
    if (producers.length === 0) continue;
    diagnostics.push({
      code: 'FM_POSSIBLE_MISSING_READS_VIEW',
      severity: 'warning',
      target: `${s.name}->${rm.name}`,
      message: `story "${s.name}" (role ${s.role}) does not declare readsViews "${rm.name}", although rationale.actor is "${s.role}" and it is updated by [${producers.join(', ')}]`,
    });
  }
}

function collectMissingReadsViewDiagnostics(slices, edges, idx, diagnostics) {
  const coveredPairs = new Set(
    edges.filter(e => e.viaReadModel).map(e => `${e.toStory}|${e.viaReadModel}`),
  );
  const readByAnyStory = new Set(slices.flatMap(s => s.readsViews.map(rv => rv.name)));
  const updatedByRm = indexUpdatedReadModelProducers(slices);
  const ctx = { readModels: idx.readModels, coveredPairs, readByAnyStory, updatedByRm, diagnostics };
  for (const s of slices) {
    if (s.dispatchedCommands.length > 0) checkStoryMissingReadsViews(s, ctx);
  }
}

function collectReadModelLineageDiagnostics(readModels, diagnostics) {
  for (const rm of readModels) {
    for (const f of rm.fields ?? []) {
      if (isBareDerivedReadModelField(f)) {
        diagnostics.push({
          code: 'FM_BARE_DERIVED_FIELD',
          severity: 'warning',
          target: `${rm.name}.${f.name}`,
          message: `readModel "${rm.name}" field "${f.name}" uses bare "derived" without formula, inputs, or examples`,
        });
      }
    }
    const mismatch = findRationaleSourceEventsMismatch(rm);
    if (mismatch) {
      diagnostics.push({
        code: 'FM_RATIONALE_SOURCE_EVENTS_MISMATCH',
        severity: 'warning',
        target: rm.name,
        message: `readModel "${rm.name}" rationale.sourceEvents mismatches sourceEvents (onlyInRationale=[${mismatch.onlyInRationale.join(', ')}], onlyInSourceEvents=[${mismatch.onlyInSourceEvents.join(', ')}])`,
      });
    }
  }
}

function resolveAutomatedPolicyStatus(slices, automatedCount, idx, diagnostics) {
  if (automatedCount > 0) return 'declared';
  if (idx.structures.noAutomatedPolicies === true) return 'confirmed-none';
  const signals = detectAutomatedPolicySignals(slices, idx);
  if (signals.length > 0) {
    diagnostics.push({
      code: 'FM_UNDECLARED_AUTOMATED_POLICY',
      severity: 'warning',
      target: 'automated-policies',
      message: `0 automated policy edges derived despite cross-aggregate/policy signals: ${signals.join('; ')}. Declare event-triggered policy behaviors or explicit relays (kind: system).`,
    });
    return 'suspected-missing';
  }
  diagnostics.push({
    code: 'FM_NO_AUTOMATED_POLICY_SIGNAL',
    severity: 'info',
    target: 'automated-policies',
    message: '0 automated policy edges; no sagas, headless internal command stories, or cross-aggregate causal signals detected (set noAutomatedPolicies: true to confirm explicitly).',
  });
  return 'no-signal';
}

function collectRelayAndLineageDiagnostics(slices, edges, idx) {
  const diagnostics = [];
  const automatedCount = edges.filter(e => e.kind === 'automated-policy').length;
  const automatedPolicyStatus = resolveAutomatedPolicyStatus(slices, automatedCount, idx, diagnostics);
  collectReadModelLineageDiagnostics(idx.readModels, diagnostics);
  collectMissingReadsViewDiagnostics(slices, edges, idx, diagnostics);

  for (const e of edges) {
    if (e.kind === 'human-decision' && !e.confirmed) {
      diagnostics.push({
        code: 'FM_UNCONFIRMED_HUMAN_EDGE',
        severity: 'info',
        target: `${e.fromStory}->${e.toStory}:${e.viaReadModel}`,
        message: `human-decision edge "${e.fromStory} -> ${e.toStory}" via "${e.viaReadModel}" has no explicit decision/confirmation on readsViews`,
      });
    }
  }

  return { diagnostics, automatedPolicyStatus };
}

function compareEventCoords(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  if (a.sequence !== b.sequence) return a.sequence - b.sequence;
  return a.step - b.step;
}

function buildCausalGraph(slices, edges) {
  const byName = new Map(slices.map(s => [s.name, s]));
  const inDegree = new Map(slices.map(s => [s.name, 0]));
  const adj = new Map(slices.map(s => [s.name, new Set()]));
  for (const e of edges) {
    if (e.fromStory === e.toStory || !byName.has(e.fromStory) || !byName.has(e.toStory)) continue;
    const fromSlice = byName.get(e.fromStory);
    const toSlice = byName.get(e.toStory);
    if (fromSlice.firstEventCoord && toSlice.firstEventCoord && compareEventCoords(fromSlice.firstEventCoord, toSlice.firstEventCoord) > 0) {
      continue;
    }
    if (!adj.get(e.fromStory).has(e.toStory)) {
      adj.get(e.fromStory).add(e.toStory);
      inDegree.set(e.toStory, inDegree.get(e.toStory) + 1);
    }
  }
  return { byName, inDegree, adj };
}

export function orderStoriesCausally(slices, stageStoryNames, edges) {
  if (slices.length <= 1) return [...slices];
  const stageRank = new Map(stageStoryNames.map((name, i) => [name, i]));
  const compareBase = (a, b) =>
    compareEventCoords(a.firstEventCoord, b.firstEventCoord)
    || ((stageRank.get(a.name) ?? 0) - (stageRank.get(b.name) ?? 0))
    || a.name.localeCompare(b.name);

  const { byName, inDegree, adj } = buildCausalGraph(slices, edges);
  const ready = slices.filter(s => inDegree.get(s.name) === 0).sort(compareBase);
  const ordered = [];
  const emitted = new Set();

  while (ready.length > 0) {
    const cur = ready.shift();
    ordered.push(cur);
    emitted.add(cur.name);
    for (const nextName of adj.get(cur.name)) {
      const deg = inDegree.get(nextName) - 1;
      inDegree.set(nextName, deg);
      if (deg === 0) {
        ready.push(byName.get(nextName));
        ready.sort(compareBase);
      }
    }
  }

  if (ordered.length < slices.length) {
    const rest = slices.filter(s => !emitted.has(s.name)).sort(compareBase);
    ordered.push(...rest);
  }
  return ordered;
}

export function buildRelayGraph(slices, idx) {
  const edgeMap = new Map();
  const filteredEdges = [];
  const pushEdge = edge => {
    const key = edgeSortKey(edge);
    if (!edgeMap.has(key) || edge.source === 'explicit-relay') {
      edgeMap.set(key, edge);
    }
  };

  for (const from of slices) {
    const updatedRmMap = new Map(from.updatedReadModels.map(rm => [rm.name, rm]));
    const ctx = { updatedRmMap, idx, pushEdge, filteredEdges };
    for (const to of slices) {
      collectPairDerivedEdges(from, to, ctx);
    }
  }

  const sliceByName = new Map(slices.map(s => [s.name, s]));
  for (const rel of idx.structures.relays ?? []) {
    pushEdge(buildExplicitRelayEdge(rel, sliceByName, idx));
  }

  const edges = [...edgeMap.values()].sort((a, b) => edgeSortKey(a).localeCompare(edgeSortKey(b)));
  const { diagnostics, automatedPolicyStatus } = collectRelayAndLineageDiagnostics(slices, edges, idx);
  return { edges, filteredEdges, diagnostics, automatedPolicyStatus };
}
