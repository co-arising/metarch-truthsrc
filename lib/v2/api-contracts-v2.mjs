// Deterministic OpenAPI 3.1.0 & AsyncAPI 3.0.0 contract exporter and breaking-change compatibility gate
// for co-arising 2.0 (`truthsrc api-contracts-v2`).
// Zero external dependencies; derives HTTP routes via shared `deriveStoryHttpRoutes` for 1:1 Play route parity.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { deriveStateApiRoutes, deriveStoryHttpRoutes, toSlug } from './codegen/onion-routes.mjs';

function normalizeSchemaType(schema) {
  if (!schema || typeof schema !== 'object') return 'unknown';
  if (schema.$ref) return `$ref:${schema.$ref}`;
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter(t => t !== 'null').sort();
    return nonNull.join('|') || 'null';
  }
  if (schema.type === 'array') {
    return `array<${normalizeSchemaType(schema.items)}>`;
  }
  if (schema.type === 'object' && schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    return `map<${normalizeSchemaType(schema.additionalProperties)}>`;
  }
  return String(schema.type ?? 'unknown');
}

function isNullableSchema(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (schema.nullable === true) return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  return false;
}

function makeNullable(schema) {
  if (schema.$ref) {
    return { anyOf: [schema, { type: 'null' }] };
  }
  if (typeof schema.type === 'string') {
    return { ...schema, type: [schema.type, 'null'] };
  }
  if (Array.isArray(schema.type)) {
    return schema.type.includes('null') ? schema : { ...schema, type: [...schema.type, 'null'] };
  }
  return { anyOf: [schema, { type: 'null' }] };
}

function stringTypeToJsonSchema(rt, fieldEnumValues) {
  const vals = Array.isArray(fieldEnumValues) && fieldEnumValues.length > 0 ? [...fieldEnumValues] : null;
  return {
    type: 'string',
    ...(vals ? { enum: vals } : {}),
    ...(rt.nominal && rt.typeName ? { 'x-truthsrc-nominal-type': rt.typeName } : {}),
  };
}

function scalarTypeToJsonSchema(rt, fieldEnumValues) {
  switch (rt.kind) {
    case 'int':
      return { type: 'integer', format: 'int64' };
    case 'bool':
      return { type: 'boolean' };
    case 'decimal':
      return {
        type: 'number',
        ...(rt.typeName ? { 'x-truthsrc-exact-type': rt.typeName } : {}),
        ...(rt.scale !== undefined ? { 'x-truthsrc-scale': rt.scale } : {}),
      };
    case 'enum': {
      const vals = Array.isArray(rt.values) ? [...rt.values] : [];
      return { type: 'string', ...(vals.length > 0 ? { enum: vals } : {}) };
    }
    case 'string':
      return stringTypeToJsonSchema(rt, fieldEnumValues);
    default:
      return null;
  }
}

function recordTypeToJsonSchema(rt, namedSchemas) {
  if (rt.typeName && namedSchemas.has(rt.typeName)) {
    return { $ref: `#/components/schemas/${rt.typeName}` };
  }
  const properties = {};
  const required = [];
  for (const [k, v] of Object.entries(rt.fields ?? {})) {
    properties[k] = resolvedTypeToJsonSchema(v, namedSchemas);
    if (v?.kind !== 'optional') required.push(k);
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required: required.sort() } : {}),
  };
}

function resolvedTypeToJsonSchema(rt, namedSchemas, fieldEnumValues = null) {
  if (!rt || typeof rt !== 'object') {
    return { type: 'string' };
  }
  if (rt.kind === 'optional') {
    return makeNullable(resolvedTypeToJsonSchema(rt.element, namedSchemas, fieldEnumValues));
  }
  const scalar = scalarTypeToJsonSchema(rt, fieldEnumValues);
  if (scalar) return scalar;
  if (rt.kind === 'sequence' || rt.kind === 'set') {
    return {
      type: 'array',
      items: resolvedTypeToJsonSchema(rt.element, namedSchemas),
      ...(rt.kind === 'set' ? { uniqueItems: true } : {}),
    };
  }
  if (rt.kind === 'map') {
    return {
      type: 'object',
      additionalProperties: resolvedTypeToJsonSchema(rt.value, namedSchemas),
    };
  }
  if (rt.kind === 'record') {
    return recordTypeToJsonSchema(rt, namedSchemas);
  }
  return { type: 'string' };
}

