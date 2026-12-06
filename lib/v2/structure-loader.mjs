// Orthogonal structure loader for co-arising 2.0 (structures in YAML/JSON; zero @guard allowed).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseStructuredDoc } from './yaml-parser.mjs';
import { formatType, isTypeCompatible, validateDefaultValue } from '../ears/type-compat.mjs';

const FORBIDDEN_LEGACY_KEYS = new Set([
  '@guard',
  'guard',
  'guards',
  'guardExpr',
  'expressions',
  'domainDecision',
]);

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

function normalizeBindPrincipalEntry(raw, opLabel, paramNames, file, diagnostics) {
  let param = null;
  let from = null;
  if (typeof raw === 'string') {
    const m = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/u);
    if (m) {
      param = m[1].trim();
      from = m[2].trim();
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (Object.hasOwn(raw, 'param') && Object.hasOwn(raw, 'from')) {
      param = String(raw.param).trim();
      from = String(raw.from).trim();
    } else if (Object.hasOwn(raw, 'name') && Object.hasOwn(raw, 'from')) {
      param = String(raw.name).trim();
      from = String(raw.from).trim();
    } else {
      const entries = Object.entries(raw);
      if (entries.length === 1) {
        param = String(entries[0][0]).trim();
        from = String(entries[0][1]).trim();
      }
    }
  }
  if (!param || !from) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: invalid authz.bindPrincipal entry`,
    });
    return null;
  }
  if (!paramNames.has(param)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_UNKNOWN_BIND_PARAM',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz.bindPrincipal target "${param}" references missing operation parameter`,
    });
  }
  const validSource = from === 'principal.id'
    || from === 'principal.tenantId'
    || from === 'principal.roles'
    || /^principal\.attributes\.[A-Za-z_][A-Za-z0-9_]*$/u.test(from);
  if (!validSource) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz.bindPrincipal "${param}" has invalid source "${from}" (allowed: principal.id, principal.tenantId, principal.roles, principal.attributes.<key>)`,
    });
  }
  return { param, from };
}

function normalizeAuthzResource(rawRes, opLabel, paramNames, aggByName, file, diagnostics) {
  if (!rawRes) return null;
  if (typeof rawRes !== 'object' || Array.isArray(rawRes)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz.resource must be an object`,
    });
    return null;
  }
  const type = String(rawRes.type ?? '').trim();
  if (!type) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz.resource requires a non-empty "type"`,
    });
    return null;
  }
  const idFrom = rawRes.idFrom ? String(rawRes.idFrom).trim() : null;
  if (idFrom) {
    const validIdSource = idFrom.startsWith('param.') || idFrom.startsWith('header.') || idFrom.startsWith('token.');
    if (!validIdSource) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_AUTHZ_INVALID_CONTRACT',
        ...(file ? { file } : {}),
        message: `${opLabel}: authz.resource.idFrom "${idFrom}" must start with "param.", "header.", or "token."`,
      });
    } else if (idFrom.startsWith('param.')) {
      const pName = idFrom.slice(6).trim();
      if (!paramNames.has(pName)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AUTHZ_UNKNOWN_RESOURCE_PARAM',
          ...(file ? { file } : {}),
          message: `${opLabel}: authz.resource.idFrom references missing operation parameter "${pName}"`,
        });
      }
    }
  }
  const ownerField = rawRes.ownerField ? String(rawRes.ownerField).trim() : null;
  if (ownerField && ownerField.includes('.')) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_UNKNOWN_RESOURCE_FIELD',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz.resource.ownerField "${ownerField}" must be a flat top-level field name (nested paths are not supported in runtime snapshots)`,
    });
  } else if (ownerField && aggByName && !type.includes('.') && aggByName.has(type)) {
    const agg = aggByName.get(type);
    const knownFields = new Set((agg.stateFields ?? []).map(f => f.name));
    if (agg.idField) knownFields.add(agg.idField);
    if (!knownFields.has(ownerField)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_AUTHZ_UNKNOWN_RESOURCE_FIELD',
        ...(file ? { file } : {}),
        message: `${opLabel}: authz.resource.ownerField "${ownerField}" does not exist on aggregate "${type}"`,
      });
    }
  }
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

function normalizeAuthzEntitlements(rawList, opLabel, paramNames, aggByName, readModelMap, file, diagnostics) {
  if (!rawList) return [];
  const items = Array.isArray(rawList) ? rawList : [rawList];
  const out = [];
  for (const raw of items) {
    if (typeof raw === 'string') {
      const code = raw.trim();
      if (!code) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AUTHZ_INVALID_CONTRACT',
          ...(file ? { file } : {}),
          message: `${opLabel}: authz.requiresEntitlement entry cannot be empty`,
        });
        continue;
      }
      out.push({ code });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_AUTHZ_INVALID_CONTRACT',
        ...(file ? { file } : {}),
        message: `${opLabel}: invalid authz.requiresEntitlement entry`,
      });
      continue;
    }
    const code = String(raw.code ?? '').trim();
    if (!code) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_AUTHZ_INVALID_CONTRACT',
        ...(file ? { file } : {}),
        message: `${opLabel}: authz.requiresEntitlement requires a non-empty "code"`,
      });
      continue;
    }
    const source = raw.source ? String(raw.source).trim() : null;
    if (source && !source.includes('.')) {
      const inAgg = aggByName?.has(source) ?? false;
      const inRm = readModelMap?.has(source) ?? false;
      if (!inAgg && !inRm) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AUTHZ_UNKNOWN_ENTITLEMENT_SOURCE',
          ...(file ? { file } : {}),
          message: `${opLabel}: authz.requiresEntitlement "${code}" references undeclared local source "${source}" (declare it or use "<subdomain>.<Target>" for cross-subdomain references)`,
        });
      }
    }
    const matchParam = raw.matchParam ? String(raw.matchParam).trim() : null;
    if (matchParam && !paramNames.has(matchParam)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_AUTHZ_UNKNOWN_ENTITLEMENT_PARAM',
        ...(file ? { file } : {}),
        message: `${opLabel}: authz.requiresEntitlement "${code}" matchParam references missing operation parameter "${matchParam}"`,
      });
    }
    out.push({
      code,
      ...(source ? { source } : {}),
      ...(matchParam ? { matchParam } : {}),
    });
  }
  return out;
}

function normalizeOperationAuthz(
  rawAuthz,
  rawCallerKind,
  portName,
  opName,
  context,
  parameters,
  roleNameSet,
  file,
  diagnostics,
  { aggByName = null, readModelMap = null, label = null, defaultAction = undefined } = {},
) {
  const opLabel = label ?? `port "${portName}.${opName}"`;
  let callerKind = rawCallerKind ? String(rawCallerKind).trim() : null;
  if (callerKind && !VALID_CALLER_KINDS.has(callerKind)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: invalid callerKind "${callerKind}" (allowed: ${[...VALID_CALLER_KINDS].join(', ')})`,
    });
    callerKind = null;
  }
  if (!rawAuthz) {
    return { callerKind, authz: null };
  }
  if (typeof rawAuthz !== 'object' || Array.isArray(rawAuthz)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz must be an object`,
    });
    return { callerKind, authz: null };
  }
  const mode = String(rawAuthz.mode ?? '').trim();
  if (!VALID_AUTHZ_MODES.has(mode)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: invalid authz.mode "${mode}" (allowed: ${[...VALID_AUTHZ_MODES].join(', ')})`,
    });
  }
  if (!callerKind && mode === 'public') callerKind = 'anonymous';
  const fallbackAction = defaultAction === undefined ? `${context}:${portName}:${opName}` : defaultAction;
  const action = rawAuthz.action ? String(rawAuthz.action).trim() : fallbackAction;
  let scope = null;
  if (typeof rawAuthz.scope === 'string') {
    scope = rawAuthz.scope.trim();
  } else if (rawAuthz.scope && typeof rawAuthz.scope === 'object') {
    scope = String(rawAuthz.scope.kind ?? '').trim() || null;
  }
  const allowedRoles = Array.isArray(rawAuthz.allowedRoles) ? rawAuthz.allowedRoles.map(String) : [];
  if (roleNameSet.size > 0) {
    for (const r of allowedRoles) {
      if (!roleNameSet.has(r)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AUTHZ_UNKNOWN_ROLE',
          ...(file ? { file } : {}),
          message: `${opLabel}: authz.allowedRoles references undeclared role "${r}"`,
        });
      }
    }
  }
  const policyRef = rawAuthz.policyRef ? String(rawAuthz.policyRef).trim() : null;
  if (mode === 'external-pdp' && !policyRef) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz.mode "external-pdp" requires a non-empty policyRef`,
    });
  }
  const paramNames = new Set((parameters ?? []).map(p => p.name));
  const contextParams = [];
  for (const rawCp of rawAuthz.contextParams ?? []) {
    const cp = normalizeContextParam(rawCp, opLabel, file, diagnostics);
    if (!cp) continue;
    if (cp.from.startsWith('param.')) {
      const pName = cp.from.slice(6).trim();
      if (!paramNames.has(pName)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AUTHZ_UNKNOWN_CONTEXT_PARAM',
          ...(file ? { file } : {}),
          message: `${opLabel}: authz.contextParams "${cp.name}" references missing operation parameter "${pName}"`,
        });
      }
    }
    contextParams.push(cp);
  }
  const resource = normalizeAuthzResource(rawAuthz.resource ?? null, opLabel, paramNames, aggByName, file, diagnostics);
  if (mode === 'resource-policy' && !resource) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_AUTHZ_INVALID_CONTRACT',
      ...(file ? { file } : {}),
      message: `${opLabel}: authz.mode "resource-policy" requires a "resource" target declaration`,
    });
  }
  const bindPrincipal = [];
  if (Array.isArray(rawAuthz.bindPrincipal)) {
    for (const rawBp of rawAuthz.bindPrincipal) {
      const bp = normalizeBindPrincipalEntry(rawBp, opLabel, paramNames, file, diagnostics);
      if (bp) bindPrincipal.push(bp);
    }
  } else if (rawAuthz.bindPrincipal && typeof rawAuthz.bindPrincipal === 'object') {
    for (const [k, v] of Object.entries(rawAuthz.bindPrincipal)) {
      const bp = normalizeBindPrincipalEntry({ param: k, from: v }, opLabel, paramNames, file, diagnostics);
      if (bp) bindPrincipal.push(bp);
    }
  }
  const requiresEntitlement = normalizeAuthzEntitlements(
    rawAuthz.requiresEntitlement ?? null,
    opLabel,
    paramNames,
    aggByName,
    readModelMap,
    file,
    diagnostics,
  );
  return {
    callerKind,
    authz: {
      mode,
      ...(action ? { action } : {}),
      ...(scope ? { scope } : {}),
      ...(allowedRoles.length > 0 ? { allowedRoles } : {}),
      ...(policyRef ? { policyRef } : {}),
      ...(contextParams.length > 0 ? { contextParams } : {}),
      ...(resource ? { resource } : {}),
      ...(bindPrincipal.length > 0 ? { bindPrincipal } : {}),
      ...(requiresEntitlement.length > 0 ? { requiresEntitlement } : {}),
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
    'stateApi',
    label,
    context,
    [STATE_API_ID_PARAM],
    roleNameSet,
    file,
    diagnostics,
    { aggByName, readModelMap, label, defaultAction: null },
  ).authz;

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

  const ctxSwitch = rawContext !== null ? parseStateApiSwitch(rawContext, 'stateApi', rawContextFile, diagnostics) : null;
  let contextDecl = null;
  if (ctxSwitch) {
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
      if (checkStateApiRuleShape(ctxSwitch.authz, label, applicable.length === 1 ? applicable[0] : null, rawContextFile, diagnostics)) {
        declared.authz = normalizeRule(ctxSwitch.authz, label, rawContextFile);
      }
    }
    if (Object.keys(declared).length > 0) contextDecl = declared;
  }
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

