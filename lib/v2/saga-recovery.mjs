// Saga recovery modes + definition-level wiring metadata (Barry
// 2026-12-12, two recovery modes): `recovery: verified|retry` on the
// saga declaration. Verified (the default — conservative: existing
// behavior, participants are own aggregates whose reservation state
// can be queried after the fact) runs the strict coordinator:
// reservation query + receipt paradigm + authorized Reconcile. Retry
// runs the idempotent-retry coordinator: no query, no receipt, no
// authorizer; the coordinator retries under a declared policy and the
// participant AlreadyApplied guard (both modes' foundation) applies
// the effect at most once. Retry-only declarations
// (resilience.maxRetries/backoff/recovery, errorRules, phase receipt
// fields) are compile errors in verified mode, never silently
// dropped. Split from saga-participant.mjs (participant compile gate)
// to keep both modules lean.
export const SAGA_PARTICIPANT_PHASES = ['prepare', 'confirm', 'cancel'];

/** Structural type identity for lineage/column drift checks. */
export function typeKey(rt) {
  if (!rt || typeof rt !== 'object') return 'unknown';
  const base = `${rt.kind}:${rt.typeName ?? ''}:${rt.scale ?? ''}`;
  if (rt.kind === 'map') return `${base}[${typeKey(rt.key)},${typeKey(rt.value)}]`;
  if (rt.kind === 'sequence' || rt.kind === 'optional') return `${base}[${typeKey(rt.element)}]`;
  if (rt.kind === 'record') {
    return `${base}{${Object.entries(rt.fields ?? {}).map(([n, t]) => `${n}=${typeKey(t)}`).join(',')}}`;
  }
  return base;
}

// Saga defaults, single source (Barry 2026-12-12): version 1; recovery
// verified (conservative default: existing strict behavior); retry
// maxRetries 3 mirrors saga-core legacy ResiliencePolicy; retry backoff
// fixed 1s is a generator default with no legacy equivalent (legacy
// initialRetryDelay was deployment config) — declared backoff wins.
// Applied once here; codegen never re-defaults.
export const SAGA_DEFAULTS = Object.freeze({
  version: 1,
  recoveryMode: 'verified',
  maxRetries: 3,
  retryBackoff: Object.freeze({ fixedSeconds: 1 }),
  reconciliationBinding: 'derived',
});

export const SAGA_RECOVERY_MODES = Object.freeze(['verified', 'retry']);

/** Declared recovery mode, defaulting to verified. An invalid declared
 * value is reported by normalizeSagaWiring; here it reads as verified so
 * downstream gates do not cascade secondary errors. */
/** Resolve a dotted field path (recipient.address.city) against a
 * field list, walking nested record fields. Returns the leaf
 * resolvedType, or null when any segment does not exist or an
 * intermediate segment is not a record. Shared by receipt fields,
 * reconciliation columns, contextFrom and entity so the path
 * semantics are stated once. */
export function resolveSagaFieldPath(fields, fieldPath) {
  const segments = String(fieldPath ?? '').split('.');
  if (segments.some(s => !s)) return null;
  let rt = (fields ?? []).find(f => f.name === segments[0])?.resolvedType ?? null;
  for (const seg of segments.slice(1)) {
    if (!rt || rt.kind !== 'record') return null;
    rt = rt.fields?.[seg] ?? null;
  }
  return rt;
}

/** Scala field name for a receipt path extraction:
 * recipient.address.city -> recipientAddressCity. */
export function sagaFieldScalaName(fieldPath) {
  return String(fieldPath).split('.')
    .map((seg, i) => (i === 0 ? seg : seg.charAt(0).toUpperCase() + seg.slice(1)))
    .join('');
}

export function sagaRecoveryMode(saga) {
  return saga?.recovery === 'retry' ? 'retry' : SAGA_DEFAULTS.recoveryMode;
}