function buildObjectSchemaFromFields(fields, namedSchemas, forbiddenNames = new Set()) {
  const properties = {};
  const required = [];
  for (const f of fields ?? []) {
    if (!f?.name || forbiddenNames.has(f.name)) continue;
    properties[f.name] = resolvedTypeToJsonSchema(f.resolvedType, namedSchemas, f.enumValues);
    if (f.resolvedType?.kind !== 'optional') {
      required.push(f.name);
    }
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required: required.sort() } : {}),
  };
}

function buildSecurityRequirements(route) {
  const mode = route.authz?.mode ?? 'static-roles';
  if (mode === 'public' || route.callerKind === 'anonymous') {
    return [];
  }
  const req = { AuthUserId: [], AuthRoles: [] };
  if (route.authz?.scope === 'tenant') {
    req.AuthTenantId = [];
  }
  if (route.method !== 'GET') {
    req.CsrfToken = [];
  }
  return [req];
}

function collectNamedComponentSchemas(canonicalV2) {
  const structures = canonicalV2.structures ?? {};
  const namedNames = new Set();
  for (const vo of structures.valueObjects ?? []) namedNames.add(vo.name);
  for (const rm of structures.readModels ?? []) namedNames.add(rm.name);
  for (const agg of structures.aggregates ?? []) namedNames.add(`${agg.name}State`);

  const schemas = {
    ApiError: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        code: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['code', 'message', 'ok'],
    },
    OkReceipt: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        ruleId: { type: 'string' },
      },
      required: ['id', 'ruleId'],
    },
  };

  for (const vo of [...(structures.valueObjects ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
    schemas[vo.name] = buildObjectSchemaFromFields(vo.fields, namedNames);
  }
  for (const rm of [...(structures.readModels ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
    schemas[rm.name] = buildObjectSchemaFromFields(rm.fields, namedNames);
  }
  for (const agg of [...(structures.aggregates ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
    schemas[`${agg.name}State`] = buildObjectSchemaFromFields(agg.stateFields, namedNames);
  }

  return { namedNames, schemas };
}

function collectRejectionCodes(storyBeh) {
  return [...new Set(
    (storyBeh?.rules ?? [])
      .flatMap(r => r.actions ?? [])
      .filter(a => a.kind === 'reject' && a.code)
      .map(a => a.code),
  )].sort();
}

function attachRouteRequest(op, route, params, namedNames, forbidden) {
  if (route.method === 'GET') {
    op.parameters = params
      .filter(p => p?.name && !forbidden.has(p.name))
      .map(p => ({
        name: p.name,
        in: 'query',
        required: p.resolvedType?.kind !== 'optional',
        schema: resolvedTypeToJsonSchema(p.resolvedType, namedNames, p.enumValues),
      }));
    return;
  }
  op.requestBody = {
    required: true,
    content: {
      'application/json': {
        schema: buildObjectSchemaFromFields(params, namedNames, forbidden),
      },
    },
  };
}

function buildRouteOperation(route, opDef, storyDef, storyBeh, namedNames) {
  const forbidden = new Set(storyDef?.callerContract?.forbiddenUntrustedFields ?? []);
  const params = opDef?.parameters ?? [];
  const responseSchema = opDef?.returnsResolvedType
    ? resolvedTypeToJsonSchema(opDef.returnsResolvedType, namedNames)
    : { type: 'object', additionalProperties: true };
  const rejectionCodes = collectRejectionCodes(storyBeh);

  const op = {
    operationId: `${route.portName}.${route.opName}`,
    summary: `${route.storyName} (${route.portName}.${route.opName})`,
    tags: [route.portName],
    security: buildSecurityRequirements(route),
    'x-truthsrc-story': route.storyName,
    'x-truthsrc-authz': {
      mode: route.authz?.mode ?? 'static-roles',
      scope: route.authz?.scope ?? 'global',
      allowedRoles: [...(route.authz?.allowedRoles ?? [])].sort(),
      action: route.authz?.action ?? null,
    },
  };

  attachRouteRequest(op, route, params, namedNames, forbidden);

  const okEnvelope = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      receipt: { $ref: '#/components/schemas/OkReceipt' },
      response: responseSchema,
    },
    required: ['ok', 'receipt'],
  };

  op.responses = {
    '200': {
      description: 'Operation succeeded',
      content: { 'application/json': { schema: okEnvelope } },
    },
    '400': {
      description: rejectionCodes.length > 0
        ? `Business rejection (${rejectionCodes.join(', ')})`
        : 'Validation or business rejection',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
      ...(rejectionCodes.length > 0 ? { 'x-truthsrc-rejection-codes': rejectionCodes } : {}),
    },
    '401': { description: 'Unauthenticated' },
    '403': { description: 'Forbidden (RBAC / CSRF / resource policy)' },
  };

  return op;
}

const ERROR_RESPONSE = { description: 'Request rejected', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } };

/** One route of the GetState API: the consistent state of an aggregate, addressed by the `id` path parameter. */
function buildStateApiOperation(route) {
  return {
    operationId: `${route.aggregate}.getState`,
    summary: `Consistent state of one ${route.aggregate} (GetState API)`,
    tags: ['AggregateStateApi'],
    parameters: [
      {
        name: route.pathParam,
        in: 'path',
        required: true,
        description: `Identity of the ${route.aggregate}`,
        schema: { type: 'string' },
      },
    ],
    security: buildSecurityRequirements(route),
    'x-truthsrc-aggregate': route.aggregate,
    'x-truthsrc-authz': {
      mode: route.authz.mode,
      scope: route.authz.scope ?? 'global',
      allowedRoles: [...(route.authz.allowedRoles ?? [])].sort(),
      action: route.authz.action ?? null,
      ...(route.authz.resource ? { resource: route.authz.resource } : {}),
      // "truth": declared in truth; "switch": truth only switched the API on, so the legacy rule applies.
      rule: route.authzSource,
    },
    responses: {
      '200': {
        description: `${route.aggregate} aggregate state`,
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${route.aggregate}State` } } },
      },
      '400': { ...ERROR_RESPONSE, description: 'Blank id' },
      '401': { description: 'Unauthenticated' },
      '403': { ...ERROR_RESPONSE, description: 'Forbidden (RBAC / resource policy)' },
      '503': { ...ERROR_RESPONSE, description: 'Aggregate state could not be loaded (STATE_UNAVAILABLE)' },
    },
  };
}

/**
 * Deterministically export an OpenAPI 3.1.0 specification from canonical-v2.json.
 */
export function buildOpenApiV2(canonicalV2) {
  const system = canonicalV2.system || 'system';
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const structures = canonicalV2.structures ?? {};
  const { namedNames, schemas } = collectNamedComponentSchemas(canonicalV2);

  const portOpMap = new Map();
  for (const port of structures.ports ?? []) {
    for (const op of port.operations ?? []) {
      portOpMap.set(`${port.name}.${op.name}`, op);
    }
  }
  const storyMap = new Map((structures.stories ?? []).map(s => [s.name, s]));
  const behMap = new Map((canonicalV2.behaviors ?? []).filter(b => b.layer === 'application').map(b => [b.target, b]));

  const paths = {
    '/health': {
      get: {
        operationId: 'service.health',
        summary: 'Liveness health check',
        tags: ['System'],
        security: [],
        'x-truthsrc-authz': { mode: 'public', scope: 'global', allowedRoles: [], action: null },
        responses: {
          '200': {
            description: 'Healthy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { status: { type: 'string' } },
                  required: ['status'],
                },
              },
            },
          },
        },
      },
    },
  };

  for (const route of deriveStoryHttpRoutes(canonicalV2)) {
    const methodKey = route.method.toLowerCase();
    if (!paths[route.path]) paths[route.path] = {};
    paths[route.path][methodKey] = buildRouteOperation(
      route,
      portOpMap.get(route.operation) ?? null,
      storyMap.get(route.storyName) ?? null,
      behMap.get(route.storyName) ?? null,
      namedNames,
    );
  }

  // The GetState API is exported exactly when truth opted in (the same routes conf/routes carries), with the OpenAPI
  // spelling of its path parameter: /aggregates/<agg>/{id}.
  for (const route of deriveStateApiRoutes(canonicalV2)) {
    const pathKey = route.path.replace(/:([A-Za-z0-9_]+)$/u, '{$1}');
    if (!paths[pathKey]) paths[pathKey] = {};
    paths[pathKey][route.method.toLowerCase()] = buildStateApiOperation(route);
  }

  // Business routes plus the opt-in GetState API are the whole HTTP surface: the exported paths stay in 1:1 parity
  // with the single Play route table.
  return {
    openapi: '3.1.0',
    info: {
      title: `${system}/${context} HTTP API`,
      version: String(canonicalV2.version ?? '1.0.0'),
      'x-truthsrc-system': system,
      'x-truthsrc-context': context,
      'x-truthsrc-canonical-sha256': canonicalV2.canonicalSha256 ?? null,
    },
    paths,
    components: {
      securitySchemes: {
        AuthUserId: { type: 'apiKey', in: 'header', name: 'X-User-Id' },
        AuthRoles: { type: 'apiKey', in: 'header', name: 'X-Roles' },
        AuthTenantId: { type: 'apiKey', in: 'header', name: 'X-Tenant-Id' },
        CsrfToken: { type: 'apiKey', in: 'header', name: 'Csrf-Token' },
      },
      schemas,
    },
  };
}

function buildEventSubscriberIndex(canonicalV2) {
  const subs = new Map();
  const addSub = (eventKey, subscriber) => {
    if (!subs.has(eventKey)) subs.set(eventKey, new Set());
    subs.get(eventKey).add(subscriber);
  };
  for (const rm of canonicalV2.structures?.readModels ?? []) {
    for (const src of rm.sourceEvents ?? []) {
      const key = typeof src === 'string' ? src : src?.event;
      if (key) addSub(key, `readModel:${rm.name}`);
    }
  }
  for (const beh of canonicalV2.behaviors ?? []) {
    if (beh.layer !== 'application') continue;
    for (const rule of beh.rules ?? []) {
      if (rule.triggerKind === 'event' && rule.when) {
        addSub(rule.when, `story:${beh.target}`);
      }
    }
  }
  return subs;
}

/**
 * Deterministically export an AsyncAPI 3.0.0 specification from canonical-v2.json
 * covering all domain events and MQ extern channels.
 */
export function buildAsyncApiV2(canonicalV2) {
  const system = canonicalV2.system || 'system';
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const structures = canonicalV2.structures ?? {};
  const { namedNames, schemas } = collectNamedComponentSchemas(canonicalV2);
  const subscribers = buildEventSubscriberIndex(canonicalV2);

  const channels = {};
  const operations = {};

  for (const agg of [...(structures.aggregates ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
    const aggSlug = toSlug(agg.name);
    for (const ev of [...(agg.events ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      const evSlug = toSlug(ev.name);
      const channelKey = `${system}.${context}.${aggSlug}.${evSlug}`;
      const msgKey = `${agg.name}.${ev.name}`;
      const schemaName = `${agg.name}${ev.name}Event`;
      schemas[schemaName] = buildObjectSchemaFromFields(ev.fields, namedNames);

      const evSubs = [...(subscribers.get(msgKey) ?? [])].sort();
      channels[channelKey] = {
        address: channelKey,
        messages: {
          [msgKey]: {
            name: msgKey,
            contentType: 'application/json',
            payload: { $ref: `#/components/schemas/${schemaName}` },
            ...(evSubs.length > 0 ? { 'x-truthsrc-subscribers': evSubs } : {}),
          },
        },
      };
      operations[`publish${agg.name}${ev.name}`] = {
        action: 'send',
        channel: { $ref: `#/channels/${channelKey}` },
        messages: [{ $ref: `#/channels/${channelKey}/messages/${msgKey}` }],
      };
    }
  }

  const mqExterns = [...(structures.externContracts ?? [])]
    .filter(ec => ec.protocol?.transport === 'mq' && ec.protocol?.mq?.channel)
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const ec of mqExterns) {
    const channelKey = ec.protocol.mq.channel;
    const msgKey = ec.name;
    const schemaName = `${ec.name}MqPayload`;
    schemas[schemaName] = buildObjectSchemaFromFields(ec.params, namedNames);
    if (!channels[channelKey]) {
      channels[channelKey] = {
        address: channelKey,
        messages: {},
        'x-truthsrc-mq': {
          ordering: ec.protocol.mq.ordering ?? null,
          delivery: ec.protocol.mq.delivery ?? null,
          dlq: ec.protocol.mq.dlq ?? null,
        },
      };
    }
    channels[channelKey].messages[msgKey] = {
      name: msgKey,
      contentType: 'application/json',
      payload: { $ref: `#/components/schemas/${schemaName}` },
    };
    operations[`mq_${ec.name}`] = {
      action: 'send',
      channel: { $ref: `#/channels/${channelKey}` },
      messages: [{ $ref: `#/channels/${channelKey}/messages/${msgKey}` }],
    };
  }

  return {
    asyncapi: '3.0.0',
    info: {
      title: `${system}/${context} Event & MQ Contracts`,
      version: String(canonicalV2.version ?? '1.0.0'),
      'x-truthsrc-system': system,
      'x-truthsrc-context': context,
      'x-truthsrc-canonical-sha256': canonicalV2.canonicalSha256 ?? null,
    },
    channels,
    operations,
    components: { schemas },
  };
}

