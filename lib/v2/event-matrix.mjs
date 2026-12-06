// Event Flow & 2D Event Matrix engine for co-arising 2.0 + v1/ingest lossless recovery.
// Reconstructs complete EventStorming timelines (timeline × sequence × step × pivotal + hotspots)
// from: (a) v2 Canonical Model, (b) legacy v1 truth trees where decompose moved event-es-* into
// aggregates/*/notes/, or (c) raw .ingest/*.json workshop snapshots.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', '.idea', '.bloop']);

function walkYamlFiles(dir, out = []) {
  const st = statSync(dir);
  if (st.isFile()) {
    if (/\.(?:yaml|yml)$/u.test(dir)) out.push(dir);
    return out;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkYamlFiles(full, out);
    else if (entry.isFile() && /\.(?:yaml|yml)$/u.test(entry.name)) out.push(full);
  }
  return out;
}

function slugId(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '-').replace(/^-+|-+$/gu, '');
  return s || 'default';
}

function yamlScalar(str) {
  const text = String(str ?? '');
  if (!text) return '""';
  if (/[:#[\]{},&*!|>'"%@`\n]/u.test(text) || /^\s|\s$/u.test(text)) {
    return JSON.stringify(text);
  }
  return text;
}

function extractAggregateFromLinksOrPath(links, relPath) {
  for (const link of links ?? []) {
    const s = String(link);
    if (s.startsWith('aggregate:')) return s.slice('aggregate:'.length).trim();
  }
  const m = String(relPath ?? '').match(/aggregates\/([^/]+)\/notes\//u);
  if (m) return m[1];
  return null;
}

function extractLinkedEvents(links) {
  const out = [];
  for (const link of links ?? []) {
    const s = String(link);
    if (s.startsWith('event:')) out.push(s.slice('event:'.length).trim());
  }
  return out;
}

function lifecycleRank(eventName) {
  const s = String(eventName ?? '').toLowerCase();
  if (/(?:created|proposed|initiated|registered|opened|started|invited|scheduled|raised|captured)/u.test(s)) return 0;
  if (/(?:prepared|assigned|detected|updated|changed|classified|assembled|submitted|parked)/u.test(s)) return 1;
  if (/(?:resolved|accepted|joined|approved|established|passed|completed|exported|published|released|closed|withdrawn)/u.test(s)) return 2;
  return 1;
}

function isFiniteNumber(v) {
  return v !== null && v !== undefined && Number.isFinite(v);
}

function parseOptionalNumber(v, fallback = null) {
  return v !== undefined && v !== null ? Number(v) : fallback;
}

function isResolvedQuestion(desc) {
  return /裁决|结论|已决|resolved/iu.test(desc);
}

function findMaxExplicitSeq(rawEvents) {
  let maxExplicitSeq = -1;
  for (const ev of rawEvents) {
    if (isFiniteNumber(ev.sequence) && ev.sequence > maxExplicitSeq) {
      maxExplicitSeq = ev.sequence;
    }
  }
  return maxExplicitSeq;
}

function groupEventsByTimeline(rawEvents) {
  const timelineOrder = [];
  const byTimeline = new Map();
  for (const ev of rawEvents) {
    const tlName = ev.timeline || '未分组时间线';
    if (!byTimeline.has(tlName)) {
      byTimeline.set(tlName, []);
      timelineOrder.push(tlName);
    }
    byTimeline.get(tlName).push(ev);
  }
  return { timelineOrder, byTimeline };
}

function compareRawTimelineEvents(a, b) {
  const aHas = isFiniteNumber(a.sequence);
  const bHas = isFiniteNumber(b.sequence);
  if (aHas && bHas) return (a.sequence - b.sequence) || ((a.step ?? 0) - (b.step ?? 0));
  if (aHas !== bHas) return aHas ? -1 : 1;
  const aggCmp = String(a.aggregate ?? '').localeCompare(String(b.aggregate ?? ''));
  if (aggCmp !== 0) return aggCmp;
  return (lifecycleRank(a.event) - lifecycleRank(b.event)) || a.event.localeCompare(b.event);
}

function buildTimelineCell(ev, tlName, seq, step) {
  return {
    event: ev.event,
    aggregate: ev.aggregate || null,
    timeline: tlName,
    timelineId: slugId(tlName),
    sequence: seq,
    step,
    pivotal: Boolean(ev.pivotal),
    description: ev.description || '',
    sourcePath: ev.sourcePath || null,
    producerCommands: ev.producerCommands ?? [],
    actors: ev.actors ?? [],
    consumerReadModels: ev.consumerReadModels ?? [],
    consumerPolicies: ev.consumerPolicies ?? [],
    piiFields: ev.piiFields ?? [],
  };
}

function buildTimelineRecord(tlName, list, autoSeqState) {
  const usedLocal = new Set();
  const aggAutoSeq = new Map();
  const items = [];
  // Sort unsequenced events within same aggregate by lifecycle semantics (Proposed -> Updated -> Established)
  const orderedList = [...list].sort(compareRawTimelineEvents);

  for (const ev of orderedList) {
    let seq = isFiniteNumber(ev.sequence) ? Number(ev.sequence) : null;
    let step = isFiniteNumber(ev.step) ? Number(ev.step) : 0;
    if (seq === null) {
      const aggKey = ev.aggregate || ev.event;
      if (!aggAutoSeq.has(aggKey)) {
        aggAutoSeq.set(aggKey, autoSeqState.nextAutoSeq);
        autoSeqState.nextAutoSeq += 1;
      }
      seq = aggAutoSeq.get(aggKey);
    }
    while (usedLocal.has(`${seq}:${step}`)) {
      step += 1;
    }
    usedLocal.add(`${seq}:${step}`);
    items.push(buildTimelineCell(ev, tlName, seq, step));
  }
  items.sort((a, b) => (a.sequence - b.sequence) || (a.step - b.step) || a.event.localeCompare(b.event));
  const minSeq = items.length > 0 ? Math.min(...items.map(i => i.sequence)) : 0;
  const maxSeq = items.length > 0 ? Math.max(...items.map(i => i.sequence)) : 0;
  const minStepAtMin = items.length > 0
    ? Math.min(...items.filter(i => i.sequence === minSeq).map(i => i.step))
    : 0;
  return {
    timeline: {
      id: slugId(tlName),
      name: tlName,
      minSequence: minSeq,
      maxSequence: maxSeq,
      minStepAtMin,
      events: items,
    },
    items,
  };
}

function buildMatrixColumns(timelines) {
  const columns = [];
  for (const tl of timelines) {
    const seqs = [...new Set(tl.events.map(e => e.sequence))].sort((a, b) => a - b);
    for (const seq of seqs) {
      const colCells = tl.events.filter(c => c.sequence === seq).sort((a, b) => a.step - b.step);
      columns.push({
        sequence: seq,
        timeline: tl.name,
        timelines: [tl.name],
        hasPivotal: colCells.some(c => c.pivotal),
        cells: colCells,
      });
    }
  }
  return columns;
}

function compareOrderTuples(a, b) {
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

function buildSpaceLanes(timelines, allCells) {
  const tlIndex = new Map(timelines.map((tl, i) => [tl.name, i]));
  const spaceMap = new Map();
  for (const cell of allCells) {
    const spaceName = cell.aggregate || cell.space || cell.timeline || 'Default';
    const orderTuple = [tlIndex.get(cell.timeline) ?? 999, cell.sequence, cell.step];
    const rec = spaceMap.get(spaceName);
    if (!rec) {
      spaceMap.set(spaceName, { name: spaceName, firstOrder: orderTuple, events: [cell] });
    } else {
      if (compareOrderTuples(orderTuple, rec.firstOrder) < 0) rec.firstOrder = orderTuple;
      rec.events.push(cell);
    }
  }
  return [...spaceMap.values()]
    .sort((a, b) => compareOrderTuples(a.firstOrder, b.firstOrder) || a.name.localeCompare(b.name))
    .map((lane, idx) => ({
      rank: idx,
      name: lane.name,
      firstTimelineIndex: lane.firstOrder[0],
      firstSequence: lane.firstOrder[1],
      firstStep: lane.firstOrder[2],
      events: lane.events.sort((a, b) => ((tlIndex.get(a.timeline) ?? 999) - (tlIndex.get(b.timeline) ?? 999))
        || (a.sequence - b.sequence)
        || (a.step - b.step)),
    }));
}

function normalizeHotspot(hs, idx) {
  return {
    id: hs.id || `HS-${idx + 1}`,
    question: hs.question || '',
    timeline: hs.timeline || null,
    linkedEvents: hs.linkedEvents ?? [],
    status: hs.status || 'open',
    blocking: Boolean(hs.blocking),
    resolution: hs.resolution || '',
    sourcePath: hs.sourcePath || null,
  };
}

function normalizeMatrixFromRawNotes({ sourceKind, sourceLabel, system, subdomain, rawEvents, rawHotspots, recoveredFromAggregates = 0 }) {
  const autoSeqState = { nextAutoSeq: findMaxExplicitSeq(rawEvents) + 1 };
  const { timelineOrder, byTimeline } = groupEventsByTimeline(rawEvents);

  // Assign deterministic coordinates scoped per (timeline, sequence, step) so distinct timelines
  // sharing a legacy sequence number (e.g. seq=4 across two phases) never swallow each other.
  const timelines = [];
  const allCells = [];
  for (const tlName of timelineOrder) {
    const { timeline, items } = buildTimelineRecord(tlName, byTimeline.get(tlName), autoSeqState);
    timelines.push(timeline);
    allCells.push(...items);
  }

  // Order timelines chronologically by (minSequence, minStepAtMin)
  timelines.sort((a, b) => (a.minSequence - b.minSequence) || (a.minStepAtMin - b.minStepAtMin));

  // Build columns scoped per (timeline, sequence) so every timeline keeps its own clean column(s)
  const columns = buildMatrixColumns(timelines);
  const maxStep = allCells.length > 0 ? Math.max(...allCells.map(c => c.step)) : 0;

  // Compute Space/State Swimlanes ordered strictly by each space's earliest event occurrence
  // (top-left -> bottom-right diagonal waterfall: same space/aggregate stays on one horizontal row,
  // earlier-activated spaces appear higher).
  const spaceLanes = buildSpaceLanes(timelines, allCells);
  const hotspots = rawHotspots.map(normalizeHotspot);

  return {
    schemaVersion: 'co-arising.event-matrix/v1',
    sourceKind,
    sourceLabel,
    system: system || 'default-system',
    subdomain: subdomain || 'default',
    timelines,
    columns,
    spaceLanes,
    maxStep,
    cells: allCells,
    hotspots,
    stats: {
      timelineCount: timelines.length,
      spaceLaneCount: spaceLanes.length,
      eventCount: allCells.length,
      pivotalCount: allCells.filter(c => c.pivotal).length,
      hotspotCount: hotspots.length,
      openHotspotCount: hotspots.filter(h => h.status === 'open').length,
      columnCount: columns.length,
      rowCount: spaceLanes.length,
      recoveredFromAggregates,
    },
  };
}

function tryParseYamlFile(file) {
  const raw = readFileSync(file, 'utf8');
  try {
    const doc = parseStructuredDoc(raw, file);
    return doc && typeof doc === 'object' ? doc : null;
  } catch {
    return null;
  }
}

function recordV1EventNote({ doc, payload, info, rel, state }) {
  if (rel.includes('/aggregates/') || rel.startsWith('aggregates/')) {
    state.recoveredFromAggregates += 1;
  }
  state.rawEvents.push({
    event: String(doc.name ?? payload.name ?? ''),
    aggregate: extractAggregateFromLinksOrPath(payload.links, rel),
    timeline: info.timeline ? String(info.timeline) : '主事件流',
    sequence: parseOptionalNumber(info.sequence, null),
    step: parseOptionalNumber(info.step, 0),
    pivotal: Boolean(info.pivotal),
    description: String(payload.description_zh ?? payload.description ?? ''),
    sourcePath: rel,
  });
}

function recordV1QuestionNote({ doc, payload, rel, state }) {
  const desc = String(payload.description ?? '');
  state.rawHotspots.push({
    id: doc.id ? String(doc.id).slice(0, 8) : `Q-${state.rawHotspots.length + 1}`,
    question: String(doc.name ?? payload.name ?? ''),
    linkedEvents: extractLinkedEvents(payload.links),
    status: isResolvedQuestion(desc) ? 'resolved' : 'open',
    blocking: false,
    resolution: desc,
    sourcePath: rel,
  });
}

function recordV1EventStormingNote(doc, rel, state) {
  const payload = doc.payload && typeof doc.payload === 'object' ? doc.payload : {};
  const info = payload.info && typeof payload.info === 'object' ? payload.info : {};
  const noteType = String(doc.type ?? payload.type ?? '');
  if (noteType === 'event') {
    recordV1EventNote({ doc, payload, info, rel, state });
  } else if (noteType === 'question') {
    recordV1QuestionNote({ doc, payload, rel, state });
  }
}

/**
 * Losslessly reconstructs EventStorming 2D Event Matrix + Hotspots from a legacy v1 truth tree,
 * scanning BOTH inbox/ AND aggregates/star/notes/ where decompose.mjs moved owned event-es-*.yaml notes.
 */
export function extractEventMatrixFromV1Tree(treeDir) {
  const absDir = resolve(treeDir);
  const files = walkYamlFiles(absDir);
  const state = { system: null, rawEvents: [], rawHotspots: [], recoveredFromAggregates: 0 };

  for (const file of files) {
    const rel = relative(absDir, file).split(sep).join('/');
    const doc = tryParseYamlFile(file);
    if (!doc) continue;
    if ((doc.kind === 'system' || rel === 'workshop.yaml') && doc.name) {
      state.system = String(doc.name);
      continue;
    }
    const stage = doc.origin?.stage ?? doc.payload?.stage ?? null;
    if (doc.kind !== 'note' || stage !== 'eventStorming') continue;
    recordV1EventStormingNote(doc, rel, state);
  }

  return normalizeMatrixFromRawNotes({
    sourceKind: 'v1-tree',
    sourceLabel: absDir,
    system: state.system || absDir.split(sep).pop(),
    subdomain: 'eventStorming',
    rawEvents: state.rawEvents,
    rawHotspots: state.rawHotspots,
    recoveredFromAggregates: state.recoveredFromAggregates,
  });
}

function recordIngestNote(note, sourcePath, rawEvents, rawHotspots) {
  const info = note.info && typeof note.info === 'object' ? note.info : {};
  if (note.type === 'event') {
    rawEvents.push({
      event: String(note.name ?? ''),
      aggregate: extractAggregateFromLinksOrPath(note.links, ''),
      timeline: info.timeline ? String(info.timeline) : '主事件流',
      sequence: parseOptionalNumber(info.sequence, null),
      step: parseOptionalNumber(info.step, 0),
      pivotal: Boolean(info.pivotal),
      description: String(note.description ?? ''),
      sourcePath,
    });
    return;
  }
  if (note.type === 'question') {
    const desc = String(note.description ?? '');
    rawHotspots.push({
      id: note.noteId ? String(note.noteId).slice(0, 8) : `Q-${rawHotspots.length + 1}`,
      question: String(note.name ?? ''),
      linkedEvents: extractLinkedEvents(note.links),
      status: isResolvedQuestion(desc) ? 'resolved' : 'open',
      blocking: false,
      resolution: desc,
      sourcePath,
    });
  }
}

/**
 * Losslessly extracts EventStorming 2D Event Matrix + Hotspots directly from a `.ingest/*.json` snapshot.
 */
export function extractEventMatrixFromIngestJson(ingestJsonPath) {
  const absPath = resolve(ingestJsonPath);
  const doc = JSON.parse(readFileSync(absPath, 'utf8'));
  const sessions = doc.sessions ?? [];
  const esSession = sessions.find(s => s.session === 'eventStorming' || s.name === 'eventStorming');
  const rawEvents = [];
  const rawHotspots = [];

  for (const scope of esSession?.scopes ?? []) {
    const sourcePath = `sessions[eventStorming].scopes[${scope.scope || 'board1'}]`;
    for (const note of scope.notes ?? []) {
      recordIngestNote(note, sourcePath, rawEvents, rawHotspots);
    }
  }

  return normalizeMatrixFromRawNotes({
    sourceKind: 'ingest-json',
    sourceLabel: absPath,
    system: doc.workshop || doc.name || 'ingest',
    subdomain: 'eventStorming',
    rawEvents,
    rawHotspots,
    recoveredFromAggregates: 0,
  });
}

function indexReadModelConsumers(eventInfo, readModels) {
  for (const rm of readModels) {
    for (const evRef of rm.sourceEvents ?? []) eventInfo.get(evRef)?.consumerReadModels.add(rm.name);
    for (const f of rm.fields ?? []) {
      const m = String(f.source ?? '').match(/^eventField:([^.]+(?:\.[^.]+)?)\.[^.]+$/u);
      if (m) eventInfo.get(m[1])?.consumerReadModels.add(rm.name);
    }
  }
}

function indexSagaAndBehaviorConsumers(eventInfo, sagas, behaviors) {
  for (const saga of sagas) {
    for (const tr of saga.triggers ?? []) {
      let evName = tr?.event;
      if (typeof tr === 'string') evName = tr;
      else if (tr?.aggregate) evName = `${tr.aggregate}.${tr.event}`;
      eventInfo.get(evName)?.consumerPolicies.add(`Saga:${saga.name}`);
    }
  }
  for (const beh of behaviors) {
    if (beh.layer !== 'application') continue;
    for (const r of beh.rules ?? []) {
      if (r.triggerKind === 'event' && r.command) eventInfo.get(r.command)?.consumerPolicies.add(`Policy:${beh.target}`);
    }
  }
}

function indexUseCaseEventActors(eventInfo, useCases) {
  for (const uc of useCases) {
    for (const st of uc.steps ?? []) {
      const actor = st.actor || uc.actor;
      if (!actor) continue;
      for (const em of st.emissions ?? []) {
        const info = eventInfo.get(st.aggregate ? `${st.aggregate}.${em}` : em) ?? eventInfo.get(em);
        if (info) info.actors.add(actor);
      }
    }
  }
}

function buildEventEnrichmentIndex(structures, behaviors) {
  const eventInfo = new Map();
  for (const agg of structures.aggregates ?? []) {
    for (const ev of agg.events ?? []) {
      const fq = `${agg.name}.${ev.name}`;
      const producerCommands = (agg.commands ?? [])
        .filter(c => (c.produces ?? []).includes(ev.name))
        .map(c => `${agg.name}.${c.name}`);
      const piiFields = (ev.fields ?? [])
        .filter(f => f.sensitivity === 'pii' || f.sensitivity === 'tokenized-pii' || f.sensitivity === 'secret')
        .map(f => `${f.name}:${f.sensitivity}`);
      const rec = {
        aggregate: agg.name, event: ev.name, fq, producerCommands,
        actors: new Set(), consumerReadModels: new Set(), consumerPolicies: new Set(), piiFields,
      };
      eventInfo.set(fq, rec);
      if (!eventInfo.has(ev.name)) eventInfo.set(ev.name, rec);
    }
  }
  indexReadModelConsumers(eventInfo, structures.readModels ?? []);
  indexSagaAndBehaviorConsumers(eventInfo, structures.sagas ?? [], behaviors);
  indexUseCaseEventActors(eventInfo, structures.useCases ?? []);
  return eventInfo;
}

function makeEnrichedRawEvent(base, info) {
  return {
    ...base,
    producerCommands: info?.producerCommands ?? [],
    actors: info ? [...info.actors] : [],
    consumerReadModels: info ? [...info.consumerReadModels] : [],
    consumerPolicies: info ? [...info.consumerPolicies] : [],
    piiFields: info?.piiFields ?? [],
  };
}

function collectRawEventsFromEventFlow(ef, eventInfo) {
  const rawEvents = [];
  for (const tl of ef.timelines) {
    for (const entry of tl.events ?? []) {
      const fq = entry.aggregate ? `${entry.aggregate}.${entry.event}` : entry.event;
      const info = eventInfo.get(fq) ?? eventInfo.get(entry.event);
      rawEvents.push(makeEnrichedRawEvent({
        event: entry.event,
        aggregate: entry.aggregate ?? info?.aggregate ?? null,
        timeline: tl.name || tl.id,
        sequence: entry.sequence,
        step: entry.step ?? 0,
        pivotal: Boolean(entry.pivotal),
        description: entry.description || '',
      }, info));
    }
  }
  return { rawEvents, rawHotspots: [...(ef.hotspots ?? [])] };
}

function appendAggregateFallbackEvents(aggregates, eventInfo, seen, rawEvents, startSeq) {
  let seqCursor = startSeq;
  for (const agg of aggregates) {
    for (const ev of agg.events ?? []) {
      const fq = `${agg.name}.${ev.name}`;
      if (seen.has(fq)) continue;
      seen.add(fq);
      rawEvents.push(makeEnrichedRawEvent({
        event: ev.name, aggregate: agg.name, timeline: agg.name,
        sequence: seqCursor, step: 0, pivotal: false, description: '',
      }, eventInfo.get(fq)));
      seqCursor += 1;
    }
  }
}

function synthesizeFallbackRawEvents(useCases, aggregates, eventInfo) {
  const rawEvents = [];
  const seen = new Set();
  let seqCursor = 0;
  for (const uc of useCases) {
    const tlName = uc.name || uc.id;
    for (const st of uc.steps ?? []) {
      let stepRow = 0;
      for (const em of st.emissions ?? []) {
        const fq = st.aggregate ? `${st.aggregate}.${em}` : em;
        const info = eventInfo.get(fq) ?? eventInfo.get(em);
        const key = info?.fq ?? fq;
        if (seen.has(key)) continue;
        seen.add(key);
        rawEvents.push(makeEnrichedRawEvent({
          event: info?.event ?? em,
          aggregate: info?.aggregate ?? st.aggregate ?? null,
          timeline: tlName, sequence: seqCursor, step: stepRow,
          pivotal: stepRow === 0, description: st.intent || '',
        }, info));
        stepRow += 1;
      }
      if ((st.emissions ?? []).length > 0) seqCursor += 1;
    }
  }
  appendAggregateFallbackEvents(aggregates, eventInfo, seen, rawEvents, seqCursor);
  return { rawEvents, rawHotspots: [] };
}

/**
 * Builds an enriched 2D Event Matrix from a compiled v2 Canonical Model.
 * Enriches every event cell with Producer Commands, Actors, Consumer ReadModels, Policies/Sagas, and PII fields.
 */
export function buildEventMatrixFromCanonical(canonical) {
  const structures = canonical.structures ?? {};
  const eventInfo = buildEventEnrichmentIndex(structures, canonical.behaviors ?? []);
  const ef = structures.eventFlow;
  const { rawEvents, rawHotspots } = ef && Array.isArray(ef.timelines) && ef.timelines.length > 0
    ? collectRawEventsFromEventFlow(ef, eventInfo)
    : synthesizeFallbackRawEvents(structures.useCases ?? [], structures.aggregates ?? [], eventInfo);

  return normalizeMatrixFromRawNotes({
    sourceKind: 'canonical-v2',
    sourceLabel: `${canonical.system}/${canonical.subdomain || canonical.context}`,
    system: canonical.system,
    subdomain: canonical.subdomain || canonical.context,
    rawEvents,
    rawHotspots,
    recoveredFromAggregates: 0,
  });
}

function renderTimelineYamlLines(tl) {
  const lines = [
    `    - id: ${yamlScalar(tl.id)}`,
    `      name: ${yamlScalar(tl.name)}`,
    '      events:',
  ];
  for (const ev of tl.events ?? []) {
    const ref = ev.aggregate ? `${ev.aggregate}.${ev.event}` : ev.event;
    lines.push(`        - event: ${yamlScalar(ref)}`);
    lines.push(`          sequence: ${ev.sequence}`);
    lines.push(`          step: ${ev.step}`);
    if (ev.pivotal) lines.push('          pivotal: true');
    if (ev.description) lines.push(`          description: ${yamlScalar(ev.description)}`);
  }
  return lines;
}

function renderHotspotYamlLines(hs) {
  const lines = [
    `    - id: ${yamlScalar(hs.id)}`,
    `      question: ${yamlScalar(hs.question)}`,
  ];
  if ((hs.linkedEvents ?? []).length > 0) {
    lines.push(`      linkedEvents: [${hs.linkedEvents.map(yamlScalar).join(', ')}]`);
  }
  lines.push(`      status: ${yamlScalar(hs.status)}`);
  if (hs.blocking) lines.push('      blocking: true');
  if (hs.resolution) lines.push(`      resolution: ${yamlScalar(hs.resolution)}`);
  return lines;
}

/**
 * Renders a normalized EventMatrixModel into a ready-to-use `eventFlow:` YAML block for co-arising.structures/v2.
 */
export function renderEventFlowYamlSnippet(matrix) {
  const lines = [
    '# Generated from EventStorming Event Matrix — paste into truth/structures/*.yaml',
    'eventFlow:',
    '  timelines:',
  ];
  for (const tl of matrix.timelines ?? []) {
    lines.push(...renderTimelineYamlLines(tl));
  }
  if ((matrix.hotspots ?? []).length > 0) {
    lines.push('  hotspots:');
    for (const hs of matrix.hotspots) {
      lines.push(...renderHotspotYamlLines(hs));
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Renders a Mermaid flowchart for the Event Matrix timelines & pivotal milestones.
 */
export function renderEventMatrixMermaid(matrix) {
  const lines = ['flowchart LR'];
  const sanitize = s => String(s ?? 'n').replace(/[^A-Za-z0-9_]/gu, '_');
  const prevPivotalIds = [];

  (matrix.timelines ?? []).forEach((tl, tlIdx) => {
    const sgId = `TL_${tlIdx}_${sanitize(tl.id)}`;
    lines.push(`  subgraph ${sgId}["${String(tl.name).replace(/"/gu, '\'')}"]`);
    let prevId = null;
    for (const ev of tl.events ?? []) {
      const nodeId = `EV_${tlIdx}_${ev.sequence}_${ev.step}_${sanitize(ev.event)}`;
      const badge = ev.pivotal ? '★ ' : '';
      const aggPrefix = ev.aggregate ? `${ev.aggregate}.` : '';
      const label = `${badge}${aggPrefix}${ev.event} (s${ev.sequence}:${ev.step})`.replace(/"/gu, '\'');
      if (ev.pivotal) {
        lines.push(`    ${nodeId}(("${label}"))`);
      } else {
        lines.push(`    ${nodeId}["${label}"]`);
      }
      if (prevId) lines.push(`    ${prevId} --> ${nodeId}`);
      prevId = nodeId;
    }
    lines.push('  end');
    if (prevId) prevPivotalIds.push({ first: tl.events[0] ? `EV_${tlIdx}_${tl.events[0].sequence}_${tl.events[0].step}_${sanitize(tl.events[0].event)}` : null, last: prevId });
  });

  for (let i = 1; i < prevPivotalIds.length; i += 1) {
    if (prevPivotalIds[i - 1].last && prevPivotalIds[i].first) {
      lines.push(`  ${prevPivotalIds[i - 1].last} -.-> ${prevPivotalIds[i].first}`);
    }
  }

  for (const hs of matrix.hotspots ?? []) {
    const hsId = `HS_${sanitize(hs.id)}`;
    const icon = hs.status === 'resolved' ? '✓' : '⚠';
    lines.push(`  ${hsId}{{"${icon} ${String(hs.question).slice(0, 36).replace(/"/gu, '\'')}"}}`);
    for (const evRef of hs.linkedEvents ?? []) {
      const evShort = evRef.includes('.') ? evRef.split('.').pop() : evRef;
      const match = (matrix.cells ?? []).find(c => c.event === evShort || `${c.aggregate}.${c.event}` === evRef);
      if (match) {
        const tlIdx = (matrix.timelines ?? []).findIndex(t => t.name === match.timeline);
        if (tlIdx >= 0) {
          const targetId = `EV_${tlIdx}_${match.sequence}_${match.step}_${sanitize(match.event)}`;
          lines.push(`  ${hsId} -.-> ${targetId}`);
        }
      }
    }
  }

  return lines.join('\n');
}

function formatEventMatrixCell(cell) {
  const parts = [`${cell.pivotal ? '★ ' : ''}**${cell.event}**`];
  if (cell.producerCommands.length > 0) parts.push(`← ${cell.producerCommands.join(', ')}`);
  if (cell.consumerReadModels.length > 0) parts.push(`→ RM:${cell.consumerReadModels.join(', ')}`);
  if (cell.consumerPolicies.length > 0) parts.push(`⚡ ${cell.consumerPolicies.join(', ')}`);
  return parts.join('<br/>');
}

function renderEventMatrixGridSection(timelines, spaceLanes) {
  if (timelines.length === 0 || spaceLanes.length === 0) return [];
  const header = ['Space / Aggregate', ...timelines.map((tl, idx) => `${idx + 1}. ${tl.name}`)];
  const lines = [
    '## 1. 2D Event Matrix (Space/Aggregate × Timeline, Ordered by First Event)',
    '',
    `| ${header.join(' | ')} |`,
    `| :--- | ${timelines.map(() => ':---').join(' | ')} |`,
  ];
  for (const lane of spaceLanes) {
    const row = [`**${lane.name}**`];
    for (const tl of timelines) {
      const matches = lane.events.filter(c => c.timeline === tl.name);
      row.push(matches.length === 0 ? '—' : matches.map(formatEventMatrixCell).join(' → '));
    }
    lines.push(`| ${row.join(' | ')} |`);
  }
  lines.push('');
  return lines;
}

function renderEventMatrixHotspotsSection(hotspots) {
  if (hotspots.length === 0) return [];
  const lines = [
    '## 3. EventStorming Hotspots (Questions & Arbitrations)',
    '',
    '| ID | Status | Blocking | Question | Linked Events | Resolution |',
    '| :--- | :---: | :---: | :--- | :--- | :--- |',
  ];
  for (const hs of hotspots) {
    lines.push(`| \`${hs.id}\` | \`${hs.status}\` | ${hs.blocking ? 'YES' : 'no'} | ${hs.question} | ${(hs.linkedEvents ?? []).join(', ') || '—'} | ${hs.resolution || '—'} |`);
  }
  lines.push('');
  return lines;
}

/**
 * Renders the full Markdown 2D Event Matrix report (Grid + Mermaid + Hotspots ledger).
 */
export function renderEventMatrixMarkdown(matrix) {
  const s = matrix.stats ?? {};
  const recoveredSuffix = s.recoveredFromAggregates
    ? ` · Recovered from \`aggregates/*/notes/\`: **${s.recoveredFromAggregates}**`
    : '';
  const timelines = matrix.timelines ?? [];
  const lines = [
    `# EventStorming 2D Event Matrix (${matrix.system} / ${matrix.subdomain})`,
    '',
    `> Source: \`${matrix.sourceKind}\` · Timelines: **${s.timelineCount ?? 0}** · Events: **${s.eventCount ?? 0}** · Pivotal Milestones: **${s.pivotalCount ?? 0}** · Hotspots: **${s.hotspotCount ?? 0}** (Open: ${s.openHotspotCount ?? 0})${recoveredSuffix}`,
    '',
    ...renderEventMatrixGridSection(timelines, matrix.spaceLanes ?? []),
  ];

  if (timelines.length > 0) {
    lines.push('## 2. Timeline Backbone (Mermaid)', '');
    lines.push('```mermaid', renderEventMatrixMermaid(matrix), '```', '');
  }

  lines.push(...renderEventMatrixHotspotsSection(matrix.hotspots ?? []));
  return lines.join('\n');
}
