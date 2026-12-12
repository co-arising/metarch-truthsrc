// Orthogonal structure loader for co-arising 2.0 (structures in YAML/JSON; zero @guard allowed).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';
import { attachReadModelRationale, checkReadModelLineageIntegrity } from './readmodel-rationale.mjs';
import { applyStoryAndJourneyWiring } from './story-wiring.mjs';
import { formatType, validateDefaultValue } from '../ears/type-compat.mjs';
import { validateEventFieldSource, validateStateFieldSource } from './structure-loader/_internal/readmodel-source-check.mjs';
import { normalizeSagaParticipants } from './saga-participant.mjs';
import { normalizeSagaWiring } from './saga-recovery.mjs';
import { normalizeStateFunctions } from './structure-loader/_internal/state-functions.mjs';

const FORBIDDEN_LEGACY_KEYS = new Set(['@guard', 'guard', 'guards', 'guardExpr', 'expressions', 'domainDecision']);

// Common misspelled/unsupported type names that must NOT silently fall back to nominal String
const INVALID_TYPE_TYPOS = new Set([
  'int', 'integer', 'long', 'str', 'string', 'bool', 'boolean', 'decimal',
  'float', 'double', 'number', 'num', 'any', 'object', 'void', 'null', 'none',
  'Lng', 'Str', 'Int32', 'Int64', 'Float', 'Double', 'Number', 'BigDecimal', 'BigInt',
  'Date', 'DateTime', 'Timestamp', 'Any', 'Object', 'Void', 'Unknown',
  'Option', 'List', 'Array', 'Set', 'Dict', 'Map', 'Optional', 'Seq', 'Dec',
]);

const VALID_EVENT_WAIVERS = new Set([
  'routing-id',
  'redundant-param',
  'saga-trigger',
  'audit-only',
  'notification-only',
]);

const VALID_STATE_WAIVERS = new Set([
  'audit-log',
  'external-read',
  'immutable-config',
  'seed-only',
]);

const VALID_READMODEL_WAIVERS = new Set([
  'derived',
  'computed-at-query',
  'external-enrichment',
]);

const VALID_PARAM_WAIVERS = new Set([
  'transient-input',
  'routing-id',
  'external-compat',
  'cloze-consumed',
  'audit-only',
]);

const VALID_ROLE_KINDS = new Set([
  'human',
  'system',
  'scheduler',
  'webhook',
  'ai-agent',
]);

const VALID_CALLER_KINDS = new Set([
  'human',
  'system',
  'scheduler',
  'webhook',
  'anonymous',
]);

const VALID_AUTHZ_MODES = new Set([
  'auth-core',
  'static-roles',
  'external-pdp',
  'resource-policy',
  'public',
  'internal-only',
]);

const VALID_ROWSCOPE_KINDS = new Set([
  'self',
  'org',
  'tenant',
  'global',
]);

const VALID_FIELD_SENSITIVITIES = new Set([
  'public',
  'internal',
  'pii',
  'secret',
  'tokenized-pii',
]);

const VALID_PII_STRATEGIES = new Set([
  'pii-vault',
  'crypto-shredding',
  'statutory-retention',
]);

const VALID_DATA_RESIDENCIES = new Set([
  'cn-mainland',
  'eu-only',
  'us-only',
  'region-isolated',
  'global',
]);

const VALID_LEGAL_SIGNOFFS = new Set([
  'pending-counsel',
  'approved',
  'waived',
]);

const VALID_HOTSPOT_STATUSES = new Set([
  'open',
  'resolved',
  'dismissed',
]);

const VALID_RELATION_CARDINALITIES = new Set([
  '1:1',
  '1:N',
  'N:1',
  'N:M',
]);

function normalizeContextParam(raw, opLabel, file, diagnostics) {
  if (typeof raw === 'string') {
    const m = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/u);
    if (m) return { name: m[1].trim(), from: m[2].trim() };
    return { name: raw.trim(), from: `param.${raw.trim()}` };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (Object.hasOwn(raw, 'name') && Object.hasOwn(raw, 'from')) {
      return { name: String(raw.name).trim(), from: String(raw.from).trim() };
    }
    const entries = Object.entries(raw);
    if (entries.length === 1) {
      return { name: String(entries[0][0]).trim(), from: String(entries[0][1]).trim() };
    }
  }
  diagnostics.push({
    severity: 'error',
    code: 'V2_AUTHZ_INVALID_CONTRACT',
    ...(file ? { file } : {}),
    message: `${opLabel}: invalid authz.contextParams entry`,
  });
  return null;
}

function extractBindPrincipalPair(raw) {
  if (typeof raw === 'string') {
    const m = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/u);
    return m ? { param: m[1].trim(), from: m[2].trim() } : { param: null, from: null };
  }
  if (!isPlainObj(raw)) return { param: null, from: null };
  if (Object.hasOwn(raw, 'param') && Object.hasOwn(raw, 'from')) {
    return { param: String(raw.param).trim(), from: String(raw.from).trim() };
  }
  if (Object.hasOwn(raw, 'name') && Object.hasOwn(raw, 'from')) {
    return { param: String(raw.name).trim(), from: String(raw.from).trim() };
  }
  const entries = Object.entries(raw);
  if (entries.length === 1) {
    return { param: String(entries[0][0]).trim(), from: String(entries[0][1]).trim() };
  }
  return { param: null, from: null };
}

function normalizeBindPrincipalEntry(raw, opLabel, paramNames, file, diagnostics) {
  const { param, from } = extractBindPrincipalPair(raw);
  if (!param || !from) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: invalid authz.bindPrincipal entry`, file);
    return null;
  }
  if (!paramNames.has(param)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_BIND_PARAM',
      `${opLabel}: authz.bindPrincipal target "${param}" references missing operation parameter`, file);
  }
  const validSource = from === 'principal.id'
    || from === 'principal.tenantId'
    || from === 'principal.roles'
    || /^principal\.attributes\.[A-Za-z_][A-Za-z0-9_]*$/u.test(from);
  if (!validSource) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT',
      `${opLabel}: authz.bindPrincipal "${param}" has invalid source "${from}" (allowed: principal.id, principal.tenantId, principal.roles, principal.attributes.<key>)`, file);
  }
  return { param, from };
}

function validateAuthzResourceIdFrom(idFrom, opLabel, { paramNames, file, diagnostics }) {
  if (!idFrom) return;
  const validIdSource = idFrom.startsWith('param.') || idFrom.startsWith('header.') || idFrom.startsWith('token.');
  if (!validIdSource) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT',
      `${opLabel}: authz.resource.idFrom "${idFrom}" must start with "param.", "header.", or "token."`, file);
    return;
  }
  if (!idFrom.startsWith('param.')) return;
  const pName = idFrom.slice(6).trim();
  if (!paramNames.has(pName)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_RESOURCE_PARAM',
      `${opLabel}: authz.resource.idFrom references missing operation parameter "${pName}"`, file);
  }
}

function validateAuthzResourceOwnerField(ownerField, type, opLabel, { aggByName, file, diagnostics }) {
  if (!ownerField) return;
  if (ownerField.includes('.')) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_RESOURCE_FIELD',
      `${opLabel}: authz.resource.ownerField "${ownerField}" must be a flat top-level field name (nested paths are not supported in runtime snapshots)`, file);
    return;
  }
  if (!aggByName || type.includes('.') || !aggByName.has(type)) return;
  const agg = aggByName.get(type);
  const knownFields = new Set((agg.stateFields ?? []).map(f => f.name));
  if (agg.idField) knownFields.add(agg.idField);
  if (!knownFields.has(ownerField)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_RESOURCE_FIELD',
      `${opLabel}: authz.resource.ownerField "${ownerField}" does not exist on aggregate "${type}"`, file);
  }
}

function normalizeAuthzResource(rawRes, opLabel, ctx) {
  if (!rawRes) return null;
  if (!isPlainObj(rawRes)) {
    pushLoaderError(ctx.diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: authz.resource must be an object`, ctx.file);
    return null;
  }
  const type = String(rawRes.type ?? '').trim();
  if (!type) {
    pushLoaderError(ctx.diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: authz.resource requires a non-empty "type"`, ctx.file);
    return null;
  }
  const idFrom = rawRes.idFrom ? String(rawRes.idFrom).trim() : null;
  validateAuthzResourceIdFrom(idFrom, opLabel, ctx);
  const ownerField = rawRes.ownerField ? String(rawRes.ownerField).trim() : null;
  validateAuthzResourceOwnerField(ownerField, type, opLabel, ctx);
  const ownerPrincipalKey = rawRes.ownerPrincipalKey ? String(rawRes.ownerPrincipalKey).trim() : 'id';
  const relation = rawRes.relation ? String(rawRes.relation).trim() : null;
  return {
    type,
    ...(idFrom ? { idFrom } : {}),
    ...(ownerField ? { ownerField } : {}),
    ownerPrincipalKey,
    ...(relation ? { relation } : {}),
  };
}

function validateEntitlementSource(source, code, opLabel, { aggByName, readModelMap, file, diagnostics }) {
  if (!source || source.includes('.')) return;
  const inAgg = aggByName?.has(source) ?? false;
  const inRm = readModelMap?.has(source) ?? false;
  if (!inAgg && !inRm) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_ENTITLEMENT_SOURCE',
      `${opLabel}: authz.requiresEntitlement "${code}" references undeclared local source "${source}" (declare it or use "<subdomain>.<Target>" for cross-subdomain references)`, file);
  }
}

function normalizeSingleAuthzEntitlement(raw, opLabel, ctx) {
  const { paramNames, file, diagnostics } = ctx;
  if (typeof raw === 'string') {
    const code = raw.trim();
    if (!code) {
      pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: authz.requiresEntitlement entry cannot be empty`, file);
      return null;
    }
    return { code };
  }
  if (!isPlainObj(raw)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: invalid authz.requiresEntitlement entry`, file);
    return null;
  }
  const code = String(raw.code ?? '').trim();
  if (!code) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: authz.requiresEntitlement requires a non-empty "code"`, file);
    return null;
  }
  const source = raw.source ? String(raw.source).trim() : null;
  validateEntitlementSource(source, code, opLabel, ctx);
  const matchParam = raw.matchParam ? String(raw.matchParam).trim() : null;
  if (matchParam && !paramNames.has(matchParam)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_ENTITLEMENT_PARAM',
      `${opLabel}: authz.requiresEntitlement "${code}" matchParam references missing operation parameter "${matchParam}"`, file);
  }
  return {
    code,
    ...(source ? { source } : {}),
    ...(matchParam ? { matchParam } : {}),
  };
}

function normalizeAuthzEntitlements(rawList, opLabel, ctx) {
  if (!rawList) return [];
  const items = Array.isArray(rawList) ? rawList : [rawList];
  const out = [];
  for (const raw of items) {
    const entry = normalizeSingleAuthzEntitlement(raw, opLabel, ctx);
    if (entry) out.push(entry);
  }
  return out;
}

function normalizeCallerKind(rawCallerKind, opLabel, file, diagnostics) {
  const callerKind = rawCallerKind ? String(rawCallerKind).trim() : null;
  if (callerKind && !VALID_CALLER_KINDS.has(callerKind)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT',
      `${opLabel}: invalid callerKind "${callerKind}" (allowed: ${[...VALID_CALLER_KINDS].join(', ')})`, file);
    return null;
  }
  return callerKind;
}

function extractAuthzScope(rawScope) {
  if (typeof rawScope === 'string') return rawScope.trim();
  if (rawScope && typeof rawScope === 'object') return String(rawScope.kind ?? '').trim() || null;
  return null;
}

function normalizeAuthzAllowedRoles(rawAllowedRoles, opLabel, roleNameSet, file, diagnostics) {
  const allowedRoles = Array.isArray(rawAllowedRoles) ? rawAllowedRoles.map(String) : [];
  if (roleNameSet.size === 0) return allowedRoles;
  for (const r of allowedRoles) {
    if (!roleNameSet.has(r)) {
      pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_ROLE', `${opLabel}: authz.allowedRoles references undeclared role "${r}"`, file);
    }
  }
  return allowedRoles;
}

function normalizeAuthzContextParams(rawContextParams, opLabel, paramNames, file, diagnostics) {
  const contextParams = [];
  for (const rawCp of rawContextParams ?? []) {
    const cp = normalizeContextParam(rawCp, opLabel, file, diagnostics);
    if (!cp) continue;
    if (cp.from.startsWith('param.')) {
      const pName = cp.from.slice(6).trim();
      if (!paramNames.has(pName)) {
        pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_CONTEXT_PARAM',
          `${opLabel}: authz.contextParams "${cp.name}" references missing operation parameter "${pName}"`, file);
      }
    }
    contextParams.push(cp);
  }
  return contextParams;
}

function normalizeAuthzBindPrincipals(rawBindPrincipal, opLabel, paramNames, file, diagnostics) {
  const bindPrincipal = [];
  if (Array.isArray(rawBindPrincipal)) {
    for (const rawBp of rawBindPrincipal) {
      const bp = normalizeBindPrincipalEntry(rawBp, opLabel, paramNames, file, diagnostics);
      if (bp) bindPrincipal.push(bp);
    }
    return bindPrincipal;
  }
  if (rawBindPrincipal && typeof rawBindPrincipal === 'object') {
    for (const [k, v] of Object.entries(rawBindPrincipal)) {
      const bp = normalizeBindPrincipalEntry({ param: k, from: v }, opLabel, paramNames, file, diagnostics);
      if (bp) bindPrincipal.push(bp);
    }
  }
  return bindPrincipal;
}

function resolveAuthzModeAndAction(rawAuthz, opCtx, { opLabel, file, diagnostics }) {
  const mode = String(rawAuthz.mode ?? '').trim();
  if (!VALID_AUTHZ_MODES.has(mode)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT',
      `${opLabel}: invalid authz.mode "${mode}" (allowed: ${[...VALID_AUTHZ_MODES].join(', ')})`, file);
  }
  const fallbackAction = opCtx.defaultAction === undefined
    ? `${opCtx.context}:${opCtx.portName}:${opCtx.opName}`
    : opCtx.defaultAction;
  const action = rawAuthz.action ? String(rawAuthz.action).trim() : fallbackAction;
  const policyRef = rawAuthz.policyRef ? String(rawAuthz.policyRef).trim() : null;
  if (mode === 'external-pdp' && !policyRef) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: authz.mode "external-pdp" requires a non-empty policyRef`, file);
  }
  return { mode, action, policyRef };
}

function normalizeOperationAuthz(rawAuthz, rawCallerKind, opCtx, loaderCtx) {
  const { portName, opName, parameters, label = null } = opCtx;
  const { roleNameSet, aggByName = null, readModelMap = null, file, diagnostics } = loaderCtx;
  const opLabel = label ?? `port "${portName}.${opName}"`;
  let callerKind = normalizeCallerKind(rawCallerKind, opLabel, file, diagnostics);
  if (!rawAuthz) return { callerKind, authz: null };
  if (!isPlainObj(rawAuthz)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: authz must be an object`, file);
    return { callerKind, authz: null };
  }
  const { mode, action, policyRef } = resolveAuthzModeAndAction(rawAuthz, opCtx, { opLabel, file, diagnostics });
  if (!callerKind && mode === 'public') callerKind = 'anonymous';
  const scope = extractAuthzScope(rawAuthz.scope);
  const allowedRoles = normalizeAuthzAllowedRoles(rawAuthz.allowedRoles, opLabel, roleNameSet, file, diagnostics);
  const paramNames = new Set((parameters ?? []).map(p => p.name));
  const authzCtx = { paramNames, aggByName, readModelMap, file, diagnostics };
  const contextParams = normalizeAuthzContextParams(rawAuthz.contextParams, opLabel, paramNames, file, diagnostics);
  const resource = normalizeAuthzResource(rawAuthz.resource ?? null, opLabel, authzCtx);
  if (mode === 'resource-policy' && !resource) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_INVALID_CONTRACT', `${opLabel}: authz.mode "resource-policy" requires a "resource" target declaration`, file);
  }
  const bindPrincipal = normalizeAuthzBindPrincipals(rawAuthz.bindPrincipal, opLabel, paramNames, file, diagnostics);
  const requiresEntitlement = normalizeAuthzEntitlements(rawAuthz.requiresEntitlement ?? null, opLabel, authzCtx);
  return {
    callerKind,
    authz: {
      mode,
      ...compactTruthy({ action, scope, allowedRoles, policyRef, contextParams, resource, bindPrincipal, requiresEntitlement }),
    },
  };
}

