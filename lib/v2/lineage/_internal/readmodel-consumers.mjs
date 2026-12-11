// ReadModel field consumer collection for Data Lineage v2.
import { resolveCanonicalEventFields } from '../../structure-loader.mjs';

function resolveReadModelEventRef(rm, evRef, aggMap, aggregates) {
  if (!evRef) return null;
  if (evRef.includes('.')) {
    const [aName, eName] = evRef.split('.', 2);
    const agg = aggMap.get(aName);
    const ev = agg?.events.find(e => e.name === eName);
    return agg && ev ? { agg, ev } : null;
  }
  if (rm.sourceAggregate) {
    const agg = aggMap.get(rm.sourceAggregate);
    const ev = agg?.events.find(e => e.name === evRef);
    if (agg && ev) return { agg, ev };
  }
  for (const agg of aggregates) {
    const ev = agg.events.find(e => e.name === evRef);
    if (ev) return { agg, ev };
  }
  return null;
}

function recordReadModelEventFieldConsumption(rm, src, subscribedEvObjs, ctx) {
  const parts = src.slice('eventField:'.length).trim().split('.');
  const markEv = (evKey, relSegs) => {
    ctx.consumedEventFields.add(`${evKey}.${relSegs[0]}`);
    ctx.nested?.recordEventPathConsumed(evKey, relSegs);
  };
  let siblingRelSegs = [parts[parts.length - 1]];
  if (parts.length >= 3 && ctx.aggMap.has(parts[0])) {
    siblingRelSegs = parts.slice(2);
    markEv(`${parts[0]}.${parts[1]}`, siblingRelSegs);
  } else if (parts.length >= 2 && rm.sourceAggregate) {
    siblingRelSegs = parts.slice(1);
    markEv(`${rm.sourceAggregate}.${parts[0]}`, siblingRelSegs);
  } else if (parts.length >= 2) {
    siblingRelSegs = parts.slice(1);
    for (const agg of ctx.aggregates) {
      if (agg.events.some(e => e.name === parts[0])) markEv(`${agg.name}.${parts[0]}`, siblingRelSegs);
    }
  }
  const rootFieldName = siblingRelSegs[0];
  for (const { agg, ev } of subscribedEvObjs) {
    if (resolveCanonicalEventFields(agg, ev).some(ef => ef.name === rootFieldName)) {
      markEv(`${agg.name}.${ev.name}`, siblingRelSegs);
    }
  }
}

function recordDerivedReadModelExamples(rm, examples, ctx) {
  if (!examples) return;
  for (const ex of examples) {
    const resolved = resolveReadModelEventRef(rm, ex.event, ctx.aggMap, ctx.aggregates);
    if (!resolved) continue;
    const evKey = `${resolved.agg.name}.${resolved.ev.name}`;
    if (ex.eventFields != null && (typeof ex.eventFields !== "object" || Array.isArray(ex.eventFields))) {
      throw new Error();
    }
    for (const k of Object.keys(ex.eventFields ?? {})) {
      ctx.consumedEventFields.add(`${evKey}.${k}`);
      ctx.nested?.recordEventPathConsumed(evKey, [k]);
    }
  }
}

function recordReadModelFieldConsumption(rm, f, subscribedEvObjs, ctx) {
  if (!f.source) return;
  const src = f.source.trim();
  if (src.startsWith('eventField:')) {
    recordReadModelEventFieldConsumption(rm, src, subscribedEvObjs, ctx);
    return;
  }
  if (src.startsWith('stateField:')) {
    const parts = src.slice('stateField:'.length).trim().split('.');
    if (parts.length >= 2 && ctx.aggMap.has(parts[0])) {
      ctx.readStateFields.add(`${parts[0]}.${parts[1]}`);
      ctx.nested?.recordStatePathRead(parts[0], parts.slice(1));
    } else if (rm.sourceAggregate) {
      ctx.readStateFields.add(`${rm.sourceAggregate}.${parts[0]}`);
      ctx.nested?.recordStatePathRead(rm.sourceAggregate, parts);
    }
    return;
  }
  if (src === 'derived' || src.startsWith('derived:')) recordDerivedReadModelExamples(rm, f.examples, ctx);
}

export function collectReadModelConsumers(structures, aggMap, state) {
  const aggregates = structures.aggregates;
  const ctx = {
    aggMap,
    aggregates,
    consumedEventFields: state.consumedEventFields,
    readStateFields: state.readStateFields,
    nested: state.nested,
  };
  for (const rm of structures.readModels ?? []) {
    const subscribedEvObjs = (rm.sourceEvents ?? [])
      .map(ref => resolveReadModelEventRef(rm, String(ref), aggMap, aggregates))
      .filter(Boolean);
    for (const f of rm.fields) recordReadModelFieldConsumption(rm, f, subscribedEvObjs, ctx);
  }
}