function resolveSchemaRef(schema, doc) {
  if (!schema || typeof schema !== 'object') return {};
  if (schema.$ref && schema.$ref.startsWith('#/components/schemas/')) {
    const name = schema.$ref.slice('#/components/schemas/'.length);
    return doc?.components?.schemas?.[name] ?? {};
  }
  return schema;
}

function compareRequestSchemas(prevRaw, nextRaw, ctx) {
  const { prevDoc, nextDoc, pathKey, methodKey, violations } = ctx;
  const prev = resolveSchemaRef(prevRaw, prevDoc);
  const next = resolveSchemaRef(nextRaw, nextDoc);
  const prevProps = prev.properties ?? {};
  const nextProps = next.properties ?? {};
  const prevReq = new Set(prev.required ?? []);
  const nextReq = new Set(next.required ?? []);

  for (const reqField of nextReq) {
    if (!prevReq.has(reqField)) {
      violations.push({
        code: 'V2_OPENAPI_REQUIRED_PARAM_ADDED',
        path: pathKey,
        method: methodKey,
        field: reqField,
        detail: `${methodKey.toUpperCase()} ${pathKey}: new required request field "${reqField}" breaks existing callers`,
      });
    }
  }

  for (const [field, pSchema] of Object.entries(prevProps)) {
    const nSchema = nextProps[field];
    if (!nSchema) continue;
    const pt = normalizeSchemaType(pSchema);
    const nt = normalizeSchemaType(nSchema);
    if (pt !== nt) {
      violations.push({
        code: 'V2_OPENAPI_PARAM_TYPE_CHANGED',
        path: pathKey,
        method: methodKey,
        field,
        detail: `${methodKey.toUpperCase()} ${pathKey}: request field "${field}" type changed from "${pt}" to "${nt}"`,
      });
    }
    if (Array.isArray(pSchema.enum) && Array.isArray(nSchema.enum)) {
      const nSet = new Set(nSchema.enum);
      const removed = pSchema.enum.filter(v => !nSet.has(v));
      if (removed.length > 0) {
        violations.push({
          code: 'V2_OPENAPI_PARAM_TYPE_CHANGED',
          path: pathKey,
          method: methodKey,
          field,
          detail: `${methodKey.toUpperCase()} ${pathKey}: request enum "${field}" removed allowed value(s): ${removed.join(', ')}`,
        });
      }
    }
  }
}