// GetState API ("stateApi"): an opt-in HTTP read of one aggregate's consistent state. Truth switches it on per
// context (`stateApi.enabled`) and/or per aggregate, and declares its authz rule with the vocabulary port operations
// use. Which aggregates end up served, and with which effective rule, is resolved per aggregate in
// lib/v2/codegen/onion-routes.mjs#deriveStateApiRoutes.
const STATE_API_AUTHZ_MODES = new Set(['auth-core', 'static-roles', 'external-pdp', 'resource-policy']);
const STATE_API_ID_PARAM = { name: 'id' };

function stateApiError(file, label, message, diagnostics) {
  diagnostics.push({
    severity: 'error',
    code: 'V2_STATE_API',
    ...(file ? { file } : {}),
    message: `${label}: ${message}`,
  });
}

function parseStateApiSwitch(raw, label, file, diagnostics) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    stateApiError(file, label, 'must be an object with optional "enabled" (boolean) and "authz"', diagnostics);
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'enabled' && key !== 'authz') {
      stateApiError(file, label, `unknown key "${key}" (allowed: enabled, authz)`, diagnostics);
    }
  }
  let enabled = null;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      stateApiError(file, label, 'enabled must be a boolean', diagnostics);
    } else {
      enabled = raw.enabled;
    }
  }
  let authz = null;
  if (raw.authz !== undefined) {
    if (!raw.authz || typeof raw.authz !== 'object' || Array.isArray(raw.authz)) {
      stateApiError(file, label, 'authz must be an object', diagnostics);
    } else {
      authz = raw.authz;
    }
  }
  return { enabled, authz };
}

/** Rules the GetState API adds on top of the shared authz vocabulary. Returns false when the rule is unusable. */
function checkStateApiRuleShape(rawAuthz, label, aggregate, file, diagnostics) {
  const mode = String(rawAuthz?.mode ?? '').trim();
  if (!STATE_API_AUTHZ_MODES.has(mode)) {
    stateApiError(
      file,
      label,
      `authz.mode "${mode}" is not an authenticated rule (allowed: ${[...STATE_API_AUTHZ_MODES].join(', ')}) — the GetState API serves write-side state and is never public`,
      diagnostics,
    );
    return false;
  }
  let usable = true;
  for (const key of ['bindPrincipal', 'contextParams']) {
    if (rawAuthz[key] !== undefined) {
      stateApiError(file, label, `authz.${key} does not apply to the GetState API (its only input is the id path parameter)`, diagnostics);
      usable = false;
    }
  }
  const resource = rawAuthz.resource;
  if (aggregate && resource && typeof resource === 'object') {
    const type = String(resource.type ?? '').trim();
    if (type && type !== aggregate.name) {
      stateApiError(
        file,
        label,
        `authz.resource.type "${type}" must be "${aggregate.name}": the GetState API of an aggregate authorizes exactly that aggregate's state`,
        diagnostics,
      );
      usable = false;
    }
    if (resource.idFrom !== undefined && String(resource.idFrom).trim() !== 'param.id') {
      stateApiError(file, label, `authz.resource.idFrom "${resource.idFrom}" must be "param.id"`, diagnostics);
      usable = false;
    }
  }
  return usable;
}

function normalizeAggregateStateApiMap(aggregates, normalizeRule, diagnostics) {
  const byAggregate = new Map();
  for (const agg of aggregates) {
    if (agg._rawStateApi === undefined) continue;
    const file = agg._stateApiFile ?? null;
    const label = `aggregate "${agg.name}" stateApi`;
    const own = parseStateApiSwitch(agg._rawStateApi, label, file, diagnostics);
    if (!own) continue;
    const declared = {};
    if (own.enabled !== null) declared.enabled = own.enabled;
    if (own.authz && checkStateApiRuleShape(own.authz, `${label}.authz`, agg, file, diagnostics)) {
      declared.authz = normalizeRule(own.authz, `${label}.authz`, file);
    }
    if (Object.keys(declared).length > 0) byAggregate.set(agg.name, declared);
  }
  return byAggregate;
}

function normalizeContextStateApi({ rawContext, rawContextFile, aggregates, byAggregate, normalizeRule, diagnostics }) {
  if (rawContext === null) return null;
  const ctxSwitch = parseStateApiSwitch(rawContext, 'stateApi', rawContextFile, diagnostics);
  if (!ctxSwitch) return null;
  const declared = {};
  if (ctxSwitch.enabled !== null) declared.enabled = ctxSwitch.enabled;
  if (ctxSwitch.authz) {
    const label = 'stateApi.authz';
    // The context-level rule serves every aggregate that declares no rule of its own, so its resource can only
    // stand for one aggregate when exactly one is left.
    const applicable = aggregates.filter(a => !byAggregate.get(a.name)?.authz);
    const resourceType = String(ctxSwitch.authz.resource?.type ?? '').trim();
    if (ctxSwitch.authz.resource && applicable.length > 1) {
      stateApiError(
        rawContextFile,
        label,
        `resource.type "${resourceType}" cannot stand for aggregates ${applicable.map(a => a.name).join(', ')}; declare the rule on the aggregate (aggregates[].stateApi.authz)`,
        diagnostics,
      );
    }
    const singleAgg = applicable.length === 1 ? applicable[0] : null;
    if (checkStateApiRuleShape(ctxSwitch.authz, label, singleAgg, rawContextFile, diagnostics)) {
      declared.authz = normalizeRule(ctxSwitch.authz, label, rawContextFile);
    }
  }
  return Object.keys(declared).length > 0 ? declared : null;
}

/**
 * Validates every stateApi declaration against the aggregates it applies to. Returns null when truth declares none,
 * else `{ context: { enabled?, authz? } | null, byAggregate: Map<aggregate, { enabled?, authz? }> }` with every
 * authz rule normalized exactly like a port operation's.
 */
function normalizeStateApi({
  rawContext,
  rawContextFile,
  aggregates,
  context,
  roleNameSet,
  aggByName,
  readModelMap,
  writeAuthority,
  diagnostics,
}) {
  if (rawContext === null && !aggregates.some(a => a._rawStateApi !== undefined)) return null;
  if (writeAuthority === 'postgres-outbox') {
    stateApiError(null, 'stateApi', 'is not available with writeAuthority "postgres-outbox" (aggregate state is owned by PostgreSQL in that mode)', diagnostics);
    return null;
  }
  const normalizeRule = (rawAuthz, label, file) => normalizeOperationAuthz(
    rawAuthz,
    'human',
    { portName: 'stateApi', opName: label, context, parameters: [STATE_API_ID_PARAM], label, defaultAction: null },
    { roleNameSet, aggByName, readModelMap, file, diagnostics },
  ).authz;

  const byAggregate = normalizeAggregateStateApiMap(aggregates, normalizeRule, diagnostics);
  const contextDecl = normalizeContextStateApi({ rawContext, rawContextFile, aggregates, byAggregate, normalizeRule, diagnostics });
  return { context: contextDecl, byAggregate };
}

function parseWaiveLineage(raw, allowedSet, contextLabel, file, diagnostics) {
  if (raw === undefined || raw === null || raw === '') return null;
  let reason;
  let ref = null;
  let note = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx >= 0) {
      reason = trimmed.slice(0, colonIdx).trim();
      ref = trimmed.slice(colonIdx + 1).trim() || null;
    } else {
      reason = trimmed;
    }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    reason = String(raw.reason ?? '').trim();
    ref = raw.ref ? String(raw.ref).trim() : null;
    note = raw.note ? String(raw.note).trim() : null;
  } else {
    diagnostics.push({
      severity: 'error',
      code: 'V2_INVALID_LINEAGE_WAIVER',
      ...(file ? { file } : {}),
      message: `${contextLabel}: waiveLineage must be a string or { reason, ref?, note? } object`,
    });
    return null;
  }

  if (!allowedSet.has(reason)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_INVALID_LINEAGE_WAIVER',
      ...(file ? { file } : {}),
      message: `${contextLabel}: invalid waiveLineage reason "${reason}" (allowed: ${[...allowedSet].join(', ')})`,
    });
    return null;
  }

  return {
    reason,
    ...(ref ? { ref } : {}),
    ...(note ? { note } : {}),
  };
}

function scanForbiddenLegacyKeys(node, file, pathParts = [], errors = []) {
  if (!node || typeof node !== 'object') return errors;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => scanForbiddenLegacyKeys(item, file, [...pathParts, `[${idx}]`], errors));
    return errors;
  }
  for (const [key, val] of Object.entries(node)) {
    const nextPath = [...pathParts, key];
    if (FORBIDDEN_LEGACY_KEYS.has(key)) {
      errors.push({
        severity: 'error',
        code: 'V2_LEGACY_GUARD_FORBIDDEN',
        file,
        message: `legacy behavioral field "${nextPath.join('.')}" is forbidden in co-arising 2.0 structure files; declare all behavior in *.ears`,
      });
    }
    if (typeof val === 'string' && /domain-decision@4|domain-guards-v[34]/u.test(val)) {
      errors.push({
        severity: 'error',
        code: 'V2_LEGACY_GUARD_FORBIDDEN',
        file,
        message: `legacy expression schema reference "${val}" at "${nextPath.join('.')}" is forbidden in co-arising 2.0`,
      });
    }
    scanForbiddenLegacyKeys(val, file, nextPath, errors);
  }
  return errors;
}

const BINDING_FILE_RE = /(?:^|[-_.])(?:readside|read-side|projections?|effects?|effect-binding|testing|test-strategy)(?:[-_.].*)?\.(?:yaml|yml|json)$/iu;
const NON_STRUCTURE_FILE_RE = /^(?:domain-map|context-map|truthsrc\.v2)\.(?:yaml|yml|json)$/iu;

function collectStructureFiles(inputPath, { excludeBindings = false } = {}) {
  const abs = resolve(inputPath);
  const st = statSync(abs);
  if (st.isFile()) return [abs];
  const files = [];
  const walk = dir => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excludeBindings && entry.name === 'bindings') continue;
        walk(full);
      } else if (entry.isFile() && /\.(?:yaml|yml|json)$/u.test(entry.name)) {
        if (excludeBindings && (BINDING_FILE_RE.test(entry.name) || NON_STRUCTURE_FILE_RE.test(entry.name))) {
          continue;
        }
        files.push(full);
      }
    }
  };
  walk(abs);
  return files;
}

function normalizeAliases(name) {
  const lower = name.toLowerCase();
  const parts = name.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').split(' ').map(s => s.toLowerCase());
  const aliases = new Set(['state', lower]);
  if (parts.length > 0) aliases.add(parts[parts.length - 1]);
  return [...aliases];
}

function splitTopLevelComma(inner) {
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '[' || ch === '(') depth += 1;
    else if (ch === ']' || ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      return [inner.slice(0, i).trim(), inner.slice(i + 1).trim()];
    }
  }
  return null;
}

function reportUnknownType(opts, text, hint = '') {
  if (!opts?.diagnostics) return;
  const where = opts.contextLabel ? ` at ${opts.contextLabel}` : '';
  const suffix = hint ? ` (${hint})` : '';
  opts.diagnostics.push({
    severity: 'error',
    code: 'V2_UNKNOWN_TYPE',
    ...(opts.file ? { file: opts.file } : {}),
    message: `invalid or undeclared type "${text}"${where}${suffix}`,
  });
}

function parseParameterizedTypeExpr(text, exactMap, voMap, opts) {
  if (text.startsWith('Map[') && text.endsWith(']')) {
    const inner = text.slice(4, -1).trim();
    const parts = splitTopLevelComma(inner);
    if (!parts || !parts[0] || !parts[1]) {
      reportUnknownType(opts, text, 'expected Map[KeyType, ValueType]');
      return { kind: 'unknown' };
    }
    return {
      kind: 'map',
      key: parseTypeExpr(parts[0], exactMap, voMap, opts),
      value: parseTypeExpr(parts[1], exactMap, voMap, opts),
    };
  }
  if (text.startsWith('Optional[') && text.endsWith(']')) {
    const inner = text.slice(9, -1).trim();
    if (!inner) {
      reportUnknownType(opts, text, 'expected Optional[ElementType]');
      return { kind: 'unknown' };
    }
    return { kind: 'optional', element: parseTypeExpr(inner, exactMap, voMap, opts) };
  }
  if (text.startsWith('Seq[') && text.endsWith(']')) {
    const inner = text.slice(4, -1).trim();
    if (!inner) {
      reportUnknownType(opts, text, 'expected Seq[ElementType]');
      return { kind: 'unknown' };
    }
    return { kind: 'sequence', element: parseTypeExpr(inner, exactMap, voMap, opts) };
  }
  const decMatch = text.match(/^Decimal\((\d+)\)$/u);
  return decMatch ? { kind: 'decimal', scale: Number(decMatch[1]) } : null;
}

function parseBuiltinPrimitiveType(text, allowUnit) {
  if (text === 'Unit' && allowUnit) return { kind: 'unit', typeName: 'Unit' };
  if (text === 'Int' || text === 'Integer' || text === 'Long') return { kind: 'int', typeName: text };
  if (text === 'Bool' || text === 'Boolean') return { kind: 'bool', typeName: text };
  if (text === 'String') return { kind: 'string', typeName: text };
  if (text === 'Decimal') return { kind: 'decimal', scale: 2, typeName: text };
  return null;
}

function parseBuiltinOrDeclaredType(text, exactMap, voMap, opts) {
  const primitive = parseBuiltinPrimitiveType(text, opts.allowUnit);
  if (primitive) return primitive;

  if (exactMap.has(text)) {
    const ex = exactMap.get(text);
    if (ex.form === 'unit-decimal') {
      return {
        kind: 'record',
        typeName: text,
        exactForm: 'unit-decimal',
        fields: {
          [ex.amountField ?? 'amount']: { kind: 'decimal', scale: ex.scale },
          [ex.unitField ?? 'currency']: { kind: 'string', units: ex.units ?? [] },
        },
      };
    }
    return { kind: 'decimal', typeName: text, scale: ex.scale };
  }

  if (voMap.has(text)) { // recursive VOs: mark the cycle, consuming gate fails closed
    const expanding = opts._voExpanding ?? new Set();
    if (expanding.has(text)) return { kind: 'record', typeName: text, fields: {}, cyclic: true };
    expanding.add(text); const fields = {};
    for (const f of voMap.get(text).fields ?? []) fields[f.name] = f.resolvedType ?? parseTypeExpr(f.type, exactMap, voMap, { ...opts, _voExpanding: expanding });
    expanding.delete(text); return { kind: 'record', typeName: text, fields };
  }

  if (opts.readModelMap?.has(text)) {
    return { kind: 'read-model', typeName: text };
  }
  return null;
}

