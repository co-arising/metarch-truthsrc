// Generic Role x Stage Feature Map, Cross-Story Wiring, Screen Spec & Demo Acceptance engine (#20, #21).
// Works deterministically over any co-arising 2.0 Canonical Model without domain-specific hardcoding.
import { deriveStoryHttpRoutes, toSlug } from './codegen/onion-routes.mjs';
import { whereReadByEventV2 } from './query-cli.mjs';
import { buildScreenSpec } from './feature-map/_internal/render.mjs';
import { buildRelayGraph, orderStoriesCausally } from './feature-map/_internal/relay-edges.mjs';

export {
  buildDemoAcceptanceReportV2,
  renderDemoAcceptanceMarkdownV2,
  renderFeatureMapHtmlV2,
  renderFeatureMapHumanV2,
  renderFeatureMapMarkdownV2,
  writeFeatureMapFiles,
} from './feature-map/_internal/render.mjs';

function uniqueSorted(items) {
  return [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function uniqueOrdered(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function addMapSetEntry(map, key, val) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(val);
}

function recordDomainRuleActions(entry, aggName, actions) {
  for (const act of actions) {
    if (act.kind === 'emit' && act.modality === 'SHALL' && act.event) {
      entry.emittedEvents.add(`${aggName}.${act.event}`);
    }
    if (act.kind === 'reject' && act.code) entry.rejectCodes.add(act.code);
  }
}

function buildDomainCommandMap(behaviors) {
  const map = new Map();
  for (const beh of behaviors) {
    if (beh.layer !== 'domain') continue;
    const [aggName, targetCmd] = String(beh.target).split('.');
    for (const rule of beh.rules) {
      const cmdName = rule.command ?? targetCmd;
      const key = `${aggName}.${cmdName}`;
      if (!map.has(key)) map.set(key, { emittedEvents: new Set(), rejectCodes: new Set() });
      recordDomainRuleActions(map.get(key), aggName, rule.actions);
    }
  }
  return map;
}

function buildEventCoordMap(eventFlow) {
  const byFq = new Map();
  const byShort = new Map();
  for (const tl of eventFlow?.timelines ?? []) {
    for (const ev of tl.events ?? []) {
      const coord = {
        timelineId: tl.id,
        sequence: Number(ev.sequence ?? 0),
        step: Number(ev.step ?? 0),
      };
      if (ev.fq) byFq.set(ev.fq, coord);
      if (ev.event) byShort.set(ev.event, coord);
    }
  }
  return { byFq, byShort };
}

function countTokenOverlap(rmName, routeLabel) {
  const rmTokens = new Set(toSlug(rmName).split('-').filter(t => t !== 'view'));
  let hits = 0;
  for (const t of toSlug(routeLabel).split('-')) {
    if (rmTokens.has(t)) hits += 1;
  }
  return hits;
}

function extractReadsViewName(entry) {
  return typeof entry === 'string' ? entry : entry.view;
}

function collectStoryFallbackRmRoutes(stories, routesByStory) {
  const fallbackByRm = new Map();
  for (const st of stories) {
    const attachedViews = [
      ...(st.views ?? []),
      ...(st.readsViews ?? []).map(extractReadsViewName),
    ].filter(Boolean);
    for (const r of routesByStory.get(st.name) ?? []) {
      if (r.method !== 'GET' && r.portName !== st.queryPort) continue;
      for (const v of attachedViews) addMapSetEntry(fallbackByRm, v, `${r.method} ${r.path}`);
    }
  }
  return fallbackByRm;
}

function resolveReadModelRoutesMap(canonical, storyRoutes, portOpMap) {
  const exactByRm = new Map();
  const routesByStory = new Map();
  for (const r of storyRoutes) {
    const op = portOpMap.get(r.operation);
    const ret = op?.returnsResolvedType?.typeName ?? op?.returns;
    if (ret) addMapSetEntry(exactByRm, ret, `${r.method} ${r.path}`);
    if (!routesByStory.has(r.storyName)) routesByStory.set(r.storyName, []);
    routesByStory.get(r.storyName).push(r);
  }
  const storyFallbackByRm = collectStoryFallbackRmRoutes(canonical.structures?.stories ?? [], routesByStory);
  const allNames = new Set([...exactByRm.keys(), ...storyFallbackByRm.keys()]);
  const out = new Map();
  for (const rmName of allNames) {
    const exact = [...(exactByRm.get(rmName) ?? [])].sort((a, b) => a.localeCompare(b));
    if (exact.length > 0) {
      out.set(rmName, exact);
      continue;
    }
    const fallback = [...(storyFallbackByRm.get(rmName) ?? [])].sort((a, b) =>
      countTokenOverlap(rmName, b) - countTokenOverlap(rmName, a) || a.localeCompare(b));
    out.set(rmName, fallback);
  }
  return out;
}

function buildContextIndexes(canonical) {
  const structures = canonical.structures ?? {};
  const behaviors = canonical.behaviors ?? [];
  const stories = structures.stories ?? [];
  const readModels = structures.readModels ?? [];
  const storyRoutes = deriveStoryHttpRoutes(canonical);
  const portOpMap = new Map();
  for (const port of structures.ports ?? []) {
    for (const op of port.operations ?? []) portOpMap.set(`${port.name}.${op.name}`, op);
  }
  const routesByStory = new Map();
  for (const r of storyRoutes) {
    if (!routesByStory.has(r.storyName)) routesByStory.set(r.storyName, []);
    routesByStory.get(r.storyName).push(r);
  }
  const appBehByStory = new Map();
  for (const beh of behaviors) {
    if (beh.layer === 'application') appBehByStory.set(beh.target, beh);
  }
  const rmByName = new Map(readModels.map(rm => [rm.name, rm]));
  const rmRoutesByName = resolveReadModelRoutesMap(canonical, storyRoutes, portOpMap);
  const domainCmdMap = buildDomainCommandMap(behaviors);
  const eventCoords = buildEventCoordMap(structures.eventFlow);
  const eventLineageCache = new Map();
  const lookupEventLineage = fqEvent => {
    if (!eventLineageCache.has(fqEvent)) {
      eventLineageCache.set(fqEvent, whereReadByEventV2(canonical, fqEvent).matches[0] ?? null);
    }
    return eventLineageCache.get(fqEvent);
  };
  return {
    structures, stories, readModels, portOpMap, routesByStory,
    appBehByStory, rmByName, rmRoutesByName, domainCmdMap, eventCoords, lookupEventLineage,
  };
}

function collectTriggerAndDispatch(story, beh) {
  const triggerEvents = [];
  const dispatched = [...(story.dispatches ?? [])];
  if (beh) {
    for (const rule of beh.rules) {
      if (rule.triggerKind === 'event') triggerEvents.push(rule.when ?? rule.command);
      for (const act of rule.actions) {
        if (act.kind === 'dispatch') dispatched.push(act.target);
      }
    }
  }
  return {
    triggerEvents: uniqueSorted(triggerEvents),
    dispatchedCommands: uniqueSorted(dispatched),
  };
}

function extractRouteFormFields(route, story, opDef) {
  const forbidden = new Set([
    ...(opDef?.forbiddenUntrustedFields ?? []),
    ...(opDef?.authz?.bindPrincipal ?? []),
  ]);
  const rawParams = opDef?.parameters?.length ? opDef.parameters : (story.parameters ?? []);
  const formFields = [];
  for (const p of rawParams) {
    if (forbidden.has(p.name)) continue;
    formFields.push({
      name: p.name,
      type: p.type,
      required: !String(p.type).startsWith('Optional<'),
    });
  }
  return {
    method: route.method,
    path: route.path,
    operation: route.operation,
    callerKind: route.callerKind,
    allowedRoles: route.authz?.allowedRoles ?? [],
    formFields,
    forbiddenUntrustedFields: uniqueSorted([...forbidden]),
  };
}

function resolveStoryRole(story, httpRoutes, triggerEvents) {
  if (story.role) return story.role;
  for (const r of httpRoutes) {
    if (r.allowedRoles.length > 0) return r.allowedRoles[0];
  }
  if (triggerEvents.length > 0) return 'System';
  return 'Unspecified';
}

function resolveTriggerKind(httpRoutes, triggerEvents, story) {
  if (httpRoutes.length > 0) return 'http';
  if (triggerEvents.length > 0) return 'event';
  if (/scheduler/iu.test(story.role ?? '')) return 'scheduler';
  return 'internal';
}

function compareCoords(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  if (a.sequence !== b.sequence) return a.sequence - b.sequence;
  return a.step - b.step;
}

function pickEarliestCoord(emittedEvents, eventCoords) {
  let best = null;
  for (const fq of emittedEvents) {
    const coord = eventCoords.byFq.get(fq) ?? eventCoords.byShort.get(fq.split('.')[1]) ?? null;
    if (coord && compareCoords(coord, best) < 0) best = coord;
  }
  return best;
}

const RICH_VIEW_REF_KEYS = [
  'actor', 'when', 'decision', 'filter',
  'queueLabel', 'queueEffect', 'queryOperation', 'purpose',
  'excludeFromRelay', 'confirmed',
];

function buildViewRef(rawEntry, idx) {
  const isRich = typeof rawEntry === 'object';
  const viewName = isRich ? rawEntry.view : String(rawEntry);
  const rm = idx.rmByName.get(viewName);
  const out = {
    name: viewName,
    httpRoutes: idx.rmRoutesByName.get(viewName) ?? [],
    rationale: rm?.rationale ?? null,
  };
  if (!isRich) return out;
  for (const k of RICH_VIEW_REF_KEYS) {
    if (rawEntry[k] !== undefined) out[k] = rawEntry[k];
  }
  return out;
}

function collectUpdatedReadModels(emittedEvents, idx) {
  const byName = new Map();
  for (const ev of emittedEvents) {
    const lineage = idx.lookupEventLineage(ev);
    if (!lineage) continue;
    for (const rm of lineage.readModels) {
      if (!byName.has(rm.name)) {
        byName.set(rm.name, {
          name: rm.name,
          fields: new Set(rm.fields),
          events: new Set([ev]),
          httpRoutes: idx.rmRoutesByName.get(rm.name) ?? rm.httpRoutes,
          rationale: rm.rationale,
        });
      } else {
        const entry = byName.get(rm.name);
        entry.events.add(ev);
        for (const f of rm.fields) entry.fields.add(f);
      }
    }
  }
  return [...byName.values()]
    .map(v => ({
      ...v,
      fields: uniqueSorted([...v.fields]),
      events: uniqueSorted([...v.events]),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function buildStorySlice(story, idx) {
  const beh = idx.appBehByStory.get(story.name) ?? null;
  const { triggerEvents, dispatchedCommands } = collectTriggerAndDispatch(story, beh);
  const rawRoutes = idx.routesByStory.get(story.name) ?? [];
  const httpRoutes = rawRoutes.map(r => extractRouteFormFields(r, story, idx.portOpMap.get(r.operation)));
  const emittedSet = new Set();
  const rejectSet = new Set();
  for (const cmd of dispatchedCommands) {
    const info = idx.domainCmdMap.get(cmd);
    if (!info) continue;
    for (const ev of info.emittedEvents) emittedSet.add(ev);
    for (const rej of info.rejectCodes) rejectSet.add(rej);
  }
  const emittedEvents = uniqueSorted([...emittedSet]);
  const rejectCodes = uniqueSorted([...rejectSet]);
  const updatedReadModels = collectUpdatedReadModels(emittedEvents, idx);
  const role = resolveStoryRole(story, httpRoutes, triggerEvents);
  return {
    name: story.name,
    role,
    goal: story.goal ?? '',
    soThat: story.soThat ?? '',
    ...(story.epic ? { epic: story.epic } : {}),
    ...(story.feature ? { feature: story.feature } : {}),
    triggerKind: resolveTriggerKind(httpRoutes, triggerEvents, story),
    triggerEvents,
    readsViews: (story.readsViews ?? []).map(v => buildViewRef(v, idx)),
    views: (story.views ?? []).map(v => buildViewRef(v, idx)),
    httpRoutes,
    dispatchedCommands,
    emittedEvents,
    rejectCodes,
    updatedReadModels,
    firstEventCoord: pickEarliestCoord(emittedEvents, idx.eventCoords),
  };
}

function inferStageTimeline(storyNames, sliceByName) {
  const counts = new Map();
  for (const sName of storyNames) {
    const tl = sliceByName.get(sName)?.firstEventCoord?.timelineId;
    if (tl) counts.set(tl, (counts.get(tl) ?? 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [tl, count] of counts) {
    if (count > bestCount) {
      best = tl;
      bestCount = count;
    }
  }
  return best;
}

function resolveTimelineSource(explicitTimeline, inferredTimeline) {
  if (explicitTimeline) return 'explicit';
  if (inferredTimeline) return 'inferred';
  return 'unaligned';
}

function buildJourneyStages(journeys, sliceByName, placedStories) {
  const stages = [];
  for (const j of journeys) {
    for (const st of j.stages ?? []) {
      const storyNames = (st.stories ?? []).filter(s => sliceByName.has(s));
      for (const s of storyNames) placedStories.add(s);
      const inferred = st.timeline ? null : inferStageTimeline(storyNames, sliceByName);
      stages.push({
        id: toSlug(`${j.id}-${st.name}`),
        name: st.name,
        journeyId: j.id,
        journeyName: j.name,
        timeline: st.timeline ?? inferred ?? null,
        timelineSource: resolveTimelineSource(st.timeline, inferred),
        storyNames,
      });
    }
  }
  return stages;
}

function buildTimelineStages(timelines, sliceByName, placedStories) {
  const stages = [];
  for (const tl of timelines) {
    const storyNames = [];
    for (const slice of sliceByName.values()) {
      if (slice.firstEventCoord?.timelineId === tl.id) {
        storyNames.push(slice.name);
        placedStories.add(slice.name);
      }
    }
    stages.push({
      id: tl.id,
      name: tl.name ?? tl.id,
      journeyId: null,
      journeyName: null,
      timeline: tl.id,
      timelineSource: 'event-flow',
      storyNames,
    });
  }
  return stages;
}

function buildStages(idx, sliceByName) {
  const journeys = idx.structures.journeys ?? [];
  const timelines = idx.structures.eventFlow?.timelines ?? [];
  const placedStories = new Set();
  let stages;

  if (journeys.length > 0) {
    stages = buildJourneyStages(journeys, sliceByName, placedStories);
  } else if (timelines.length > 0) {
    stages = buildTimelineStages(timelines, sliceByName, placedStories);
  } else {
    const allNames = [...sliceByName.keys()];
    for (const s of allNames) placedStories.add(s);
    stages = [{
      id: 'core',
      name: 'Core',
      journeyId: null,
      journeyName: null,
      timeline: null,
      timelineSource: 'default',
      storyNames: allNames,
    }];
  }

  const unplaced = [...sliceByName.keys()].filter(s => !placedStories.has(s));
  if (unplaced.length > 0) {
    stages.push({
      id: 'unplaced',
      name: 'Unplaced',
      journeyId: null,
      journeyName: null,
      timeline: null,
      timelineSource: 'unplaced',
      storyNames: unplaced,
    });
  }
  return stages;
}

function pickBestReadBackModel(updatedReadModels) {
  const withRoute = updatedReadModels.filter(rm => rm.httpRoutes.length > 0);
  if (withRoute.length === 0) return null;
  return [...withRoute].sort((a, b) =>
    countTokenOverlap(b.name, b.httpRoutes[0]) - countTokenOverlap(a.name, a.httpRoutes[0])
    || a.name.localeCompare(b.name))[0];
}

function buildDemoStep(stage, slice, stepNo) {
  const writeRouteObj = slice.httpRoutes.find(r => r.method !== 'GET') ?? null;
  const rmWithRoute = pickBestReadBackModel(slice.updatedReadModels);
  const chosenRm = rmWithRoute ?? slice.updatedReadModels[0] ?? null;

  let blockReason = null;
  if (!writeRouteObj) blockReason = 'no-write-http-route';
  else if (!chosenRm) blockReason = 'no-updated-readmodel';
  else if (!rmWithRoute) blockReason = 'no-readback-http-route';

  return {
    stepNo,
    stageId: stage.id,
    stageName: stage.name,
    role: slice.role,
    story: slice.name,
    writeRoute: writeRouteObj ? `${writeRouteObj.method} ${writeRouteObj.path}` : null,
    writeCommands: slice.dispatchedCommands,
    expectedEvents: slice.emittedEvents,
    readBackModel: chosenRm?.name ?? null,
    readBackRoute: rmWithRoute?.httpRoutes[0] ?? null,
    rationale: chosenRm?.rationale ?? null,
    runnable: blockReason === null,
    blockReason,
  };
}

function buildDemoPlan(stages, sliceByName, edges) {
  const steps = [];
  let stepNo = 1;
  for (const stage of stages) {
    const stageSlices = orderStoriesCausally(stage.storyNames.map(s => sliceByName.get(s)), stage.storyNames, edges);
    for (const slice of stageSlices) {
      if (slice.dispatchedCommands.length === 0) continue;
      steps.push(buildDemoStep(stage, slice, stepNo));
      stepNo += 1;
    }
  }
  return steps;
}

function buildStageOrderedTimeline(stages, sliceByName, edges) {
  let globalOrder = 0;
  const stageOrderedSlices = [];
  const enrichedStages = stages.map((stage, stageIdx) => {
    const rawStageSlices = stage.storyNames
      .map(name => sliceByName.get(name))
      .filter(Boolean);
    const ordered = orderStoriesCausally(rawStageSlices, stage.storyNames, edges);
    const annotated = ordered.map((slice, idx) => {
      globalOrder += 1;
      const stageOrder = idx + 1;
      const stepLabel = `${stageIdx + 1}.${stageOrder}`;
      return {
        ...slice,
        stageOrder,
        globalOrder,
        stepLabel,
      };
    });
    stageOrderedSlices.push(annotated);
    return {
      ...stage,
      orderedStories: annotated.map(s => ({
        story: s.name,
        role: s.role,
        stageOrder: s.stageOrder,
        globalOrder: s.globalOrder,
        stepLabel: s.stepLabel,
      })),
    };
  });
  return { enrichedStages, stageOrderedSlices };
}

export function buildFeatureMapV2(canonical) {
  const model = canonical ?? {};
  const idx = buildContextIndexes(model);
  const slices = idx.stories.map(st => buildStorySlice(st, idx));
  const sliceByName = new Map(slices.map(s => [s.name, s]));
  const rawStages = buildStages(idx, sliceByName);
  const declaredRoles = (idx.structures.roles ?? []).map(r => r.name);
  const roles = uniqueOrdered([...declaredRoles, ...slices.map(s => s.role)]);
  const { edges, filteredEdges, diagnostics, automatedPolicyStatus } = buildRelayGraph(slices, idx);
  const { enrichedStages: stages, stageOrderedSlices } = buildStageOrderedTimeline(rawStages, sliceByName, edges);

  const matrix = roles.map(role => ({
    role,
    cells: stages.map((stage, stageIdx) => {
      const cellSlices = stageOrderedSlices[stageIdx].filter(s => s.role === role);
      return {
        role,
        stageId: stage.id,
        stageName: stage.name,
        timeline: stage.timeline,
        stories: cellSlices,
        empty: cellSlices.length === 0,
      };
    }),
  }));

  const demoPlan = buildDemoPlan(stages, sliceByName, edges);
  const screenSpec = buildScreenSpec(matrix, idx);

  let totalCells = 0;
  let populatedCells = 0;
  for (const row of matrix) {
    for (const cell of row.cells) {
      totalCells += 1;
      if (!cell.empty) populatedCells += 1;
    }
  }

  return {
    schemaVersion: 'co-arising.feature-map/v1',
    system: model.system ?? 'unknown',
    context: model.context ?? 'core',
    canonicalSha256: model.canonicalSha256 ?? null,
    summary: {
      roleCount: roles.length,
      stageCount: stages.length,
      totalCells,
      populatedCells,
      emptyCells: totalCells - populatedCells,
      storyCount: slices.length,
      automatedEdges: edges.filter(e => e.kind === 'automated-policy').length,
      humanDecisionEdges: edges.filter(e => e.kind === 'human-decision').length,
      notificationEdges: edges.filter(e => e.kind === 'notification').length,
      sameFeatureEdges: edges.filter(e => e.sameFeature).length,
      filteredNoiseEdges: filteredEdges.length,
      diagnosticCount: diagnostics.length,
      automatedPolicyStatus,
      demoStepCount: demoPlan.length,
      runnableDemoSteps: demoPlan.filter(s => s.runnable).length,
      blockedDemoSteps: demoPlan.filter(s => !s.runnable).length,
      screenCount: screenSpec.length,
    },
    roles,
    stages,
    matrix,
    edges,
    filteredEdges,
    diagnostics,
    demoPlan,
    screenSpec,
  };
}