// Parse concise type expressions: "Int", "String", "Bool", "Decimal(2)", "Money",
// "Map[AccountId, AmountDecimal]", "Optional[String]", "Seq[Item]"
export function parseTypeExpr(rawType, exactMap, voMap, opts = {}) {
  if (rawType && typeof rawType === 'object' && rawType.kind) return rawType;
  const text = String(rawType ?? '').trim();
  if (!text) {
    reportUnknownType(opts, '', 'type expression cannot be empty');
    return { kind: 'unknown' };
  }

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
  if (decMatch) {
    return { kind: 'decimal', scale: Number(decMatch[1]) };
  }

  if (text === 'Unit' && opts.allowUnit) return { kind: 'unit', typeName: 'Unit' };
  if (text === 'Int' || text === 'Integer' || text === 'Long') return { kind: 'int', typeName: text };
  if (text === 'Bool' || text === 'Boolean') return { kind: 'bool', typeName: text };
  if (text === 'String') return { kind: 'string', typeName: text };
  if (text === 'Decimal') return { kind: 'decimal', scale: 2, typeName: text };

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

  if (voMap.has(text)) {
    const vo = voMap.get(text);
    const fields = {};
    for (const f of vo.fields ?? []) {
      fields[f.name] = f.resolvedType ?? parseTypeExpr(f.type, exactMap, voMap, opts);
    }
    return { kind: 'record', typeName: text, fields };
  }

  if (opts.readModelMap?.has(text)) {
    return { kind: 'read-model', typeName: text };
  }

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

function parseFieldSpec(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && !Object.hasOwn(entry, 'name')) {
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
    let defaultValue;
    if (m[3] !== undefined) {
      const rawDef = m[3].trim();
      if (rawDef === '[]') defaultValue = [];
      else if (rawDef === '{}') defaultValue = {};
      else if (rawDef === 'true') defaultValue = true;
      else if (rawDef === 'false') defaultValue = false;
      else if (rawDef === 'null' || rawDef === 'none') defaultValue = null;
      else if (rawDef.startsWith('"') && rawDef.endsWith('"')) defaultValue = JSON.parse(rawDef);
      else if (/^-?\d+$/u.test(rawDef)) defaultValue = Number(rawDef);
      else defaultValue = rawDef;
    }
    return { name, type, defaultValue, enumValues: null, source: null, rawWaive: null, rawSensitivity: null };
  }
  return {
    name: entry.name,
    type: entry.type,
    defaultValue: entry.default ?? entry.defaultValue,
    enumValues: Array.isArray(entry.enum) ? entry.enum.map(String) : null,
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

function validateReadModelLineage(readModels, aggByName, diagnostics) {
  for (const rm of readModels) {
    const file = rm.sourceFile ?? null;
    let sourceAgg = null;
    if (rm.sourceAggregate) {
      sourceAgg = aggByName.get(rm.sourceAggregate) ?? null;
      if (!sourceAgg) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_READMODEL_UNKNOWN_SOURCE_AGGREGATE',
          ...(file ? { file } : {}),
          message: `read model "${rm.name}" references undeclared sourceAggregate "${rm.sourceAggregate}"`,
        });
      }
    }

    const findEvent = (eventRef) => {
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
    };

    for (const evRef of rm.sourceEvents ?? []) {
      if (!findEvent(evRef)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_READMODEL_UNKNOWN_SOURCE_EVENT',
          ...(file ? { file } : {}),
          message: `read model "${rm.name}" references undeclared sourceEvent "${evRef}"`,
        });
      }
    }

    for (const field of rm.fields ?? []) {
      if (!field.source) continue;
      const src = field.source.trim();
      if (src === 'aggregateIdentity') continue;
      if (src === 'derived' || src.startsWith('derived:')) {
        if (Array.isArray(field.examples) && field.examples.length > 0) {
          const rmFieldNames = new Set((rm.fields ?? []).map(rf => rf.name));
          for (let exIdx = 0; exIdx < field.examples.length; exIdx += 1) {
            const ex = field.examples[exIdx];
            const found = ex.event ? findEvent(ex.event) : null;
            if (!found) {
              diagnostics.push({
                severity: 'error',
                code: 'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT',
                ...(file ? { file } : {}),
                message: `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} references undeclared event "${ex.event}"`,
              });
            } else if (ex.eventFields) {
              const evFieldNames = new Set(resolveCanonicalEventFields(found.agg, found.ev).map(ef => ef.name));
              for (const k of Object.keys(ex.eventFields)) {
                if (!evFieldNames.has(k)) {
                  diagnostics.push({
                    severity: 'error',
                    code: 'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT_FIELD',
                    ...(file ? { file } : {}),
                    message: `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} sets undeclared eventField "${k}" on "${ex.event}"`,
                  });
                }
              }
            }
            if (ex.given) {
              for (const k of Object.keys(ex.given)) {
                if (!rmFieldNames.has(k)) {
                  diagnostics.push({
                    severity: 'error',
                    code: 'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_GIVEN_FIELD',
                    ...(file ? { file } : {}),
                    message: `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} sets undeclared given field "${k}"`,
                  });
                }
              }
            }
            if (ex.expect === undefined) {
              diagnostics.push({
                severity: 'error',
                code: 'V2_READMODEL_DERIVED_EXAMPLE_MISSING_EXPECT',
                ...(file ? { file } : {}),
                message: `read model "${rm.name}" derived field "${field.name}" example #${exIdx + 1} is missing required "expect" value`,
              });
            }
          }
        }
        continue;
      }

      if (src.startsWith('eventField:')) {
        const ref = src.slice('eventField:'.length).trim();
        const parts = ref.split('.');
        if (parts.length < 2 || parts.length > 3) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_INVALID_SOURCE',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" has invalid eventField source "${src}" (expected eventField:<Event>.<field> or eventField:<Agg>.<Event>.<field>)`,
          });
          continue;
        }
        const evRef = parts.length === 3 ? `${parts[0]}.${parts[1]}` : parts[0];
        const fieldName = parts[parts.length - 1];
        const found = findEvent(evRef);
        if (!found) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_UNKNOWN_SOURCE_EVENT',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" derives from undeclared event "${evRef}"`,
          });
          continue;
        }
        const evFields = resolveCanonicalEventFields(found.agg, found.ev);
        const evField = evFields.find(f => f.name === fieldName);
        if (!evField) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_UNKNOWN_SOURCE_FIELD',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" derives from missing field "${fieldName}" on event "${found.agg.name}.${found.ev.name}"`,
          });
          continue;
        }
        if (!isTypeCompatible(evField.resolvedType, field.resolvedType, { allowOptionalWrap: true, allowNumericPromotion: false })) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_FIELD_TYPE_MISMATCH',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" (${formatType(field.resolvedType)}) is incompatible with source "${found.agg.name}.${found.ev.name}.${fieldName}" (${formatType(evField.resolvedType)})`,
          });
        }
        continue;
      }

      if (src.startsWith('stateField:')) {
        const ref = src.slice('stateField:'.length).trim();
        const parts = ref.split('.');
        let agg = sourceAgg;
        let fieldName = ref;
        if (parts.length === 2) {
          agg = aggByName.get(parts[0]) ?? null;
          fieldName = parts[1];
        } else if (parts.length !== 1) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_INVALID_SOURCE',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" has invalid stateField source "${src}"`,
          });
          continue;
        }
        if (!agg) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_UNKNOWN_SOURCE_AGGREGATE',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" references stateField "${src}" without a resolved aggregate`,
          });
          continue;
        }
        const sf = agg.stateFields.find(f => f.name === fieldName);
        if (!sf) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_UNKNOWN_SOURCE_FIELD',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" derives from missing stateField "${fieldName}" on aggregate "${agg.name}"`,
          });
          continue;
        }
        if (!isTypeCompatible(sf.resolvedType, field.resolvedType, { allowOptionalWrap: true, allowNumericPromotion: false })) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_FIELD_TYPE_MISMATCH',
            ...(file ? { file } : {}),
            message: `read model "${rm.name}" field "${field.name}" (${formatType(field.resolvedType)}) is incompatible with source "${agg.name}.${fieldName}" (${formatType(sf.resolvedType)})`,
          });
        }
        continue;
      }

      diagnostics.push({
        severity: 'error',
        code: 'V2_READMODEL_INVALID_SOURCE',
        ...(file ? { file } : {}),
        message: `read model "${rm.name}" field "${field.name}" has unrecognized source "${src}" (use eventField:<Ev>.<f>, stateField:<Agg>.<f>, aggregateIdentity, or derived)`,
      });
    }
  }
}

function validateSagas(sagas, aggByName, exactMap, voMap, nominalTypes, diagnostics) {
  const normalized = [];
  for (const saga of sagas) {
    const file = saga.sourceFile ?? null;
    const stateFields = (saga.stateFields ?? []).map(raw => {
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
        diagnostics.push({
          severity: 'error',
          code: 'V2_INVALID_DEFAULT_VALUE',
          ...(file ? { file } : {}),
          message: `saga "${saga.name}" state field "${parsed.name}": ${defErr}`,
        });
      }
      const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
      return { ...cleanParsed, resolvedType: rt };
    });

    const resolveEvent = (ref) => {
      let aggName = ref?.aggregate ?? null;
      let evName = typeof ref === 'string' ? ref : ref?.event ?? null;
      if (typeof evName === 'string' && evName.includes('.')) {
        [aggName, evName] = evName.split('.');
      }
      if (!evName) return false;
      if (aggName) {
        const agg = aggByName.get(aggName);
        return Boolean(agg?.events.some(e => e.name === evName));
      }
      for (const agg of aggByName.values()) {
        if (agg.events.some(e => e.name === evName)) return true;
      }
      return false;
    };

    const resolveCommand = (ref) => {
      let aggName = ref?.aggregate ?? null;
      let cmdName = typeof ref === 'string' ? ref : ref?.command ?? null;
      if (typeof cmdName === 'string' && cmdName.includes('.')) {
        [aggName, cmdName] = cmdName.split('.');
      }
      if (!cmdName) return false;
      if (aggName) {
        const agg = aggByName.get(aggName);
        return Boolean(agg?.commands.some(c => c.name === cmdName));
      }
      for (const agg of aggByName.values()) {
        if (agg.commands.some(c => c.name === cmdName)) return true;
      }
      return false;
    };

    for (const trig of saga.triggers ?? []) {
      if (!resolveEvent(trig)) {
        const label = typeof trig === 'string' ? trig : `${trig?.aggregate ? `${trig.aggregate}.` : ''}${trig?.event ?? ''}`;
        diagnostics.push({
          severity: 'error',
          code: 'V2_SAGA_UNKNOWN_EVENT',
          ...(file ? { file } : {}),
          message: `saga "${saga.name}" triggers on undeclared event "${label}"`,
        });
      }
    }

    for (const inv of [...(saga.invokes ?? []), ...(saga.dispatches ?? [])]) {
      if (!resolveCommand(inv)) {
        const label = typeof inv === 'string' ? inv : `${inv?.aggregate ? `${inv.aggregate}.` : ''}${inv?.command ?? ''}`;
        diagnostics.push({
          severity: 'error',
          code: 'V2_SAGA_UNKNOWN_COMMAND',
          ...(file ? { file } : {}),
          message: `saga "${saga.name}" invokes undeclared command "${label}"`,
        });
      }
    }

    const { sourceFile: _sf, ...rest } = saga;
    normalized.push({
      ...rest,
      stateFields,
    });
  }
  return normalized;
}