function parseNominalOrUnknownType(text, opts) {
  // Reject malformed generic/parameterized types, whitespace, invalid symbols, or common typos
  if (/[[\]()?<>\s,;:]/u.test(text)) {
    let suggestion = 'expected Int, Long, Bool, String, Decimal(N), Optional[T], Seq[T], Map[K, V], or declared type';
    if (/^Option\[/u.test(text)) suggestion = 'use Optional[T] instead of Option[T]';
    else if (/^(?:List|Array)\[/u.test(text)) suggestion = 'use Seq[T] instead of List[T]/Array[T]';
    reportUnknownType(opts, text, suggestion);
    return { kind: 'unknown' };
  }

  if (INVALID_TYPE_TYPOS.has(text) || (text === 'Unit' && !opts.allowUnit)) {
    reportUnknownType(opts, text, 'use canonical v2 types: Int, Long, Bool, String, Decimal(N), Optional[T], Seq[T], Map[K, V]');
    return { kind: 'unknown' };
  }

  if (!/^[A-Z][A-Za-z0-9_]*$/u.test(text)) {
    reportUnknownType(opts, text, 'nominal ID types must be PascalCase identifiers (e.g. AccountId, OrderId)');
    return { kind: 'unknown' };
  }

  // If project explicitly declares a closed `nominalTypes:` list, enforce membership
  if (opts.nominalTypes && opts.nominalTypes.size > 0 && !opts.nominalTypes.has(text)) {
    reportUnknownType(opts, text, 'not registered in nominalTypes, exactTypes, or valueObjects');
    return { kind: 'unknown' };
  }

  // Nominal string/ID type (e.g. AccountId, OrderId)
  return { kind: 'string', typeName: text, nominal: true };
}

// Parse concise type expressions: "Int", "String", "Bool", "Decimal(2)", "Money",
// "Map[AccountId, AmountDecimal]", "Optional[String]", "Seq[Item]"
export function parseTypeExpr(rawType, exactMap, voMap, opts = {}) {
  if (rawType && typeof rawType === 'object' && rawType.kind) return rawType;
  const text = String(rawType ?? '').trim();
  if (!text) {
    reportUnknownType(opts, '', 'type expression cannot be empty');
    return { kind: 'unknown' };
  }
  const parameterized = parseParameterizedTypeExpr(text, exactMap, voMap, opts);
  if (parameterized) return parameterized;
  const declared = parseBuiltinOrDeclaredType(text, exactMap, voMap, opts);
  if (declared) return declared;
  return parseNominalOrUnknownType(text, opts);
}

function parseConciseDefaultValue(rawDef) {
  if (rawDef === '[]') return [];
  if (rawDef === '{}') return {};
  if (rawDef === 'true') return true;
  if (rawDef === 'false') return false;
  if (rawDef === 'null' || rawDef === 'none') return null;
  if (rawDef.startsWith('"') && rawDef.endsWith('"')) return JSON.parse(rawDef);
  if (/^-?\d+$/u.test(rawDef)) return Number(rawDef);
  return rawDef;
}

function parseFieldSpec(entry) {
  if (isPlainObj(entry) && !Object.hasOwn(entry, 'name')) {
    const entries = Object.entries(entry);
    if (entries.length === 1) {
      const [fieldName, rawTypeSpec] = entries[0];
      return parseFieldSpec(`${fieldName}: ${String(rawTypeSpec ?? '').trim()}`);
    }
  }
  if (typeof entry === 'string') {
    // Support concise syntax: "minPurchase: AmountDecimal = \"0.00\""
    const m = entry.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=]+?)(?:\s*=\s*(.+))?$/u);
    if (!m) throw new Error(`V2_STRUCTURE_ERROR: invalid field declaration "${entry}"`);
    const name = m[1].trim();
    const type = m[2].trim();
    const defaultValue = m[3] !== undefined ? parseConciseDefaultValue(m[3].trim()) : undefined;
    return { name, type, defaultValue, enumValues: null, sealedEnum: false, source: null, rawWaive: null, rawSensitivity: null };
  }
  return {
    name: entry.name,
    type: entry.type,
    defaultValue: entry.default ?? entry.defaultValue,
    enumValues: Array.isArray(entry.enum) ? entry.enum.map(String) : null,
    sealedEnum: entry.sealedEnum === true,
    source: entry.source ? String(entry.source) : null,
    rawWaive: entry.waiveLineage ?? entry.waive ?? null,
    rawSensitivity: entry.sensitivity ? String(entry.sensitivity).trim() : null,
  };
}

function attachEnumValues(resolvedType, enumValues) {
  if (!enumValues || enumValues.length === 0) return resolvedType;
  return { ...resolvedType, enumValues };
}

const RESERVED_TARGET_IDENTIFIERS = new Set([
  // Scala reserved keywords
  'abstract', 'case', 'catch', 'class', 'def', 'do', 'else', 'extends',
  'false', 'final', 'finally', 'for', 'forSome', 'if', 'implicit', 'import',
  'lazy', 'match', 'new', 'null', 'object', 'override', 'private', 'protected',
  'return', 'sealed', 'super', 'this', 'throw', 'trait', 'try', 'true',
  'type', 'val', 'var', 'while', 'with', 'yield', '_',
  // F5 fix: Proto3 keywords that break .proto generation
  'option', 'message', 'enum', 'oneof', 'map', 'repeated', 'optional', 'package',
  'service', 'rpc', 'returns', 'reserved', 'syntax', 'extend', 'stream', 'group',
  // F9 fix: Scala Any / Product members that hijack or break generated case classes
  'toString', 'hashCode', 'equals', 'canEqual', 'productArity', 'productPrefix',
  'productIterator', 'productElement', 'wait', 'notify', 'notifyAll', 'getClass', 'clone', 'finalize',
]);

function checkDuplicates(items, getName, kindLabel, file, diagnostics) {
  const seen = new Set();
  for (const item of items ?? []) {
    const name = getName(item);
    if (!name) continue;
    if (RESERVED_TARGET_IDENTIFIERS.has(name)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_RESERVED_IDENTIFIER',
        ...(item.sourceFile || file ? { file: item.sourceFile || file } : {}),
        message: `${kindLabel} "${name}" is a reserved Scala/target keyword; rename to a domain-specific identifier (e.g. "${name}Kind" or "${name}Value")`,
      });
    }
    if (seen.has(name)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_DUPLICATE_DECLARATION',
        ...(item.sourceFile || file ? { file: item.sourceFile || file } : {}),
        message: `duplicate ${kindLabel} "${name}"`,
      });
    } else {
      seen.add(name);
    }
  }
}

/**
 * Unified event field resolver shared across structure-loader, binder, compiler, and TS/Scala codegen.
 * Eliminates fallback divergence when an event omits explicit `fields:`.
 */
export function resolveCanonicalEventFields(agg, ev) {
  if (!ev) return [];
  if (Array.isArray(ev.fields) && ev.fields.length > 0) return ev.fields;
  const producers = (agg?.commands ?? []).filter(c => Array.isArray(c.produces) && c.produces.includes(ev.name));
  if (producers.length > 0) return producers[0].parameters ?? [];
  return [];
}

function pushRmDiag(diagnostics, file, code, message) {
  diagnostics.push({
    severity: 'error',
    code,
    ...(file ? { file } : {}),
    message,
  });
}

function findReadModelEventRef(eventRef, sourceAgg, aggByName) {
  if (eventRef.includes('.')) {
    const [aName, eName] = eventRef.split('.');
    const agg = aggByName.get(aName);
    const ev = agg?.events.find(e => e.name === eName) ?? null;
    return agg && ev ? { agg, ev } : null;
  }
  if (sourceAgg) {
    const ev = sourceAgg.events.find(e => e.name === eventRef) ?? null;
    return ev ? { agg: sourceAgg, ev } : null;
  }
  for (const agg of aggByName.values()) {
    const ev = agg.events.find(e => e.name === eventRef);
    if (ev) return { agg, ev };
  }
  return null;
}

function validateSingleDerivedExample(rm, field, ex, exIdx, ctx) {
  const found = ex.event ? findReadModelEventRef(ex.event, ctx.sourceAgg, ctx.aggByName) : null;
  if (!found) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT',
      `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} references undeclared event "${ex.event}"`);
  } else if (ex.eventFields) {
    const evFieldNames = new Set(resolveCanonicalEventFields(found.agg, found.ev).map(ef => ef.name));
    for (const k of Object.keys(ex.eventFields)) {
      if (!evFieldNames.has(k)) {
        pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT_FIELD',
          `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} sets undeclared eventField "${k}" on "${ex.event}"`);
      }
    }
  }
  for (const k of Object.keys(ex.given ?? {})) {
    if (!ctx.rmFieldNames.has(k)) {
      pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_GIVEN_FIELD',
        `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} sets undeclared given field "${k}"`);
    }
  }
  if (ex.expect === undefined) {
    pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_DERIVED_EXAMPLE_MISSING_EXPECT',
      `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} is missing required "expect" value`);
  }
}

function validateDerivedFieldExamples(rm, field, ctx) {
  if (!Array.isArray(field.examples) || field.examples.length === 0) return;
  const exCtx = { ...ctx, rmFieldNames: new Set((rm.fields ?? []).map(rf => rf.name)) };
  for (let exIdx = 0; exIdx < field.examples.length; exIdx += 1) {
    validateSingleDerivedExample(rm, field, field.examples[exIdx], exIdx, exCtx);
  }
}

function validateReadModelFieldSource(rm, field, ctx) {
  if (!field.source) return;
  const src = field.source.trim();
  if (src === 'aggregateIdentity') return;
  if (src === 'derived' || src.startsWith('derived:')) {
    validateDerivedFieldExamples(rm, field, ctx);
    return;
  }
  if (src.startsWith('eventField:')) {
    validateEventFieldSource(rm, field, src, ctx, resolveCanonicalEventFields);
    return;
  }
  if (src.startsWith('stateField:')) {
    validateStateFieldSource(rm, field, src, ctx);
    return;
  }
  pushRmDiag(ctx.diagnostics, ctx.file, 'V2_READMODEL_INVALID_SOURCE',
    `read model "${rm.name}" field "${field.name}" has unrecognized source "${src}" (use eventField:<Ev>.<f>, stateField:<Agg>.<f>, aggregateIdentity, or derived)`);
}

function validateReadModelLineage(readModels, aggByName, diagnostics) {
  for (const rm of readModels) {
    const file = rm.sourceFile ?? null;
    const sourceAgg = rm.sourceAggregate ? (aggByName.get(rm.sourceAggregate) ?? null) : null;
    if (rm.sourceAggregate && !sourceAgg) {
      pushRmDiag(diagnostics, file, 'V2_READMODEL_UNKNOWN_SOURCE_AGGREGATE',
        `read model "${rm.name}" references undeclared sourceAggregate "${rm.sourceAggregate}"`);
    }
    for (const evRef of rm.sourceEvents ?? []) {
      if (!findReadModelEventRef(evRef, sourceAgg, aggByName)) {
        pushRmDiag(diagnostics, file, 'V2_READMODEL_UNKNOWN_SOURCE_EVENT',
          `read model "${rm.name}" references undeclared sourceEvent "${evRef}"`);
      }
    }
    const ctx = { file, sourceAgg, aggByName, diagnostics };
    for (const field of rm.fields ?? []) {
      validateReadModelFieldSource(rm, field, ctx);
    }
  }
}

function resolveSagaAggregateMember(ref, memberKey, listKey, aggByName) {
  let aggName = ref?.aggregate ?? null;
  let memberName = typeof ref === 'string' ? ref : ref?.[memberKey] ?? null;
  if (typeof memberName === 'string' && memberName.includes('.')) {
    [aggName, memberName] = memberName.split('.');
  }
  if (!memberName) return false;
  if (aggName) {
    const agg = aggByName.get(aggName);
    return Boolean(agg?.[listKey].some(item => item.name === memberName));
  }
  for (const agg of aggByName.values()) {
    if (agg[listKey].some(item => item.name === memberName)) return true;
  }
  return false;
}

function formatSagaRefLabel(ref, memberKey) {
  if (typeof ref === 'string') return ref;
  return `${ref?.aggregate ? `${ref.aggregate}.` : ''}${ref?.[memberKey] ?? ''}`;
}

function normalizeSagaStateFields(saga, file, typeCtx) {
  const { exactMap, voMap, nominalTypes, diagnostics } = typeCtx;
  return (saga.stateFields ?? []).map(raw => {
    const parsed = parseFieldSpec(raw);
    const rt = attachEnumValues(
      parseTypeExpr(parsed.type, exactMap, voMap, {
        diagnostics,
        file,
        contextLabel: `saga ${saga.name}.stateFields.${parsed.name}`,
        nominalTypes,
      }),
      parsed.enumValues,
    );
    const defErr = validateDefaultValue(parsed.defaultValue, rt);
    if (defErr) {
      pushLoaderError(diagnostics, 'V2_INVALID_DEFAULT_VALUE', `saga "${saga.name}" state field "${parsed.name}": ${defErr}`, file);
    }
    const { rawWaive: _rw, rawSensitivity: _rs, sealedEnum: _se, ...cleanParsed } = parsed;
    return { ...cleanParsed, resolvedType: rt };
  });
}

function validateSagas(sagas, aggByName, typeCtx) {
  const { diagnostics } = typeCtx;
  const normalized = [];
  for (const saga of sagas) {
    const file = saga.sourceFile ?? null;
    const stateFields = normalizeSagaStateFields(saga, file, typeCtx);
    for (const trig of saga.triggers ?? []) {
      if (!resolveSagaAggregateMember(trig, 'event', 'events', aggByName)) {
        pushLoaderError(diagnostics, 'V2_SAGA_UNKNOWN_EVENT',
          `saga "${saga.name}" triggers on undeclared event "${formatSagaRefLabel(trig, 'event')}"`, file);
      }
    }
    for (const inv of [...(saga.invokes ?? []), ...(saga.dispatches ?? [])]) {
      if (!resolveSagaAggregateMember(inv, 'command', 'commands', aggByName)) {
        pushLoaderError(diagnostics, 'V2_SAGA_UNKNOWN_COMMAND',
          `saga "${saga.name}" invokes undeclared command "${formatSagaRefLabel(inv, 'command')}"`, file);
      }
    }
    const pushSagaError = (code, message) => pushLoaderError(diagnostics, code, message, file);
    const participants = normalizeSagaParticipants(saga, aggByName, pushSagaError, typeCtx.voMap);
    const { reconciliation, definitionMeta } = normalizeSagaWiring(saga, participants, aggByName, typeCtx.voMap, pushSagaError);
    const { sourceFile: _sf, participants: _rawParticipants, reconciliation: _rawRec, ...rest } = saga;
    if (definitionMeta && !definitionMeta.errorRules) delete rest.errorRules; // verified: no errorRules slot; raw must not leak via rest
    normalized.push({ ...rest, ...(definitionMeta ?? {}),
      ...(participants.length > 0 ? { participants } : {}), ...(reconciliation ? { reconciliation } : {}), stateFields });
  }
  return normalized;
}

function pushLoaderError(diagnostics, code, message, file = null) {
  pushRmDiag(diagnostics, file, code, message);
}

function collectTopLevelAuthorityAndTopic(doc, file, state, diagnostics) {
  if (doc.writeAuthority !== undefined) {
    const validAuthorities = new Set(['akka-cluster-sharding', 'postgres-outbox']);
    const rawAuth = typeof doc.writeAuthority === 'string' ? doc.writeAuthority.trim() : '';
    if (!validAuthorities.has(rawAuth) || state.writeAuthority !== null) {
      pushLoaderError(diagnostics, 'V2_WRITE_AUTHORITY',
        'writeAuthority must be declared at most once and be either "akka-cluster-sharding" or "postgres-outbox"', file);
    } else {
      state.writeAuthority = rawAuth;
    }
  }
  if (doc.stateApi !== undefined) {
    if (state.rawStateApi !== null) {
      pushLoaderError(diagnostics, 'V2_STATE_API',
        'stateApi must be declared at most once at the top level of the structure files (per-aggregate overrides go to aggregates[].stateApi)', file);
    } else {
      state.rawStateApi = doc.stateApi;
      state.rawStateApiFile = file;
    }
  }
  if (doc.outboxTopic !== undefined) {
    const rawTopic = typeof doc.outboxTopic === 'string' ? doc.outboxTopic.trim() : '';
    const badTopic = state.outboxTopic !== null || !rawTopic || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(rawTopic)
      || /:\/\//u.test(rawTopic) || rawTopic.includes('@');
    if (badTopic) {
      pushLoaderError(diagnostics, 'V2_OUTBOX_TOPIC',
        'outboxTopic must be declared at most once as a valid logical MQ topic name (1-128 chars of [A-Za-z0-9_.-], never a broker URL or credential)', file);
    } else {
      state.outboxTopic = rawTopic;
    }
  }
}

const ARRAY_SECTION_KEYS = [
  'exactTypes', 'valueObjects', 'aggregates', 'sagas', 'readModels',
  'ports', 'stories', 'externContracts', 'useCases', 'pipelines', 'journeys', 'relays',
];

const SINGLE_DOC_KIND_TO_BUCKET = {
  'exact-type': 'exactTypes',
  'value-object': 'valueObjects',
  aggregate: 'aggregates',
  saga: 'sagas',
  'read-model': 'readModels',
  port: 'ports',
  story: 'stories',
  'extern-contract': 'externContracts',
  role: 'roles',
  pipeline: 'pipelines',
  journey: 'journeys',
  relay: 'relays',
};

function collectSingleDocKind(doc, file, state) {
  if (doc.kind === 'subdomain' && doc.name) { state.subdomain = String(doc.name); return; }
  if (doc.kind === 'context' && doc.name) { state.context = String(doc.name); return; }
  if (doc.kind === 'system' && doc.name) { state.system = String(doc.name); return; }
  const bucket = SINGLE_DOC_KIND_TO_BUCKET[doc.kind];
  if (bucket) {
    const entry = doc.kind === 'role' ? { ...doc, kind: doc.roleKind ?? 'human', sourceFile: file } : { ...doc, sourceFile: file };
    state[bucket].push(entry);
    return;
  }
  if (doc.kind === 'use-cases') {
    let list = [];
    if (Array.isArray(doc.payload?.useCases)) list = doc.payload.useCases;
    else if (Array.isArray(doc.useCases)) list = doc.useCases;
    for (const uc of list) state.useCases.push({ ...uc, sourceFile: file });
  } else if (doc.kind === 'event-flow') {
    state.hasEventFlow = true;
    for (const tl of doc.timelines ?? []) state.rawEventFlowTimelines.push({ ...tl, sourceFile: file });
    for (const hs of doc.hotspots ?? []) state.rawEventFlowHotspots.push({ ...hs, sourceFile: file });
  }
}

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function pickStringListProps(src, keys) {
  const out = {};
  for (const k of keys) {
    if (Array.isArray(src[k]) && src[k].length > 0) out[k] = src[k].map(String);
  }
  return out;
}