function compareResponseSchemas(prevRaw, nextRaw, ctx, prefix = '') {
  const { prevDoc, nextDoc, pathKey, methodKey, violations } = ctx;
  const prev = resolveSchemaRef(prevRaw, prevDoc);
  const next = resolveSchemaRef(nextRaw, nextDoc);
  const prevProps = prev.properties ?? {};
  const nextProps = next.properties ?? {};

  for (const [field, pSchema] of Object.entries(prevProps)) {
    const fullField = prefix ? `${prefix}.${field}` : field;
    const nSchema = nextProps[field];
    if (!nSchema) {
      violations.push({
        code: 'V2_OPENAPI_RESPONSE_FIELD_REMOVED',
        path: pathKey,
        method: methodKey,
        field: fullField,
        detail: `${methodKey.toUpperCase()} ${pathKey}: response field "${fullField}" was removed`,
      });
      continue;
    }
    const pResolved = resolveSchemaRef(pSchema, prevDoc);
    const nResolved = resolveSchemaRef(nSchema, nextDoc);
    const pt = normalizeSchemaType(pResolved);
    const nt = normalizeSchemaType(nResolved);
    if (pt !== nt) {
      violations.push({
        code: 'V2_OPENAPI_RESPONSE_FIELD_TYPE_CHANGED',
        path: pathKey,
        method: methodKey,
        field: fullField,
        detail: `${methodKey.toUpperCase()} ${pathKey}: response field "${fullField}" type changed from "${pt}" to "${nt}"`,
      });
      continue;
    }
    if (pResolved.properties && nResolved.properties) {
      compareResponseSchemas(pResolved, nResolved, ctx, fullField);
    }
  }
}

