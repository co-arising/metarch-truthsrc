// Optional rich readsViews, typed relays & journey stage timeline wiring normalizer (#20, #29).
// Kept separate from structure-loader.mjs to preserve narrow deep-module boundaries (#19)
// and Tier 1 mutation sampling stability.
import { isPlainObject, normalizeFilterSpec, normalizeRelays } from './story-wiring/_internal/relays.mjs';

const VALID_READS_VIEW_PURPOSES = new Set(['decision', 'reload', 'display']);
const RICH_RV_OPTIONAL_STR_KEYS = ['when', 'decision', 'queueLabel', 'queueEffect', 'queryOperation'];

function trimStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function collectTimelineKeys(eventFlow) {
  const keys = new Set();
  if (!eventFlow || !Array.isArray(eventFlow.timelines)) return keys;
  for (const tl of eventFlow.timelines) {
    if (tl.id) keys.add(tl.id);
    if (tl.name) keys.add(tl.name);
  }
  return keys;
}

function validateRichReadsViewRefs({ view, actor, purpose }, ctx) {
  const { normStory, file, readModelMap, roleNameSet, diagnostics } = ctx;
  if (!readModelMap.has(view)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_STORY_UNKNOWN_READS_VIEW',
      file,
      message: `story "${normStory.name}" readsViews references undeclared readModel "${view}"`,
    });
  }
  if (actor && roleNameSet.size > 0 && !roleNameSet.has(actor)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_STORY_READS_VIEW_UNKNOWN_ACTOR',
      file,
      message: `story "${normStory.name}" readsViews "${view}" references undeclared actor role "${actor}"`,
    });
  }
  if (purpose && !VALID_READS_VIEW_PURPOSES.has(purpose)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_STORY_READS_VIEW_INVALID_PURPOSE',
      file,
      message: `story "${normStory.name}" readsViews "${view}" has invalid purpose "${purpose}" (allowed: decision, reload, display)`,
    });
  }
}

function normalizeRichReadsViewEntry(item, ctx) {
  const view = trimStr(item.view) || trimStr(item.name);
  if (!view) return null;
  const actor = trimStr(item.actor);
  const purpose = trimStr(item.purpose);
  validateRichReadsViewRefs({ view, actor, purpose }, ctx);
  const out = { view };
  if (actor) out.actor = actor;
  if (purpose) out.purpose = purpose;
  for (const k of RICH_RV_OPTIONAL_STR_KEYS) {
    const val = trimStr(item[k]);
    if (val) out[k] = val;
  }
  const filter = normalizeFilterSpec(item.filter);
  if (filter) out.filter = filter;
  if (typeof item.excludeFromRelay === 'boolean') out.excludeFromRelay = item.excludeFromRelay;
  if (typeof item.confirmed === 'boolean') out.confirmed = item.confirmed;
  return out;
}

function appendReadsViewItem(item, { seenKeys, out, ctx }) {
  if (isPlainObject(item)) {
    const norm = normalizeRichReadsViewEntry(item, ctx);
    if (!norm) return;
    const key = `obj:${norm.view}|${norm.actor ?? ''}|${norm.queryOperation ?? ''}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      out.push(norm);
    }
    return;
  }
  const viewName = String(item ?? '').trim();
  if (!viewName) return;
  const key = `str:${viewName}`;
  if (seenKeys.has(key)) return;
  seenKeys.add(key);
  out.push(viewName);
  if (!ctx.readModelMap.has(viewName)) {
    ctx.diagnostics.push({
      severity: 'error',
      code: 'V2_STORY_UNKNOWN_READS_VIEW',
      file: ctx.file,
      message: `story "${ctx.normStory.name}" readsViews references undeclared readModel "${viewName}"`,
    });
  }
}

function applyStoryReadsViews(rawStories, normalizedStories, readModelMap, roleNameSet, diagnostics) {
  for (let i = 0; i < normalizedStories.length; i += 1) {
    const rawStory = rawStories[i];
    const normStory = normalizedStories[i];
    if (!Array.isArray(rawStory.readsViews) || rawStory.readsViews.length === 0) continue;
    const seenKeys = new Set();
    const out = [];
    const ctx = { normStory, file: rawStory.sourceFile, readModelMap, roleNameSet, diagnostics };
    for (const item of rawStory.readsViews) {
      appendReadsViewItem(item, { seenKeys, out, ctx });
    }
    if (out.length > 0) normStory.readsViews = out;
  }
}

function applyJourneyStageTimelines(rawJourneys, normalizedJourneys, timelineKeys, diagnostics) {
  for (let i = 0; i < normalizedJourneys.length; i += 1) {
    const rawJourney = rawJourneys[i];
    const normJourney = normalizedJourneys[i];
    const rawStages = rawJourney.stages ?? [];
    for (let j = 0; j < normJourney.stages.length; j += 1) {
      const rawStage = rawStages[j];
      const normStage = normJourney.stages[j];
      if (typeof rawStage?.timeline !== 'string') continue;
      const timeline = rawStage.timeline.trim();
      if (!timeline) continue;
      normStage.timeline = timeline;
      if (timelineKeys.size > 0 && !timelineKeys.has(timeline)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_JOURNEY_STAGE_UNKNOWN_TIMELINE',
          file: rawJourney.sourceFile,
          message: `journey "${normJourney.name}" stage "${normStage.name}" references undeclared eventFlow timeline "${timeline}"`,
        });
      }
    }
  }
}

export function applyStoryAndJourneyWiring({
  bag,
  normalizedStories,
  normalizedJourneys,
  normalizedEventFlow,
  readModelMap,
  aggByName = new Map(),
  roleNameSet = new Set(),
  diagnostics,
}) {
  applyStoryReadsViews(bag.stories, normalizedStories, readModelMap, roleNameSet, diagnostics);
  const timelineKeys = collectTimelineKeys(normalizedEventFlow);
  applyJourneyStageTimelines(bag.journeys, normalizedJourneys, timelineKeys, diagnostics);
  const storyByName = new Map(normalizedStories.map(s => [s.name, s]));
  const normalizedRelays = normalizeRelays(bag.relays ?? [], {
    storyByName, readModelMap, aggByName, roleNameSet, diagnostics,
  });
  return { normalizedRelays };
}