function collectEventFlowSection(eventFlow, file, state) {
  if (!isPlainObj(eventFlow)) return;
  state.hasEventFlow = true;
  for (const tl of eventFlow.timelines ?? []) state.rawEventFlowTimelines.push({ ...tl, sourceFile: file });
  for (const hs of eventFlow.hotspots ?? []) state.rawEventFlowHotspots.push({ ...hs, sourceFile: file });
}

function collectRawDocSections(doc, file, state) {
  if (Array.isArray(doc.nominalTypes)) {
    for (const nt of doc.nominalTypes) state.nominalTypesList.push(typeof nt === 'string' ? nt : String(nt?.name ?? ''));
  }
  for (const key of ARRAY_SECTION_KEYS) {
    if (Array.isArray(doc[key])) state[key].push(...doc[key].map(x => ({ ...x, sourceFile: file })));
  }
  if (Array.isArray(doc.roles)) {
    for (const r of doc.roles) state.roles.push(typeof r === 'string' ? { name: r, sourceFile: file } : { ...r, sourceFile: file });
  }
  collectEventFlowSection(doc.eventFlow, file, state);
  if (isPlainObj(doc.compliance)) {
    state.rawCompliance = doc.compliance;
    state.complianceFile = file;
  }
  if (isPlainObj(doc.prdRequirements)) {
    state.rawPrdRequirements = doc.prdRequirements;
    state.prdRequirementsFile = file;
  }
}

function collectRawStructureDocs(rawDocs, diagnostics) {
  const state = {
    system: 'default-system', subdomain: null, subdomainType: null, writeAuthority: null,
    rawStateApi: null, rawStateApiFile: null, outboxTopic: null, context: null, noAutomatedPolicies: false,
    nominalTypesList: [], exactTypes: [], valueObjects: [], aggregates: [], sagas: [],
    readModels: [], ports: [], stories: [], externContracts: [], roles: [],
    useCases: [], pipelines: [], journeys: [], relays: [], rawEventFlowTimelines: [], rawEventFlowHotspots: [],
    hasEventFlow: false, rawCompliance: null, complianceFile: null, rawPrdRequirements: null, prdRequirementsFile: null,
  };
  for (const { file, doc } of rawDocs) {
    if (doc.system) state.system = String(doc.system);
    if (doc.subdomain) state.subdomain = String(doc.subdomain);
    if (doc.subdomainType) state.subdomainType = String(doc.subdomainType);
    if (doc.context) state.context = String(doc.context);
    if (doc.noAutomatedPolicies === true) state.noAutomatedPolicies = true;
    collectTopLevelAuthorityAndTopic(doc, file, state, diagnostics);
    collectRawDocSections(doc, file, state);
    if (doc.kind) collectSingleDocKind(doc, file, state);
  }
  return state;
}

function checkAllTopLevelDuplicates(bag, diagnostics) {
  checkDuplicates(bag.exactTypes, x => x.name, 'exactType', null, diagnostics);
  checkDuplicates(bag.valueObjects, x => x.name, 'valueObject', null, diagnostics);
  checkDuplicates(bag.aggregates, x => x.name, 'aggregate', null, diagnostics);
  checkDuplicates(bag.readModels, x => x.name, 'readModel', null, diagnostics);
  checkDuplicates(bag.ports, x => x.name, 'port', null, diagnostics);
  checkDuplicates(bag.stories, x => x.name, 'story', null, diagnostics);
  checkDuplicates(bag.externContracts, x => x.name, 'externContract', null, diagnostics);
  checkDuplicates(bag.sagas, x => x.name, 'saga', null, diagnostics);
  checkDuplicates(bag.roles, x => x.name, 'role', null, diagnostics);
  checkDuplicates(bag.useCases, x => x.id || x.name || x.useCase, 'useCase', null, diagnostics);
  checkDuplicates(bag.pipelines, x => x.id || x.name, 'pipeline', null, diagnostics);
  checkDuplicates(bag.journeys, x => x.id || x.name, 'journey', null, diagnostics);
}

function normalizeRoles(roles, diagnostics) {
  return roles.map(r => {
    const kind = r.kind ? String(r.kind).trim() : 'human';
    if (!VALID_ROLE_KINDS.has(kind)) {
      pushLoaderError(diagnostics, 'V2_INVALID_ROLE_KIND',
        `role "${r.name}" has invalid kind "${kind}" (allowed: ${[...VALID_ROLE_KINDS].join(', ')})`, r.sourceFile);
    }
    return {
      name: String(r.name),
      kind,
      ...(r.scope ? { scope: String(r.scope) } : {}),
      ...(r.description ? { description: String(r.description) } : {}),
    };
  });
}

const VALID_VO_FIELD_WAIVERS = new Set([
  ...VALID_STATE_WAIVERS,
  ...VALID_EVENT_WAIVERS,
  ...VALID_PARAM_WAIVERS,
]);

function normalizeValueObjects(valueObjects, exactMap, nominalTypes, diagnostics) {
  const voMap = new Map();
  const normalizedVos = valueObjects.map(vo => {
    const fields = (vo.fields ?? []).map(raw => {
      const { rawWaive, rawSensitivity: _rs, sealedEnum: _se, ...clean } = parseFieldSpec(raw);
      const waiveLineage = parseWaiveLineage(
        rawWaive,
        VALID_VO_FIELD_WAIVERS,
        `valueObject "${vo.name}" field "${clean.name}"`,
        vo.sourceFile,
        diagnostics,
      );
      return {
        ...clean,
        ...(waiveLineage ? { waiveLineage } : {}),
      };
    });
    checkDuplicates(fields, f => f.name, `valueObject "${vo.name}" field`, vo.sourceFile, diagnostics);
    const entry = { name: vo.name, fields, sourceFile: vo.sourceFile, ...(vo.invariant ? { invariant: String(vo.invariant) } : {}) };
    voMap.set(vo.name, entry);
    return entry;
  });
  for (const vo of normalizedVos) {
    for (const f of vo.fields) {
      f.resolvedType = attachEnumValues(
        parseTypeExpr(f.type, exactMap, voMap, {
          diagnostics, file: vo.sourceFile, contextLabel: `valueObject ${vo.name}.${f.name}`, nominalTypes,
        }),
        f.enumValues,
      );
      const defErr = validateDefaultValue(f.defaultValue, f.resolvedType);
      if (defErr) {
        pushLoaderError(diagnostics, 'V2_INVALID_DEFAULT_VALUE', `valueObject "${vo.name}" field "${f.name}": ${defErr}`, vo.sourceFile);
      }
    }
  }
  return { voMap, normalizedVos };
}

function parseTypedFieldWithChecks(raw, opts, typeCtx) {
  const { exactMap, voMap, nominalTypes, diagnostics } = typeCtx;
  const parsed = parseFieldSpec(raw);
  let rt = attachEnumValues(
    parseTypeExpr(parsed.type, exactMap, voMap, {
      diagnostics, file: opts.file, contextLabel: `${opts.typePrefix}.${parsed.name}`, nominalTypes,
    }),
    parsed.enumValues,
  );
  if (parsed.sealedEnum) {
    if (!parsed.enumValues?.length) {
      pushLoaderError(diagnostics, 'V2_SEALED_ENUM_WITHOUT_VALUES',
        `${opts.diagOwner} "${parsed.name}" declares sealedEnum without enum values`, opts.file);
    } else {
      rt = { ...rt, sealedEnum: true };
    }
  }
  if (opts.checkDefault) {
    const defErr = validateDefaultValue(parsed.defaultValue, rt);
    if (defErr) pushLoaderError(diagnostics, 'V2_INVALID_DEFAULT_VALUE', `${opts.diagOwner} "${parsed.name}": ${defErr}`, opts.file);
  }
  const waiveLineage = opts.validWaivers
    ? parseWaiveLineage(parsed.rawWaive, opts.validWaivers, `${opts.diagOwner} "${parsed.name}"`, opts.file, diagnostics)
    : null;
  let sensitivity = null;
  if (opts.sensitivityCode && parsed.rawSensitivity) {
    if (!VALID_FIELD_SENSITIVITIES.has(parsed.rawSensitivity)) {
      pushLoaderError(diagnostics, opts.sensitivityCode,
        `${opts.diagOwner} "${parsed.name}" has invalid sensitivity "${parsed.rawSensitivity}" (allowed: ${[...VALID_FIELD_SENSITIVITIES].join(', ')})`, opts.file);
    } else {
      sensitivity = parsed.rawSensitivity;
    }
  }
  const { rawWaive: _rw, rawSensitivity: _rs, sealedEnum: _se, ...cleanParsed } = parsed;
  return {
    ...cleanParsed,
    ...(waiveLineage ? { waiveLineage } : {}),
    ...(sensitivity ? { sensitivity } : {}),
    resolvedType: rt,
  };
}