function compareOperationParams(prevOp, nextOp, pathKey, methodKey, violations) {
  const prevByName = new Map((prevOp.parameters ?? []).map(p => [`${p.in}:${p.name}`, p]));
  const nextByName = new Map((nextOp.parameters ?? []).map(p => [`${p.in}:${p.name}`, p]));

  for (const [key, np] of nextByName) {
    const pp = prevByName.get(key);
    if (np.required && (!pp || !pp.required)) {
      violations.push({
        code: 'V2_OPENAPI_REQUIRED_PARAM_ADDED',
        path: pathKey,
        method: methodKey,
        field: np.name,
        detail: `${methodKey.toUpperCase()} ${pathKey}: parameter "${np.name}" (${np.in}) became required`,
      });
    }
  }

  for (const [key, pp] of prevByName) {
    const np = nextByName.get(key);
    if (!np) continue;
    const pt = normalizeSchemaType(pp.schema);
    const nt = normalizeSchemaType(np.schema);
    if (pt !== nt) {
      violations.push({
        code: 'V2_OPENAPI_PARAM_TYPE_CHANGED',
        path: pathKey,
        method: methodKey,
        field: pp.name,
        detail: `${methodKey.toUpperCase()} ${pathKey}: parameter "${pp.name}" type changed from "${pt}" to "${nt}"`,
      });
    }
  }
}

