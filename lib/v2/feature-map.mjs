// Generic Role x Stage Feature Map, Cross-Story Wiring, Screen Spec & Demo Acceptance engine (#20, #21).
// Works deterministically over any co-arising 2.0 Canonical Model without domain-specific hardcoding.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { deriveStoryHttpRoutes, toSlug } from './codegen/onion-routes.mjs';
import { whereReadByEventV2 } from './query-cli.mjs';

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

function sanitizeMermaidId(raw) {
  return String(raw).replace(/[^A-Za-z0-9_]/gu, '_');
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

function collectStoryFallbackRmRoutes(stories, routesByStory) {
  const fallbackByRm = new Map();
  for (const st of stories) {
    const attachedViews = [...(st.views ?? []), ...(st.readsViews ?? [])];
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

function buildViewRef(viewName, idx) {
  const rm = idx.rmByName.get(viewName);
  return {
    name: viewName,
    httpRoutes: idx.rmRoutesByName.get(viewName) ?? [],
    rationale: rm?.rationale ?? null,
  };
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
          httpRoutes: idx.rmRoutesByName.get(rm.name) ?? rm.httpRoutes,
          rationale: rm.rationale,
        });
      } else {
        for (const f of rm.fields) byName.get(rm.name).fields.add(f);
      }
    }
  }
  return [...byName.values()]
    .map(v => ({ ...v, fields: uniqueSorted([...v.fields]) }))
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
  return {
    name: story.name,
    role: resolveStoryRole(story, httpRoutes, triggerEvents),
    goal: story.goal ?? '',
    soThat: story.soThat ?? '',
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

function edgeSortKey(edge) {
  return `${edge.fromStory}|${edge.toStory}|${edge.kind}|${edge.viaEvent ?? ''}|${edge.viaReadModel ?? ''}`;
}

function collectPairEdges(from, to, { emittedSet, emittedShortSet, updatedRmMap, pushEdge }) {
  for (const trig of to.triggerEvents) {
    if (emittedSet.has(trig) || emittedShortSet.has(trig)) {
      pushEdge({
        kind: 'automated-policy',
        fromStory: from.name,
        viaEvent: trig,
        toStory: to.name,
      });
    }
  }
  if (to.name === from.name) return;
  for (const rv of to.readsViews) {
    const updated = updatedRmMap.get(rv.name);
    if (updated) {
      pushEdge({
        kind: 'human-decision',
        fromStory: from.name,
        viaReadModel: rv.name,
        viaHttpRoutes: updated.httpRoutes,
        toStory: to.name,
      });
    }
  }
}

function buildCrossStoryEdges(slices) {
  const edges = [];
  const seen = new Set();
  const pushEdge = edge => {
    const key = edgeSortKey(edge);
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(edge);
  };

  for (const from of slices) {
    const emittedSet = new Set(from.emittedEvents);
    const emittedShortSet = new Set(from.emittedEvents.map(e => e.split('.')[1]));
    const updatedRmMap = new Map(from.updatedReadModels.map(rm => [rm.name, rm]));
    const ctx = { emittedSet, emittedShortSet, updatedRmMap, pushEdge };
    for (const to of slices) {
      collectPairEdges(from, to, ctx);
    }
  }
  return edges.sort((a, b) => edgeSortKey(a).localeCompare(edgeSortKey(b)));
}

function sortSlicesChronologically(slices) {
  return [...slices].sort((a, b) =>
    compareCoords(a.firstEventCoord, b.firstEventCoord) || a.name.localeCompare(b.name));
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

function buildDemoPlan(stages, sliceByName) {
  const steps = [];
  let stepNo = 1;
  for (const stage of stages) {
    const stageSlices = sortSlicesChronologically(stage.storyNames.map(s => sliceByName.get(s)));
    for (const slice of stageSlices) {
      if (slice.dispatchedCommands.length === 0) continue;
      steps.push(buildDemoStep(stage, slice, stepNo));
      stepNo += 1;
    }
  }
  return steps;
}

function buildScreenSpec(matrix, idx) {
  const screens = [];
  for (const row of matrix) {
    for (const cell of row.cells) {
      if (cell.empty) continue;
      const viewNames = uniqueOrdered(cell.stories.flatMap(s => [
        ...s.readsViews.map(v => v.name),
        ...s.views.map(v => v.name),
        ...s.updatedReadModels.map(v => v.name),
      ]));
      const readModels = viewNames.map(name => {
        const rm = idx.rmByName.get(name);
        return {
          name,
          httpRoutes: idx.rmRoutesByName.get(name) ?? [],
          rationale: rm?.rationale ?? null,
          fields: (rm?.fields ?? []).map(f => ({
            name: f.name,
            type: f.type,
            sensitivity: f.sensitivity ?? 'none',
          })),
        };
      });
      const actions = cell.stories.flatMap(s => s.httpRoutes.map(r => ({
        story: s.name,
        method: r.method,
        path: r.path,
        operation: r.operation,
        formFields: r.formFields,
        forbiddenUntrustedFields: r.forbiddenUntrustedFields,
        rejectCodes: s.rejectCodes,
        refreshesViews: s.updatedReadModels.map(u => u.name),
      })));
      screens.push({
        screenId: `${toSlug(cell.role)}-${toSlug(cell.stageId)}`,
        role: cell.role,
        stageId: cell.stageId,
        stageName: cell.stageName,
        timeline: cell.timeline,
        stories: cell.stories.map(s => s.name),
        readModels,
        actions,
      });
    }
  }
  return screens;
}

export function buildFeatureMapV2(canonical) {
  const model = canonical ?? {};
  const idx = buildContextIndexes(model);
  const slices = idx.stories.map(st => buildStorySlice(st, idx));
  const sliceByName = new Map(slices.map(s => [s.name, s]));
  const stages = buildStages(idx, sliceByName);
  const declaredRoles = (idx.structures.roles ?? []).map(r => r.name);
  const roles = uniqueOrdered([...declaredRoles, ...slices.map(s => s.role)]);

  const matrix = roles.map(role => ({
    role,
    cells: stages.map(stage => {
      const cellSlices = sortSlicesChronologically(
        stage.storyNames
          .map(name => sliceByName.get(name))
          .filter(s => s.role === role),
      );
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

  const edges = buildCrossStoryEdges(slices);
  const demoPlan = buildDemoPlan(stages, sliceByName);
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
      demoStepCount: demoPlan.length,
      runnableDemoSteps: demoPlan.filter(s => s.runnable).length,
      blockedDemoSteps: demoPlan.filter(s => !s.runnable).length,
      screenCount: screenSpec.length,
    },
    roles,
    stages,
    matrix,
    edges,
    demoPlan,
    screenSpec,
  };
}

function makeBlankEvaluation(planStep, status, note) {
  return {
    ...planStep,
    status,
    writtenPayload: null,
    writeStatus: null,
    readBackStatus: null,
    readBackSnapshot: null,
    expected: null,
    actual: null,
    note,
  };
}

export function buildDemoAcceptanceReportV2(featureMap, stepResults = []) {
  const resultsByStep = new Map(stepResults.map(r => [r.stepNo, r]));
  const evaluated = [];
  let stoppedAtStep = null;

  for (const planStep of featureMap.demoPlan) {
    if (stoppedAtStep !== null) {
      evaluated.push(makeBlankEvaluation(planStep, 'SKIPPED_AFTER_FAILURE', `Stopped after step ${stoppedAtStep} failed`));
      continue;
    }
    if (!planStep.runnable) {
      evaluated.push(makeBlankEvaluation(planStep, 'BLOCKED', planStep.blockReason));
      continue;
    }
    const res = resultsByStep.get(planStep.stepNo);
    if (!res) {
      evaluated.push(makeBlankEvaluation(planStep, 'PENDING', 'Not executed yet'));
      continue;
    }
    const passed = Boolean(res.passed);
    if (!passed) stoppedAtStep = planStep.stepNo;
    evaluated.push({
      ...planStep,
      status: passed ? 'PASS' : 'FAIL',
      writtenPayload: res.writtenPayload ?? null,
      writeStatus: res.writeStatus ?? null,
      readBackStatus: res.readBackStatus ?? null,
      readBackSnapshot: res.readBackSnapshot ?? null,
      expected: res.expected ?? null,
      actual: res.actual ?? null,
      note: res.note ?? null,
    });
  }

  const passedCount = evaluated.filter(e => e.status === 'PASS').length;
  const failedCount = evaluated.filter(e => e.status === 'FAIL').length;
  const blockedCount = evaluated.filter(e => e.status === 'BLOCKED').length;
  const pendingCount = evaluated.filter(e => e.status === 'PENDING').length;
  const skippedCount = evaluated.filter(e => e.status === 'SKIPPED_AFTER_FAILURE').length;

  return {
    schemaVersion: 'co-arising.demo-acceptance/v1',
    system: featureMap.system,
    context: featureMap.context,
    canonicalSha256: featureMap.canonicalSha256,
    overallPassed: failedCount === 0 && pendingCount === 0 && passedCount > 0,
    stoppedAtStep,
    counts: {
      total: evaluated.length,
      passed: passedCount,
      failed: failedCount,
      blocked: blockedCount,
      pending: pendingCount,
      skippedAfterFailure: skippedCount,
    },
    steps: evaluated,
  };
}

function renderMatrixTableMarkdown(featureMap) {
  const stageHeaders = featureMap.stages.map(s => (s.timeline ? `${s.name} (\`${s.timeline}\`)` : s.name));
  const rows = [
    `| Role \\ Stage | ${stageHeaders.join(' | ')} |`,
    `| :--- | ${featureMap.stages.map(() => ':---').join(' | ')} |`,
  ];
  for (const row of featureMap.matrix) {
    const cells = row.cells.map(c => (c.empty ? '—' : c.stories.map(s => `\`${s.name}\``).join('<br>')));
    rows.push(`| **${row.role}** | ${cells.join(' | ')} |`);
  }
  return rows;
}

function renderWiringMermaid(edges) {
  if (edges.length === 0) return ['_No cross-story wiring edges detected yet._', ''];
  const lines = ['```mermaid', 'flowchart LR'];
  for (const e of edges) {
    const fromId = sanitizeMermaidId(e.fromStory);
    const toId = sanitizeMermaidId(e.toStory);
    if (e.kind === 'automated-policy') {
      lines.push(`  ${fromId}["${e.fromStory}"] -->|"event: ${e.viaEvent}"| ${toId}["${e.toStory}"]`);
    } else {
      lines.push(`  ${fromId}["${e.fromStory}"] -.->|"reads: ${e.viaReadModel}"| ${toId}["${e.toStory}"]`);
    }
  }
  lines.push('```', '');
  return lines;
}

function renderStorySliceLines(slice) {
  const routes = slice.httpRoutes.map(r => `\`${r.method} ${r.path}\``).join(', ') || `(${slice.triggerKind})`;
  const reads = slice.readsViews.map(v => `\`${v.name}\``).join(', ') || '—';
  const cmds = slice.dispatchedCommands.map(c => `\`${c}\``).join(', ') || '—';
  const evs = slice.emittedEvents.map(e => `\`${e}\``).join(', ') || '—';
  const updated = slice.updatedReadModels
    .map(rm => `\`${rm.name}\`${rm.httpRoutes.length > 0 ? ` (${rm.httpRoutes[0]})` : ' (no-http-route)'}`)
    .join(', ') || '—';
  return `| \`${slice.name}\` | ${slice.role} | ${reads} | ${routes} | ${cmds} | ${evs} | ${updated} |`;
}

export function renderFeatureMapMarkdownV2(featureMap) {
  const s = featureMap.summary;
  const lines = [
    `# Feature Map & Executable Demo Plan (${featureMap.system}/${featureMap.context})`,
    '',
    `> Schema: \`${featureMap.schemaVersion}\` | Canonical SHA-256: \`${featureMap.canonicalSha256 ?? 'n/a'}\``,
    '',
    '## 1. Executive Summary',
    '',
    `- **Matrix**: ${s.roleCount} role(s) x ${s.stageCount} stage(s) = ${s.totalCells} cells (${s.populatedCells} populated, **${s.emptyCells} empty**)`,
    `- **Stories**: ${s.storyCount} | **Screens**: ${s.screenCount}`,
    `- **Cross-Story Wiring**: ${s.automatedEdges} automated policy edge(s), ${s.humanDecisionEdges} human-decision read-model edge(s)`,
    `- **Write-Then-Read Demo Plan**: ${s.runnableDemoSteps}/${s.demoStepCount} runnable (${s.blockedDemoSteps} blocked)`,
    '',
    '## 2. Role x Stage Feature Map',
    '',
    '> Empty cells (`—`) are preserved intentionally as structural coverage diagnostics.',
    '',
    ...renderMatrixTableMarkdown(featureMap),
    '',
    '## 3. Cross-Story Wiring',
    '',
    ...renderWiringMermaid(featureMap.edges),
    '## 4. Event Slice Wiring by Stage',
    '',
    '| Story | Role | Reads Views | Trigger / Route | Commands | Emitted Events | Updated ReadModels |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const row of featureMap.matrix) {
    for (const cell of row.cells) {
      for (const slice of cell.stories) lines.push(renderStorySliceLines(slice));
    }
  }
  lines.push('', '## 5. Write-Then-Read Demo Plan', '');
  if (featureMap.demoPlan.length === 0) {
    lines.push('_No write stories available to build a write-then-read demo sequence._', '');
  } else {
    lines.push('| # | Stage | Role | Story | Write Route | Read-Back Model & Route | Status |');
    lines.push('| :---: | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const st of featureMap.demoPlan) {
      const rb = st.readBackModel
        ? `\`${st.readBackModel}\` (${st.readBackRoute ?? 'no-http-route'})`
        : '—';
      const status = st.runnable ? 'RUNNABLE' : `BLOCKED (${st.blockReason})`;
      lines.push(`| ${st.stepNo} | ${st.stageName} | ${st.role} | \`${st.story}\` | ${st.writeRoute ? `\`${st.writeRoute}\`` : '—'} | ${rb} | ${status} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderFeatureMapHumanV2(featureMap) {
  const s = featureMap.summary;
  const lines = [
    `[feature-map-v2] ${featureMap.system}/${featureMap.context}`,
    `  Matrix: ${s.roleCount} roles x ${s.stageCount} stages (${s.populatedCells}/${s.totalCells} populated, ${s.emptyCells} empty)`,
    `  Stories: ${s.storyCount} | Screens: ${s.screenCount} | Edges: ${s.automatedEdges} automated, ${s.humanDecisionEdges} human-decision`,
    `  Demo Plan: ${s.runnableDemoSteps}/${s.demoStepCount} runnable (${s.blockedDemoSteps} blocked)`,
  ];
  for (const st of featureMap.demoPlan) {
    const tag = st.runnable ? 'RUNNABLE' : `BLOCKED:${st.blockReason}`;
    lines.push(`  [${st.stepNo}] (${tag}) ${st.role}@${st.stageName} ${st.story}: ${st.writeRoute ?? 'no-write-route'} -> ${st.readBackModel ?? 'no-readmodel'} (${st.readBackRoute ?? 'no-read-route'})`);
  }
  return lines.join('\n');
}

export function renderDemoAcceptanceMarkdownV2(report) {
  const c = report.counts;
  const verdict = report.overallPassed ? 'PASS' : 'FAIL';
  const lines = [
    `# Demo Acceptance Evidence (${report.system}/${report.context})`,
    '',
    `> Verdict: **${verdict}** | Passed: ${c.passed}/${c.total} | Failed: ${c.failed} | Blocked: ${c.blocked} | Pending: ${c.pending} | Skipped: ${c.skippedAfterFailure}`,
    '',
  ];
  if (report.stoppedAtStep !== null) {
    lines.push(`> **Stopped at Step ${report.stoppedAtStep}**: execution halted at first failing write-then-read verification step.`, '');
  }
  lines.push('| # | Story | Write Route | Write Status | Read-Back Route | Read-Back Status | Verdict | Note |');
  lines.push('| :---: | :--- | :--- | :---: | :--- | :---: | :---: | :--- |');
  for (const st of report.steps) {
    lines.push(`| ${st.stepNo} | \`${st.story}\` | ${st.writeRoute ?? '—'} | ${st.writeStatus ?? '—'} | ${st.readBackRoute ?? '—'} | ${st.readBackStatus ?? '—'} | **${st.status}** | ${st.note ?? '—'} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function writeFeatureMapFiles(featureMap, { outJson, outMd, outScreenSpec } = {}) {
  const written = {};
  if (outJson) {
    const abs = resolve(outJson);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(featureMap, null, 2)}\n`, 'utf8');
    written.outJson = abs;
  }
  if (outMd) {
    const abs = resolve(outMd);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, renderFeatureMapMarkdownV2(featureMap), 'utf8');
    written.outMd = abs;
  }
  if (outScreenSpec) {
    const abs = resolve(outScreenSpec);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify({
      schemaVersion: 'co-arising.screen-spec/v1',
      system: featureMap.system,
      context: featureMap.context,
      screens: featureMap.screenSpec,
    }, null, 2)}\n`, 'utf8');
    written.outScreenSpec = abs;
  }
  return written;
}