function normalizeAggregateDeadlineArgs(rawArgs, targetCmd, { aggName, dlName, cmdRef, file, diagnostics }) {
  if (!isPlainObj(rawArgs)) return null;
  const targetParams = new Map((targetCmd?.parameters ?? []).map(p => [p.name, p]));
  const cleaned = {};
  for (const [argName, argVal] of Object.entries(rawArgs)) {
    if (targetCmd && !targetParams.has(argName)) {
      pushLoaderError(diagnostics, 'V2_DEADLINE_UNKNOWN_ARG',
        `aggregate "${aggName}" deadline "${dlName}" commandArgs references undeclared parameter "${argName}" on "${cmdRef}"`, file);
      continue;
    }
    const paramDef = targetParams.get(argName);
    if (paramDef?.resolvedType && argVal !== null && argVal !== undefined) {
      const err = validateDefaultValue(argVal, paramDef.resolvedType);
      if (err) {
        pushLoaderError(diagnostics, 'V2_INVALID_DEFAULT_VALUE',
          `aggregate "${aggName}" deadline "${dlName}" commandArgs.${argName}: ${err}`, file);
        continue;
      }
    }
    cleaned[argName] = argVal;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function normalizeAggregateDeadline(dl, aggName, file, ctx) {
  const { stateFieldNames, commandNames, commandByName, diagnostics } = ctx;
  const dlName = String(dl.name ?? '').trim();
  const sfRef = dl.stateField ? String(dl.stateField).trim() : null;
  const cmdRef = dl.triggerCommand ? String(dl.triggerCommand).trim() : null;
  if (sfRef && !stateFieldNames.has(sfRef)) {
    pushLoaderError(diagnostics, 'V2_DEADLINE_UNKNOWN_FIELD',
      `aggregate "${aggName}" deadline "${dlName}" references undeclared stateField "${sfRef}"`, file);
  }
  if (cmdRef && !commandNames.has(cmdRef)) {
    pushLoaderError(diagnostics, 'V2_DEADLINE_UNKNOWN_COMMAND',
      `aggregate "${aggName}" deadline "${dlName}" references undeclared triggerCommand "${cmdRef}"`, file);
  }
  const commandArgs = normalizeAggregateDeadlineArgs(
    dl.commandArgs, cmdRef ? commandByName.get(cmdRef) : null, { aggName, dlName, cmdRef, file, diagnostics },
  );
  return {
    name: dlName,
    ...(sfRef ? { stateField: sfRef } : {}),
    ...(cmdRef ? { triggerCommand: cmdRef } : {}),
    ...(dl.graceWindow ? { graceWindow: String(dl.graceWindow) } : {}),
    ...(commandArgs ? { commandArgs } : {}),
  };
}

function validateAggregateCommandEventLinks(aggName, commands, events, file, diagnostics) {
  const eventNameSet = new Set(events.map(e => e.name));
  for (const cmd of commands) {
    for (const prodEv of cmd.produces ?? []) {
      if (!eventNameSet.has(prodEv)) {
        pushLoaderError(diagnostics, 'V2_UNKNOWN_PRODUCED_EVENT',
          `command "${aggName}.${cmd.name}" lists undeclared event "${prodEv}" in produces`, file);
      }
    }
  }
  for (const ev of events) {
    if (Array.isArray(ev.fields) && ev.fields.length > 0) continue;
    const producers = commands.filter(c => Array.isArray(c.produces) && c.produces.includes(ev.name));
    if (producers.length <= 1) continue;
    const sigOf = cmd => (cmd.parameters ?? []).map(p => `${p.name}:${p.type}`).join(',');
    const firstSig = sigOf(producers[0]);
    const mismatched = producers.slice(1).find(p => sigOf(p) !== firstSig);
    if (mismatched) {
      pushLoaderError(diagnostics, 'V2_AMBIGUOUS_EVENT_FIELDS',
        `event "${aggName}.${ev.name}" omits explicit fields: but is produced by commands with differing parameters ("${producers[0].name}" vs "${mismatched.name}"); declare explicit fields: on "${ev.name}"`, file);
    }
    const sigs = new Set(producers.map(c => JSON.stringify(c.parameters.map(p => [p.name, formatType(p.resolvedType)]))));
    if (sigs.size > 1) {
      pushLoaderError(diagnostics, 'V2_AMBIGUOUS_IMPLICIT_EVENT_FIELDS',
        `event "${aggName}.${ev.name}" omits explicit fields: but is produced by multiple commands with different parameter schemas (${producers.map(c => c.name).join(', ')}); declare explicit fields: on "${ev.name}"`, file);
    }
  }
}

function normalizeAggregate(agg, typeCtx) {
  const { diagnostics } = typeCtx;
  const file = agg.sourceFile;
  const stateFields = (agg.stateFields ?? []).map(raw => parseTypedFieldWithChecks(raw, {
    file, typePrefix: `aggregate ${agg.name}.stateFields`, diagOwner: `aggregate "${agg.name}" stateField`,
    checkDefault: true, validWaivers: VALID_STATE_WAIVERS, sensitivityCode: 'V2_COMPLIANCE_INVALID_CONTRACT',
  }, typeCtx));
  checkDuplicates(stateFields, f => f.name, `aggregate "${agg.name}" stateField`, file, diagnostics);

  const commands = (agg.commands ?? []).map(cmd => {
    const parameters = (cmd.parameters ?? []).map(raw => parseTypedFieldWithChecks(raw, {
      file, typePrefix: `command ${agg.name}.${cmd.name}`, diagOwner: `command "${agg.name}.${cmd.name}" parameter`,
      checkDefault: true, validWaivers: VALID_PARAM_WAIVERS,
    }, typeCtx));
    checkDuplicates(parameters, p => p.name, `command "${agg.name}.${cmd.name}" parameter`, file, diagnostics);
    return { name: cmd.name, parameters, produces: cmd.produces ?? [] };
  });
  checkDuplicates(commands, c => c.name, `aggregate "${agg.name}" command`, file, diagnostics);

  const events = (agg.events ?? []).map(ev => {
    if (typeof ev === 'string') return { name: ev, fields: [] };
    const eventWaive = parseWaiveLineage(ev.waiveLineage ?? ev.waive ?? null, VALID_EVENT_WAIVERS, `event "${agg.name}.${ev.name}"`, file, diagnostics);
    const fields = (ev.fields ?? []).map(raw => parseTypedFieldWithChecks(raw, {
      file, typePrefix: `event ${agg.name}.${ev.name}`, diagOwner: `event "${agg.name}.${ev.name}" field`,
      checkDefault: true, validWaivers: VALID_EVENT_WAIVERS, sensitivityCode: 'V2_COMPLIANCE_INVALID_CONTRACT',
    }, typeCtx));
    checkDuplicates(fields, f => f.name, `event "${agg.name}.${ev.name}" field`, file, diagnostics);
    return { name: ev.name, ...(eventWaive ? { waiveLineage: eventWaive } : {}), fields };
  });
  checkDuplicates(events, e => e.name, `aggregate "${agg.name}" event`, file, diagnostics);
  validateAggregateCommandEventLinks(agg.name, commands, events, file, diagnostics);

  const aliases = Array.isArray(agg.aliases) && agg.aliases.length > 0
    ? [...new Set([...agg.aliases.filter(Boolean), 'state'])]
    : normalizeAliases(agg.name);
  const dlCtx = {
    stateFieldNames: new Set(stateFields.map(sf => sf.name)),
    commandNames: new Set(commands.map(c => c.name)),
    commandByName: new Map(commands.map(c => [c.name, c])),
    diagnostics,
  };
  const deadlines = (agg.deadlines ?? []).map(dl => normalizeAggregateDeadline(dl, agg.name, file, dlCtx));
  const rawRelations = Array.isArray(agg.relations) ? agg.relations : [];
  if (agg.tagCount !== undefined && (!Number.isInteger(agg.tagCount) || agg.tagCount <= 0)) {
    pushLoaderError(diagnostics, 'V2_INVALID_TAG_COUNT',
      `aggregate "${agg.name}" tagCount must be a positive integer`, file);
  }
  const stateFunctions = normalizeStateFunctions(agg,
    { stateFields, commands, aliases, file, typeCtx },
    { parseTypedFieldWithChecks, parseTypeExpr, checkDuplicates, pushLoaderError });
  return {
    name: agg.name,
    aliases,
    idField: agg.idField ?? 'id',
    ...(stateFunctions.length > 0 ? { stateFunctions } : {}),
    ...(agg.tagCount !== undefined ? { tagCount: agg.tagCount } : {}),
    ...(agg.typedId === true ? { typedId: true } : {}),
    ...(Array.isArray(agg.entityIdFields) ? { entityIdFields: agg.entityIdFields.map(String) } : {}),
    stateFields,
    commands,
    events,
    ...(deadlines.length > 0 ? { deadlines } : {}),
    ...(rawRelations.length > 0 ? { _rawRelations: rawRelations, _sourceFile: file } : {}),
    ...(agg.stateApi !== undefined ? { _rawStateApi: agg.stateApi, _stateApiFile: file } : {}),
    ruleRefs: agg.ruleRefs ?? {},
  };
}

function validateAggregateRelations(normalizedAggregates, diagnostics) {
  const aggNameSet = new Set(normalizedAggregates.map(a => a.name));
  for (const agg of normalizedAggregates) {
    if (!agg._rawRelations) continue;
    const file = agg._sourceFile;
    const sfNames = new Set(agg.stateFields.map(f => f.name));
    const relations = agg._rawRelations.map(rel => {
      const target = String(rel?.target ?? '').trim();
      const cardinality = String(rel?.cardinality ?? '1:N').trim();
      const meaning = String(rel?.meaning ?? rel?.description ?? '').trim();
      const viaField = rel?.viaField ? String(rel.viaField).trim() : null;
      if (!target || (!target.includes('.') && !aggNameSet.has(target))) {
        pushLoaderError(diagnostics, 'V2_AGGREGATE_RELATION_UNKNOWN_TARGET',
          `aggregate "${agg.name}" relation references undeclared target aggregate "${target}" (declare it or use "<subdomain>.<Aggregate>" for cross-subdomain references)`, file);
      }
      if (!VALID_RELATION_CARDINALITIES.has(cardinality)) {
        pushLoaderError(diagnostics, 'V2_AGGREGATE_RELATION_INVALID_CARDINALITY',
          `aggregate "${agg.name}" relation to "${target}" has invalid cardinality "${cardinality}" (allowed: ${[...VALID_RELATION_CARDINALITIES].join(', ')})`, file);
      }
      if (viaField && !sfNames.has(viaField)) {
        pushLoaderError(diagnostics, 'V2_AGGREGATE_RELATION_UNKNOWN_FIELD',
          `aggregate "${agg.name}" relation to "${target}" viaField references undeclared stateField "${viaField}"`, file);
      }
      return { target, cardinality, ...(meaning ? { meaning } : {}), ...(viaField ? { viaField } : {}) };
    });
    delete agg._rawRelations;
    delete agg._sourceFile;
    if (relations.length > 0) agg.relations = relations;
  }
}

function parseReadModelFieldExamples(rawExamples) {
  if (!Array.isArray(rawExamples)) return [];
  const examples = [];
  for (const rawEx of rawExamples) {
    if (!rawEx || typeof rawEx !== 'object' || Array.isArray(rawEx)) continue;
    examples.push({
      ...(rawEx.name ? { name: String(rawEx.name).trim() } : {}),
      event: typeof rawEx.event === 'string' ? rawEx.event.trim() : '',
      ...(rawEx.given && typeof rawEx.given === 'object' && !Array.isArray(rawEx.given) ? { given: rawEx.given } : {}),
      ...(rawEx.eventFields && typeof rawEx.eventFields === 'object' && !Array.isArray(rawEx.eventFields) ? { eventFields: rawEx.eventFields } : {}),
      expect: rawEx.expect,
    });
  }
  return examples;
}

function normalizeReadModelRowScope(rm, fields, file, diagnostics) {
  if (typeof rm.rowScope === 'string' && rm.rowScope.trim()) {
    const kind = rm.rowScope.trim();
    if (!VALID_ROWSCOPE_KINDS.has(kind)) {
      pushLoaderError(diagnostics, 'V2_READMODEL_INVALID_ROWSCOPE',
        `readModel "${rm.name}" has invalid rowScope "${kind}" (allowed: ${[...VALID_ROWSCOPE_KINDS].join(', ')})`, file);
      return { rowScope: null, rowScopeSpec: null };
    }
    return { rowScope: kind, rowScopeSpec: { kind } };
  }
  if (!rm.rowScope || typeof rm.rowScope !== 'object' || Array.isArray(rm.rowScope)) {
    return { rowScope: null, rowScopeSpec: null };
  }
  const kind = String(rm.rowScope.kind ?? '').trim();
  const matchField = rm.rowScope.matchField ? String(rm.rowScope.matchField).trim() : null;
  const DEFAULT_PRINCIPAL_KEYS = { org: 'orgId', tenant: 'tenantId' };
  const defaultPrincipalKey = DEFAULT_PRINCIPAL_KEYS[kind] ?? 'id';
  const principalKey = rm.rowScope.principalKey ? String(rm.rowScope.principalKey).trim() : defaultPrincipalKey;
  if (!VALID_ROWSCOPE_KINDS.has(kind)) {
    pushLoaderError(diagnostics, 'V2_READMODEL_INVALID_ROWSCOPE',
      `readModel "${rm.name}" has invalid rowScope.kind "${kind}" (allowed: ${[...VALID_ROWSCOPE_KINDS].join(', ')})`, file);
    return { rowScope: null, rowScopeSpec: null };
  }
  if (matchField && !fields.some(f => f.name === matchField)) {
    pushLoaderError(diagnostics, 'V2_READMODEL_UNKNOWN_ROWSCOPE_FIELD',
      `readModel "${rm.name}" rowScope.matchField "${matchField}" does not exist in readModel fields`, file);
  }
  return { rowScope: kind, rowScopeSpec: { kind, ...(matchField ? { matchField } : {}), principalKey } };
}

function normalizeReadModelQueries(rm, fields, file, diagnostics) {
  if (!Array.isArray(rm.queries)) return [];
  const reservedNames = new Set(['findById', 'list', 'upsert', 'deleteById', 'getById']);
  const queries = [];
  for (const rawQ of rm.queries) {
    const qName = typeof rawQ?.name === 'string' ? rawQ.name.trim() : '';
    const qBy = typeof rawQ?.by === 'string' ? rawQ.by.trim() : '';
    if (!qName || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(qName) || reservedNames.has(qName)) {
      pushLoaderError(diagnostics, 'V2_READMODEL_QUERY_INVALID_NAME', `readModel "${rm.name}" query has invalid or reserved name "${qName}"`, file);
      continue;
    }
    if (!qBy || !fields.some(f => f.name === qBy)) {
      pushLoaderError(diagnostics, 'V2_READMODEL_QUERY_UNKNOWN_FIELD', `readModel "${rm.name}" query "${qName}" references undeclared field "${qBy}"`, file);
      continue;
    }
    queries.push({ name: qName, by: qBy });
  }
  checkDuplicates(queries, q => q.name, `readModel "${rm.name}" query`, file, diagnostics);
  return queries;
}

function normalizeReadModel(rm, typeCtx, roleNameSet) {
  const { diagnostics } = typeCtx;
  const file = rm.sourceFile;
  const fields = (rm.fields ?? []).map(raw => {
    const field = parseTypedFieldWithChecks(raw, {
      file, typePrefix: `readModel ${rm.name}`, diagOwner: `readModel "${rm.name}" field`,
      validWaivers: VALID_READMODEL_WAIVERS, sensitivityCode: 'V2_READMODEL_INVALID_SENSITIVITY',
    }, typeCtx);
    const examples = parseReadModelFieldExamples(raw?.examples);
    const formula = typeof raw?.formula === 'string' && raw.formula.trim() ? raw.formula.trim() : null;
    const inputs = Array.isArray(raw?.inputs) ? raw.inputs.map(String).filter(Boolean) : [];
    return {
      ...field,
      ...(examples.length > 0 ? { examples } : {}),
      ...(formula ? { formula } : {}),
      ...(inputs.length > 0 ? { inputs } : {}),
    };
  });
  checkDuplicates(fields, f => f.name, `readModel "${rm.name}" field`, file, diagnostics);
  const visibleTo = Array.isArray(rm.visibleTo) ? rm.visibleTo.map(String) : [];
  if (roleNameSet.size > 0) {
    for (const r of visibleTo) {
      if (!roleNameSet.has(r)) {
        pushLoaderError(diagnostics, 'V2_READMODEL_UNKNOWN_VISIBLE_ROLE', `readModel "${rm.name}" visibleTo references undeclared role "${r}"`, file);
      }
    }
  }
  const { rowScope, rowScopeSpec } = normalizeReadModelRowScope(rm, fields, file, diagnostics);
  const queries = normalizeReadModelQueries(rm, fields, file, diagnostics);
  const out = {
    name: rm.name,
    ...(rm.sourceAggregate ? { sourceAggregate: String(rm.sourceAggregate) } : {}),
    ...(Array.isArray(rm.sourceEvents) && rm.sourceEvents.length > 0 ? { sourceEvents: rm.sourceEvents.map(String) } : {}),
    ...(visibleTo.length > 0 ? { visibleTo } : {}),
    ...(rowScope ? { rowScope } : {}),
    ...(rowScopeSpec ? { rowScopeSpec } : {}),
    ...(queries.length > 0 ? { queries } : {}),
    ...(Array.isArray(rm.prdRefs) && rm.prdRefs.length > 0 ? { prdRefs: rm.prdRefs.map(String) } : {}),
    ...(rm.waivePrdRef ? { waivePrdRef: String(rm.waivePrdRef) } : {}),
    fields,
    sourceFile: file,
  };
  return attachReadModelRationale(out, rm, roleNameSet, diagnostics);
}

function validatePortReadModelExposure(opKey, returnedRm, authzInfo, file, diagnostics) {
  if (!returnedRm) return;
  const isPublicOp = authzInfo.authz?.mode === 'public' || authzInfo.callerKind === 'anonymous';
  if (isPublicOp) {
    for (const rf of returnedRm.fields ?? []) {
      if (rf.sensitivity === 'pii' || rf.sensitivity === 'secret') {
        pushLoaderError(diagnostics, 'V2_READMODEL_SENSITIVE_PUBLIC_EXPOSURE',
          `public/anonymous operation "${opKey}" returns readModel "${returnedRm.name}" containing ${rf.sensitivity} field "${rf.name}" (mask or move sensitive fields out of public views)`, file);
      }
    }
  }
  if ((returnedRm.visibleTo ?? []).length > 0 && (authzInfo.authz?.allowedRoles ?? []).length > 0) {
    const visSet = new Set(returnedRm.visibleTo);
    for (const allowedRole of authzInfo.authz.allowedRoles) {
      if (!visSet.has(allowedRole)) {
        pushLoaderError(diagnostics, 'V2_READMODEL_VISIBILITY_MISMATCH',
          `operation "${opKey}" grants role "${allowedRole}" access to readModel "${returnedRm.name}", which is restricted to visibleTo [${returnedRm.visibleTo.join(', ')}]`, file);
      }
    }
  }
}

function normalizePortOperation(p, op, file, typeCtx, portCtx) {
  const { exactMap, voMap, nominalTypes, diagnostics } = typeCtx;
  const { effectiveScope, roleNameSet, aggByName, readModelMap } = portCtx;
  const parameters = (op.parameters ?? []).map(raw => parseTypedFieldWithChecks(raw, {
    file, typePrefix: `port ${p.name}.${op.name}`, diagOwner: `port "${p.name}.${op.name}" parameter`,
    validWaivers: VALID_PARAM_WAIVERS,
  }, typeCtx));
  checkDuplicates(parameters, param => param.name, `port "${p.name}.${op.name}" parameter`, file, diagnostics);
  const returns = op.returns ?? 'Unit';
  const returnsResolvedType = parseTypeExpr(returns, exactMap, voMap, {
    diagnostics, file, contextLabel: `port ${p.name}.${op.name}.returns`, allowUnit: true, readModelMap, nominalTypes,
  });
  const authzInfo = normalizeOperationAuthz(
    op.authz ?? null,
    op.callerKind ?? p.callerKind ?? null,
    { portName: p.name, opName: op.name, context: effectiveScope, parameters },
    { roleNameSet, aggByName, readModelMap, file, diagnostics },
  );
  validatePortReadModelExposure(`${p.name}.${op.name}`, readModelMap.get(returns), authzInfo, file, diagnostics);
  return {
    name: op.name,
    parameters,
    returns,
    returnsResolvedType,
    ...(authzInfo.callerKind ? { callerKind: authzInfo.callerKind } : {}),
    ...(authzInfo.authz ? { authz: authzInfo.authz } : {}),
  };
}

function normalizePorts(ports, typeCtx, portCtx) {
  return ports.map(p => {
    const file = p.sourceFile;
    const operations = (p.operations ?? []).map(op => normalizePortOperation(p, op, file, typeCtx, portCtx));
    checkDuplicates(operations, op => op.name, `port "${p.name}" operation`, file, typeCtx.diagnostics);
    return {
      name: p.name,
      ...(p.callerKind ? { callerKind: String(p.callerKind) } : {}),
      operations,
      callerContract: p.callerContract ?? null,
    };
  });
}

function normalizeStoryDispose(rawDispose) {
  if (!rawDispose || typeof rawDispose !== 'object') return null;
  return {
    ...(Array.isArray(rawDispose.permanentOn) ? { permanentOn: rawDispose.permanentOn.map(String) } : {}),
    ...(rawDispose.message ? { message: String(rawDispose.message) } : {}),
  };
}

function pickStringProps(src, keys) {
  const out = {};
  for (const k of keys) {
    if (src[k]) out[k] = String(src[k]);
  }
  return out;
}

function normalizeStory(st, typeCtx, roleNameSet) {
  const { diagnostics } = typeCtx;
  const file = st.sourceFile;
  const parameters = (st.parameters ?? []).map(raw => parseTypedFieldWithChecks(raw, {
    file, typePrefix: `story ${st.name}`, diagOwner: `story "${st.name}" parameter`,
  }, typeCtx));
  checkDuplicates(parameters, param => param.name, `story "${st.name}" parameter`, file, diagnostics);
  const role = st.role ? String(st.role) : null;
  if (role && roleNameSet.size > 0 && !roleNameSet.has(role)) {
    pushLoaderError(diagnostics, 'V2_AUTHZ_UNKNOWN_ROLE', `story "${st.name}" references undeclared role "${role}"`, file);
  }
  const dispose = normalizeStoryDispose(st.dispose);
  return {
    name: st.name,
    description: st.description ?? '',
    ...(role ? { role } : {}),
    ...pickStringProps(st, ['goal', 'soThat', 'release', 'status', 'epic', 'feature', 'waiveBehavior', 'waivePrdRef']),
    ...pickStringListProps(st, ['coversUseCases', 'prdRefs']),
    entryPort: st.entryPort ?? null,
    entryOperation: st.entryOperation ?? null,
    queryPort: st.queryPort ?? null,
    dispatches: st.dispatches ?? [],
    pins: st.pins ?? [],
    responses: st.responses ?? [],
    views: st.views ?? [],
    callerContract: st.callerContract ?? null,
    ...(st.typedPipeline === true ? { typedPipeline: true } : {}),
    ...(dispose ? { dispose } : {}),
    parameters,
  };
}

function normalizeExternExamples(rawExamples, returnsKind) {
  if (!Array.isArray(rawExamples)) return [];
  return rawExamples
    .filter(x => x && typeof x === 'object' && Array.isArray(x.args) && (typeof x.expected === 'boolean' || (returnsKind !== 'bool' && x.expected !== undefined)))
    .map(x => ({
      label: String(x.label ?? '').trim() || `example-${typeof x.expected === 'object' ? 'typed' : x.expected}`,
      args: x.args,
      expected: x.expected,
    }));
}

function normalizeExternContract(ext, typeCtx, portDefs, strictExternProtocol) {
  const { exactMap, voMap, nominalTypes, diagnostics } = typeCtx;
  const file = ext.sourceFile;
  const params = (ext.params ?? []).map(raw => parseTypedFieldWithChecks(raw, {
    file, typePrefix: `extern ${ext.name}`, diagOwner: `extern "${ext.name}" param`,
  }, typeCtx));
  const returns = ext.returns ?? 'Bool';
  const returnsResolvedType = parseTypeExpr(returns, exactMap, voMap, {
    diagnostics, file, contextLabel: `extern ${ext.name}.returns`, nominalTypes,
  });
  if (returnsResolvedType.kind === 'unknown' || returnsResolvedType.kind === 'unit' || returnsResolvedType.kind === 'none') {
    pushLoaderError(diagnostics, 'V2_EXTERN_RETURN_TYPE_UNSUPPORTED',
      `extern contract "${ext.name}" declares unsupported return type "${returns}" (use Bool, a declared ValueObject/ExactType, or a scalar type)`, file);
  }
  const ownerPort = ext.ownerPort ?? null;
  if (ownerPort && !portDefs.has(ownerPort)) {
    pushLoaderError(diagnostics, 'V2_UNKNOWN_OWNER_PORT', `extern contract "${ext.name}" references undeclared ownerPort "${ownerPort}"`, file);
  }
  const protocol = normalizeExternProtocol(ext.protocol, { extName: ext.name, file, diagnostics, strictExternProtocol });
  if (returnsResolvedType.kind === 'bool' && (protocol?.wire?.responseFields?.length ?? 0) > 0) {
    diagnostics.push({
      severity: 'warning',
      code: 'V2_EXTERN_RESPONSE_PAYLOAD_DROPPED',
      ...(file ? { file } : {}),
      message: `extern contract "${ext.name}" declares protocol.wire.responseFields [${protocol.wire.responseFields.join(', ')}] while returns is Bool; declare a ValueObject/scalar returns type so generated ports return ExternOutcome[T] instead of Boolean`,
    });
  }
  const examples = normalizeExternExamples(ext.examples, returnsResolvedType.kind);
  return {
    name: ext.name,
    params,
    returns,
    returnsResolvedType,
    ownerPort,
    ...(protocol ? { protocol } : {}),
    ...(examples.length > 0 ? { examples } : {}),
  };
}

function normalizePipelineStep(plId, st, file, { sagaNameSet, aggByName, diagnostics }) {
  const stepId = String(st.id ?? st.name ?? '');
  const invokeSaga = typeof st.invokeSaga === 'string'
    ? st.invokeSaga
    : (st.execution?.invokeSaga?.ref?.sagaId ?? st.saga ?? null);
  if (invokeSaga && !sagaNameSet.has(invokeSaga)) {
    pushLoaderError(diagnostics, 'V2_PIPELINE_UNKNOWN_REFERENCE', `pipeline "${plId}" step "${stepId}" references undeclared saga "${invokeSaga}"`, file);
  }
  const cmdRef = st.command ? String(st.command) : null;
  if (cmdRef && cmdRef.includes('.')) {
    const [aName, cName] = cmdRef.split('.');
    const agg = aggByName.get(aName);
    if (!agg || !agg.commands.some(c => c.name === cName)) {
      pushLoaderError(diagnostics, 'V2_PIPELINE_UNKNOWN_REFERENCE', `pipeline "${plId}" step "${stepId}" references undeclared command "${cmdRef}"`, file);
    }
  }
  return {
    id: stepId,
    ...(st.name ? { name: String(st.name) } : {}),
    ...(invokeSaga ? { invokeSaga } : {}),
    ...(cmdRef ? { command: cmdRef } : {}),
    ...(Array.isArray(st.outcomes) ? { outcomes: st.outcomes } : {}),
  };
}

function normalizePipelines(pipelines, sagaNameSet, aggByName, diagnostics) {
  const ctx = { sagaNameSet, aggByName, diagnostics };
  return pipelines.map(pl => {
    const file = pl.sourceFile;
    const plId = String(pl.id ?? pl.name ?? '');
    const plName = String(pl.name ?? pl.id ?? '');
    const steps = (pl.steps ?? []).map(st => normalizePipelineStep(plId, st, file, ctx));
    return {
      id: plId,
      name: plName,
      ...(pl.description ? { description: String(pl.description) } : {}),
      ...(pl.admission && typeof pl.admission === 'object' ? { admission: pl.admission } : {}),
      steps,
    };
  });
}

function validateUseCaseStepAggregateRefs({ ucName, stepId, aggName, cmdName, emissions, file }, { aggByName, diagnostics }) {
  if (aggName && !aggByName.has(aggName)) {
    pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_REFERENCE', `useCase "${ucName}" step "${stepId}" references undeclared aggregate "${aggName}"`, file);
    return;
  }
  if (!aggName) return;
  const agg = aggByName.get(aggName);
  if (cmdName && !agg.commands.some(c => c.name === cmdName)) {
    pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_REFERENCE', `useCase "${ucName}" step "${stepId}" references undeclared command "${aggName}.${cmdName}"`, file);
  }
  for (const evName of emissions) {
    if (!agg.events.some(e => e.name === evName)) {
      pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_REFERENCE', `useCase "${ucName}" step "${stepId}" references undeclared event "${aggName}.${evName}"`, file);
    }
  }
}

function validateUseCaseStepPortAndViewRefs(ucName, stepId, st, file, refs) {
  const { portDefs, readModelMap, pipelineNameSet, sagaNameSet, diagnostics } = refs;
  const portRef = st.port ? String(st.port) : null;
  if (portRef) {
    const [pName, opName] = portRef.includes('.') ? portRef.split('.') : [portRef, null];
    const portDef = portDefs.get(pName);
    if (!portDef || (opName && !portDef.operations.some(o => o.name === opName))) {
      pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_REFERENCE', `useCase "${ucName}" step "${stepId}" references undeclared port/operation "${portRef}"`, file);
    }
  }
  const readsView = st.readsView ? String(st.readsView) : null;
  if (readsView && !readModelMap.has(readsView)) {
    pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_READMODEL', `useCase "${ucName}" step "${stepId}" readsView references undeclared readModel "${readsView}"`, file);
  }
  const updatesViews = Array.isArray(st.updatesViews) ? st.updatesViews.map(String) : [];
  for (const v of updatesViews) {
    if (!readModelMap.has(v)) {
      pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_READMODEL', `useCase "${ucName}" step "${stepId}" updatesViews references undeclared readModel "${v}"`, file);
    }
  }
  const pipelineRef = st.pipeline ? String(st.pipeline) : null;
  if (pipelineRef && !pipelineNameSet.has(pipelineRef)) {
    pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_REFERENCE', `useCase "${ucName}" step "${stepId}" references undeclared pipeline "${pipelineRef}"`, file);
  }
  const sagaRef = st.saga ? String(st.saga) : null;
  if (sagaRef && !sagaNameSet.has(sagaRef)) {
    pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_REFERENCE', `useCase "${ucName}" step "${stepId}" references undeclared saga "${sagaRef}"`, file);
  }
  return { portRef, readsView, updatesViews, pipelineRef, sagaRef };
}

function compactTruthy(entries) {
  const out = {};
  for (const [k, v] of Object.entries(entries)) {
    if (Array.isArray(v)) {
      if (v.length > 0) out[k] = v;
    } else if (v) {
      out[k] = v;
    }
  }
  return out;
}

function normalizeUseCaseStep(ucName, st, idx, file, refs) {
  const { roleNameSet, aggByName, diagnostics } = refs;
  const stepId = String(st.id ?? `step-${idx + 1}`);
  const stepActor = st.actor ? String(st.actor) : null;
  if (stepActor && roleNameSet.size > 0 && !roleNameSet.has(stepActor)) {
    pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_ACTOR', `useCase "${ucName}" step "${stepId}" references undeclared actor "${stepActor}"`, file);
  }
  let aggName = st.aggregate ? String(st.aggregate) : null;
  let cmdName = st.command ? String(st.command) : null;
  if (cmdName && cmdName.includes('.')) [aggName, cmdName] = cmdName.split('.');
  const emissions = Array.isArray(st.emissions) ? st.emissions.map(String) : [];
  validateUseCaseStepAggregateRefs({ ucName, stepId, aggName, cmdName, emissions, file }, { aggByName, diagnostics });
  const { portRef, readsView, updatesViews, pipelineRef, sagaRef } = validateUseCaseStepPortAndViewRefs(ucName, stepId, st, file, refs);
  return {
    id: stepId,
    ...compactTruthy({
      actor: stepActor,
      intent: st.intent ? String(st.intent) : null,
      port: portRef,
      aggregate: aggName,
      command: cmdName,
      emissions,
      readsView,
      updatesViews,
      pipeline: pipelineRef,
      saga: sagaRef,
    }),
  };
}

function normalizeSingleUseCase(uc, refs) {
  const { roleNameSet, readModelMap, diagnostics } = refs;
  const file = uc.sourceFile;
  const ucName = String(uc.name ?? uc.useCase ?? uc.id ?? '');
  const ucId = String(uc.id ?? ucName);
  const actor = uc.actor ? String(uc.actor) : null;
  if (actor && roleNameSet.size > 0 && !roleNameSet.has(actor)) {
    pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_ACTOR', `useCase "${ucName}" references undeclared actor "${actor}"`, file);
  }
  const readEvidence = (uc.readEvidence ?? []).map(r => (typeof r === 'string' ? r : String(r?.id ?? '')));
  for (const rmName of readEvidence) {
    if (rmName && !readModelMap.has(rmName)) {
      pushLoaderError(diagnostics, 'V2_USECASE_UNKNOWN_READMODEL', `useCase "${ucName}" readEvidence references undeclared readModel "${rmName}"`, file);
    }
  }
  const steps = (uc.steps ?? []).map((st, idx) => normalizeUseCaseStep(ucName, st, idx, file, refs));
  return {
    id: ucId,
    name: ucName,
    ...pickStringProps(uc, ['beneficiary', 'intent', 'waivePrdRef']),
    ...pickStringListProps(uc, ['prdRefs']),
    ...compactTruthy({
      actor,
      readEvidence,
      preconditions: Array.isArray(uc.preconditions) ? uc.preconditions : [],
    }),
    steps,
    ...compactTruthy({ extensions: Array.isArray(uc.extensions) ? uc.extensions : [] }),
  };
}

function normalizeUseCases(useCases, refs) {
  return useCases.map(uc => normalizeSingleUseCase(uc, refs));
}

function normalizeJourneyStage(jName, st, file, { storyNameSet, useCaseNameSet, diagnostics }) {
  const lists = pickStringListProps(st, ['painPoints', 'stories', 'useCases', 'screens']);
  for (const sRef of lists.stories ?? []) {
    if (!storyNameSet.has(sRef)) pushLoaderError(diagnostics, 'V2_JOURNEY_UNKNOWN_REFERENCE', `journey "${jName}" stage "${st.name}" references undeclared story "${sRef}"`, file);
  }
  for (const uRef of lists.useCases ?? []) {
    if (!useCaseNameSet.has(uRef)) pushLoaderError(diagnostics, 'V2_JOURNEY_UNKNOWN_REFERENCE', `journey "${jName}" stage "${st.name}" references undeclared useCase "${uRef}"`, file);
  }
  const emotionScore = st.emotionScore !== undefined && st.emotionScore !== null ? Number(st.emotionScore) : null;
  if (emotionScore !== null && (!Number.isFinite(emotionScore) || emotionScore < 1 || emotionScore > 5)) {
    pushLoaderError(diagnostics, 'V2_JOURNEY_INVALID_EMOTION_SCORE', `journey "${jName}" stage "${st.name}" has invalid emotionScore "${st.emotionScore}" (expected 1..5)`, file);
  }
  return {
    name: String(st.name ?? ''),
    ...pickStringProps(st, ['release', 'channel']),
    ...(emotionScore !== null && Number.isFinite(emotionScore) ? { emotionScore } : {}),
    ...lists,
  };
}

function normalizeJourneys(journeys, storyNameSet, useCaseNameSet, diagnostics) {
  const ctx = { storyNameSet, useCaseNameSet, diagnostics };
  return journeys.map(j => {
    const jId = String(j.id ?? j.name ?? '');
    const jName = String(j.name ?? j.id ?? '');
    const stages = (j.stages ?? []).map(st => normalizeJourneyStage(jName, st, j.sourceFile, ctx));
    return { id: jId, name: jName, ...pickStringProps(j, ['persona', 'goal', 'release']), stages };
  });
}

function resolveFlowEventRef(ref, aggByName, normalizedAggregates) {
  const text = String(ref ?? '').trim();
  if (!text) return null;
  if (text.includes('.')) {
    const [aName, eName] = text.split('.');
    const agg = aggByName.get(aName);
    const ev = agg?.events.find(e => e.name === eName) ?? null;
    return agg && ev ? { aggregate: agg.name, event: ev.name, fq: `${agg.name}.${ev.name}` } : null;
  }
  for (const agg of normalizedAggregates) {
    const ev = agg.events.find(e => e.name === text);
    if (ev) return { aggregate: agg.name, event: ev.name, fq: `${agg.name}.${ev.name}` };
  }
  return null;
}

function normalizeEventFlowEntry(tlName, entry, evIdx, file, flowCtx) {
  const { resolveFlowEvent, coordSeen, placedEvents, diagnostics } = flowCtx;
  const obj = typeof entry === 'object' && entry !== null ? entry : {};
  const rawRef = typeof entry === 'string' ? entry : (obj.event ?? obj.name ?? '');
  const resolved = resolveFlowEvent(rawRef);
  if (!resolved) {
    pushLoaderError(diagnostics, 'V2_EVENTFLOW_UNKNOWN_EVENT', `eventFlow timeline "${tlName}" references undeclared event "${rawRef}"`, file);
  } else {
    placedEvents.add(resolved.fq);
  }
  const seq = obj.sequence !== undefined ? Number(obj.sequence) : evIdx;
  const step = obj.step !== undefined ? Number(obj.step) : 0;
  const coordKey = `${seq}:${step}`;
  const label = resolved?.fq ?? String(rawRef);
  if (coordSeen.has(coordKey)) {
    pushLoaderError(diagnostics, 'V2_EVENTFLOW_COORDINATE_COLLISION',
      `eventFlow coordinate (sequence=${seq}, step=${step}) collision between "${coordSeen.get(coordKey)}" and "${label}"`, file);
  } else {
    coordSeen.set(coordKey, label);
  }
  return {
    event: resolved ? resolved.event : String(rawRef),
    ...(resolved ? { aggregate: resolved.aggregate } : {}),
    sequence: seq,
    step,
    pivotal: Boolean(obj.pivotal),
    ...pickStringProps(obj, ['description']),
  };
}

function normalizeEventFlowHotspot(hs, idx, resolveFlowEvent, diagnostics) {
  const file = hs.sourceFile;
  const id = String(hs.id ?? `HS-${idx + 1}`).trim();
  const status = String(hs.status ?? 'open').trim();
  if (!VALID_HOTSPOT_STATUSES.has(status)) {
    pushLoaderError(diagnostics, 'V2_EVENTFLOW_INVALID_HOTSPOT',
      `eventFlow hotspot "${id}" has invalid status "${status}" (allowed: ${[...VALID_HOTSPOT_STATUSES].join(', ')})`, file);
  }
  const linkedEvents = [];
  for (const evRef of hs.linkedEvents ?? []) {
    const resolved = resolveFlowEvent(evRef);
    if (!resolved) pushLoaderError(diagnostics, 'V2_EVENTFLOW_UNKNOWN_EVENT', `eventFlow hotspot "${id}" linkedEvents references undeclared event "${evRef}"`, file);
    else linkedEvents.push(resolved.fq);
  }
  const blocking = Boolean(hs.blocking);
  if (status === 'open' && blocking) {
    pushLoaderError(diagnostics, 'V2_EVENTFLOW_BLOCKING_HOTSPOT',
      `eventFlow hotspot "${id}" ("${hs.question ?? ''}") is open and marked blocking=true; arbitrate and record resolution before compilation`, file);
  }
  return {
    id,
    question: String(hs.question ?? hs.name ?? '').trim(),
    ...(hs.timeline ? { timeline: String(hs.timeline) } : {}),
    ...(linkedEvents.length > 0 ? { linkedEvents } : {}),
    status,
    blocking,
    ...(hs.resolution ? { resolution: String(hs.resolution) } : {}),
    ...(Array.isArray(hs.prdRefs) && hs.prdRefs.length > 0 ? { prdRefs: hs.prdRefs.map(String) } : {}),
  };
}

function normalizeEventFlow(bag, aggByName, normalizedAggregates, diagnostics) {
  if (!bag.hasEventFlow) return null;
  const resolveFlowEvent = ref => resolveFlowEventRef(ref, aggByName, normalizedAggregates);
  const coordSeen = new Map();
  const placedEvents = new Set();
  const flowCtx = { resolveFlowEvent, coordSeen, placedEvents, diagnostics };
  const timelines = bag.rawEventFlowTimelines.map((tl, tlIdx) => {
    const tlId = String(tl.id ?? tl.name ?? `timeline-${tlIdx + 1}`).trim();
    const tlName = String(tl.name ?? tlId).trim();
    const events = (tl.events ?? []).map((entry, evIdx) => normalizeEventFlowEntry(tlName, entry, evIdx, tl.sourceFile, flowCtx));
    return { id: tlId, name: tlName, ...(tl.description ? { description: String(tl.description) } : {}), events };
  });
  const hotspots = bag.rawEventFlowHotspots.map((hs, idx) => normalizeEventFlowHotspot(hs, idx, resolveFlowEvent, diagnostics));
  const unplacedEvents = [];
  if (timelines.length > 0) {
    for (const agg of normalizedAggregates) {
      for (const ev of agg.events) {
        const fq = `${agg.name}.${ev.name}`;
        if (!placedEvents.has(fq)) {
          unplacedEvents.push(fq);
          diagnostics.push({
            severity: 'warning',
            code: 'V2_EVENTFLOW_UNPLACED_EVENT',
            message: `event "${fq}" is declared on aggregate "${agg.name}" but not placed on any eventFlow timeline`,
          });
        }
      }
    }
  }
  return {
    timelines,
    ...(hotspots.length > 0 ? { hotspots } : {}),
    ...(unplacedEvents.length > 0 ? { unplacedEvents } : {}),
  };
}

function buildComplianceMappingRefs(refs) {
  const known = new Set([
    ...refs.aggByName.keys(), ...refs.readModelMap.keys(), ...refs.portDefs.keys(),
    ...refs.storyNameSet, ...refs.useCaseNameSet, ...refs.pipelineNameSet, ...refs.sagaNameSet,
  ]);
  for (const agg of refs.normalizedAggregates) {
    for (const cmd of agg.commands) known.add(`${agg.name}.${cmd.name}`);
    for (const ev of agg.events) known.add(`${agg.name}.${ev.name}`);
  }
  for (const port of refs.normalizedPorts) {
    for (const op of port.operations) known.add(`${port.name}.${op.name}`);
  }
  return known;
}

function checkErasureRawPiiInEvents(normalizedAggregates, piiStrategy, file, diagnostics) {
  for (const agg of normalizedAggregates) {
    for (const ev of agg.events) {
      for (const f of ev.fields) {
        if (f.sensitivity === 'pii') {
          pushLoaderError(diagnostics, 'V2_COMPLIANCE_RAW_PII_IN_IMMUTABLE_EVENT',
            `event "${agg.name}.${ev.name}" field "${f.name}" carries raw sensitivity: pii while compliance.erasureRequired is true (piiStrategy=${piiStrategy || 'pii-vault'}); replace with sensitivity: tokenized-pii (external PiiVault reference) or obtain legal approval for piiStrategy: statutory-retention`, file);
        }
      }
    }
  }
}

function normalizeCompliance(rawCompliance, file, refs) {
  if (!rawCompliance) return null;
  const { diagnostics } = refs;
  const piiStrategy = rawCompliance.piiStrategy ? String(rawCompliance.piiStrategy).trim() : null;
  if (piiStrategy && !VALID_PII_STRATEGIES.has(piiStrategy)) {
    pushLoaderError(diagnostics, 'V2_COMPLIANCE_INVALID_CONTRACT',
      `compliance.piiStrategy "${piiStrategy}" is invalid (allowed: ${[...VALID_PII_STRATEGIES].join(', ')})`, file);
  }
  const dataResidency = rawCompliance.dataResidency ? String(rawCompliance.dataResidency).trim() : null;
  if (dataResidency && !VALID_DATA_RESIDENCIES.has(dataResidency)) {
    pushLoaderError(diagnostics, 'V2_COMPLIANCE_INVALID_CONTRACT',
      `compliance.dataResidency "${dataResidency}" is invalid (allowed: ${[...VALID_DATA_RESIDENCIES].join(', ')})`, file);
  }
  const erasureRequired = Boolean(rawCompliance.erasureRequired);
  const knownMappingRefs = buildComplianceMappingRefs(refs);
  const obligations = (rawCompliance.obligations ?? []).map(ob => {
    const id = String(ob.id ?? '').trim();
    const legalSignoff = String(ob.legalSignoff ?? 'pending-counsel').trim();
    if (!VALID_LEGAL_SIGNOFFS.has(legalSignoff)) {
      pushLoaderError(diagnostics, 'V2_COMPLIANCE_INVALID_CONTRACT',
        `compliance obligation "${id}" has invalid legalSignoff "${legalSignoff}" (allowed: ${[...VALID_LEGAL_SIGNOFFS].join(', ')})`, file);
    }
    const mappedTo = Array.isArray(ob.mappedTo) ? ob.mappedTo.map(String) : [];
    for (const ref of mappedTo) {
      if (!knownMappingRefs.has(ref)) {
        pushLoaderError(diagnostics, 'V2_COMPLIANCE_UNKNOWN_MAPPING',
          `compliance obligation "${id}" mappedTo references undeclared target "${ref}"`, file);
      }
    }
    return { id, regulation: String(ob.regulation ?? ''), summary: String(ob.summary ?? ''), mappedTo, legalSignoff };
  });
  if (erasureRequired && piiStrategy !== 'statutory-retention') {
    checkErasureRawPiiInEvents(refs.normalizedAggregates, piiStrategy, file, diagnostics);
  }
  return {
    ...pickStringProps(rawCompliance, ['industry', 'retentionPolicy']),
    ...(Array.isArray(rawCompliance.jurisdictions) ? { jurisdictions: rawCompliance.jurisdictions.map(String) } : {}),
    ...(dataResidency ? { dataResidency } : {}),
    erasureRequired,
    ...(piiStrategy ? { piiStrategy } : {}),
    ...(obligations.length > 0 ? { obligations } : {}),
  };
}

function normalizePrdItem(it, file, seenPrdIds, diagnostics) {
  const id = String(it?.id ?? '').trim();
  if (!id) {
    pushLoaderError(diagnostics, 'V2_PRD_INVALID_ITEM', 'prdRequirements.items entry is missing required "id"', file);
  } else if (seenPrdIds.has(id)) {
    pushLoaderError(diagnostics, 'V2_PRD_INVALID_ITEM', `duplicate prdRequirements item id "${id}"`, file);
  } else {
    seenPrdIds.add(id);
  }
  const disposition = String(it?.disposition ?? 'covered').trim();
  const lineRange = Array.isArray(it?.lineRange) && it.lineRange.length === 2
    ? [Number(it.lineRange[0]), Number(it.lineRange[1])]
    : null;
  return {
    id,
    ...pickStringProps(it ?? {}, ['section', 'summary', 'priority', 'reason']),
    disposition,
    ...(lineRange ? { lineRange } : {}),
  };
}

function normalizePrdRequirements(rawPrdRequirements, file, diagnostics) {
  if (!rawPrdRequirements) return null;
  const rawItems = Array.isArray(rawPrdRequirements.items) ? rawPrdRequirements.items : [];
  const seenPrdIds = new Set();
  const normItems = rawItems.map(it => normalizePrdItem(it, file, seenPrdIds, diagnostics));
  const nonRequirementLines = Array.isArray(rawPrdRequirements.nonRequirementLines)
    ? rawPrdRequirements.nonRequirementLines.filter(r => Array.isArray(r) && r.length === 2).map(r => [Number(r[0]), Number(r[1])])
    : [];
  return {
    ...(rawPrdRequirements.sourceFile ? { sourceFile: String(rawPrdRequirements.sourceFile).trim() } : {}),
    ...(rawPrdRequirements.sourceSha256 ? { sourceSha256: String(rawPrdRequirements.sourceSha256).trim() } : {}),
    ...(nonRequirementLines.length > 0 ? { nonRequirementLines } : {}),
    items: normItems,
  };
}

function buildV2SymbolTable({ normalizedAggregates, normalizedStories, cleanReadModels, cleanVos, normalizedExterns, portDefs, exactMap, nominalTypes }) {
  const symbolAggs = new Map();
  for (const agg of normalizedAggregates) {
    const stateFields = Object.fromEntries(agg.stateFields.map(sf => [sf.name, sf.resolvedType]));
    const commands = new Map();
    for (const cmd of agg.commands) {
      const params = Object.fromEntries(cmd.parameters.map(p => [p.name, p.resolvedType]));
      commands.set(cmd.name, { name: cmd.name, params, produces: cmd.produces });
    }
    const events = new Set(agg.events.map(e => e.name));
    const eventFields = new Map();
    for (const ev of agg.events) {
      eventFields.set(ev.name, Object.fromEntries(resolveCanonicalEventFields(agg, ev).map(f => [f.name, f.resolvedType])));
    }
    symbolAggs.set(agg.name, {
      name: agg.name, aliases: agg.aliases, stateFields, commands, events, eventFields,
      ruleRefs: new Map(Object.entries(agg.ruleRefs ?? {})),
      stateFunctions: new Map((agg.stateFunctions ?? []).map(f => [f.name, f])),
    });
  }
  return {
    aggregates: symbolAggs,
    stories: new Map(normalizedStories.map(s => [s.name, s])),
    readModels: new Set(cleanReadModels.map(r => r.name)),
    readModelDefs: new Map(cleanReadModels.map(r => [r.name, r])),
    valueObjectDefs: new Map(cleanVos.map(v => [v.name, v])),
    portDefs,
    externDefs: new Map(normalizedExterns.map(e => [e.name, e])),
    exactMap,
    nominalTypes,
  };
}

function buildFinalStructuresObject(parts) {
  const { bag, stateApiDeclarations, nominalTypes, normalizedRoles, normalizedCompliance, normalizedPrdRequirements,
    cleanVos, normalizedAggregates, normalizedSagas, normalizedPipelines, cleanReadModels, normalizedPorts,
    normalizedStories, normalizedUseCases, normalizedJourneys, normalizedRelays, normalizedEventFlow, normalizedExterns } = parts;
  return {
    ...(bag.writeAuthority && bag.writeAuthority !== 'akka-cluster-sharding' ? { writeAuthority: bag.writeAuthority } : {}),
    ...(bag.outboxTopic ? { outboxTopic: bag.outboxTopic } : {}),
    ...(bag.noAutomatedPolicies ? { noAutomatedPolicies: true } : {}),
    ...(stateApiDeclarations?.context ? { stateApi: stateApiDeclarations.context } : {}),
    ...(nominalTypes.size > 0 ? { nominalTypes: [...nominalTypes] } : {}),
    ...(normalizedRoles.length > 0 ? { roles: normalizedRoles } : {}),
    ...(normalizedCompliance ? { compliance: normalizedCompliance } : {}),
    ...(normalizedPrdRequirements ? { prdRequirements: normalizedPrdRequirements } : {}),
    exactTypes: bag.exactTypes.map(({ sourceFile: _sf, ...rest }) => rest),
    valueObjects: cleanVos,
    aggregates: normalizedAggregates,
    sagas: normalizedSagas,
    ...(normalizedPipelines.length > 0 ? { pipelines: normalizedPipelines } : {}),
    readModels: cleanReadModels,
    ports: normalizedPorts,
    stories: normalizedStories,
    ...(normalizedUseCases.length > 0 ? { useCases: normalizedUseCases } : {}),
    ...(normalizedJourneys.length > 0 ? { journeys: normalizedJourneys } : {}),
    ...(normalizedRelays.length > 0 ? { relays: normalizedRelays } : {}),
    ...(normalizedEventFlow ? { eventFlow: normalizedEventFlow } : {}),
    externContracts: normalizedExterns,
  };
}

function readRawStructureDocs(files, excludeBindings, diagnostics) {
  const rawDocs = [];
  for (const file of files) {
    const doc = parseStructuredDoc(readFileSync(file, 'utf8'), file);
    if (excludeBindings && typeof doc?.schemaVersion === 'string' && /^co-arising\.(?:readside-binding|effect-binding|testing-binding|domain-map)\//u.test(doc.schemaVersion)) {
      continue;
    }
    scanForbiddenLegacyKeys(doc, file, [], diagnostics);
    rawDocs.push({ file, doc });
  }
  return rawDocs;
}

function attachAggregateStateApis(bag, normalizedAggregates, { roleNameSet, aggByName, readModelMap, diagnostics }) {
  const stateApiDeclarations = normalizeStateApi({
    rawContext: bag.rawStateApi, rawContextFile: bag.rawStateApiFile, aggregates: normalizedAggregates,
    context: bag.context, roleNameSet, aggByName, readModelMap, writeAuthority: bag.writeAuthority, diagnostics,
  });
  for (const agg of normalizedAggregates) {
    delete agg._rawStateApi;
    delete agg._stateApiFile;
    const declared = stateApiDeclarations?.byAggregate.get(agg.name);
    if (declared) agg.stateApi = declared;
  }
  return stateApiDeclarations;
}

function validateStoryUseCaseRefs(normalizedStories, useCaseNameSet, diagnostics) {
  for (const st of normalizedStories) {
    for (const ucRef of st.coversUseCases ?? []) {
      if (!useCaseNameSet.has(ucRef)) {
        pushLoaderError(diagnostics, 'V2_STORY_UNKNOWN_USECASE', `story "${st.name}" coversUseCases references undeclared useCase "${ucRef}"`);
      }
    }
  }
}

export function loadV2Structures(structuresDir, { strictExternProtocol = false, excludeBindings = false } = {}) {
  const files = collectStructureFiles(structuresDir, { excludeBindings });
  const diagnostics = [];
  const rawDocs = readRawStructureDocs(files, excludeBindings, diagnostics);

  const bag = collectRawStructureDocs(rawDocs, diagnostics);
  checkAllTopLevelDuplicates(bag, diagnostics);

  const normalizedRoles = normalizeRoles(bag.roles, diagnostics);
  const roleNameSet = new Set(normalizedRoles.map(r => r.name));
  const nominalTypes = new Set(bag.nominalTypesList.filter(Boolean));
  const exactMap = new Map(bag.exactTypes.map(e => [e.name, e]));
  const { voMap, normalizedVos } = normalizeValueObjects(bag.valueObjects, exactMap, nominalTypes, diagnostics);
  const typeCtx = { exactMap, voMap, nominalTypes, diagnostics };

  const normalizedAggregates = bag.aggregates.map(agg => normalizeAggregate(agg, typeCtx));
  validateAggregateRelations(normalizedAggregates, diagnostics);
  const normalizedReadModels = bag.readModels.map(rm => normalizeReadModel(rm, typeCtx, roleNameSet));
  const aggByName = new Map(normalizedAggregates.map(a => [a.name, a]));
  const readModelMap = new Map(normalizedReadModels.map(r => [r.name, r]));

  const stateApiDeclarations = attachAggregateStateApis(bag, normalizedAggregates, { roleNameSet, aggByName, readModelMap, diagnostics });
  const effectiveScope = bag.subdomain ?? bag.context ?? 'default';
  const normalizedPorts = normalizePorts(bag.ports, typeCtx, { effectiveScope, roleNameSet, aggByName, readModelMap });
  const portDefs = new Map(normalizedPorts.map(p => [p.name, p]));
  const normalizedStories = bag.stories.map(st => normalizeStory(st, typeCtx, roleNameSet));
  const normalizedExterns = bag.externContracts.map(ext => normalizeExternContract(ext, typeCtx, portDefs, strictExternProtocol));

  validateReadModelLineage(normalizedReadModels, aggByName, diagnostics);
  checkReadModelLineageIntegrity(normalizedReadModels, diagnostics);
  const normalizedSagas = validateSagas(bag.sagas, aggByName, typeCtx);
  const sagaNameSet = new Set(normalizedSagas.map(s => s.name));
  const normalizedPipelines = normalizePipelines(bag.pipelines, sagaNameSet, aggByName, diagnostics);
  const pipelineNameSet = new Set(normalizedPipelines.flatMap(p => [p.id, p.name].filter(Boolean)));

  const normalizedUseCases = normalizeUseCases(bag.useCases, { roleNameSet, aggByName, portDefs, readModelMap, pipelineNameSet, sagaNameSet, diagnostics });
  const useCaseNameSet = new Set(normalizedUseCases.flatMap(u => [u.id, u.name].filter(Boolean)));
  const storyNameSet = new Set(normalizedStories.map(s => s.name));
  validateStoryUseCaseRefs(normalizedStories, useCaseNameSet, diagnostics);

  const normalizedJourneys = normalizeJourneys(bag.journeys, storyNameSet, useCaseNameSet, diagnostics);
  const normalizedEventFlow = normalizeEventFlow(bag, aggByName, normalizedAggregates, diagnostics);
  const { normalizedRelays } = applyStoryAndJourneyWiring({
    bag, normalizedStories, normalizedJourneys, normalizedEventFlow, readModelMap, aggByName, roleNameSet, diagnostics,
  });
  const normalizedCompliance = normalizeCompliance(bag.rawCompliance, bag.complianceFile, {
    aggByName, readModelMap, portDefs, storyNameSet, useCaseNameSet, pipelineNameSet, sagaNameSet,
    normalizedAggregates, normalizedPorts, diagnostics,
  });
  const normalizedPrdRequirements = normalizePrdRequirements(bag.rawPrdRequirements, bag.prdRequirementsFile, diagnostics);

  const cleanVos = normalizedVos.map(({ sourceFile: _sf, ...rest }) => rest);
  const readModelSourceFiles = Object.fromEntries(normalizedReadModels.filter(rm => rm.sourceFile).map(rm => [rm.name, rm.sourceFile]));
  const cleanReadModels = normalizedReadModels.map(({ sourceFile: _sf, ...rest }) => rest);
  if (bag.outboxTopic && bag.writeAuthority !== 'postgres-outbox') {
    pushLoaderError(diagnostics, 'V2_OUTBOX_AUTHORITY', 'outboxTopic requires writeAuthority: postgres-outbox');
  }

  const structures = buildFinalStructuresObject({
    bag, stateApiDeclarations, nominalTypes, normalizedRoles, normalizedCompliance, normalizedPrdRequirements,
    cleanVos, normalizedAggregates, normalizedSagas, normalizedPipelines, cleanReadModels, normalizedPorts,
    normalizedStories, normalizedUseCases, normalizedJourneys, normalizedRelays, normalizedEventFlow, normalizedExterns,
  });
  const symbolTable = buildV2SymbolTable({
    normalizedAggregates, normalizedStories, cleanReadModels, cleanVos, normalizedExterns, portDefs, exactMap, nominalTypes,
  });

  return {
    system: bag.system,
    subdomain: effectiveScope,
    ...(bag.subdomainType ? { subdomainType: bag.subdomainType } : {}),
    context: bag.context ?? bag.subdomain ?? 'default',
    files,
    readModelSourceFiles,
    structures,
    symbolTable,
    diagnostics,
  };
}

function parseDurationMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m)$/iu);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'ms') return Math.round(n);
  if (unit === 's') return Math.round(n * 1000);
  if (unit === 'm') return Math.round(n * 60000);
  return null;
}

