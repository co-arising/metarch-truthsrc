// Optional story readsViews & journey stage timeline wiring normalizer (#20).
// Kept separate from structure-loader.mjs to preserve narrow deep-module boundaries (#19)
// and Tier 1 mutation sampling stability.

function extractNonEmptyStrings(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const val = String(item).trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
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

function applyStoryReadsViews(rawStories, normalizedStories, readModelMap, diagnostics) {
  for (let i = 0; i < normalizedStories.length; i += 1) {
    const rawStory = rawStories[i];
    const normStory = normalizedStories[i];
    const readsViews = extractNonEmptyStrings(rawStory.readsViews);
    if (readsViews.length === 0) continue;
    normStory.readsViews = readsViews;
    for (const viewName of readsViews) {
      if (!readModelMap.has(viewName)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_STORY_UNKNOWN_READS_VIEW',
          file: rawStory.sourceFile,
          message: `story "${normStory.name}" readsViews references undeclared readModel "${viewName}"`,
        });
      }
    }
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
  diagnostics,
}) {
  applyStoryReadsViews(bag.stories, normalizedStories, readModelMap, diagnostics);
  const timelineKeys = collectTimelineKeys(normalizedEventFlow);
  applyJourneyStageTimelines(bag.journeys, normalizedJourneys, timelineKeys, diagnostics);
}