function positiveSeconds(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/** Retry backoff declaration, minimal forms:
 * backoff: { fixedSeconds: n } | { exponential: { initialSeconds, factor, maxSeconds } } */
function normalizeBackoff({ saga, raw, pushError }) {
  if (raw == null) return { ...SAGA_DEFAULTS.retryBackoff };
  if (positiveSeconds(raw.fixedSeconds) && raw.exponential == null) {
    return { fixedSeconds: raw.fixedSeconds };
  }
  const e = raw.exponential;
  if (e && positiveSeconds(e.initialSeconds) && positiveSeconds(e.maxSeconds)
    && typeof e.factor === 'number' && Number.isFinite(e.factor) && e.factor >= 1
    && e.maxSeconds >= e.initialSeconds && raw.fixedSeconds == null) {
    return { exponential: { initialSeconds: e.initialSeconds, factor: e.factor, maxSeconds: e.maxSeconds } };
  }
  pushError('V2_SAGA_BACKOFF_INVALID',
    `saga "${saga.name}" resilience.backoff must be { fixedSeconds: >0 } or `
    + '{ exponential: { initialSeconds: >0, factor: >=1, maxSeconds: >= initialSeconds } }');
  return { ...SAGA_DEFAULTS.retryBackoff };
}

/** Definition-level metadata (recovery mode, resilience/errorRules/
 * preCheck/onResult). Resilience slots belong to the mode that consumes
 * them: timeoutPerAttemptSeconds is shared (binding chain); maxRetries/
 * backoff/resilience.recovery/errorRules are retry-only and compile
 * errors in verified mode. */
function verifiedResilience({ saga, r, timeout, pushError }) {
  const retryOnly = [
    ...(r.maxRetries != null ? ['resilience.maxRetries'] : []),
    ...(r.backoff != null ? ['resilience.backoff'] : []),
    ...(r.recovery != null ? ['resilience.recovery'] : []),
    ...(saga.errorRules != null ? ['errorRules'] : []),
  ];
  if (retryOnly.length > 0) {
    pushError('V2_SAGA_RESILIENCE_MODE_MISMATCH',
      `saga "${saga.name}" declares ${retryOnly.join(', ')} but recovery is "verified" `
      + '(the default): the verified coordinator never retries, it verifies '
      + '(reservation query + authorized Reconcile), so these slots would be '
      + 'silently dropped. Declare recovery: retry to consume them, or remove them; '
      + 'resilience.timeoutPerAttemptSeconds is shared by both modes');
  }
  return { resilience: { ...timeout } };
}

function retryResilience({ saga, r, timeout, pushError }) {
  if (r.maxRetries != null && !(Number.isInteger(r.maxRetries) && r.maxRetries >= 0)) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" resilience.maxRetries must be an integer >= 0`);
  }
  // Legacy resilience.recovery: retryIfOngoing is the retry mode's
  // inherent resume behavior; failIfOngoing contradicts the mode.
  if (r.recovery != null && r.recovery !== 'retryIfOngoing') {
    pushError('V2_SAGA_RESILIENCE_MODE_MISMATCH',
      `saga "${saga.name}" resilience.recovery "${r.recovery}" contradicts recovery: retry `
      + '(the retry coordinator always resumes and re-executes under the idempotency guard); '
      + 'declare resilience.recovery: retryIfOngoing or remove it');
  }
  return {
    resilience: {
      maxRetries: Number.isInteger(r.maxRetries) ? r.maxRetries : SAGA_DEFAULTS.maxRetries,
      ...timeout,
      backoff: normalizeBackoff({ saga, raw: r.backoff, pushError }),
      ...(r.recovery != null ? { recovery: r.recovery } : {}),
    },
    errorRules: { nonRetryable: (saga.errorRules?.nonRetryable ?? []).map(String) },
  };
}

