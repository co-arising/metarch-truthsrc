// Small read-only query CLIs over Canonical Model v2 (#26):
// Ask one question, get one line (or compact JSON) back without re-reading the whole truth tree.
//   - whereReadByEventV2(canonical, eventQuery)
//   - whichAggregatesByTargetV2(canonical, targetQuery)
//   - whichStoriesByAggregateV2(canonical, aggregateQuery)
import { deriveStoryHttpRoutes } from './codegen/onion-routes.mjs';

function uniqueSorted(items) {
  return [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function isReadRouteForView(route, story) {
  if (route.method === 'GET') return true;
  if (story.queryPort && route.portName === story.queryPort) return true;
  return /query/iu.test(route.storyName) || /^(?:get|list|find|query|read|fetch|check|limit)/iu.test(route.opName);
}

function buildRouteIndexes(canonical) {
  const storyRoutes = deriveStoryHttpRoutes(canonical);
  const portOpMap = new Map();
  for (const port of canonical.structures?.ports ?? []) {
    for (const op of port.operations ?? []) portOpMap.set(`${port.name}.${op.name}`, op);
  }
  const routesByStory = new Map();
  for (const r of storyRoutes) {
    if (!routesByStory.has(r.storyName)) routesByStory.set(r.storyName, []);
    routesByStory.get(r.storyName).push(r);
  }
  const storiesByView = new Map();
  for (const st of canonical.structures?.stories ?? []) {
    for (const v of st.views ?? []) {
      if (!storiesByView.has(v)) storiesByView.set(v, []);
      storiesByView.get(v).push(st);
    }
  }
  return { storyRoutes, portOpMap, routesByStory, storiesByView };
}

function resolveReadModelHttpRoutes(rmName, idx) {
  const found = new Set();
  for (const r of idx.storyRoutes) {
    const op = idx.portOpMap.get(r.operation);
    if (op?.returns === rmName || op?.returnsResolvedType?.typeName === rmName) {
      found.add(`${r.method} ${r.path}`);
    }
  }
  for (const st of idx.storiesByView.get(rmName) ?? []) {
    for (const r of idx.routesByStory.get(st.name) ?? []) {
      if (isReadRouteForView(r, st)) found.add(`${r.method} ${r.path}`);
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

function collectFoldInfoForEvent(eventFolds, aggName, evName) {
  const fields = [];
  const rules = [];
  for (const ef of eventFolds) {
    if (ef.aggregate !== aggName || ef.event !== evName) continue;
    for (const a of ef.assignments ?? []) {
      const segs = a.target?.segments;
      if (!segs || segs.length === 0) continue;
      fields.push(segs.length > 1 && segs[0] === 'state' ? segs[1] : segs[0]);
    }
    for (const rid of ef.sourceRuleIds ?? []) rules.push(rid);
  }
  return { foldedStateFields: uniqueSorted(fields), foldRules: uniqueSorted(rules) };
}

function scanSliceForEvent(beh, aggName, evName) {
  const commands = [];
  const sliceRejects = [];
  let emitsTarget = false;
  for (const rule of beh.rules) {
    const cmdName = rule.command || String(beh.target).split('.')[1];
    for (const act of rule.actions) {
      if (act.kind === 'emit' && act.modality === 'SHALL' && act.event === evName) {
        emitsTarget = true;
        commands.push(`${aggName}.${cmdName}`);
      }
      if (act.kind === 'reject' && act.code) sliceRejects.push(act.code);
    }
  }
  return { emitsTarget, commands, sliceRejects };
}

function collectProducersForEvent(behaviors, aggName, evName) {
  const commands = [];
  const rejectCodes = [];
  const sourceFiles = [];
  for (const beh of behaviors) {
    if (beh.layer !== 'domain') continue;
    if (String(beh.target).split('.')[0] !== aggName) continue;
    const hit = scanSliceForEvent(beh, aggName, evName);
    if (!hit.emitsTarget) continue;
    commands.push(...hit.commands);
    rejectCodes.push(...hit.sliceRejects);
    if (beh.sourceFile) sourceFiles.push(beh.sourceFile);
  }
  return {
    producedByCommands: uniqueSorted(commands),
    rejectCodesOnProducers: uniqueSorted(rejectCodes),
    sourceFiles: uniqueSorted(sourceFiles),
  };
}

function collectPolicySubscribersForEvent(behaviors, fullKey, evName) {
  const policies = [];
  for (const beh of behaviors) {
    if (beh.layer !== 'application') continue;
    for (const rule of beh.rules) {
      if (rule.triggerKind !== 'event') continue;
      const trig = rule.when || rule.command;
      if (trig === fullKey || trig === evName) policies.push(beh.target);
    }
  }
  return uniqueSorted(policies);
}

function matchReadModelFieldsForEvent(rm, aggName, evName, foldedStateSet) {
  const fullKey = `${aggName}.${evName}`;
  const subscribed = (rm.sourceEvents ?? []).some(e => e === fullKey || (rm.sourceAggregate === aggName && e === evName));
  const matchedFields = [];
  for (const f of rm.fields ?? []) {
    const src = String(f.source ?? '');
    if (src.startsWith(`eventField:${fullKey}.`) || (rm.sourceAggregate === aggName && src.startsWith(`eventField:${evName}.`))) {
      matchedFields.push(f.name);
      continue;
    }
    const sfMatch = src.match(/^stateField:([A-Za-z0-9_]+)$/u);
    if (sfMatch && rm.sourceAggregate === aggName && foldedStateSet.has(sfMatch[1])) {
      matchedFields.push(f.name);
    }
  }
  return { subscribed: subscribed || matchedFields.length > 0, fields: uniqueSorted(matchedFields) };
}

function indexMaterializedViewsByRm(canonical) {
  const map = new Map();
  for (const mv of canonical.readside?.materializedViews ?? []) {
    for (const rmName of mv.servesReadModels ?? []) {
      if (!map.has(rmName)) map.set(rmName, []);
      map.get(rmName).push(mv.name);
    }
  }
  return map;
}

function resolveMatchingEvents(aggregates, eventQuery) {
  const q = String(eventQuery).trim();
  const matches = [];
  for (const agg of aggregates) {
    for (const ev of agg.events ?? []) {
      const fullKey = `${agg.name}.${ev.name}`;
      if (fullKey === q || ev.name === q) {
        matches.push({ aggName: agg.name, evName: ev.name, fullKey });
      }
    }
  }
  return matches;
}

export function whereReadByEventV2(canonical, eventQuery) {
  const model = canonical ?? {};
  const aggregates = model.structures?.aggregates ?? [];
  const behaviors = model.behaviors ?? [];
  const eventFolds = model.eventFolds ?? [];
  const routeIdx = buildRouteIndexes(model);
  const mvByRm = indexMaterializedViewsByRm(model);

  const eventMatches = resolveMatchingEvents(aggregates, eventQuery);
  const matches = eventMatches.map(({ aggName, evName, fullKey }) => {
    const foldInfo = collectFoldInfoForEvent(eventFolds, aggName, evName);
    const foldedStateSet = new Set(foldInfo.foldedStateFields);
    const producerInfo = collectProducersForEvent(behaviors, aggName, evName);
    const policySubscribers = collectPolicySubscribersForEvent(behaviors, fullKey, evName);
    const readModels = [];
    for (const rm of model.structures?.readModels ?? []) {
      const rmMatch = matchReadModelFieldsForEvent(rm, aggName, evName, foldedStateSet);
      if (!rmMatch.subscribed) continue;
      readModels.push({
        name: rm.name,
        fields: rmMatch.fields,
        httpRoutes: resolveReadModelHttpRoutes(rm.name, routeIdx),
        materializedViews: uniqueSorted(mvByRm.get(rm.name) ?? []),
        rationale: rm.rationale ?? null,
      });
    }
    return {
      event: fullKey,
      ...producerInfo,
      ...foldInfo,
      readModels,
      policySubscribers,
    };
  });

  return {
    schemaVersion: 'co-arising.query-where-read/v1',
    system: model.system ?? 'unknown',
    context: model.context ?? 'core',
    query: String(eventQuery).trim(),
    found: matches.length > 0,
    matches,
  };
}

function renderSingleWhereReadLine(m) {
  const rmPart = m.readModels.length > 0
    ? m.readModels.map(rm => {
      const f = rm.fields.length > 0 ? `[${rm.fields.join(',')}]` : '';
      const rt = rm.httpRoutes.length > 0 ? `(${rm.httpRoutes[0]})` : '(no-http-route)';
      const why = rm.rationale?.question ? `{why:${rm.rationale.question}}` : '';
      return `${rm.name}${f}${rt}${why}`;
    }).join(', ')
    : 'none';
  const foldPart = m.foldedStateFields.length > 0
    ? `${m.foldedStateFields.join(',')}${m.foldRules.length > 0 ? ` (${m.foldRules.join(',')})` : ''}`
    : 'none';
  const prodPart = m.producedByCommands.join(',') || 'none';
  const polPart = m.policySubscribers.join(',') || 'none';
  return `${m.event} | readModels=${rmPart} | folded=${foldPart} | producedBy=${prodPart} | policies=${polPart}`;
}

export function renderWhereReadLineV2(res) {
  if (!res.found) return `NOT_FOUND: no event matching "${res.query}" in ${res.system}/${res.context}`;
  return res.matches.map(renderSingleWhereReadLine).join('\n');
}

function collectStoryAndBehaviorAggregateRefs(story, beh, rmAggByName) {
  const dispatchedCommands = [...(story?.dispatches ?? [])];
  const triggerEvents = [];
  if (beh) {
    for (const rule of beh.rules) {
      if (rule.triggerKind === 'event' && (rule.when || rule.command)) {
        triggerEvents.push(rule.when || rule.command);
      }
      for (const act of rule.actions) {
        if (act.kind === 'dispatch' && act.target) dispatchedCommands.push(act.target);
      }
    }
  }
  const readModelAggregates = (story?.views ?? []).map(v => rmAggByName.get(v)).filter(Boolean);
  return {
    dispatchedCommands: uniqueSorted(dispatchedCommands),
    triggerEvents: uniqueSorted(triggerEvents),
    readModelAggregates: uniqueSorted(readModelAggregates),
  };
}

export function whichAggregatesByTargetV2(canonical, targetQuery) {
  const model = canonical ?? {};
  const q = String(targetQuery).trim();
  const story = (model.structures?.stories ?? []).find(s => s.name === q) ?? null;
  const beh = (model.behaviors ?? []).find(b => b.layer === 'application' && b.target === q) ?? null;
  const rmAggByName = new Map((model.structures?.readModels ?? []).map(rm => [rm.name, rm.sourceAggregate]));

  if (!story && !beh) {
    return {
      schemaVersion: 'co-arising.query-which-aggregates/v1',
      system: model.system ?? 'unknown',
      context: model.context ?? 'core',
      query: q,
      found: false,
      kind: null,
      aggregates: [],
      dispatchedCommands: [],
      triggerEvents: [],
      readModelAggregates: [],
    };
  }

  const refs = collectStoryAndBehaviorAggregateRefs(story, beh, rmAggByName);
  const aggNames = [
    ...refs.dispatchedCommands.map(c => c.split('.')[0]),
    ...refs.triggerEvents.filter(e => e.includes('.')).map(e => e.split('.')[0]),
    ...refs.readModelAggregates,
  ];
  const kind = refs.triggerEvents.length > 0 ? 'policy' : 'story';

  return {
    schemaVersion: 'co-arising.query-which-aggregates/v1',
    system: model.system ?? 'unknown',
    context: model.context ?? 'core',
    query: q,
    found: true,
    kind,
    aggregates: uniqueSorted(aggNames),
    ...refs,
  };
}

export function renderWhichAggregatesLineV2(res) {
  if (!res.found) return `NOT_FOUND: no story or policy matching "${res.query}" in ${res.system}/${res.context}`;
  const aggs = res.aggregates.join(', ') || 'none';
  const trig = res.triggerEvents.join(', ') || 'none';
  const disp = res.dispatchedCommands.join(', ') || 'none';
  return `${res.query} (${res.kind}) | aggregates=${aggs} | triggers=${trig} | dispatches=${disp}`;
}

function buildJourneyStageIndex(journeys) {
  const map = new Map();
  for (const j of journeys ?? []) {
    const jId = j.id || j.name;
    for (const st of j.stages ?? []) {
      for (const name of st.stories ?? []) {
        if (!map.has(name)) map.set(name, []);
        map.get(name).push(`${jId}/${st.name}`);
      }
    }
  }
  return map;
}

function classifyStoryTouchRoles(name, aggName, { story, beh, aggReadModels }) {
  const roles = new Set();
  const dispatches = [...(story?.dispatches ?? [])];
  if (beh) {
    for (const rule of beh.rules) {
      const trig = rule.when || rule.command || '';
      if (rule.triggerKind === 'event' && trig.startsWith(`${aggName}.`)) roles.add('react');
      for (const act of rule.actions) {
        if (act.kind === 'dispatch' && act.target) dispatches.push(act.target);
      }
    }
  }
  if (dispatches.some(d => d.startsWith(`${aggName}.`))) roles.add('write');
  if ((story?.views ?? []).some(v => aggReadModels.has(v))) roles.add('read');
  return [...roles].sort((a, b) => a.localeCompare(b));
}

function collectStoriesForAggregate(model, q) {
  const aggReadModels = new Set(
    (model.structures?.readModels ?? []).filter(rm => rm.sourceAggregate === q).map(rm => rm.name),
  );
  const storyByName = new Map((model.structures?.stories ?? []).map(s => [s.name, s]));
  const appBehByName = new Map(
    (model.behaviors ?? []).filter(b => b.layer === 'application').map(b => [b.target, b]),
  );
  const allNames = uniqueSorted([...storyByName.keys(), ...appBehByName.keys()]);
  const routeIdx = buildRouteIndexes(model);
  const stagesByStory = buildJourneyStageIndex(model.structures?.journeys);
  const stories = [];
  for (const name of allNames) {
    const touchRoles = classifyStoryTouchRoles(name, q, {
      story: storyByName.get(name) ?? null,
      beh: appBehByName.get(name) ?? null,
      aggReadModels,
    });
    if (touchRoles.length === 0) continue;
    const httpRoutes = (routeIdx.routesByStory.get(name) ?? []).map(r => `${r.method} ${r.path}`);
    stories.push({
      name,
      roles: touchRoles,
      httpRoutes: uniqueSorted(httpRoutes),
      journeyStages: uniqueSorted(stagesByStory.get(name) ?? []),
    });
  }
  return stories;
}

export function whichStoriesByAggregateV2(canonical, aggregateQuery) {
  const model = canonical ?? {};
  const q = String(aggregateQuery).trim();
  const agg = (model.structures?.aggregates ?? []).find(a => a.name === q) ?? null;
  if (!agg) {
    return {
      schemaVersion: 'co-arising.query-which-stories/v1',
      system: model.system ?? 'unknown',
      context: model.context ?? 'core',
      query: q,
      found: false,
      stories: [],
    };
  }
  return {
    schemaVersion: 'co-arising.query-which-stories/v1',
    system: model.system ?? 'unknown',
    context: model.context ?? 'core',
    query: q,
    found: true,
    stories: collectStoriesForAggregate(model, q),
  };
}

export function renderWhichStoriesLineV2(res) {
  if (!res.found) return `NOT_FOUND: no aggregate matching "${res.query}" in ${res.system}/${res.context}`;
  const list = res.stories.length > 0
    ? res.stories.map(s => {
      const rt = s.httpRoutes.length > 0 ? `,${s.httpRoutes[0]}` : '';
      return `${s.name}(${s.roles.join('+')}${rt})`;
    }).join(', ')
    : 'none';
  return `${res.query} | stories=${list}`;
}