function pushExternProtoDiag(ctx, code, message) {
  ctx.diagnostics.push({
    severity: 'error',
    code,
    ...(ctx.file ? { file: ctx.file } : {}),
    message,
  });
}

function normalizeProtocolEndpoint(raw, ctx) {
  const ep = raw.endpoint && typeof raw.endpoint === 'object' ? raw.endpoint : {};
  const urlKey = ep.urlKey != null ? String(ep.urlKey).trim() : '';
  if (!urlKey) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_MISSING_URL_KEY',
      `extern contract "${ctx.extName}" protocol.endpoint.urlKey is required (config key reference)`);
  } else if (/^(https?|sftp|ftp|tcp|amqp|amqps|kafka|pulsar):\/\//iu.test(urlKey) || /@/.test(urlKey)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT',
      `extern contract "${ctx.extName}" protocol.endpoint.urlKey must be a config key (e.g. "partner.api.url"), never a literal URL or credential`);
  } else if (!/^[A-Za-z0-9_.-]+$/u.test(urlKey)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_URL_KEY',
      `extern contract "${ctx.extName}" protocol.endpoint.urlKey "${urlKey}" must be a valid HOCON path ([A-Za-z0-9_.-]+)`);
  }
  return {
    urlKey,
    ...(ep.method ? { method: String(ep.method).trim().toUpperCase() } : {}),
    ...(ep.path ? { path: String(ep.path).trim() } : {}),
    ...(ep.serviceCode ? { serviceCode: String(ep.serviceCode).trim() } : {}),
  };
}