export function loadV2Structures(structuresDir, { strictExternProtocol = false, excludeBindings = false } = {}) {
  const files = collectStructureFiles(structuresDir, { excludeBindings });
  const diagnostics = [];
  const rawDocs = [];

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const doc = parseStructuredDoc(text, file);
    if (excludeBindings && typeof doc?.schemaVersion === 'string' && /^co-arising\.(?:readside-binding|effect-binding|testing-binding|domain-map)\//u.test(doc.schemaVersion)) {
      continue;
    }
    scanForbiddenLegacyKeys(doc, file, [], diagnostics);
    rawDocs.push({ file, doc });
  }

  let system = 'default-system';
  let subdomain = null;
  let subdomainType = null;
  let writeAuthority = null;
  let rawStateApi = null;
  let rawStateApiFile = null;
  let outboxTopic = null;
  let context = null;
  const nominalTypesList = [];
  const exactTypes = [];
  const valueObjects = [];
  const aggregates = [];
  const sagas = [];
  const readModels = [];
  const ports = [];
  const stories = [];
  const externContracts = [];
  const roles = [];
  const useCases = [];
  const pipelines = [];
  const journeys = [];
  const rawEventFlowTimelines = [];
  const rawEventFlowHotspots = [];
  let hasEventFlow = false;
  let rawCompliance = null;
  let complianceFile = null;
  let rawPrdRequirements = null;
  let prdRequirementsFile = null;

  for (const { file, doc } of rawDocs) {
    if (doc.system) system = String(doc.system);
    if (doc.subdomain) subdomain = String(doc.subdomain);
    if (doc.subdomainType) subdomainType = String(doc.subdomainType);
    if (doc.writeAuthority !== undefined) {
      const validAuthorities = new Set(['akka-cluster-sharding', 'postgres-outbox']);
      const rawAuth = typeof doc.writeAuthority === 'string' ? doc.writeAuthority.trim() : '';
      if (!validAuthorities.has(rawAuth) || writeAuthority !== null) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_WRITE_AUTHORITY',
          file,
          message: 'writeAuthority must be declared at most once and be either "akka-cluster-sharding" or "postgres-outbox"',
        });
      } else {
        writeAuthority = rawAuth;
      }
    }
    if (doc.stateApi !== undefined) {
      if (rawStateApi !== null) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_STATE_API',
          file,
          message: 'stateApi must be declared at most once at the top level of the structure files (per-aggregate overrides go to aggregates[].stateApi)',
        });
      } else {
        rawStateApi = doc.stateApi;
        rawStateApiFile = file;
      }
    }
    if (doc.outboxTopic !== undefined) {
      const rawTopic = typeof doc.outboxTopic === 'string' ? doc.outboxTopic.trim() : '';
      if (
        outboxTopic !== null
        || !rawTopic
        || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(rawTopic)
        || /:\/\//u.test(rawTopic)
        || rawTopic.includes('@')
      ) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_OUTBOX_TOPIC',
          file,
          message: 'outboxTopic must be declared at most once as a valid logical MQ topic name (1-128 chars of [A-Za-z0-9_.-], never a broker URL or credential)',
        });
      } else {
        outboxTopic = rawTopic;
      }
    }
    if (doc.context) context = String(doc.context);
    if (Array.isArray(doc.nominalTypes)) {
      for (const nt of doc.nominalTypes) nominalTypesList.push(typeof nt === 'string' ? nt : String(nt?.name ?? ''));
    }
    if (Array.isArray(doc.exactTypes)) exactTypes.push(...doc.exactTypes.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.valueObjects)) valueObjects.push(...doc.valueObjects.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.aggregates)) aggregates.push(...doc.aggregates.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.sagas)) sagas.push(...doc.sagas.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.readModels)) readModels.push(...doc.readModels.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.ports)) ports.push(...doc.ports.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.stories)) stories.push(...doc.stories.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.externContracts)) externContracts.push(...doc.externContracts.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.roles)) {
      for (const r of doc.roles) {
        roles.push(typeof r === 'string' ? { name: r, sourceFile: file } : { ...r, sourceFile: file });
      }
    }
    if (Array.isArray(doc.useCases)) useCases.push(...doc.useCases.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.pipelines)) pipelines.push(...doc.pipelines.map(x => ({ ...x, sourceFile: file })));
    if (Array.isArray(doc.journeys)) journeys.push(...doc.journeys.map(x => ({ ...x, sourceFile: file })));
    if (doc.eventFlow && typeof doc.eventFlow === 'object' && !Array.isArray(doc.eventFlow)) {
      hasEventFlow = true;
      for (const tl of doc.eventFlow.timelines ?? []) rawEventFlowTimelines.push({ ...tl, sourceFile: file });
      for (const hs of doc.eventFlow.hotspots ?? []) rawEventFlowHotspots.push({ ...hs, sourceFile: file });
    }
    if (doc.compliance && typeof doc.compliance === 'object' && !Array.isArray(doc.compliance)) {
      rawCompliance = doc.compliance;
      complianceFile = file;
    }
    if (doc.prdRequirements && typeof doc.prdRequirements === 'object' && !Array.isArray(doc.prdRequirements)) {
      rawPrdRequirements = doc.prdRequirements;
      prdRequirementsFile = file;
    }

    if (doc.kind === 'context' || doc.kind === 'subdomain' || doc.kind === 'system') {
      if (doc.name && doc.kind === 'subdomain') subdomain = String(doc.name);
      if (doc.name && doc.kind === 'context') context = String(doc.name);
      if (doc.name && doc.kind === 'system') system = String(doc.name);
    } else if (doc.kind === 'exact-type') {
      exactTypes.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'value-object') {
      valueObjects.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'aggregate') {
      aggregates.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'saga') {
      sagas.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'read-model') {
      readModels.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'port') {
      ports.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'story') {
      stories.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'extern-contract') {
      externContracts.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'role') {
      roles.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'use-cases') {
      let list = [];
      if (Array.isArray(doc.payload?.useCases)) list = doc.payload.useCases;
      else if (Array.isArray(doc.useCases)) list = doc.useCases;
      for (const uc of list) useCases.push({ ...uc, sourceFile: file });
    } else if (doc.kind === 'pipeline') {
      pipelines.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'journey') {
      journeys.push({ ...doc, sourceFile: file });
    } else if (doc.kind === 'event-flow') {
      hasEventFlow = true;
      for (const tl of doc.timelines ?? []) rawEventFlowTimelines.push({ ...tl, sourceFile: file });
      for (const hs of doc.hotspots ?? []) rawEventFlowHotspots.push({ ...hs, sourceFile: file });
    }
  }

  // Check top-level duplicates
  checkDuplicates(exactTypes, x => x.name, 'exactType', null, diagnostics);
  checkDuplicates(valueObjects, x => x.name, 'valueObject', null, diagnostics);
  checkDuplicates(aggregates, x => x.name, 'aggregate', null, diagnostics);
  checkDuplicates(readModels, x => x.name, 'readModel', null, diagnostics);
  checkDuplicates(ports, x => x.name, 'port', null, diagnostics);
  checkDuplicates(stories, x => x.name, 'story', null, diagnostics);
  checkDuplicates(externContracts, x => x.name, 'externContract', null, diagnostics);
  checkDuplicates(sagas, x => x.name, 'saga', null, diagnostics);
  checkDuplicates(roles, x => x.name, 'role', null, diagnostics);
  checkDuplicates(useCases, x => x.id || x.name || x.useCase, 'useCase', null, diagnostics);
  checkDuplicates(pipelines, x => x.id || x.name, 'pipeline', null, diagnostics);
  checkDuplicates(journeys, x => x.id || x.name, 'journey', null, diagnostics);

  const normalizedRoles = roles.map(r => {
    const kind = r.kind ? String(r.kind).trim() : 'human';
    if (!VALID_ROLE_KINDS.has(kind)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_INVALID_ROLE_KIND',
        ...(r.sourceFile ? { file: r.sourceFile } : {}),
        message: `role "${r.name}" has invalid kind "${kind}" (allowed: ${[...VALID_ROLE_KINDS].join(', ')})`,
      });
    }
    return {
      name: String(r.name),
      kind,
      ...(r.scope ? { scope: String(r.scope) } : {}),
      ...(r.description ? { description: String(r.description) } : {}),
    };
  });
  const roleNameSet = new Set(normalizedRoles.map(r => r.name));

  const nominalTypes = new Set(nominalTypesList.filter(Boolean));
  const exactMap = new Map(exactTypes.map(e => [e.name, e]));
  const voMap = new Map();
  const normalizedVos = valueObjects.map(vo => {
    const fields = (vo.fields ?? []).map(raw => {
      const { rawWaive: _rw, rawSensitivity: _rs, ...clean } = parseFieldSpec(raw);
      return clean;
    });
    checkDuplicates(fields, f => f.name, `valueObject "${vo.name}" field`, vo.sourceFile, diagnostics);
    const entry = { name: vo.name, fields, sourceFile: vo.sourceFile };
    voMap.set(vo.name, entry);
    return entry;
  });

  // Resolve value object field types & validate defaults
  for (const vo of normalizedVos) {
    for (const f of vo.fields) {
      f.resolvedType = attachEnumValues(
        parseTypeExpr(f.type, exactMap, voMap, {
          diagnostics,
          file: vo.sourceFile,
          contextLabel: `valueObject ${vo.name}.${f.name}`,
          nominalTypes,
        }),
        f.enumValues,
      );
      const defErr = validateDefaultValue(f.defaultValue, f.resolvedType);
      if (defErr) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_INVALID_DEFAULT_VALUE',
          ...(vo.sourceFile ? { file: vo.sourceFile } : {}),
          message: `valueObject "${vo.name}" field "${f.name}": ${defErr}`,
        });
      }
    }
  }

  const normalizedAggregates = aggregates.map(agg => {
    const file = agg.sourceFile;
    const stateFields = (agg.stateFields ?? []).map(raw => {
      const parsed = parseFieldSpec(raw);
      const rt = attachEnumValues(
        parseTypeExpr(parsed.type, exactMap, voMap, {
          diagnostics,
          file,
          contextLabel: `aggregate ${agg.name}.stateFields.${parsed.name}`,
          nominalTypes,
        }),
        parsed.enumValues,
      );
      const defErr = validateDefaultValue(parsed.defaultValue, rt);
      if (defErr) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_INVALID_DEFAULT_VALUE',
          ...(file ? { file } : {}),
          message: `aggregate "${agg.name}" stateField "${parsed.name}": ${defErr}`,
        });
      }
      const waiveLineage = parseWaiveLineage(
        parsed.rawWaive,
        VALID_STATE_WAIVERS,
        `aggregate "${agg.name}" stateField "${parsed.name}"`,
        file,
        diagnostics,
      );
      let sensitivity = null;
      if (parsed.rawSensitivity) {
        if (!VALID_FIELD_SENSITIVITIES.has(parsed.rawSensitivity)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_COMPLIANCE_INVALID_CONTRACT',
            ...(file ? { file } : {}),
            message: `aggregate "${agg.name}" stateField "${parsed.name}" has invalid sensitivity "${parsed.rawSensitivity}" (allowed: ${[...VALID_FIELD_SENSITIVITIES].join(', ')})`,
          });
        } else {
          sensitivity = parsed.rawSensitivity;
        }
      }
      const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
      return {
        ...cleanParsed,
        ...(waiveLineage ? { waiveLineage } : {}),
        ...(sensitivity ? { sensitivity } : {}),
        resolvedType: rt,
      };
    });
    checkDuplicates(stateFields, f => f.name, `aggregate "${agg.name}" stateField`, file, diagnostics);

    const commands = (agg.commands ?? []).map(cmd => {
      const parameters = (cmd.parameters ?? []).map(raw => {
        const parsed = parseFieldSpec(raw);
        const rt = attachEnumValues(
          parseTypeExpr(parsed.type, exactMap, voMap, {
            diagnostics,
            file,
            contextLabel: `command ${agg.name}.${cmd.name}.${parsed.name}`,
            nominalTypes,
          }),
          parsed.enumValues,
        );
        const defErr = validateDefaultValue(parsed.defaultValue, rt);
        if (defErr) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_INVALID_DEFAULT_VALUE',
            ...(file ? { file } : {}),
            message: `command "${agg.name}.${cmd.name}" parameter "${parsed.name}": ${defErr}`,
          });
        }
        const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
        return { ...cleanParsed, resolvedType: rt };
      });
      checkDuplicates(parameters, p => p.name, `command "${agg.name}.${cmd.name}" parameter`, file, diagnostics);
      return {
        name: cmd.name,
        parameters,
        produces: cmd.produces ?? [],
      };
    });
    checkDuplicates(commands, c => c.name, `aggregate "${agg.name}" command`, file, diagnostics);

    const events = (agg.events ?? []).map(ev => {
      if (typeof ev === 'string') return { name: ev, fields: [] };
      const eventWaive = parseWaiveLineage(
        ev.waiveLineage ?? ev.waive ?? null,
        VALID_EVENT_WAIVERS,
        `event "${agg.name}.${ev.name}"`,
        file,
        diagnostics,
      );
      const fields = (ev.fields ?? []).map(raw => {
        const parsed = parseFieldSpec(raw);
        const rt = attachEnumValues(
          parseTypeExpr(parsed.type, exactMap, voMap, {
            diagnostics,
            file,
            contextLabel: `event ${agg.name}.${ev.name}.${parsed.name}`,
            nominalTypes,
          }),
          parsed.enumValues,
        );
        const defErr = validateDefaultValue(parsed.defaultValue, rt);
        if (defErr) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_INVALID_DEFAULT_VALUE',
            ...(file ? { file } : {}),
            message: `event "${agg.name}.${ev.name}" field "${parsed.name}": ${defErr}`,
          });
        }
        const waiveLineage = parseWaiveLineage(
          parsed.rawWaive,
          VALID_EVENT_WAIVERS,
          `event "${agg.name}.${ev.name}" field "${parsed.name}"`,
          file,
          diagnostics,
        );
        let sensitivity = null;
        if (parsed.rawSensitivity) {
          if (!VALID_FIELD_SENSITIVITIES.has(parsed.rawSensitivity)) {
            diagnostics.push({
              severity: 'error',
              code: 'V2_COMPLIANCE_INVALID_CONTRACT',
              ...(file ? { file } : {}),
              message: `event "${agg.name}.${ev.name}" field "${parsed.name}" has invalid sensitivity "${parsed.rawSensitivity}" (allowed: ${[...VALID_FIELD_SENSITIVITIES].join(', ')})`,
            });
          } else {
            sensitivity = parsed.rawSensitivity;
          }
        }
        const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
        return {
          ...cleanParsed,
          ...(waiveLineage ? { waiveLineage } : {}),
          ...(sensitivity ? { sensitivity } : {}),
          resolvedType: rt,
        };
      });
      checkDuplicates(fields, f => f.name, `event "${agg.name}.${ev.name}" field`, file, diagnostics);
      return {
        name: ev.name,
        ...(eventWaive ? { waiveLineage: eventWaive } : {}),
        fields,
      };
    });
    checkDuplicates(events, e => e.name, `aggregate "${agg.name}" event`, file, diagnostics);

    // F2 fix: reject ambiguous implicit event fields when multiple commands produce the same event with different parameter sets
    for (const ev of events) {
      if (Array.isArray(ev.fields) && ev.fields.length > 0) continue;
      const producers = commands.filter(c => Array.isArray(c.produces) && c.produces.includes(ev.name));
      if (producers.length > 1) {
        const sigOf = cmd => (cmd.parameters ?? []).map(p => `${p.name}:${p.type}`).join(',');
        const firstSig = sigOf(producers[0]);
        const mismatched = producers.slice(1).find(p => sigOf(p) !== firstSig);
        if (mismatched) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_AMBIGUOUS_EVENT_FIELDS',
            ...(file ? { file } : {}),
            message: `event "${agg.name}.${ev.name}" omits explicit fields: but is produced by commands with differing parameters ("${producers[0].name}" vs "${mismatched.name}"); declare explicit fields: on "${ev.name}"`,
          });
        }
      }
    }

    // Validate command.produces references exist in aggregate.events
    const eventNameSet = new Set(events.map(e => e.name));
    for (const cmd of commands) {
      for (const prodEv of cmd.produces ?? []) {
        if (!eventNameSet.has(prodEv)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_UNKNOWN_PRODUCED_EVENT',
            ...(file ? { file } : {}),
            message: `command "${agg.name}.${cmd.name}" lists undeclared event "${prodEv}" in produces`,
          });
        }
      }
    }

    // Warn/error if an event omits explicit `fields:` and multiple producer commands disagree on parameters
    for (const ev of events) {
      if (ev.fields.length === 0) {
        const producers = commands.filter(c => c.produces.includes(ev.name));
        if (producers.length > 1) {
          const sigs = new Set(producers.map(c => JSON.stringify(c.parameters.map(p => [p.name, formatType(p.resolvedType)]))));
          if (sigs.size > 1) {
            diagnostics.push({
              severity: 'error',
              code: 'V2_AMBIGUOUS_IMPLICIT_EVENT_FIELDS',
              ...(file ? { file } : {}),
              message: `event "${agg.name}.${ev.name}" omits explicit fields: but is produced by multiple commands with different parameter schemas (${producers.map(c => c.name).join(', ')}); declare explicit fields: on "${ev.name}"`,
            });
          }
        }
      }
    }

    const aliases = Array.isArray(agg.aliases) && agg.aliases.length > 0
      ? [...new Set([...agg.aliases.filter(Boolean), 'state'])]
      : normalizeAliases(agg.name);

    const stateFieldNames = new Set(stateFields.map(sf => sf.name));
    const commandNames = new Set(commands.map(c => c.name));
    const commandByName = new Map(commands.map(c => [c.name, c]));
    const deadlines = (agg.deadlines ?? []).map(dl => {
      const dlName = String(dl.name ?? '').trim();
      const sfRef = dl.stateField ? String(dl.stateField).trim() : null;
      const cmdRef = dl.triggerCommand ? String(dl.triggerCommand).trim() : null;
      if (sfRef && !stateFieldNames.has(sfRef)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_DEADLINE_UNKNOWN_FIELD',
          ...(file ? { file } : {}),
          message: `aggregate "${agg.name}" deadline "${dlName}" references undeclared stateField "${sfRef}"`,
        });
      }
      if (cmdRef && !commandNames.has(cmdRef)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_DEADLINE_UNKNOWN_COMMAND',
          ...(file ? { file } : {}),
          message: `aggregate "${agg.name}" deadline "${dlName}" references undeclared triggerCommand "${cmdRef}"`,
        });
      }
      let commandArgs = null;
      if (dl.commandArgs && typeof dl.commandArgs === 'object' && !Array.isArray(dl.commandArgs)) {
        const targetCmd = cmdRef ? commandByName.get(cmdRef) : null;
        const targetParams = new Map((targetCmd?.parameters ?? []).map(p => [p.name, p]));
        const cleaned = {};
        for (const [argName, argVal] of Object.entries(dl.commandArgs)) {
          if (targetCmd && !targetParams.has(argName)) {
            diagnostics.push({
              severity: 'error',
              code: 'V2_DEADLINE_UNKNOWN_ARG',
              ...(file ? { file } : {}),
              message: `aggregate "${agg.name}" deadline "${dlName}" commandArgs references undeclared parameter "${argName}" on "${cmdRef}"`,
            });
            continue;
          }
          const paramDef = targetParams.get(argName);
          if (paramDef?.resolvedType && argVal !== null && argVal !== undefined) {
            const err = validateDefaultValue(argVal, paramDef.resolvedType);
            if (err) {
              diagnostics.push({
                severity: 'error',
                code: 'V2_INVALID_DEFAULT_VALUE',
                ...(file ? { file } : {}),
                message: `aggregate "${agg.name}" deadline "${dlName}" commandArgs.${argName}: ${err}`,
              });
              continue;
            }
          }
          cleaned[argName] = argVal;
        }
        if (Object.keys(cleaned).length > 0) commandArgs = cleaned;
      }
      return {
        name: dlName,
        ...(sfRef ? { stateField: sfRef } : {}),
        ...(cmdRef ? { triggerCommand: cmdRef } : {}),
        ...(dl.graceWindow ? { graceWindow: String(dl.graceWindow) } : {}),
        ...(commandArgs ? { commandArgs } : {}),
      };
    });

    const rawRelations = Array.isArray(agg.relations) ? agg.relations : [];

    return {
      name: agg.name,
      aliases,
      idField: agg.idField ?? 'id',
      stateFields,
      commands,
      events,
      ...(deadlines.length > 0 ? { deadlines } : {}),
      ...(rawRelations.length > 0 ? { _rawRelations: rawRelations, _sourceFile: file } : {}),
      ...(agg.stateApi !== undefined ? { _rawStateApi: agg.stateApi, _stateApiFile: file } : {}),
      ruleRefs: agg.ruleRefs ?? {},
    };
  });

  // Validate & normalize explicit aggregate-to-aggregate relations (#07 聚合间关系)
  const aggNameSetEarly = new Set(normalizedAggregates.map(a => a.name));
  for (const agg of normalizedAggregates) {
    if (!agg._rawRelations) continue;
    const file = agg._sourceFile;
    const sfNames = new Set(agg.stateFields.map(f => f.name));
    const relations = [];
    for (const rel of agg._rawRelations) {
      const target = String(rel?.target ?? '').trim();
      const cardinality = String(rel?.cardinality ?? '1:N').trim();
      const meaning = String(rel?.meaning ?? rel?.description ?? '').trim();
      const viaField = rel?.viaField ? String(rel.viaField).trim() : null;
      const isCrossSubdomain = target.includes('.');
      if (!target || (!isCrossSubdomain && !aggNameSetEarly.has(target))) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AGGREGATE_RELATION_UNKNOWN_TARGET',
          ...(file ? { file } : {}),
          message: `aggregate "${agg.name}" relation references undeclared target aggregate "${target}" (declare it or use "<subdomain>.<Aggregate>" for cross-subdomain references)`,
        });
      }
      if (!VALID_RELATION_CARDINALITIES.has(cardinality)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AGGREGATE_RELATION_INVALID_CARDINALITY',
          ...(file ? { file } : {}),
          message: `aggregate "${agg.name}" relation to "${target}" has invalid cardinality "${cardinality}" (allowed: ${[...VALID_RELATION_CARDINALITIES].join(', ')})`,
        });
      }
      if (viaField && !sfNames.has(viaField)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_AGGREGATE_RELATION_UNKNOWN_FIELD',
          ...(file ? { file } : {}),
          message: `aggregate "${agg.name}" relation to "${target}" viaField references undeclared stateField "${viaField}"`,
        });
      }
      relations.push({
        target,
        cardinality,
        ...(meaning ? { meaning } : {}),
        ...(viaField ? { viaField } : {}),
      });
    }
    delete agg._rawRelations;
    delete agg._sourceFile;
    if (relations.length > 0) agg.relations = relations;
  }

  const normalizedReadModels = readModels.map(rm => {
    const file = rm.sourceFile;
    const fields = (rm.fields ?? []).map(raw => {
      const parsed = parseFieldSpec(raw);
      const rt = attachEnumValues(
        parseTypeExpr(parsed.type, exactMap, voMap, {
          diagnostics,
          file,
          contextLabel: `readModel ${rm.name}.${parsed.name}`,
          nominalTypes,
        }),
        parsed.enumValues,
      );
      const waiveLineage = parseWaiveLineage(
        parsed.rawWaive,
        VALID_READMODEL_WAIVERS,
        `readModel "${rm.name}" field "${parsed.name}"`,
        file,
        diagnostics,
      );
      let sensitivity = null;
      if (parsed.rawSensitivity) {
        if (!VALID_FIELD_SENSITIVITIES.has(parsed.rawSensitivity)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_INVALID_SENSITIVITY',
            ...(file ? { file } : {}),
            message: `readModel "${rm.name}" field "${parsed.name}" has invalid sensitivity "${parsed.rawSensitivity}" (allowed: ${[...VALID_FIELD_SENSITIVITIES].join(', ')})`,
          });
        } else {
          sensitivity = parsed.rawSensitivity;
        }
      }
      const examples = [];
      if (Array.isArray(raw?.examples)) {
        for (const rawEx of raw.examples) {
          if (!rawEx || typeof rawEx !== 'object' || Array.isArray(rawEx)) continue;
          examples.push({
            ...(rawEx.name ? { name: String(rawEx.name).trim() } : {}),
            event: typeof rawEx.event === 'string' ? rawEx.event.trim() : '',
            ...(rawEx.given && typeof rawEx.given === 'object' && !Array.isArray(rawEx.given) ? { given: rawEx.given } : {}),
            ...(rawEx.eventFields && typeof rawEx.eventFields === 'object' && !Array.isArray(rawEx.eventFields) ? { eventFields: rawEx.eventFields } : {}),
            expect: rawEx.expect,
          });
        }
      }
      const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
      return {
        ...cleanParsed,
        ...(waiveLineage ? { waiveLineage } : {}),
        ...(sensitivity ? { sensitivity } : {}),
        ...(examples.length > 0 ? { examples } : {}),
        resolvedType: rt,
      };
    });
    checkDuplicates(fields, f => f.name, `readModel "${rm.name}" field`, file, diagnostics);
    const visibleTo = Array.isArray(rm.visibleTo) ? rm.visibleTo.map(String) : [];
    if (roleNameSet.size > 0) {
      for (const r of visibleTo) {
        if (!roleNameSet.has(r)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_UNKNOWN_VISIBLE_ROLE',
            ...(file ? { file } : {}),
            message: `readModel "${rm.name}" visibleTo references undeclared role "${r}"`,
          });
        }
      }
    }
    let rowScope = null;
    let rowScopeSpec = null;
    if (typeof rm.rowScope === 'string' && rm.rowScope.trim()) {
      const kind = rm.rowScope.trim();
      if (!VALID_ROWSCOPE_KINDS.has(kind)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_READMODEL_INVALID_ROWSCOPE',
          ...(file ? { file } : {}),
          message: `readModel "${rm.name}" has invalid rowScope "${kind}" (allowed: ${[...VALID_ROWSCOPE_KINDS].join(', ')})`,
        });
      } else {
        rowScope = kind;
        rowScopeSpec = { kind };
      }
    } else if (rm.rowScope && typeof rm.rowScope === 'object' && !Array.isArray(rm.rowScope)) {
      const kind = String(rm.rowScope.kind ?? '').trim();
      const matchField = rm.rowScope.matchField ? String(rm.rowScope.matchField).trim() : null;
      let defaultPrincipalKey = 'id';
      if (kind === 'org') defaultPrincipalKey = 'orgId';
      else if (kind === 'tenant') defaultPrincipalKey = 'tenantId';
      const principalKey = rm.rowScope.principalKey ? String(rm.rowScope.principalKey).trim() : defaultPrincipalKey;
      if (!VALID_ROWSCOPE_KINDS.has(kind)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_READMODEL_INVALID_ROWSCOPE',
          ...(file ? { file } : {}),
          message: `readModel "${rm.name}" has invalid rowScope.kind "${kind}" (allowed: ${[...VALID_ROWSCOPE_KINDS].join(', ')})`,
        });
      } else {
        rowScope = kind;
        if (matchField && !fields.some(f => f.name === matchField)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_UNKNOWN_ROWSCOPE_FIELD',
            ...(file ? { file } : {}),
            message: `readModel "${rm.name}" rowScope.matchField "${matchField}" does not exist in readModel fields`,
          });
        }
        rowScopeSpec = {
          kind,
          ...(matchField ? { matchField } : {}),
          principalKey,
        };
      }
    }
    const RESERVED_QUERY_NAMES = new Set(['findById', 'list', 'upsert', 'deleteById', 'getById']);
    const queries = [];
    if (Array.isArray(rm.queries)) {
      for (const rawQ of rm.queries) {
        const qName = typeof rawQ?.name === 'string' ? rawQ.name.trim() : '';
        const qBy = typeof rawQ?.by === 'string' ? rawQ.by.trim() : '';
        if (!qName || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(qName) || RESERVED_QUERY_NAMES.has(qName)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_QUERY_INVALID_NAME',
            ...(file ? { file } : {}),
            message: `readModel "${rm.name}" query has invalid or reserved name "${qName}"`,
          });
          continue;
        }
        if (!qBy || !fields.some(f => f.name === qBy)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_READMODEL_QUERY_UNKNOWN_FIELD',
            ...(file ? { file } : {}),
            message: `readModel "${rm.name}" query "${qName}" references undeclared field "${qBy}"`,
          });
          continue;
        }
        queries.push({ name: qName, by: qBy });
      }
      checkDuplicates(queries, q => q.name, `readModel "${rm.name}" query`, file, diagnostics);
    }
    return {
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
  });

  const aggByName = new Map(normalizedAggregates.map(a => [a.name, a]));
  const readModelMap = new Map(normalizedReadModels.map(r => [r.name, r]));

  // stateApi declarations are validated once every aggregate is known (a rule's resource names one), then kept on
  // the aggregate they belong to; the raw keys never reach the canonical.
  const stateApiDeclarations = normalizeStateApi({
    rawContext: rawStateApi,
    rawContextFile: rawStateApiFile,
    aggregates: normalizedAggregates,
    context,
    roleNameSet,
    aggByName,
    readModelMap,
    writeAuthority,
    diagnostics,
  });
  for (const agg of normalizedAggregates) {
    delete agg._rawStateApi;
    delete agg._stateApiFile;
    const declared = stateApiDeclarations?.byAggregate.get(agg.name);
    if (declared) agg.stateApi = declared;
  }

  const normalizedPorts = ports.map(p => {
    const file = p.sourceFile;
    const operations = (p.operations ?? []).map(op => {
      const parameters = (op.parameters ?? []).map(raw => {
        const parsed = parseFieldSpec(raw);
        const rt = attachEnumValues(
          parseTypeExpr(parsed.type, exactMap, voMap, {
            diagnostics,
            file,
            contextLabel: `port ${p.name}.${op.name}.${parsed.name}`,
            nominalTypes,
          }),
          parsed.enumValues,
        );
        const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
        return { ...cleanParsed, resolvedType: rt };
      });
      checkDuplicates(parameters, param => param.name, `port "${p.name}.${op.name}" parameter`, file, diagnostics);
      const returns = op.returns ?? 'Unit';
      const returnsResolvedType = parseTypeExpr(returns, exactMap, voMap, {
        diagnostics,
        file,
        contextLabel: `port ${p.name}.${op.name}.returns`,
        allowUnit: true,
        readModelMap,
        nominalTypes,
      });
      const effectiveScope = subdomain ?? context ?? 'default';
      const authzInfo = normalizeOperationAuthz(
        op.authz ?? null,
        op.callerKind ?? p.callerKind ?? null,
        p.name,
        op.name,
        effectiveScope,
        parameters,
        roleNameSet,
        file,
        diagnostics,
        { aggByName, readModelMap },
      );
      // Enforce ReadModel sensitivity & visibility when a port operation returns a declared ReadModel
      const returnedRm = readModelMap.get(returns);
      if (returnedRm) {
        const isPublicOp = authzInfo.authz?.mode === 'public' || authzInfo.callerKind === 'anonymous';
        if (isPublicOp) {
          for (const rf of returnedRm.fields ?? []) {
            if (rf.sensitivity === 'pii' || rf.sensitivity === 'secret') {
              diagnostics.push({
                severity: 'error',
                code: 'V2_READMODEL_SENSITIVE_PUBLIC_EXPOSURE',
                ...(file ? { file } : {}),
                message: `public/anonymous operation "${p.name}.${op.name}" returns readModel "${returnedRm.name}" containing ${rf.sensitivity} field "${rf.name}" (mask or move sensitive fields out of public views)`,
              });
            }
          }
        }
        if ((returnedRm.visibleTo ?? []).length > 0 && (authzInfo.authz?.allowedRoles ?? []).length > 0) {
          const visSet = new Set(returnedRm.visibleTo);
          for (const allowedRole of authzInfo.authz.allowedRoles) {
            if (!visSet.has(allowedRole)) {
              diagnostics.push({
                severity: 'error',
                code: 'V2_READMODEL_VISIBILITY_MISMATCH',
                ...(file ? { file } : {}),
                message: `operation "${p.name}.${op.name}" grants role "${allowedRole}" access to readModel "${returnedRm.name}", which is restricted to visibleTo [${returnedRm.visibleTo.join(', ')}]`,
              });
            }
          }
        }
      }
      return {
        name: op.name,
        parameters,
        returns,
        returnsResolvedType,
        ...(authzInfo.callerKind ? { callerKind: authzInfo.callerKind } : {}),
        ...(authzInfo.authz ? { authz: authzInfo.authz } : {}),
      };
    });
    checkDuplicates(operations, op => op.name, `port "${p.name}" operation`, file, diagnostics);
    return {
      name: p.name,
      ...(p.callerKind ? { callerKind: String(p.callerKind) } : {}),
      operations,
      callerContract: p.callerContract ?? null,
    };
  });

  const portDefs = new Map(normalizedPorts.map(p => [p.name, p]));

  const normalizedStories = stories.map(st => {
    const file = st.sourceFile;
    const parameters = (st.parameters ?? []).map(raw => {
      const parsed = parseFieldSpec(raw);
      const rt = attachEnumValues(
        parseTypeExpr(parsed.type, exactMap, voMap, {
          diagnostics,
          file,
          contextLabel: `story ${st.name}.${parsed.name}`,
          nominalTypes,
        }),
        parsed.enumValues,
      );
      const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
      return { ...cleanParsed, resolvedType: rt };
    });
    checkDuplicates(parameters, param => param.name, `story "${st.name}" parameter`, file, diagnostics);
    const role = st.role ? String(st.role) : null;
    if (role && roleNameSet.size > 0 && !roleNameSet.has(role)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_AUTHZ_UNKNOWN_ROLE',
        ...(file ? { file } : {}),
        message: `story "${st.name}" references undeclared role "${role}"`,
      });
    }
    return {
      name: st.name,
      description: st.description ?? '',
      ...(role ? { role } : {}),
      ...(st.goal ? { goal: String(st.goal) } : {}),
      ...(st.soThat ? { soThat: String(st.soThat) } : {}),
      ...(st.release ? { release: String(st.release) } : {}),
      ...(st.status ? { status: String(st.status) } : {}),
      ...(st.waiveBehavior ? { waiveBehavior: String(st.waiveBehavior) } : {}),
      ...(Array.isArray(st.coversUseCases) && st.coversUseCases.length > 0 ? { coversUseCases: st.coversUseCases.map(String) } : {}),
      ...(Array.isArray(st.prdRefs) && st.prdRefs.length > 0 ? { prdRefs: st.prdRefs.map(String) } : {}),
      ...(st.waivePrdRef ? { waivePrdRef: String(st.waivePrdRef) } : {}),
      entryPort: st.entryPort ?? null,
      entryOperation: st.entryOperation ?? null,
      queryPort: st.queryPort ?? null,
      dispatches: st.dispatches ?? [],
      pins: st.pins ?? [],
      responses: st.responses ?? [],
      views: st.views ?? [],
      callerContract: st.callerContract ?? null,
      ...(st.dispose && typeof st.dispose === 'object'
        ? {
            dispose: {
              ...(Array.isArray(st.dispose.permanentOn)
                ? { permanentOn: st.dispose.permanentOn.map(String) }
                : {}),
              ...(st.dispose.message ? { message: String(st.dispose.message) } : {}),
            },
          }
        : {}),
      parameters,
    };
  });

  const normalizedExterns = externContracts.map(ext => {
    const file = ext.sourceFile;
    const params = (ext.params ?? []).map(raw => {
      const parsed = parseFieldSpec(raw);
      const rt = attachEnumValues(
        parseTypeExpr(parsed.type, exactMap, voMap, {
          diagnostics,
          file,
          contextLabel: `extern ${ext.name}.${parsed.name}`,
          nominalTypes,
        }),
        parsed.enumValues,
      );
      const { rawWaive: _rw, rawSensitivity: _rs, ...cleanParsed } = parsed;
      return { ...cleanParsed, resolvedType: rt };
    });
    const returns = ext.returns ?? 'Bool';
    const returnsResolvedType = parseTypeExpr(returns, exactMap, voMap, {
      diagnostics,
      file,
      contextLabel: `extern ${ext.name}.returns`,
      nominalTypes,
    });
    if (returnsResolvedType.kind === 'unknown' || returnsResolvedType.kind === 'unit' || returnsResolvedType.kind === 'none') {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_RETURN_TYPE_UNSUPPORTED',
        ...(file ? { file } : {}),
        message: `extern contract "${ext.name}" declares unsupported return type "${returns}" (use Bool, a declared ValueObject/ExactType, or a scalar type)`,
      });
    }
    const ownerPort = ext.ownerPort ?? null;
    if (ownerPort && !portDefs.has(ownerPort)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_UNKNOWN_OWNER_PORT',
        ...(file ? { file } : {}),
        message: `extern contract "${ext.name}" references undeclared ownerPort "${ownerPort}"`,
      });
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
    const examples = Array.isArray(ext.examples)
      ? ext.examples
          .filter(x => x && typeof x === 'object' && Array.isArray(x.args) && (typeof x.expected === 'boolean' || (returnsResolvedType.kind !== 'bool' && x.expected !== undefined)))
          .map(x => ({
            label: String(x.label ?? '').trim() || `example-${typeof x.expected === 'object' ? 'typed' : x.expected}`,
            args: x.args,
            expected: x.expected,
          }))
      : [];
    return {
      name: ext.name,
      params,
      returns,
      returnsResolvedType,
      ownerPort,
      ...(protocol ? { protocol } : {}),
      ...(examples.length > 0 ? { examples } : {}),
    };
  });

  validateReadModelLineage(normalizedReadModels, aggByName, diagnostics);
  const normalizedSagas = validateSagas(sagas, aggByName, exactMap, voMap, nominalTypes, diagnostics);
  const sagaNameSet = new Set(normalizedSagas.map(s => s.name));

  // Normalize & validate durable execution pipelines
  const normalizedPipelines = pipelines.map(pl => {
    const file = pl.sourceFile;
    const plId = String(pl.id ?? pl.name ?? '');
    const plName = String(pl.name ?? pl.id ?? '');
    const steps = (pl.steps ?? []).map(st => {
      const invokeSaga = typeof st.invokeSaga === 'string'
        ? st.invokeSaga
        : (st.execution?.invokeSaga?.ref?.sagaId ?? st.saga ?? null);
      if (invokeSaga && !sagaNameSet.has(invokeSaga)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_PIPELINE_UNKNOWN_REFERENCE',
          ...(file ? { file } : {}),
          message: `pipeline "${plId}" step "${st.id ?? st.name ?? ''}" references undeclared saga "${invokeSaga}"`,
        });
      }
      const cmdRef = st.command ? String(st.command) : null;
      if (cmdRef && cmdRef.includes('.')) {
        const [aName, cName] = cmdRef.split('.');
        const agg = aggByName.get(aName);
        if (!agg || !agg.commands.some(c => c.name === cName)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_PIPELINE_UNKNOWN_REFERENCE',
            ...(file ? { file } : {}),
            message: `pipeline "${plId}" step "${st.id ?? st.name ?? ''}" references undeclared command "${cmdRef}"`,
          });
        }
      }
      return {
        id: String(st.id ?? st.name ?? ''),
        ...(st.name ? { name: String(st.name) } : {}),
        ...(invokeSaga ? { invokeSaga } : {}),
        ...(cmdRef ? { command: cmdRef } : {}),
        ...(Array.isArray(st.outcomes) ? { outcomes: st.outcomes } : {}),
      };
    });
    return {
      id: plId,
      name: plName,
      ...(pl.description ? { description: String(pl.description) } : {}),
      ...(pl.admission && typeof pl.admission === 'object' ? { admission: pl.admission } : {}),
      steps,
    };
  });
  const pipelineNameSet = new Set(normalizedPipelines.flatMap(p => [p.id, p.name].filter(Boolean)));

  // Normalize & validate Use Cases (end-to-end causal flows)
  const normalizedUseCases = useCases.map(uc => {
    const file = uc.sourceFile;
    const ucName = String(uc.name ?? uc.useCase ?? uc.id ?? '');
    const ucId = String(uc.id ?? ucName);
    const actor = uc.actor ? String(uc.actor) : null;
    if (actor && roleNameSet.size > 0 && !roleNameSet.has(actor)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_USECASE_UNKNOWN_ACTOR',
        ...(file ? { file } : {}),
        message: `useCase "${ucName}" references undeclared actor "${actor}"`,
      });
    }
    const readEvidence = (uc.readEvidence ?? []).map(r => (typeof r === 'string' ? r : String(r?.id ?? '')));
    for (const rmName of readEvidence) {
      if (rmName && !readModelMap.has(rmName)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_USECASE_UNKNOWN_READMODEL',
          ...(file ? { file } : {}),
          message: `useCase "${ucName}" readEvidence references undeclared readModel "${rmName}"`,
        });
      }
    }
    const steps = (uc.steps ?? []).map((st, idx) => {
      const stepId = String(st.id ?? `step-${idx + 1}`);
      const stepActor = st.actor ? String(st.actor) : null;
      if (stepActor && roleNameSet.size > 0 && !roleNameSet.has(stepActor)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_USECASE_UNKNOWN_ACTOR',
          ...(file ? { file } : {}),
          message: `useCase "${ucName}" step "${stepId}" references undeclared actor "${stepActor}"`,
        });
      }
      let aggName = st.aggregate ? String(st.aggregate) : null;
      let cmdName = st.command ? String(st.command) : null;
      if (cmdName && cmdName.includes('.')) {
        [aggName, cmdName] = cmdName.split('.');
      }
      if (aggName && !aggByName.has(aggName)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_USECASE_UNKNOWN_REFERENCE',
          ...(file ? { file } : {}),
          message: `useCase "${ucName}" step "${stepId}" references undeclared aggregate "${aggName}"`,
        });
      } else if (aggName && cmdName) {
        const agg = aggByName.get(aggName);
        if (!agg.commands.some(c => c.name === cmdName)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_USECASE_UNKNOWN_REFERENCE',
            ...(file ? { file } : {}),
            message: `useCase "${ucName}" step "${stepId}" references undeclared command "${aggName}.${cmdName}"`,
          });
        }
      }
      const emissions = Array.isArray(st.emissions) ? st.emissions.map(String) : [];
      if (aggName && aggByName.has(aggName)) {
        const agg = aggByName.get(aggName);
        for (const evName of emissions) {
          if (!agg.events.some(e => e.name === evName)) {
            diagnostics.push({
              severity: 'error',
              code: 'V2_USECASE_UNKNOWN_REFERENCE',
              ...(file ? { file } : {}),
              message: `useCase "${ucName}" step "${stepId}" references undeclared event "${aggName}.${evName}"`,
            });
          }
        }
      }
      const portRef = st.port ? String(st.port) : null;
      if (portRef) {
        const [pName, opName] = portRef.includes('.') ? portRef.split('.') : [portRef, null];
        const portDef = portDefs.get(pName);
        if (!portDef || (opName && !portDef.operations.some(o => o.name === opName))) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_USECASE_UNKNOWN_REFERENCE',
            ...(file ? { file } : {}),
            message: `useCase "${ucName}" step "${stepId}" references undeclared port/operation "${portRef}"`,
          });
        }
      }
      const readsView = st.readsView ? String(st.readsView) : null;
      if (readsView && !readModelMap.has(readsView)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_USECASE_UNKNOWN_READMODEL',
          ...(file ? { file } : {}),
          message: `useCase "${ucName}" step "${stepId}" readsView references undeclared readModel "${readsView}"`,
        });
      }
      const updatesViews = Array.isArray(st.updatesViews) ? st.updatesViews.map(String) : [];
      for (const v of updatesViews) {
        if (!readModelMap.has(v)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_USECASE_UNKNOWN_READMODEL',
            ...(file ? { file } : {}),
            message: `useCase "${ucName}" step "${stepId}" updatesViews references undeclared readModel "${v}"`,
          });
        }
      }
      const pipelineRef = st.pipeline ? String(st.pipeline) : null;
      if (pipelineRef && !pipelineNameSet.has(pipelineRef)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_USECASE_UNKNOWN_REFERENCE',
          ...(file ? { file } : {}),
          message: `useCase "${ucName}" step "${stepId}" references undeclared pipeline "${pipelineRef}"`,
        });
      }
      const sagaRef = st.saga ? String(st.saga) : null;
      if (sagaRef && !sagaNameSet.has(sagaRef)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_USECASE_UNKNOWN_REFERENCE',
          ...(file ? { file } : {}),
          message: `useCase "${ucName}" step "${stepId}" references undeclared saga "${sagaRef}"`,
        });
      }
      return {
        id: stepId,
        ...(stepActor ? { actor: stepActor } : {}),
        ...(st.intent ? { intent: String(st.intent) } : {}),
        ...(portRef ? { port: portRef } : {}),
        ...(aggName ? { aggregate: aggName } : {}),
        ...(cmdName ? { command: cmdName } : {}),
        ...(emissions.length > 0 ? { emissions } : {}),
        ...(readsView ? { readsView } : {}),
        ...(updatesViews.length > 0 ? { updatesViews } : {}),
        ...(pipelineRef ? { pipeline: pipelineRef } : {}),
        ...(sagaRef ? { saga: sagaRef } : {}),
      };
    });
    return {
      id: ucId,
      name: ucName,
      ...(actor ? { actor } : {}),
      ...(uc.beneficiary ? { beneficiary: String(uc.beneficiary) } : {}),
      ...(uc.intent ? { intent: String(uc.intent) } : {}),
      ...(Array.isArray(uc.prdRefs) && uc.prdRefs.length > 0 ? { prdRefs: uc.prdRefs.map(String) } : {}),
      ...(uc.waivePrdRef ? { waivePrdRef: String(uc.waivePrdRef) } : {}),
      ...(readEvidence.length > 0 ? { readEvidence } : {}),
      ...(Array.isArray(uc.preconditions) && uc.preconditions.length > 0 ? { preconditions: uc.preconditions } : {}),
      steps,
      ...(Array.isArray(uc.extensions) && uc.extensions.length > 0 ? { extensions: uc.extensions } : {}),
    };
  });
  const useCaseNameSet = new Set(normalizedUseCases.flatMap(u => [u.id, u.name].filter(Boolean)));
  const storyNameSet = new Set(normalizedStories.map(s => s.name));

  // Cross-check story.coversUseCases against declared useCases
  for (const st of normalizedStories) {
    for (const ucRef of st.coversUseCases ?? []) {
      if (!useCaseNameSet.has(ucRef)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_STORY_UNKNOWN_USECASE',
          message: `story "${st.name}" coversUseCases references undeclared useCase "${ucRef}"`,
        });
      }
    }
  }

  // Normalize & validate Story-Mapping Journeys
  const normalizedJourneys = journeys.map(j => {
    const file = j.sourceFile;
    const jId = String(j.id ?? j.name ?? '');
    const jName = String(j.name ?? j.id ?? '');
    const stages = (j.stages ?? []).map(st => {
      const stStories = Array.isArray(st.stories) ? st.stories.map(String) : [];
      const stUseCases = Array.isArray(st.useCases) ? st.useCases.map(String) : [];
      const stScreens = Array.isArray(st.screens) ? st.screens.map(String) : [];
      for (const sRef of stStories) {
        if (!storyNameSet.has(sRef)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_JOURNEY_UNKNOWN_REFERENCE',
            ...(file ? { file } : {}),
            message: `journey "${jName}" stage "${st.name}" references undeclared story "${sRef}"`,
          });
        }
      }
      for (const uRef of stUseCases) {
        if (!useCaseNameSet.has(uRef)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_JOURNEY_UNKNOWN_REFERENCE',
            ...(file ? { file } : {}),
            message: `journey "${jName}" stage "${st.name}" references undeclared useCase "${uRef}"`,
          });
        }
      }
      const stPainPoints = Array.isArray(st.painPoints) ? st.painPoints.map(String) : [];
      const emotionScore = st.emotionScore !== undefined && st.emotionScore !== null ? Number(st.emotionScore) : null;
      if (emotionScore !== null && (!Number.isFinite(emotionScore) || emotionScore < 1 || emotionScore > 5)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_JOURNEY_INVALID_EMOTION_SCORE',
          ...(file ? { file } : {}),
          message: `journey "${jName}" stage "${st.name}" has invalid emotionScore "${st.emotionScore}" (expected 1..5)`,
        });
      }
      return {
        name: String(st.name ?? ''),
        ...(st.release ? { release: String(st.release) } : {}),
        ...(st.channel ? { channel: String(st.channel) } : {}),
        ...(emotionScore !== null && Number.isFinite(emotionScore) ? { emotionScore } : {}),
        ...(stPainPoints.length > 0 ? { painPoints: stPainPoints } : {}),
        ...(stStories.length > 0 ? { stories: stStories } : {}),
        ...(stUseCases.length > 0 ? { useCases: stUseCases } : {}),
        ...(stScreens.length > 0 ? { screens: stScreens } : {}),
      };
    });
    return {
      id: jId,
      name: jName,
      ...(j.persona ? { persona: String(j.persona) } : {}),
      ...(j.goal ? { goal: String(j.goal) } : {}),
      ...(j.release ? { release: String(j.release) } : {}),
      stages,
    };
  });

  // Normalize & validate optional Problem-Space EventFlow (timelines × sequence × step × pivotal + hotspots)
  let normalizedEventFlow = null;
  if (hasEventFlow) {
    const resolveFlowEvent = (ref) => {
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
    };

    const coordSeen = new Map();
    const placedEvents = new Set();
    const timelines = rawEventFlowTimelines.map((tl, tlIdx) => {
      const file = tl.sourceFile;
      const tlId = String(tl.id ?? tl.name ?? `timeline-${tlIdx + 1}`).trim();
      const tlName = String(tl.name ?? tlId).trim();
      const events = (tl.events ?? []).map((entry, evIdx) => {
        const rawRef = typeof entry === 'string' ? entry : (entry?.event ?? entry?.name ?? '');
        const resolved = resolveFlowEvent(rawRef);
        if (!resolved) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_EVENTFLOW_UNKNOWN_EVENT',
            ...(file ? { file } : {}),
            message: `eventFlow timeline "${tlName}" references undeclared event "${rawRef}"`,
          });
        } else {
          placedEvents.add(resolved.fq);
        }
        const seq = typeof entry === 'object' && entry?.sequence !== undefined ? Number(entry.sequence) : evIdx;
        const step = typeof entry === 'object' && entry?.step !== undefined ? Number(entry.step) : 0;
        const coordKey = `${seq}:${step}`;
        if (coordSeen.has(coordKey)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_EVENTFLOW_COORDINATE_COLLISION',
            ...(file ? { file } : {}),
            message: `eventFlow coordinate (sequence=${seq}, step=${step}) collision between "${coordSeen.get(coordKey)}" and "${resolved?.fq ?? rawRef}"`,
          });
        } else {
          coordSeen.set(coordKey, resolved?.fq ?? String(rawRef));
        }
        return {
          event: resolved ? resolved.event : String(rawRef),
          ...(resolved ? { aggregate: resolved.aggregate } : {}),
          sequence: seq,
          step,
          pivotal: Boolean(typeof entry === 'object' && entry?.pivotal),
          ...(typeof entry === 'object' && entry?.description ? { description: String(entry.description) } : {}),
        };
      });
      return {
        id: tlId,
        name: tlName,
        ...(tl.description ? { description: String(tl.description) } : {}),
        events,
      };
    });

    const hotspots = rawEventFlowHotspots.map((hs, idx) => {
      const file = hs.sourceFile;
      const id = String(hs.id ?? `HS-${idx + 1}`).trim();
      const status = String(hs.status ?? 'open').trim();
      if (!VALID_HOTSPOT_STATUSES.has(status)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_EVENTFLOW_INVALID_HOTSPOT',
          ...(file ? { file } : {}),
          message: `eventFlow hotspot "${id}" has invalid status "${status}" (allowed: ${[...VALID_HOTSPOT_STATUSES].join(', ')})`,
        });
      }
      const linkedEvents = [];
      for (const evRef of hs.linkedEvents ?? []) {
        const resolved = resolveFlowEvent(evRef);
        if (!resolved) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_EVENTFLOW_UNKNOWN_EVENT',
            ...(file ? { file } : {}),
            message: `eventFlow hotspot "${id}" linkedEvents references undeclared event "${evRef}"`,
          });
        } else {
          linkedEvents.push(resolved.fq);
        }
      }
      const blocking = Boolean(hs.blocking);
      if (status === 'open' && blocking) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_EVENTFLOW_BLOCKING_HOTSPOT',
          ...(file ? { file } : {}),
          message: `eventFlow hotspot "${id}" ("${hs.question ?? ''}") is open and marked blocking=true; arbitrate and record resolution before compilation`,
        });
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
    });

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

    normalizedEventFlow = {
      timelines,
      ...(hotspots.length > 0 ? { hotspots } : {}),
      ...(unplacedEvents.length > 0 ? { unplacedEvents } : {}),
    };
  }

  // Normalize & validate optional top-level Compliance & Privacy contract
  let normalizedCompliance = null;
  if (rawCompliance) {
    const file = complianceFile;
    const piiStrategy = rawCompliance.piiStrategy ? String(rawCompliance.piiStrategy).trim() : null;
    if (piiStrategy && !VALID_PII_STRATEGIES.has(piiStrategy)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_COMPLIANCE_INVALID_CONTRACT',
        ...(file ? { file } : {}),
        message: `compliance.piiStrategy "${piiStrategy}" is invalid (allowed: ${[...VALID_PII_STRATEGIES].join(', ')})`,
      });
    }
    const dataResidency = rawCompliance.dataResidency ? String(rawCompliance.dataResidency).trim() : null;
    if (dataResidency && !VALID_DATA_RESIDENCIES.has(dataResidency)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_COMPLIANCE_INVALID_CONTRACT',
        ...(file ? { file } : {}),
        message: `compliance.dataResidency "${dataResidency}" is invalid (allowed: ${[...VALID_DATA_RESIDENCIES].join(', ')})`,
      });
    }
    const erasureRequired = Boolean(rawCompliance.erasureRequired);
    const knownMappingRefs = new Set([
      ...aggByName.keys(),
      ...readModelMap.keys(),
      ...portDefs.keys(),
      ...storyNameSet,
      ...useCaseNameSet,
      ...pipelineNameSet,
      ...sagaNameSet,
    ]);
    for (const agg of normalizedAggregates) {
      for (const cmd of agg.commands) knownMappingRefs.add(`${agg.name}.${cmd.name}`);
      for (const ev of agg.events) knownMappingRefs.add(`${agg.name}.${ev.name}`);
    }
    for (const port of normalizedPorts) {
      for (const op of port.operations) knownMappingRefs.add(`${port.name}.${op.name}`);
    }

    const obligations = (rawCompliance.obligations ?? []).map(ob => {
      const id = String(ob.id ?? '').trim();
      const legalSignoff = String(ob.legalSignoff ?? 'pending-counsel').trim();
      if (!VALID_LEGAL_SIGNOFFS.has(legalSignoff)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_COMPLIANCE_INVALID_CONTRACT',
          ...(file ? { file } : {}),
          message: `compliance obligation "${id}" has invalid legalSignoff "${legalSignoff}" (allowed: ${[...VALID_LEGAL_SIGNOFFS].join(', ')})`,
        });
      }
      const mappedTo = Array.isArray(ob.mappedTo) ? ob.mappedTo.map(String) : [];
      for (const ref of mappedTo) {
        if (!knownMappingRefs.has(ref)) {
          diagnostics.push({
            severity: 'error',
            code: 'V2_COMPLIANCE_UNKNOWN_MAPPING',
            ...(file ? { file } : {}),
            message: `compliance obligation "${id}" mappedTo references undeclared target "${ref}"`,
          });
        }
      }
      return {
        id,
        regulation: String(ob.regulation ?? ''),
        summary: String(ob.summary ?? ''),
        mappedTo,
        legalSignoff,
      };
    });

    // Event-Sourcing vs Right-to-Erasure hard gate:
    // If erasureRequired is true and piiStrategy is not statutory-retention, forbid raw `sensitivity: pii` on immutable domain events!
    if (erasureRequired && piiStrategy !== 'statutory-retention') {
      for (const agg of normalizedAggregates) {
        for (const ev of agg.events) {
          for (const f of ev.fields) {
            if (f.sensitivity === 'pii') {
              diagnostics.push({
                severity: 'error',
                code: 'V2_COMPLIANCE_RAW_PII_IN_IMMUTABLE_EVENT',
                ...(file ? { file } : {}),
                message: `event "${agg.name}.${ev.name}" field "${f.name}" carries raw sensitivity: pii while compliance.erasureRequired is true (piiStrategy=${piiStrategy || 'pii-vault'}); replace with sensitivity: tokenized-pii (external PiiVault reference) or obtain legal approval for piiStrategy: statutory-retention`,
              });
            }
          }
        }
      }
    }

    normalizedCompliance = {
      ...(rawCompliance.industry ? { industry: String(rawCompliance.industry) } : {}),
      ...(Array.isArray(rawCompliance.jurisdictions) ? { jurisdictions: rawCompliance.jurisdictions.map(String) } : {}),
      ...(dataResidency ? { dataResidency } : {}),
      erasureRequired,
      ...(piiStrategy ? { piiStrategy } : {}),
      ...(rawCompliance.retentionPolicy ? { retentionPolicy: String(rawCompliance.retentionPolicy) } : {}),
      ...(obligations.length > 0 ? { obligations } : {}),
    };
  }

  // Normalize optional top-level prdRequirements manifest (for bidirectional PRD <-> Truth coverage)
  let normalizedPrdRequirements = null;
  if (rawPrdRequirements) {
    const file = prdRequirementsFile;
    const rawItems = Array.isArray(rawPrdRequirements.items) ? rawPrdRequirements.items : [];
    const seenPrdIds = new Set();
    const normItems = rawItems.map(it => {
      const id = String(it?.id ?? '').trim();
      if (!id) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_PRD_INVALID_ITEM',
          ...(file ? { file } : {}),
          message: 'prdRequirements.items entry is missing required "id"',
        });
      } else if (seenPrdIds.has(id)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_PRD_INVALID_ITEM',
          ...(file ? { file } : {}),
          message: `duplicate prdRequirements item id "${id}"`,
        });
      } else {
        seenPrdIds.add(id);
      }
      const disposition = String(it?.disposition ?? 'covered').trim();
      const lineRange = Array.isArray(it?.lineRange) && it.lineRange.length === 2
        ? [Number(it.lineRange[0]), Number(it.lineRange[1])]
        : null;
      return {
        id,
        ...(it?.section ? { section: String(it.section) } : {}),
        ...(it?.summary ? { summary: String(it.summary) } : {}),
        ...(it?.priority ? { priority: String(it.priority) } : {}),
        disposition,
        ...(it?.reason ? { reason: String(it.reason) } : {}),
        ...(lineRange ? { lineRange } : {}),
      };
    });
    const nonRequirementLines = Array.isArray(rawPrdRequirements.nonRequirementLines)
      ? rawPrdRequirements.nonRequirementLines
          .filter(r => Array.isArray(r) && r.length === 2)
          .map(r => [Number(r[0]), Number(r[1])])
      : [];
    normalizedPrdRequirements = {
      ...(rawPrdRequirements.sourceFile ? { sourceFile: String(rawPrdRequirements.sourceFile).trim() } : {}),
      ...(rawPrdRequirements.sourceSha256 ? { sourceSha256: String(rawPrdRequirements.sourceSha256).trim() } : {}),
      ...(nonRequirementLines.length > 0 ? { nonRequirementLines } : {}),
      items: normItems,
    };
  }

  const cleanVos = normalizedVos.map(({ sourceFile: _sf, ...rest }) => rest);
  const readModelSourceFiles = {};
  for (const rm of normalizedReadModels) {
    if (rm.sourceFile) readModelSourceFiles[rm.name] = rm.sourceFile;
  }
  const cleanReadModels = normalizedReadModels.map(({ sourceFile: _sf, ...rest }) => rest);

  if (outboxTopic && writeAuthority !== 'postgres-outbox') {
    diagnostics.push({
      severity: 'error',
      code: 'V2_OUTBOX_AUTHORITY',
      message: 'outboxTopic requires writeAuthority: postgres-outbox',
    });
  }

  const structures = {
    ...(writeAuthority && writeAuthority !== 'akka-cluster-sharding' ? { writeAuthority } : {}),
    ...(outboxTopic ? { outboxTopic } : {}),
    ...(stateApiDeclarations?.context ? { stateApi: stateApiDeclarations.context } : {}),
    ...(nominalTypes.size > 0 ? { nominalTypes: [...nominalTypes] } : {}),
    ...(normalizedRoles.length > 0 ? { roles: normalizedRoles } : {}),
    ...(normalizedCompliance ? { compliance: normalizedCompliance } : {}),
    ...(normalizedPrdRequirements ? { prdRequirements: normalizedPrdRequirements } : {}),
    exactTypes: exactTypes.map(({ sourceFile: _sf, ...rest }) => rest),
    valueObjects: cleanVos,
    aggregates: normalizedAggregates,
    sagas: normalizedSagas,
    ...(normalizedPipelines.length > 0 ? { pipelines: normalizedPipelines } : {}),
    readModels: cleanReadModels,
    ports: normalizedPorts,
    stories: normalizedStories,
    ...(normalizedUseCases.length > 0 ? { useCases: normalizedUseCases } : {}),
    ...(normalizedJourneys.length > 0 ? { journeys: normalizedJourneys } : {}),
    ...(normalizedEventFlow ? { eventFlow: normalizedEventFlow } : {}),
    externContracts: normalizedExterns,
  };

  // Build symbol table directly consumable by lib/ears/binder.mjs (zero translation bridge)
  const symbolAggs = new Map();
  for (const agg of normalizedAggregates) {
    const stateFields = {};
    for (const sf of agg.stateFields) stateFields[sf.name] = sf.resolvedType;
    const commands = new Map();
    for (const cmd of agg.commands) {
      const params = {};
      for (const p of cmd.parameters) params[p.name] = p.resolvedType;
      commands.set(cmd.name, { name: cmd.name, params, produces: cmd.produces });
    }
    const events = new Set(agg.events.map(e => e.name));
    const eventFields = new Map();
    for (const ev of agg.events) {
      const fMap = {};
      for (const f of resolveCanonicalEventFields(agg, ev)) fMap[f.name] = f.resolvedType;
      eventFields.set(ev.name, fMap);
    }
    const ruleRefs = new Map(Object.entries(agg.ruleRefs ?? {}));
    symbolAggs.set(agg.name, {
      name: agg.name,
      aliases: agg.aliases,
      stateFields,
      commands,
      events,
      eventFields,
      ruleRefs,
    });
  }

  const symbolStories = new Map(normalizedStories.map(s => [s.name, s]));
  const symbolReadModels = new Set(cleanReadModels.map(r => r.name));
  const readModelDefs = new Map(cleanReadModels.map(r => [r.name, r]));
  const valueObjectDefs = new Map(cleanVos.map(v => [v.name, v]));
  const externDefs = new Map(normalizedExterns.map(e => [e.name, e]));

  const symbolTable = {
    aggregates: symbolAggs,
    stories: symbolStories,
    readModels: symbolReadModels,
    readModelDefs,
    valueObjectDefs,
    portDefs,
    externDefs,
    exactMap,
    nominalTypes,
  };

  const resolvedSubdomain = subdomain ?? context ?? 'default';
  const resolvedContext = context ?? subdomain ?? 'default';

  return {
    system,
    subdomain: resolvedSubdomain,
    ...(subdomainType ? { subdomainType } : {}),
    context: resolvedContext,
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

function normalizeExternProtocol(raw, { extName, file, diagnostics, strictExternProtocol = false }) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_EXTERN_PROTOCOL_INVALID',
      ...(file ? { file } : {}),
      message: `extern contract "${extName}" protocol must be a YAML mapping`,
    });
    return null;
  }
  const validTransports = new Set(['http', 'sftp', 'mq']);
  const transport = String(raw.transport ?? '').trim().toLowerCase();
  if (!validTransports.has(transport)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_EXTERN_PROTOCOL_INVALID_TRANSPORT',
      ...(file ? { file } : {}),
      message: `extern contract "${extName}" protocol.transport must be one of http|sftp|mq, got "${raw.transport ?? ''}"`,
    });
  }
  const ep = raw.endpoint && typeof raw.endpoint === 'object' ? raw.endpoint : {};
  const urlKey = ep.urlKey != null ? String(ep.urlKey).trim() : '';
  if (!urlKey) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_EXTERN_PROTOCOL_MISSING_URL_KEY',
      ...(file ? { file } : {}),
      message: `extern contract "${extName}" protocol.endpoint.urlKey is required (config key reference)`,
    });
  } else if (/^(https?|sftp|ftp|tcp|amqp|amqps|kafka|pulsar):\/\//iu.test(urlKey) || /@/.test(urlKey)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT',
      ...(file ? { file } : {}),
      message: `extern contract "${extName}" protocol.endpoint.urlKey must be a config key (e.g. "partner.api.url"), never a literal URL or credential`,
    });
  } else if (!/^[A-Za-z0-9_.-]+$/u.test(urlKey)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_EXTERN_PROTOCOL_INVALID_URL_KEY',
      ...(file ? { file } : {}),
      message: `extern contract "${extName}" protocol.endpoint.urlKey "${urlKey}" must be a valid HOCON path ([A-Za-z0-9_.-]+)`,
    });
  }
  const endpoint = {
    urlKey,
    ...(ep.method ? { method: String(ep.method).trim().toUpperCase() } : {}),
    ...(ep.path ? { path: String(ep.path).trim() } : {}),
    ...(ep.serviceCode ? { serviceCode: String(ep.serviceCode).trim() } : {}),
  };

  const w = raw.wire && typeof raw.wire === 'object' ? raw.wire : null;
  const responseFields = w && Array.isArray(w.responseFields)
    ? w.responseFields.map(x => String(x).trim()).filter(Boolean)
    : [];
  const wire = w
    ? {
        format: String(w.format ?? 'json').trim().toLowerCase(),
        envelope: Array.isArray(w.envelope) ? w.envelope.map(x => String(x).trim()).filter(Boolean) : [],
        bodyFields: Array.isArray(w.bodyFields) ? w.bodyFields.map(x => String(x).trim()).filter(Boolean) : [],
        ...(responseFields.length > 0 ? { responseFields } : {}),
      }
    : null;

  const validResults = new Set(['true', 'false', 'unknown', 'ok', 'rejected']);
  const rawOutcomes = Array.isArray(raw.outcomeMapping) ? raw.outcomeMapping : [];
  const outcomeMapping = [];
  let hasDefault = false;
  for (let i = 0; i < rawOutcomes.length; i++) {
    const item = rawOutcomes[i];
    if (!item || typeof item !== 'object') continue;
    const when = item.when && typeof item.when === 'object' ? item.when : null;
    const result = String(item.result ?? '').trim().toLowerCase();
    if (!when || !validResults.has(result)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_INVALID_OUTCOME',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.outcomeMapping[${i}] requires structured when + result (true|false|unknown|ok|rejected)`,
      });
      continue;
    }
    if (when.default === true) {
      hasDefault = true;
      outcomeMapping.push({
        when: { default: true },
        result,
        ...(item.semantics ? { semantics: String(item.semantics).trim() } : {}),
      });
    } else if (when.field && when.eq !== undefined) {
      outcomeMapping.push({
        when: { field: String(when.field).trim(), eq: String(when.eq) },
        result,
        ...(item.semantics ? { semantics: String(item.semantics).trim() } : {}),
      });
    } else if (when.field && Array.isArray(when.in) && when.in.length > 0) {
      outcomeMapping.push({
        when: { field: String(when.field).trim(), in: when.in.map(v => String(v)) },
        result,
        ...(item.semantics ? { semantics: String(item.semantics).trim() } : {}),
      });
    } else {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_INVALID_OUTCOME',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.outcomeMapping[${i}].when must be { field, eq|in } or { default: true }`,
      });
    }
  }
  if (rawOutcomes.length > 0 && !hasDefault) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_EXTERN_PROTOCOL_MISSING_DEFAULT',
      ...(file ? { file } : {}),
      message: `extern contract "${extName}" protocol.outcomeMapping must terminate with a { when: { default: true }, result: unknown|false } arm`,
    });
  }

  const timeoutMs = parseDurationMs(raw.timeout);
  const retries = raw.retries && typeof raw.retries === 'object'
    ? {
        max: Number.isFinite(Number(raw.retries.max)) ? Number(raw.retries.max) : 0,
        ...(raw.retries.backoff ? { backoff: String(raw.retries.backoff).trim() } : {}),
      }
    : null;

  let sftp = null;
  if (raw.sftp && typeof raw.sftp === 'object' && !Array.isArray(raw.sftp)) {
    const validOps = new Set(['upload', 'download', 'exists']);
    const op = String(raw.sftp.op ?? '').trim().toLowerCase();
    const remotePath = String(raw.sftp.remotePath ?? '').trim();
    if (!validOps.has(op)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_INVALID_SFTP_OP',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.sftp.op must be one of upload|download|exists, got "${raw.sftp.op ?? ''}"`,
      });
    }
    if (!remotePath || remotePath.startsWith('/') || remotePath.includes('..')) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_INVALID_SFTP_PATH',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.sftp.remotePath must be a safe relative path without ".."`,
      });
    }
    sftp = { op, remotePath };
  }

  // Issue #7: Structured MQ / Event-Stream transport contract
  let mq = null;
  if (transport === 'mq' || (raw.mq && typeof raw.mq === 'object' && !Array.isArray(raw.mq))) {
    const rmq = raw.mq && typeof raw.mq === 'object' && !Array.isArray(raw.mq) ? raw.mq : null;
    if (!rmq) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_MISSING_MQ_BLOCK',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" with transport=mq requires a protocol.mq block (channel, direction, delivery)`,
      });
    } else {
      const channel = String(rmq.channel ?? '').trim();
      const channelKind = String(rmq.channelKind ?? 'topic').trim().toLowerCase();
      const direction = String(rmq.direction ?? '').trim().toLowerCase();
      const ordering = String(rmq.ordering ?? 'none').trim().toLowerCase();
      const delivery = String(rmq.delivery ?? '').trim().toLowerCase();
      const ack = String(rmq.ack ?? 'manual-after-commit').trim().toLowerCase();

      if (!channel) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_EXTERN_PROTOCOL_MISSING_MQ_BLOCK',
          ...(file ? { file } : {}),
          message: `extern contract "${extName}" protocol.mq.channel is required`,
        });
      } else if (/:\/\//u.test(channel) || /@/.test(channel)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT',
          ...(file ? { file } : {}),
          message: `extern contract "${extName}" protocol.mq.channel must be a logical topic/queue name, never a literal broker URL or credential`,
        });
      }
      const validDirections = new Set(['produce', 'consume', 'request-reply']);
      if (!validDirections.has(direction)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_EXTERN_PROTOCOL_INVALID_MQ_DIRECTION',
          ...(file ? { file } : {}),
          message: `extern contract "${extName}" protocol.mq.direction must be one of produce|consume|request-reply, got "${rmq.direction ?? ''}"`,
        });
      }
      const validDeliveries = new Set(['at-least-once', 'at-most-once', 'exactly-once-outbox']);
      if (!validDeliveries.has(delivery)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_EXTERN_PROTOCOL_INVALID_MQ_DELIVERY',
          ...(file ? { file } : {}),
          message: `extern contract "${extName}" protocol.mq.delivery must be one of at-least-once|at-most-once|exactly-once-outbox, got "${rmq.delivery ?? ''}"`,
        });
      }
      const dlqRaw = rmq.dlq && typeof rmq.dlq === 'object' && !Array.isArray(rmq.dlq) ? rmq.dlq : null;
      const dlqChannel = dlqRaw ? String(dlqRaw.channel ?? '').trim() : '';
      const dlqMaxRedeliveries = dlqRaw && Number.isFinite(Number(dlqRaw.maxRedeliveries))
        ? Number(dlqRaw.maxRedeliveries)
        : 0;
      const needsDlq = direction === 'consume' || delivery === 'at-least-once';
      if (needsDlq && (!dlqChannel || dlqMaxRedeliveries < 1)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ',
          ...(file ? { file } : {}),
          message: `extern contract "${extName}" protocol.mq (direction=${direction || '?'}, delivery=${delivery || '?'}) requires mq.dlq { channel, maxRedeliveries >= 1 }`,
        });
      }
      const dlq = dlqChannel
        ? { channel: dlqChannel, maxRedeliveries: dlqMaxRedeliveries >= 1 ? dlqMaxRedeliveries : 3 }
        : null;
      const outbox = rmq.outbox && typeof rmq.outbox === 'object' && !Array.isArray(rmq.outbox)
        ? {
            ...(rmq.outbox.tableKey ? { tableKey: String(rmq.outbox.tableKey).trim() } : {}),
            ...(rmq.outbox.aggregateIdField ? { aggregateIdField: String(rmq.outbox.aggregateIdField).trim() } : {}),
          }
        : null;
      const inbox = rmq.inbox && typeof rmq.inbox === 'object' && !Array.isArray(rmq.inbox)
        ? {
            ...(rmq.inbox.dedupKeyField ? { dedupKeyField: String(rmq.inbox.dedupKeyField).trim() } : {}),
            ...(rmq.inbox.ttl ? { ttl: String(rmq.inbox.ttl).trim() } : {}),
          }
        : null;
      mq = {
        channel,
        channelKind,
        direction,
        ordering,
        ...(rmq.partitionKeyField ? { partitionKeyField: String(rmq.partitionKeyField).trim() } : {}),
        delivery,
        ack,
        ...(dlq ? { dlq } : {}),
        ...(outbox && Object.keys(outbox).length > 0 ? { outbox } : {}),
        ...(inbox && Object.keys(inbox).length > 0 ? { inbox } : {}),
      };
    }
  }

  // Issue #6: Protocol description, counterpartyDocRef, verification metadata & strict landing gates
  const description = raw.description != null ? String(raw.description).trim() : '';
  const counterpartyDocRef = raw.counterpartyDocRef != null ? String(raw.counterpartyDocRef).trim() : '';
  const legacyAnchor = raw.legacyAnchor != null ? String(raw.legacyAnchor).trim() : '';

  const secretOrLiteralUrlRe = /(?:https?|sftp|ftp|tcp|amqp|amqps|kafka|pulsar):\/\/|bearer\s+[A-Za-z0-9._-]+|password\s*=|secret\s*=|@/iu;
  if (counterpartyDocRef && /^(https?|sftp|ftp):\/\/[^/\s]+@/iu.test(counterpartyDocRef)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT',
      ...(file ? { file } : {}),
      message: `extern contract "${extName}" protocol.counterpartyDocRef must not contain embedded credentials`,
    });
  }

  let verification = null;
  if (raw.verification && typeof raw.verification === 'object' && !Array.isArray(raw.verification)) {
    const validTiers = new Set(['unverified', 'simulated', 'counterparty-fixture', 'live-probed']);
    const tier = String(raw.verification.tier ?? 'unverified').trim().toLowerCase();
    const verifiedAt = raw.verification.verifiedAt != null ? String(raw.verification.verifiedAt).trim() : '';
    const evidenceRef = raw.verification.evidenceRef != null ? String(raw.verification.evidenceRef).trim() : '';
    const approvedBy = raw.verification.approvedBy != null ? String(raw.verification.approvedBy).trim() : '';

    if (!validTiers.has(tier)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.verification.tier must be unverified|simulated|counterparty-fixture|live-probed, got "${raw.verification.tier ?? ''}"`,
      });
    }
    if (evidenceRef && secretOrLiteralUrlRe.test(evidenceRef)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.verification.evidenceRef must be a non-secret receipt path/ref (no literal URLs or credentials)`,
      });
    }
    if (tier === 'live-probed' && (!evidenceRef || !approvedBy)) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.verification tier="live-probed" requires both evidenceRef and approvedBy`,
      });
    }
    verification = {
      tier,
      ...(verifiedAt ? { verifiedAt } : {}),
      ...(evidenceRef ? { evidenceRef } : {}),
      ...(approvedBy ? { approvedBy } : {}),
    };
  }

  if (strictExternProtocol) {
    if (!description) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_DESCRIPTION_MISSING',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol.description is required under strict extern protocol gate`,
      });
    }
    if (!legacyAnchor && !counterpartyDocRef) {
      diagnostics.push({
        severity: 'error',
        code: 'V2_EXTERN_PROTOCOL_ANCHOR_REQUIRED',
        ...(file ? { file } : {}),
        message: `extern contract "${extName}" protocol requires legacyAnchor or counterpartyDocRef under strict extern protocol gate`,
      });
    }
  }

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
    ...(description ? { description } : {}),
    ...(counterpartyDocRef ? { counterpartyDocRef } : {}),
    ...(legacyAnchor ? { legacyAnchor } : {}),
    ...(verification ? { verification } : {}),
  };
}