function compareOperationAuthz(prevOp, nextOp, pathKey, methodKey, violations) {
  const pa = prevOp['x-truthsrc-authz'];
  const na = nextOp['x-truthsrc-authz'];
  if (!pa || !na) return;
  if (pa.mode === 'public' && na.mode !== 'public') {
    violations.push({
      code: 'V2_OPENAPI_AUTHZ_TIGHTENED',
      path: pathKey,
      method: methodKey,
      detail: `${methodKey.toUpperCase()} ${pathKey}: authz tightened from public to "${na.mode}"`,
    });
  }
  const nextRoles = new Set(na.allowedRoles ?? []);
  const removedRoles = (pa.allowedRoles ?? []).filter(r => !nextRoles.has(r));
  if (removedRoles.length > 0 && na.mode !== 'public') {
    violations.push({
      code: 'V2_OPENAPI_AUTHZ_TIGHTENED',
      path: pathKey,
      method: methodKey,
      detail: `${methodKey.toUpperCase()} ${pathKey}: allowedRoles removed ${removedRoles.join(', ')}`,
    });
  }
}

function compareSingleOperation(prevOp, nextOp, ctx) {
  const { pathKey, methodKey, violations } = ctx;
  compareOperationParams(prevOp, nextOp, pathKey, methodKey, violations);
  compareOperationAuthz(prevOp, nextOp, pathKey, methodKey, violations);

  const prevBody = prevOp.requestBody?.content?.['application/json']?.schema;
  const nextBody = nextOp.requestBody?.content?.['application/json']?.schema;
  if (prevBody && nextBody) {
    compareRequestSchemas(prevBody, nextBody, ctx);
  }

  const prevResp = prevOp.responses?.['200']?.content?.['application/json']?.schema;
  const nextResp = nextOp.responses?.['200']?.content?.['application/json']?.schema;
  if (prevResp && nextResp) {
    compareResponseSchemas(prevResp, nextResp, ctx, '');
  }
}

function comparePathMethods(pathKey, prevMethods, nextMethods, docCtx) {
  const { prevDoc, nextDoc, violations } = docCtx;
  for (const [methodKey, prevOp] of Object.entries(prevMethods)) {
    const nextOp = nextMethods[methodKey];
    if (!nextOp) {
      violations.push({
        code: 'V2_OPENAPI_OPERATION_REMOVED',
        path: pathKey,
        method: methodKey,
        detail: `HTTP operation "${methodKey.toUpperCase()} ${pathKey}" was removed`,
      });
      continue;
    }
    compareSingleOperation(prevOp, nextOp, { prevDoc, nextDoc, pathKey, methodKey, violations });
  }
}

/**
 * Detect backward-incompatible HTTP contract changes between baseline and candidate OpenAPI 3.1 docs.
 */