function normalizeProtocolWire(raw) {
  const w = raw.wire && typeof raw.wire === 'object' ? raw.wire : null;
  if (!w) return null;
  const trimList = list => (Array.isArray(list) ? list.map(x => String(x).trim()).filter(Boolean) : []);
  const responseFields = trimList(w.responseFields);
  return {
    format: String(w.format ?? 'json').trim().toLowerCase(),
    envelope: trimList(w.envelope),
    bodyFields: trimList(w.bodyFields),
    ...(responseFields.length > 0 ? { responseFields } : {}),
  };
}

function normalizeOutcomeArm(item, idx, validResults, ctx) {
  const when = item.when && typeof item.when === 'object' ? item.when : null;
  const result = String(item.result ?? '').trim().toLowerCase();
  if (!when || !validResults.has(result)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_OUTCOME',
      `extern contract "${ctx.extName}" protocol.outcomeMapping[${idx}] requires structured when + result (true|false|unknown|ok|rejected)`);
    return null;
  }
  const sem = item.semantics ? { semantics: String(item.semantics).trim() } : {};
  if (when.default === true) return { isDefault: true, entry: { when: { default: true }, result, ...sem } };
  if (when.field && when.eq !== undefined) {
    return { isDefault: false, entry: { when: { field: String(when.field).trim(), eq: String(when.eq) }, result, ...sem } };
  }
  if (when.field && Array.isArray(when.in) && when.in.length > 0) {
    return { isDefault: false, entry: { when: { field: String(when.field).trim(), in: when.in.map(v => String(v)) }, result, ...sem } };
  }
  pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_OUTCOME',
    `extern contract "${ctx.extName}" protocol.outcomeMapping[${idx}].when must be { field, eq|in } or { default: true }`);
  return null;
}

