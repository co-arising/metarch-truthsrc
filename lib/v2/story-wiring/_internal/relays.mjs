// Explicit typed relay normalizer & validator (#29).
// Kept private under story-wiring/_internal/ to preserve narrow deep-module boundaries (#19).

const VALID_RELAY_KINDS = new Set(['human', 'system', 'notification']);
const VALID_REFRESH_MODES = new Set(['response-merge', 'targeted-reread', 'full-reread']);
const ENDPOINT_KEYS = ['story', 'command', 'event'];
const RELAY_OPTIONAL_STRING_KEYS = [
  'event', 'policy', 'viaReadModel', 'queueLabel', 'queueDelta',
  'actor', 'decision', 'channel', 'refreshMode',
];

export function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function pickOptionalTrimmedStrings(raw, keys) {
  const out = {};
  for (const k of keys) {
    if (typeof raw[k] === 'string' && raw[k].trim()) out[k] = raw[k].trim();
  }
  return out;
}

export function normalizeFilterSpec(rawFilter) {
  if (typeof rawFilter === 'string') return rawFilter.trim() || null;
  if (!isPlainObject(rawFilter)) return null;
  const out = {};
  for (const [k, v] of Object.entries(rawFilter)) {
    const key = String(k).trim();
    const val = v == null ? '' : String(v).trim();
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function extractStringList(rawList) {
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

function resolveDeclaredEvent(eventRef, aggByName) {
  if (aggByName.size === 0) return true;
  if (eventRef.includes('.')) {
    const [aName, eName] = eventRef.split('.', 2);
    return Boolean(aggByName.get(aName)?.events?.some(e => e.name === eName));
  }
  for (const agg of aggByName.values()) {
    if (agg.events?.some(e => e.name === eventRef)) return true;
  }
  return false;
}

function pushRelayError(diagnostics, code, message, file) {
  diagnostics.push({
    severity: 'error',
    code,
    ...(file ? { file } : {}),
    message,
  });
}

function normalizeEndpoint(rawEnd) {
  if (typeof rawEnd === 'string') {
    const story = rawEnd.trim();
    return story ? { story } : null;
  }
  if (!isPlainObject(rawEnd)) return null;
  const picked = pickOptionalTrimmedStrings(rawEnd, ENDPOINT_KEYS);
  return Object.keys(picked).length > 0 ? picked : null;
}

function validateEndpointRef(endpoint, label, { relayLabel, required, storyByName, file, diagnostics }) {
  if (!endpoint?.story) {
    if (required) {
      pushRelayError(diagnostics, 'V2_RELAY_UNKNOWN_STORY',
        `relay "${relayLabel}" ${label}.story is required`, file);
    }
    return;
  }
  if (!storyByName.has(endpoint.story)) {
    pushRelayError(diagnostics, 'V2_RELAY_UNKNOWN_STORY',
      `relay "${relayLabel}" ${label}.story references undeclared story "${endpoint.story}"`, file);
  }
}

function validateRelayFields(norm, raw, ctx) {
  const { relayLabel, file, aggByName, readModelMap, roleNameSet, diagnostics } = ctx;
  if ((norm.kind === 'system' || norm.kind === 'notification') && !norm.event) {
    pushRelayError(diagnostics, 'V2_RELAY_MISSING_EVENT',
      `relay "${relayLabel}" (${norm.kind}) requires an "event" declaration`, file);
  } else if (norm.event && !resolveDeclaredEvent(norm.event, aggByName)) {
    pushRelayError(diagnostics, 'V2_RELAY_UNKNOWN_EVENT',
      `relay "${relayLabel}" references undeclared event "${norm.event}"`, file);
  }
  if (norm.viaReadModel && !readModelMap.has(norm.viaReadModel)) {
    pushRelayError(diagnostics, 'V2_RELAY_UNKNOWN_READMODEL',
      `relay "${relayLabel}" viaReadModel references undeclared readModel "${norm.viaReadModel}"`, file);
  }
  for (const rv of norm.reloadsViews ?? []) {
    if (!readModelMap.has(rv)) {
      pushRelayError(diagnostics, 'V2_RELAY_UNKNOWN_READMODEL',
        `relay "${relayLabel}" reloadsViews references undeclared readModel "${rv}"`, file);
    }
  }
  if (norm.actor && roleNameSet.size > 0 && !roleNameSet.has(norm.actor)) {
    pushRelayError(diagnostics, 'V2_RELAY_UNKNOWN_ACTOR',
      `relay "${relayLabel}" actor references undeclared role "${norm.actor}"`, file);
  }
  if (norm.kind === 'notification' && !norm.channel) {
    pushRelayError(diagnostics, 'V2_RELAY_MISSING_CHANNEL',
      `notification relay "${relayLabel}" requires a "channel" (e.g. websocket, push, voice)`, file);
  }
  if (raw.refreshMode !== undefined && !VALID_REFRESH_MODES.has(norm.refreshMode)) {
    pushRelayError(diagnostics, 'V2_RELAY_INVALID_REFRESH_MODE',
      `relay "${relayLabel}" has invalid refreshMode "${raw.refreshMode}" (allowed: ${[...VALID_REFRESH_MODES].join(', ')})`, file);
  }
}

function normalizeSingleRelay(raw, index, { seenIds, storyByName, readModelMap, aggByName, roleNameSet, diagnostics }) {
  const file = raw.sourceFile ?? null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `relay-${index + 1}`;
  if (seenIds.has(id)) {
    pushRelayError(diagnostics, 'V2_DUPLICATE_RELAY', `duplicate relay id "${id}"`, file);
  }
  seenIds.add(id);
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!VALID_RELAY_KINDS.has(kind)) {
    pushRelayError(diagnostics, 'V2_RELAY_INVALID_KIND',
      `relay "${id}" has invalid kind "${kind}" (allowed: human, system, notification)`, file);
  }
  const from = normalizeEndpoint(raw.from);
  const to = normalizeEndpoint(raw.to);
  validateEndpointRef(from, 'from', { relayLabel: id, required: true, storyByName, file, diagnostics });
  validateEndpointRef(to, 'to', { relayLabel: id, required: kind !== 'notification', storyByName, file, diagnostics });

  const filter = normalizeFilterSpec(raw.filter);
  const reloadsViews = extractStringList(raw.reloadsViews);
  const norm = {
    id,
    kind,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...pickOptionalTrimmedStrings(raw, RELAY_OPTIONAL_STRING_KEYS),
    ...(filter ? { filter } : {}),
    ...(reloadsViews.length > 0 ? { reloadsViews } : {}),
  };
  validateRelayFields(norm, raw, { relayLabel: id, file, aggByName, readModelMap, roleNameSet, diagnostics });
  return norm;
}

export function normalizeRelays(rawRelays, deps) {
  if (!Array.isArray(rawRelays) || rawRelays.length === 0) return [];
  const seenIds = new Set();
  const out = [];
  for (let i = 0; i < rawRelays.length; i += 1) {
    const raw = rawRelays[i];
    if (!isPlainObject(raw)) continue;
    out.push(normalizeSingleRelay(raw, i, { ...deps, seenIds }));
  }
  return out;
}