export function checkOpenApiCompatibility(prevDoc, nextDoc) {
  const violations = [];
  const prevPaths = prevDoc?.paths ?? {};
  const nextPaths = nextDoc?.paths ?? {};
  const docCtx = { prevDoc, nextDoc, violations };

  for (const [pathKey, prevMethods] of Object.entries(prevPaths)) {
    const nextMethods = nextPaths[pathKey];
    if (!nextMethods) {
      violations.push({
        code: 'V2_OPENAPI_PATH_REMOVED',
        path: pathKey,
        detail: `HTTP path "${pathKey}" was removed`,
      });
      continue;
    }
    comparePathMethods(pathKey, prevMethods, nextMethods, docCtx);
  }

  return {
    compatible: violations.length === 0,
    prevPathCount: Object.keys(prevPaths).length,
    nextPathCount: Object.keys(nextPaths).length,
    violations,
  };
}

function compareAsyncPayloadFields(prevMsg, nextMsg, ctx) {
  const { prevDoc, nextDoc, channelKey, msgKey, violations } = ctx;
  const prevPayload = resolveSchemaRef(prevMsg.payload, prevDoc);
  const nextPayload = resolveSchemaRef(nextMsg.payload, nextDoc);
  const prevProps = prevPayload.properties ?? {};
  const nextProps = nextPayload.properties ?? {};
  const prevReq = new Set(prevPayload.required ?? []);
  const nextReq = new Set(nextPayload.required ?? []);

  for (const [field, pSchema] of Object.entries(prevProps)) {
    const nSchema = nextProps[field];
    if (!nSchema) {
      violations.push({
        code: 'V2_ASYNCAPI_FIELD_REMOVED',
        channel: channelKey,
        message: msgKey,
        field,
        detail: `AsyncAPI "${msgKey}.${field}" was removed from channel "${channelKey}"`,
      });
      continue;
    }
    const pt = normalizeSchemaType(pSchema);
    const nt = normalizeSchemaType(nSchema);
    if (pt !== nt) {
      violations.push({
        code: 'V2_ASYNCAPI_FIELD_TYPE_CHANGED',
        channel: channelKey,
        message: msgKey,
        field,
        detail: `AsyncAPI "${msgKey}.${field}" type changed from "${pt}" to "${nt}"`,
      });
    }
    if (prevReq.has(field) && (!nextReq.has(field) || isNullableSchema(nSchema))) {
      violations.push({
        code: 'V2_ASYNCAPI_FIELD_MADE_OPTIONAL',
        channel: channelKey,
        message: msgKey,
        field,
        detail: `AsyncAPI "${msgKey}.${field}" changed from required to optional/nullable`,
      });
    }
  }
}

function compareChannelMessages(channelKey, prevCh, nextCh, docCtx) {
  const { prevDoc, nextDoc, violations } = docCtx;
  for (const [msgKey, prevMsg] of Object.entries(prevCh.messages ?? {})) {
    const nextMsg = nextCh.messages?.[msgKey];
    if (!nextMsg) {
      violations.push({
        code: 'V2_ASYNCAPI_MESSAGE_REMOVED',
        channel: channelKey,
        message: msgKey,
        detail: `AsyncAPI message "${msgKey}" on channel "${channelKey}" was removed`,
      });
      continue;
    }
    compareAsyncPayloadFields(prevMsg, nextMsg, { prevDoc, nextDoc, channelKey, msgKey, violations });
  }
}

/**
 * Detect backward-incompatible event/MQ contract changes between baseline and candidate AsyncAPI 3.0 docs.
 */
export function checkAsyncApiCompatibility(prevDoc, nextDoc) {
  const violations = [];
  const prevChannels = prevDoc?.channels ?? {};
  const nextChannels = nextDoc?.channels ?? {};
  const docCtx = { prevDoc, nextDoc, violations };

  for (const [channelKey, prevCh] of Object.entries(prevChannels)) {
    const nextCh = nextChannels[channelKey];
    if (!nextCh) {
      violations.push({
        code: 'V2_ASYNCAPI_CHANNEL_REMOVED',
        channel: channelKey,
        detail: `AsyncAPI channel "${channelKey}" was removed`,
      });
      continue;
    }
    compareChannelMessages(channelKey, prevCh, nextCh, docCtx);
  }

  return {
    compatible: violations.length === 0,
    prevChannelCount: Object.keys(prevChannels).length,
    nextChannelCount: Object.keys(nextChannels).length,
    violations,
  };
}