function normalizeProtocolOutcomeMapping(raw, ctx) {
  const validResults = new Set(['true', 'false', 'unknown', 'ok', 'rejected']);
  const rawOutcomes = Array.isArray(raw.outcomeMapping) ? raw.outcomeMapping : [];
  const outcomeMapping = [];
  let hasDefault = false;
  for (let i = 0; i < rawOutcomes.length; i += 1) {
    const item = rawOutcomes[i];
    if (!item || typeof item !== 'object') continue;
    const arm = normalizeOutcomeArm(item, i, validResults, ctx);
    if (!arm) continue;
    if (arm.isDefault) hasDefault = true;
    outcomeMapping.push(arm.entry);
  }
  if (rawOutcomes.length > 0 && !hasDefault) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_MISSING_DEFAULT',
      `extern contract "${ctx.extName}" protocol.outcomeMapping must terminate with a { when: { default: true }, result: unknown|false } arm`);
  }
  return outcomeMapping;
}

function normalizeProtocolSftp(raw, ctx) {
  if (!raw.sftp || typeof raw.sftp !== 'object' || Array.isArray(raw.sftp)) return null;
  const validOps = new Set(['upload', 'download', 'exists']);
  const op = String(raw.sftp.op ?? '').trim().toLowerCase();
  const remotePath = String(raw.sftp.remotePath ?? '').trim();
  if (!validOps.has(op)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_SFTP_OP',
      `extern contract "${ctx.extName}" protocol.sftp.op must be one of upload|download|exists, got "${raw.sftp.op ?? ''}"`);
  }
  if (!remotePath || remotePath.startsWith('/') || remotePath.includes('..')) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_SFTP_PATH',
      `extern contract "${ctx.extName}" protocol.sftp.remotePath must be a safe relative path without ".."`);
  }
  return { op, remotePath };
}

function normalizeProtocolMqDlq(rmq, direction, delivery, ctx) {
  const dlqRaw = rmq.dlq && typeof rmq.dlq === 'object' && !Array.isArray(rmq.dlq) ? rmq.dlq : null;
  const dlqChannel = dlqRaw ? String(dlqRaw.channel ?? '').trim() : '';
  const dlqMaxRedeliveries = dlqRaw && Number.isFinite(Number(dlqRaw.maxRedeliveries))
    ? Number(dlqRaw.maxRedeliveries)
    : 0;
  const needsDlq = direction === 'consume' || delivery === 'at-least-once';
  if (needsDlq && (!dlqChannel || dlqMaxRedeliveries < 1)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ',
      `extern contract "${ctx.extName}" protocol.mq (direction=${direction || '?'}, delivery=${delivery || '?'}) requires mq.dlq { channel, maxRedeliveries >= 1 }`);
  }
  return dlqChannel
    ? { channel: dlqChannel, maxRedeliveries: dlqMaxRedeliveries >= 1 ? dlqMaxRedeliveries : 3 }
    : null;
}

function pickTrimmedObj(src, keys) {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return null;
  const out = {};
  for (const k of keys) {
    if (src[k]) out[k] = String(src[k]).trim();
  }
  return Object.keys(out).length > 0 ? out : null;
}

function validateMqChannelAndSemantics(rmq, ctx) {
  const channel = String(rmq.channel ?? '').trim();
  const direction = String(rmq.direction ?? '').trim().toLowerCase();
  const delivery = String(rmq.delivery ?? '').trim().toLowerCase();
  if (!channel) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_MISSING_MQ_BLOCK', `extern contract "${ctx.extName}" protocol.mq.channel is required`);
  } else if (/:\/\//u.test(channel) || /@/.test(channel)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT',
      `extern contract "${ctx.extName}" protocol.mq.channel must be a logical topic/queue name, never a literal broker URL or credential`);
  }
  if (!new Set(['produce', 'consume', 'request-reply']).has(direction)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_MQ_DIRECTION',
      `extern contract "${ctx.extName}" protocol.mq.direction must be one of produce|consume|request-reply, got "${rmq.direction ?? ''}"`);
  }
  if (!new Set(['at-least-once', 'at-most-once', 'exactly-once-outbox']).has(delivery)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_MQ_DELIVERY',
      `extern contract "${ctx.extName}" protocol.mq.delivery must be one of at-least-once|at-most-once|exactly-once-outbox, got "${rmq.delivery ?? ''}"`);
  }
  return { channel, direction, delivery };
}

function normalizeProtocolMq(raw, transport, ctx) {
  const hasMqObj = Boolean(raw.mq && typeof raw.mq === 'object' && !Array.isArray(raw.mq));
  if (transport !== 'mq' && !hasMqObj) return null;
  if (!hasMqObj) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_MISSING_MQ_BLOCK',
      `extern contract "${ctx.extName}" with transport=mq requires a protocol.mq block (channel, direction, delivery)`);
    return null;
  }
  const rmq = raw.mq;
  const { channel, direction, delivery } = validateMqChannelAndSemantics(rmq, ctx);
  const dlq = normalizeProtocolMqDlq(rmq, direction, delivery, ctx);
  const outbox = pickTrimmedObj(rmq.outbox, ['tableKey', 'aggregateIdField']);
  const inbox = pickTrimmedObj(rmq.inbox, ['dedupKeyField', 'ttl']);
  return {
    channel,
    channelKind: String(rmq.channelKind ?? 'topic').trim().toLowerCase(),
    direction,
    ordering: String(rmq.ordering ?? 'none').trim().toLowerCase(),
    ...(rmq.partitionKeyField ? { partitionKeyField: String(rmq.partitionKeyField).trim() } : {}),
    delivery,
    ack: String(rmq.ack ?? 'manual-after-commit').trim().toLowerCase(),
    ...(dlq ? { dlq } : {}),
    ...(outbox ? { outbox } : {}),
    ...(inbox ? { inbox } : {}),
  };
}

function normalizeProtocolVerification(raw, ctx) {
  if (!raw.verification || typeof raw.verification !== 'object' || Array.isArray(raw.verification)) return null;
  const secretOrLiteralUrlRe = /(?:https?|sftp|ftp|tcp|amqp|amqps|kafka|pulsar):\/\/|bearer\s+[A-Za-z0-9._-]+|password\s*=|secret\s*=|@/iu;
  const tier = String(raw.verification.tier ?? 'unverified').trim().toLowerCase();
  const verifiedAt = raw.verification.verifiedAt != null ? String(raw.verification.verifiedAt).trim() : '';
  const evidenceRef = raw.verification.evidenceRef != null ? String(raw.verification.evidenceRef).trim() : '';
  const approvedBy = raw.verification.approvedBy != null ? String(raw.verification.approvedBy).trim() : '';
  if (!new Set(['unverified', 'simulated', 'counterparty-fixture', 'live-probed']).has(tier)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID',
      `extern contract "${ctx.extName}" protocol.verification.tier must be unverified|simulated|counterparty-fixture|live-probed, got "${raw.verification.tier ?? ''}"`);
  }
  if (evidenceRef && secretOrLiteralUrlRe.test(evidenceRef)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID',
      `extern contract "${ctx.extName}" protocol.verification.evidenceRef must be a non-secret receipt path/ref (no literal URLs or credentials)`);
  }
  if (tier === 'live-probed' && (!evidenceRef || !approvedBy)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID',
      `extern contract "${ctx.extName}" protocol.verification tier="live-probed" requires both evidenceRef and approvedBy`);
  }
  return {
    tier,
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(evidenceRef ? { evidenceRef } : {}),
    ...(approvedBy ? { approvedBy } : {}),
  };
}

function normalizeProtocolMetadata(raw, strictExternProtocol, ctx) {
  const description = raw.description != null ? String(raw.description).trim() : '';
  const counterpartyDocRef = raw.counterpartyDocRef != null ? String(raw.counterpartyDocRef).trim() : '';
  const legacyAnchor = raw.legacyAnchor != null ? String(raw.legacyAnchor).trim() : '';
  if (counterpartyDocRef && /^(https?|sftp|ftp):\/\/[^/\s]+@/iu.test(counterpartyDocRef)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT',
      `extern contract "${ctx.extName}" protocol.counterpartyDocRef must not contain embedded credentials`);
  }
  if (strictExternProtocol) {
    if (!description) {
      pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_DESCRIPTION_MISSING',
        `extern contract "${ctx.extName}" protocol.description is required under strict extern protocol gate`);
    }
    if (!legacyAnchor && !counterpartyDocRef) {
      pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_ANCHOR_REQUIRED',
        `extern contract "${ctx.extName}" protocol requires legacyAnchor or counterpartyDocRef under strict extern protocol gate`);
    }
  }
  return {
    ...(description ? { description } : {}),
    ...(counterpartyDocRef ? { counterpartyDocRef } : {}),
    ...(legacyAnchor ? { legacyAnchor } : {}),
  };
}

function normalizeProtocolRetries(raw) {
  if (!raw.retries || typeof raw.retries !== 'object') return null;
  return {
    max: Number.isFinite(Number(raw.retries.max)) ? Number(raw.retries.max) : 0,
    ...(raw.retries.backoff ? { backoff: String(raw.retries.backoff).trim() } : {}),
  };
}

function normalizeExternProtocol(raw, { extName, file, diagnostics, strictExternProtocol = false }) {
  if (raw == null) return null;
  const ctx = { extName, file, diagnostics };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID', `extern contract "${extName}" protocol must be a YAML mapping`);
    return null;
  }
  const transport = String(raw.transport ?? '').trim().toLowerCase();
  if (!new Set(['http', 'sftp', 'mq']).has(transport)) {
    pushExternProtoDiag(ctx, 'V2_EXTERN_PROTOCOL_INVALID_TRANSPORT',
      `extern contract "${extName}" protocol.transport must be one of http|sftp|mq, got "${raw.transport ?? ''}"`);
  }
  const endpoint = normalizeProtocolEndpoint(raw, ctx);
  const wire = normalizeProtocolWire(raw);
  const outcomeMapping = normalizeProtocolOutcomeMapping(raw, ctx);
  const timeoutMs = parseDurationMs(raw.timeout);
  const retries = normalizeProtocolRetries(raw);
  const sftp = normalizeProtocolSftp(raw, ctx);
  const mq = normalizeProtocolMq(raw, transport, ctx);
  const verification = normalizeProtocolVerification(raw, ctx);
  const metadata = normalizeProtocolMetadata(raw, strictExternProtocol, ctx);

  return {
    transport,
    endpoint,
    ...(wire ? { wire } : {}),
    ...(sftp ? { sftp } : {}),
    ...(mq ? { mq } : {}),
    ...(outcomeMapping.length > 0 ? { outcomeMapping } : {}),
    ...(raw.idempotencyKey ? { idempotencyKey: String(raw.idempotencyKey).trim() } : {}),
    ...(raw.timeout ? { timeout: String(raw.timeout).trim() } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(retries ? { retries } : {}),
    ...metadata,
    ...(verification ? { verification } : {}),
  };
}