function normalizeSagaDefinitionMeta(saga, voMap, pushError) {
  if (saga.args == null) return null;
  const argsVo = voMap.get(saga.args);
  const argsFields = new Map((argsVo?.fields ?? []).map(f => [f.name, f]));
  const mode = sagaRecoveryMode(saga);
  const r = saga.resilience ?? {};
  // timeoutPerAttemptSeconds absence is preserved (not defaulted here):
  // bindings sagaTimeoutSeconds, then the generator default, apply at
  // emission (Barry 2026-12-11 late). A declared value must be valid.
  if (r.timeoutPerAttemptSeconds != null && !positiveSeconds(r.timeoutPerAttemptSeconds)) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" resilience.timeoutPerAttemptSeconds must be > 0`);
  }
  const timeout = r.timeoutPerAttemptSeconds != null
    ? { timeoutPerAttemptSeconds: r.timeoutPerAttemptSeconds } : {};
  const { resilience, errorRules } = mode === 'verified'
    ? verifiedResilience({ saga, r, timeout, pushError })
    : retryResilience({ saga, r, timeout, pushError });
  return {
    version: Number.isInteger(saga.version) ? saga.version : SAGA_DEFAULTS.version,
    recovery: mode,
    args: saga.args,
    resilience,
    ...(errorRules ? { errorRules } : {}),
    preCheck: normalizePreCheck({ saga, argsFields, pushError }),
    onResult: typeof saga.onResult === 'string' ? saga.onResult : null,
  };
}

function preCheckPositive({ saga, check, argsFields, pushError }) {
  const f = argsFields.get(check.positive);
  if (!f || !['int', 'decimal'].includes(f.resolvedType?.kind)) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" preCheck positive "${check.positive}" is not a numeric args field`);
    return null;
  }
  return { positive: check.positive };
}

function preCheckDistinct({ saga, check, argsFields, pushError }) {
  const [a, b] = check.distinct.map(String);
  if (!argsFields.has(a) || !argsFields.has(b)) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" preCheck distinct [${a}, ${b}] must name args fields`);
    return null;
  }
  return { distinct: [a, b] };
}

function normalizePreCheckEntry({ saga, check, argsFields, pushError }) {
  if (check && typeof check === 'object' && typeof check.positive === 'string') {
    return preCheckPositive({ saga, check, argsFields, pushError });
  }
  if (check && typeof check === 'object' && Array.isArray(check.distinct) && check.distinct.length === 2) {
    return preCheckDistinct({ saga, check, argsFields, pushError });
  }
  pushError('V2_SAGA_PARTICIPANT_INVALID',
    `saga "${saga.name}" preCheck entry ${JSON.stringify(check)} is not a declared check (positive: <field> | distinct: [<field>, <field>])`);
  return null;
}

function normalizePreCheck({ saga, argsFields, pushError }) {
  return (saga.preCheck ?? [])
    .map(check => normalizePreCheckEntry({ saga, check, argsFields, pushError }))
    .filter(Boolean);
}

function reconciledEventList(participants, aggByName) {
  const out = [];
  for (const p of participants ?? []) {
    const agg = aggByName.get(p.aggregate);
    for (const phase of SAGA_PARTICIPANT_PHASES) {
      for (const evName of p[phase]?.reconcileOn ?? []) {
        const ev = (agg?.events ?? []).find(e => e.name === evName);
        if (ev) out.push({ participant: p.name, phase, event: ev });
      }
    }
  }
  return out;
}