function writeJsonFile(outPath, payload) {
  const abs = resolve(outPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return abs;
}

function resolveCanonicalFilePath(canonicalFile, rootDir) {
  let resolvedCanonical = canonicalFile ? resolve(canonicalFile) : null;
  if (!resolvedCanonical && rootDir) {
    const candidate = resolve(rootDir, '.truthsrc/canonical-v2.json');
    if (existsSync(candidate)) resolvedCanonical = candidate;
  }
  if (!resolvedCanonical || !existsSync(resolvedCanonical)) {
    throw new Error('api-contracts-v2 requires --canonical <canonical-v2.json> (or --root <dir> with .truthsrc/canonical-v2.json)');
  }
  return resolvedCanonical;
}

function checkBaselineCompatibility(baselinePath, candidate, checker) {
  if (!baselinePath) return null;
  const prev = JSON.parse(readFileSync(resolve(baselinePath), 'utf8'));
  return checker(prev, candidate);
}

export function runApiContractsV2({
  canonicalFile = null,
  rootDir = null,
  outOpenApi = null,
  outAsyncApi = null,
  baselineOpenApi = null,
  baselineAsyncApi = null,
} = {}) {
  const resolvedCanonical = resolveCanonicalFilePath(canonicalFile, rootDir);
  const canonicalV2 = JSON.parse(readFileSync(resolvedCanonical, 'utf8'));
  const openapi = buildOpenApiV2(canonicalV2);
  const asyncapi = buildAsyncApiV2(canonicalV2);

  const writtenOpenApi = outOpenApi ? writeJsonFile(outOpenApi, openapi) : null;
  const writtenAsyncApi = outAsyncApi ? writeJsonFile(outAsyncApi, asyncapi) : null;

  const openapiCompat = checkBaselineCompatibility(baselineOpenApi, openapi, checkOpenApiCompatibility);
  const asyncapiCompat = checkBaselineCompatibility(baselineAsyncApi, asyncapi, checkAsyncApiCompatibility);

  const passed = (openapiCompat?.compatible ?? true) && (asyncapiCompat?.compatible ?? true);

  return {
    schemaVersion: 'co-arising.api-contracts-v2/v1',
    passed,
    system: canonicalV2.system ?? null,
    context: canonicalV2.context ?? null,
    canonicalSha256: canonicalV2.canonicalSha256 ?? null,
    openapiSummary: {
      version: openapi.openapi,
      pathCount: Object.keys(openapi.paths).length,
      schemaCount: Object.keys(openapi.components.schemas).length,
      outFile: writtenOpenApi,
    },
    asyncapiSummary: {
      version: asyncapi.asyncapi,
      channelCount: Object.keys(asyncapi.channels).length,
      operationCount: Object.keys(asyncapi.operations).length,
      outFile: writtenAsyncApi,
    },
    compatibility: {
      openapi: openapiCompat,
      asyncapi: asyncapiCompat,
    },
  };
}

export function renderApiContractsV2Human(res) {
  const lines = [
    `[${res.passed ? 'PASS' : 'FAIL'}] co-arising 2.0 api-contracts-v2 (${res.system}/${res.context})`,
    `  OpenAPI 3.1  : ${res.openapiSummary.pathCount} paths, ${res.openapiSummary.schemaCount} schemas${res.openapiSummary.outFile ? ` -> ${res.openapiSummary.outFile}` : ''}`,
    `  AsyncAPI 3.0 : ${res.asyncapiSummary.channelCount} channels, ${res.asyncapiSummary.operationCount} operations${res.asyncapiSummary.outFile ? ` -> ${res.asyncapiSummary.outFile}` : ''}`,
  ];
  if (res.compatibility.openapi) {
    const c = res.compatibility.openapi;
    lines.push(`  OpenAPI Compat  : ${c.compatible ? 'PASS' : `FAIL (${c.violations.length} breaking)`}`);
    for (const v of c.violations) lines.push(`    - [${v.code}] ${v.detail}`);
  }
  if (res.compatibility.asyncapi) {
    const c = res.compatibility.asyncapi;
    lines.push(`  AsyncAPI Compat : ${c.compatible ? 'PASS' : `FAIL (${c.violations.length} breaking)`}`);
    for (const v of c.violations) lines.push(`    - [${v.code}] ${v.detail}`);
  }
  return lines.join('\n');
}