function validateReconciliationColumn({ saga, col, reconciledEvents, pushError }) {
  const colName = col?.name ?? null;
  const from = col?.from ?? colName;
  if (!colName || !/^[A-Za-z][A-Za-z0-9_]*$/u.test(colName)) {
    pushError('V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
      `saga "${saga.name}" reconciliation column "${colName ?? ''}" is not a valid column name`);
    return null;
  }
  if (reconciledEvents.length === 0) {
    pushError('V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
      `saga "${saga.name}" reconciliation column "${colName}" declared but no participant reconcileOn events exist to source it from`);
    return null;
  }
  let colType = null;
  for (const { participant, phase, event } of reconciledEvents) {
    // A business column is one SQL column, so it extracts one scalar
    // leaf: `from` may be a path into a nested record
    // (recipient.address.city). A whole record has no column type
    // and fails closed with the path form as guidance.
    const leaf = resolveSagaFieldPath(event.fields, from);
    if (!leaf) {
      pushError('V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
        `saga "${saga.name}" reconciliation column "${colName}" maps from field "${from}" `
        + `which does not exist on reconciled event "${event.name}" (participant "${participant}" ${phase}); `
        + 'business columns map from event/context fields that really exist '
        + '(a nested record leaf is named by path, e.g. recipient.name)');
      return null;
    }
    if (!['string', 'int', 'decimal', 'bool'].includes(leaf.kind)) {
      pushError('V2_SAGA_RECONCILIATION_COLUMN_UNSUPPORTED',
        `saga "${saga.name}" reconciliation column "${colName}" maps from "${from}" `
        + `of kind "${leaf.kind}" on reconciled event "${event.name}" (participant "${participant}" ${phase}); `
        + 'a business column holds one scalar value, so extract a leaf by path '
        + `(e.g. from: ${from}.name) instead of mapping the whole record`);
      return null;
    }
    if (colType == null) colType = leaf;
    else if (typeKey(colType) !== typeKey(leaf)) {
      pushError('V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
        `saga "${saga.name}" reconciliation column "${colName}" field "${from}" type drifts across reconciled events`);
      return null;
    }
  }
  return { name: colName, from, resolvedType: colType };
}

// Reconciliation: fixed columns framework-owned (composite PK
// transactionId+role+phase = idempotent upsert); business columns are
// declared field mappings, validated; explicit binding names its handler.
function normalizeSagaReconciliation(saga, participants, aggByName, pushError) {
  const raw = saga.reconciliation ?? null;
  if (raw == null) return null;
  const binding = raw.binding ?? SAGA_DEFAULTS.reconciliationBinding;
  if (!['derived', 'explicit'].includes(binding)) {
    pushError('V2_SAGA_RECONCILIATION_BINDING_INVALID',
      `saga "${saga.name}" reconciliation binding "${binding}" must be "derived" (default, from participant metadata) or "explicit" (declared handler override)`);
    return null;
  }
  if (binding === 'explicit') {
    if (!raw.handler || typeof raw.handler !== 'string') {
      pushError('V2_SAGA_RECONCILIATION_BINDING_INVALID',
        `saga "${saga.name}" reconciliation binding is explicit but names no handler; `
        + 'an explicit override must declare its handler class, never silently replace the derived binding');
      return null;
    }
    return { binding, handler: raw.handler, columns: [] };
  }
  const reconciledEvents = reconciledEventList(participants, aggByName);
  const columns = (raw.columns ?? [])
    .map(col => validateReconciliationColumn({ saga, col, reconciledEvents, pushError }))
    .filter(Boolean);
  return { binding, columns };
}

/** Reconciliation + definition metadata, normalized together. */
export function normalizeSagaWiring(saga, participants, aggByName, voMap, pushError) {
  if (saga.recovery != null && !SAGA_RECOVERY_MODES.includes(saga.recovery)) {
    pushError('V2_SAGA_RECOVERY_MODE_INVALID',
      `saga "${saga.name}" recovery "${saga.recovery}" must be "verified" (query + receipt + `
      + 'authorized Reconcile; the default) or "retry" (idempotent retry under a declared policy, '
      + 'no query/receipt/authorizer)');
  }
  return {
    reconciliation: normalizeSagaReconciliation(saga, participants, aggByName, pushError),
    definitionMeta: normalizeSagaDefinitionMeta(saga, voMap, pushError),
  };
}
