// Saga participant compile gate (Barry model 2026-12-11): no participant
// runtime template; the participant IS the cluster-sharding aggregate
// entity, adapter only wires it in. Pin = command->event persisted,
// dispatch = event fold into state. Duplicate phase commands answer
// AlreadyApplied via the generated guard (L2). Several roles per aggregate.
// A saga declaring `args` gets generated SagaDefinition + strict
// PhasePort adapter + reconciliation; wiring metadata must then be
// complete, fail-closed: context, reservation, entity, direction, per-phase
// expects (REFERENCES to aggregate events, reconciled with produces,
// never a second definition), reconcileOn subset (handler subscription
// derived from it). Boundary (17:25 + 18:28): protocol command carries
// TxContext[Payload] whole; domain params/event/state carry the domain
// reservation (transactionId + reservation: Payload, reservations declared
// Map[String, Payload]) with no TxContext dependency. Declared
// command/event fields = transactionId + payload fields exactly.
// Reconciliation columns map from real event fields; explicit handler
// binding is a declared override naming its handler, never silent.
// Receipt paradigm (Barry 2026-12-11 late): each phase receipt is
// persisted evidence built events => receipt by a generated helper
// (fromEvents, full info) or after-the-fact confirmation
// (fromConfirmation, may carry less, same type). A phase may declare
// receipt: { fields: [...] } to narrow which payload fields the
// receipt exposes; absent declaration defaults to the reconciliation
// business columns. Fields must be real context payload fields.
export const SAGA_PARTICIPANT_PHASES = ['prepare', 'confirm', 'cancel'];
export const TX_ID_SLOT = 'transactionId';
export const RESERVATION_KINDS = new Set(['map', 'sequence', 'optional', 'string']);

function phaseCommandRef(raw) {
  if (typeof raw === 'string') return { aggregate: null, command: raw };
  if (raw && typeof raw === 'object') {
    return { aggregate: raw.aggregate ?? null, command: raw.command ?? raw.name ?? null };
  }
  return { aggregate: null, command: null };
}
function splitCommandRef(ref) {
  let { aggregate, command } = ref;
  if (typeof command === 'string' && command.includes('.')) {
    const dot = command.indexOf('.');
    aggregate = aggregate ?? command.slice(0, dot);
    command = command.slice(dot + 1);
  }
  return { aggregate, command };
}
/**
 * Normalize + validate saga.participants declarations against the
 * aggregate registry. pushError(code, message) records a compile
 * diagnostic. Returns normalized participants:
 * [{ name, aggregate, prepare: {command}, confirm: {command}|null,
 *    cancel: {command}|null }]
 */
function typeKey(rt) {
  if (!rt || typeof rt !== 'object') return 'unknown';
  const base = `${rt.kind}:${rt.typeName ?? ''}:${rt.scale ?? ''}`;
  if (rt.kind === 'map') return `${base}[${typeKey(rt.key)},${typeKey(rt.value)}]`;
  if (rt.kind === 'sequence' || rt.kind === 'optional') return `${base}[${typeKey(rt.element)}]`;
  if (rt.kind === 'record') {
    return `${base}{${Object.entries(rt.fields ?? {}).map(([n, t]) => `${n}=${typeKey(t)}`).join(',')}}`;
  }
  return base;
}

const SCALAR_KINDS = new Set(['string', 'int', 'decimal', 'bool']);

/** Command/event fields must be exactly transactionId + context payload. */
function checkContextLineage({ label, fields, payloadFields, pushError }) {
  const expected = [{ name: TX_ID_SLOT, resolvedType: { kind: 'string', typeName: 'String' } },
    ...payloadFields];
  const actualByName = new Map((fields ?? []).map(f => [f.name, f]));
  const problems = [];
  for (const exp of expected) {
    const act = actualByName.get(exp.name);
    if (!act) problems.push(`missing field "${exp.name}"`);
    else if (typeKey(act.resolvedType) !== typeKey(exp.resolvedType)) {
      problems.push(`field "${exp.name}" type ${typeKey(act.resolvedType)} != context type ${typeKey(exp.resolvedType)}`);
    }
  }
  for (const act of fields ?? []) {
    if (!expected.some(e => e.name === act.name)) problems.push(`unexpected field "${act.name}" outside the context`);
  }
  if (problems.length > 0) {
    pushError('V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
      `${label}: context lineage broken (${problems.join('; ')}); `
      + 'declared participant command/event fields must be exactly transactionId + the declared payload fields (command wraps them in TxContext[Payload], event carries them as reservation: Payload)');
    return false;
  }
  return true;
}

function validateExpectedEvents({ saga, label, aggregateName, agg, phase, cmd, rawObj, pushError, complete }) {
  const produces = [...(cmd.produces ?? [])];
  let expects = rawObj.expects ?? null;
  if (expects == null) {
    if (complete) {
      pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
        `saga "${saga.name}" ${label} ${phase} command "${aggregateName}.${cmd.name}" must declare expects: `
        + 'the domain events this phase is expected to produce (references to aggregate events)');
      return null;
    }
    return {};
  }
  expects = (Array.isArray(expects) ? expects : [expects]).map(String);
  const eventByName = new Map((agg.events ?? []).map(e => [e.name, e]));
  let ok = true;
  for (const evName of expects) {
    if (!eventByName.has(evName)) {
      pushError('V2_SAGA_PARTICIPANT_EXPECTED_EVENT_UNKNOWN',
        `saga "${saga.name}" ${label} ${phase} expects event "${evName}" which aggregate "${aggregateName}" does not define; `
        + 'expects references aggregate-defined events, it never redefines them');
      ok = false;
    }
  }
  const expectsSet = new Set(expects);
  const producesSet = new Set(produces);
  if (expectsSet.size !== producesSet.size || [...expectsSet].some(e => !producesSet.has(e))) {
    pushError('V2_SAGA_PARTICIPANT_EXPECTED_EVENT_MISMATCH',
      `saga "${saga.name}" ${label} ${phase} command "${aggregateName}.${cmd.name}" expects [${expects.join(', ')}] `
      + `but the command produces [${produces.join(', ')}]; the wiring metadata must reconcile with the slice produces`);
    ok = false;
  }
  let reconcileOn = rawObj.reconcileOn ?? null;
  if (reconcileOn == null) reconcileOn = [...expects];
  else {
    reconcileOn = (Array.isArray(reconcileOn) ? reconcileOn : [reconcileOn]).map(String);
    for (const evName of reconcileOn) {
      if (!expectsSet.has(evName)) {
        pushError('V2_SAGA_PARTICIPANT_RECONCILE_ON_INVALID',
          `saga "${saga.name}" ${label} ${phase} reconcileOn "${evName}" is not in expects [${expects.join(', ')}]; `
          + 'reconciliation consumes a subset of the expected events');
        ok = false;
      }
    }
  }
  return ok ? { expects, reconcileOn, eventByName } : null;
}

/** Receipt field narrowing (optional): declared fields must be real
 * context payload fields — the receipt never invents exposure. */
function validateReceiptFields({ saga, label, phase, rawObj, payloadFields, pushError }) {
  const raw = rawObj.receipt?.fields ?? null;
  if (raw == null) return null;
  const declared = (Array.isArray(raw) ? raw : [raw]).map(String);
  const payloadNames = new Set((payloadFields ?? []).map(f => f.name));
  let ok = true;
  for (const f of declared) {
    if (!payloadNames.has(f)) {
      pushError('V2_SAGA_RECEIPT_FIELD_UNKNOWN',
        `saga "${saga.name}" ${label} ${phase} receipt field "${f}" is not a field of the `
        + 'declared context payload; receipt fields narrow real event/context fields, '
        + 'they never redefine them');
      ok = false;
    }
  }
  return ok ? declared : null;
}

function resolvePhaseCommand({ saga, label, aggregateName, agg, phase, rawRef, pushError, payloadFields, complete }) {
  const ref = splitCommandRef(phaseCommandRef(rawRef));
  if (ref.aggregate && ref.aggregate !== aggregateName) {
    pushError('V2_SAGA_PARTICIPANT_UNKNOWN_COMMAND',
      `saga "${saga.name}" ${label} ${phase} command "${ref.aggregate}.${ref.command}" is not on participant aggregate "${aggregateName}"`);
    return null;
  }
  const cmd = (agg.commands ?? []).find(c => c.name === ref.command);
  if (!cmd) {
    pushError('V2_SAGA_PARTICIPANT_UNKNOWN_COMMAND',
      `saga "${saga.name}" ${label} ${phase} references undeclared command "${aggregateName}.${ref.command}"`);
    return null;
  }
  if (!(cmd.parameters ?? []).some(param => param.name === TX_ID_SLOT)) {
    pushError('V2_SAGA_PARTICIPANT_TXID_SLOT_MISSING',
      `saga "${saga.name}" ${label} ${phase} command "${aggregateName}.${cmd.name}" has no ${TX_ID_SLOT} slot: `
      + 'a participant command must carry the transactionId idempotency key');
    return null;
  }
  const rawObj = (rawRef && typeof rawRef === 'object') ? rawRef : {};
  const validated = validateExpectedEvents({
    saga, label, aggregateName, agg, phase, cmd, rawObj, pushError, complete,
  });
  if (validated == null) return null;
  const entry = { command: cmd.name };
  const receiptFields = validateReceiptFields({ saga, label, phase, rawObj, payloadFields, pushError });
  if (receiptFields) entry.receiptFields = receiptFields;
  if (!validated.expects) return entry;
  entry.expects = validated.expects;
  entry.reconcileOn = validated.reconcileOn;
  if (payloadFields) {
    checkContextLineage({
      label: `saga "${saga.name}" ${label} ${phase} command "${aggregateName}.${cmd.name}"`,
      fields: cmd.parameters, payloadFields, pushError,
    });
    for (const evName of validated.expects) {
      checkContextLineage({
        label: `saga "${saga.name}" ${label} ${phase} expected event "${aggregateName}.${evName}"`,
        fields: validated.eventByName.get(evName)?.fields, payloadFields, pushError,
      });
    }
  }
  return entry;
}

function checkScalarFields({ saga, label, fields, pushError }) {
  for (const f of fields ?? []) {
    if (!SCALAR_KINDS.has(f.resolvedType?.kind)) { pushError('V2_SAGA_ARGS_FIELD_UNSUPPORTED',
      `saga "${saga.name}" ${label} field "${f.name}" has type kind "${f.resolvedType?.kind}"; saga args/context fields must be scalar (String/Int/Decimal/Bool)`); }
  }
}

function participantContext({ saga, label, raw, complete, voMap, pushError }) {
  if (raw.context == null && !complete) return null;
  const ctxVo = raw.context ? voMap.get(raw.context) : null;
  if (!ctxVo) {
    pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
      `saga "${saga.name}" ${label} context "${raw.context ?? ''}" is not a declared valueObject; `
      + 'declare the TxContext payload type so command/event lineage can be checked by type');
    return null;
  }
  checkScalarFields({ saga, label: `${label} context`, fields: ctxVo.fields, pushError });
  return ctxVo.fields ?? [];
}

function participantReservation({ saga, label, raw, agg, aggregateName, complete, pushError }) {
  // Renamed 2026-12-12 (Barry): zone -> reservation; old declarations fail loudly.
  if (raw.zone != null) {
    pushError('V2_SAGA_PARTICIPANT_ZONE_RENAMED', `saga "${saga.name}" ${label} declares "zone: ${raw.zone}"; rename the slot to "reservation: ${raw.zone}"`);
    return {};
  }
  if (raw.reservation == null && !complete) return {};
  const reservationsField = (agg.stateFields ?? []).find(f => f.name === raw.reservation);
  if (!reservationsField || reservationsField.resolvedType?.kind !== 'map') {
    pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
      `saga "${saga.name}" ${label} reservations "${raw.reservation ?? ''}" is not a Map state field on aggregate "${aggregateName}"; `
      + 'declare the reservation state field for this role');
    return {};
  }
  // Truth/canonical/generated alignment (Barry 2026-12-11 18:28): the
  // reservations set stores the domain reservation: Map[String, ContextPayload].
  if (raw.context) {
    const zt = reservationsField.resolvedType;
    if (zt.key?.kind !== 'string' || zt.value?.typeName !== raw.context) {
      pushError('V2_SAGA_PARTICIPANT_RESERVATION_TYPE_MISMATCH',
        `saga "${saga.name}" ${label} reservations "${raw.reservation}" on aggregate "${aggregateName}" is declared `
        + `${reservationsField.type ?? 'Map'}; the reservations set stores the domain reservation, declare it `
        + `Map[String, ${raw.context}] so truth, canonical and generated state agree`);
    }
  }
  return { reservation: raw.reservation };
}

function participantDirection({ saga, label, raw, complete, pushError }) {
  if (raw.direction == null && !complete) return {};
  if (!['out', 'in'].includes(raw.direction)) {
    pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
      `saga "${saga.name}" ${label} direction "${raw.direction ?? ''}" must be "out" or "in" (reconciliation fixed column)`);
    return {};
  }
  return { direction: raw.direction };
}

function participantEntity({ saga, label, raw, complete, argsVo, argsFields, pushError }) {
  if (raw.entity == null && !complete) return {};
  if (!raw.entity || (argsVo && !argsFields.has(raw.entity))) {
    pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
      `saga "${saga.name}" ${label} entity "${raw.entity ?? ''}" is not a field of saga args "${saga.args}"; `
      + 'declare which args field names the aggregate instance');
    return {};
  }
  return { entity: raw.entity };
}

function participantContextFrom({ saga, label, raw, payloadFields, argsFields, pushError }) {
  const contextFrom = (raw.contextFrom && typeof raw.contextFrom === 'object') ? raw.contextFrom : {};
  const resolvedFrom = {};
  for (const f of payloadFields) {
    const source = contextFrom[f.name] ?? f.name;
    const argsField = argsFields.get(source);
    if (!argsField) {
      pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
        `saga "${saga.name}" ${label} context field "${f.name}" has no source in saga args `
        + `(looked for args field "${source}"); declare contextFrom: { ${f.name}: <argsField> }`);
    } else if (typeKey(argsField.resolvedType) !== typeKey(f.resolvedType)) {
      pushError('V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
        `saga "${saga.name}" ${label} context field "${f.name}" type ${typeKey(f.resolvedType)} `
        + `!= args field "${source}" type ${typeKey(argsField.resolvedType)}`);
    } else resolvedFrom[f.name] = source;
  }
  return resolvedFrom;
}

function normalizeParticipant({ saga, raw, aggByName, complete, argsVo, argsFields, voMap, pushError }) {
  const name = raw?.name ?? raw?.role ?? null;
  if (!name) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" participant declaration is missing a name (role, e.g. transferOut)`);
    return null;
  }
  const label = `participant "${name}"`;
  const aggregateName = raw.aggregate ?? null;
  const agg = aggregateName ? aggByName.get(aggregateName) : null;
  if (!agg) {
    pushError('V2_SAGA_PARTICIPANT_UNKNOWN_AGGREGATE',
      `saga "${saga.name}" ${label} references undeclared aggregate "${aggregateName}"`);
    return null;
  }
  const entry = { name, aggregate: aggregateName, prepare: null, confirm: null, cancel: null };
  const payloadFields = participantContext({ saga, label, raw, complete, voMap, pushError });
  if (payloadFields) entry.context = raw.context;
  Object.assign(entry,
    participantReservation({ saga, label, raw, agg, aggregateName, complete, pushError }),
    participantDirection({ saga, label, raw, complete, pushError }),
    participantEntity({ saga, label, raw, complete, argsVo, argsFields, pushError }));
  if (payloadFields && argsVo) {
    entry.contextFrom = participantContextFrom({ saga, label, raw, payloadFields, argsFields, pushError });
  }
  for (const phase of SAGA_PARTICIPANT_PHASES) {
    if (raw[phase] == null) {
      if (phase === 'prepare' || complete) {
        pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
          `saga "${saga.name}" ${label} must declare a ${phase} command on aggregate "${aggregateName}"`
          + (complete ? ' (generated definition requires all three TCC phases)' : ''));
      }
      continue;
    }
    entry[phase] = resolvePhaseCommand({
      saga, label, aggregateName, agg, phase, rawRef: raw[phase], pushError, payloadFields, complete,
    });
  }
  return entry;
}

export function normalizeSagaParticipants(saga, aggByName, pushError, voMap = new Map()) {
  const rawList = saga.participants ?? [];
  if (!Array.isArray(rawList)) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" participants must be a list of participant declarations`);
    return [];
  }
  // Declaring `args` requests generated definition/adapter/reconciliation;
  // then the wiring metadata must be complete, fail-closed.
  const complete = saga.args != null;
  const argsVo = complete ? voMap.get(saga.args) : null;
  if (complete && !argsVo) {
    pushError('V2_SAGA_ARGS_UNKNOWN',
      `saga "${saga.name}" args "${saga.args}" is not a declared valueObject`);
  }
  if (argsVo) checkScalarFields({ saga, label: 'args', fields: argsVo.fields, pushError });
  const argsFields = new Map((argsVo?.fields ?? []).map(f => [f.name, f]));
  return rawList
    .map(raw => normalizeParticipant({
      saga, raw, aggByName, complete, argsVo, argsFields, voMap, pushError,
    }))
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
    const field = (event.fields ?? []).find(f => f.name === from);
    if (!field) {
      pushError('V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN',
        `saga "${saga.name}" reconciliation column "${colName}" maps from field "${from}" `
        + `which does not exist on reconciled event "${event.name}" (participant "${participant}" ${phase}); `
        + 'business columns map from event/context fields that really exist');
      return null;
    }
    if (colType == null) colType = field.resolvedType;
    else if (typeKey(colType) !== typeKey(field.resolvedType)) {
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

// Saga defaults, single source (Barry 2026-12-12): version 1; maxRetries 3 /
// failIfOngoing mirror saga-core legacy StepExecutor. Applied once here;
// codegen never re-defaults. Strict has no retry slot (surfaced, Barry decides).
export const SAGA_DEFAULTS = Object.freeze({ version: 1, maxRetries: 3, recovery: 'failIfOngoing', reconciliationBinding: 'derived' });

/** Definition-level metadata (resilience/errorRules/preCheck/onResult). */
function normalizeSagaDefinitionMeta(saga, voMap, pushError) {
  if (saga.args == null) return null;
  const argsVo = voMap.get(saga.args);
  const argsFields = new Map((argsVo?.fields ?? []).map(f => [f.name, f]));
  const r = saga.resilience ?? {};
  // timeoutPerAttemptSeconds absence is preserved (not defaulted here):
  // bindings sagaTimeoutSeconds, then the generator default, apply at
  // emission (Barry 2026-12-11 late). A declared value must be valid.
  const resilience = {
    maxRetries: Number.isInteger(r.maxRetries) ? r.maxRetries : SAGA_DEFAULTS.maxRetries,
    ...(r.timeoutPerAttemptSeconds != null
      ? { timeoutPerAttemptSeconds: r.timeoutPerAttemptSeconds } : {}),
    recovery: r.recovery ?? SAGA_DEFAULTS.recovery,
  };
  if (resilience.maxRetries < 0
    || (resilience.timeoutPerAttemptSeconds != null
      && !(typeof resilience.timeoutPerAttemptSeconds === 'number'
        && Number.isFinite(resilience.timeoutPerAttemptSeconds)
        && resilience.timeoutPerAttemptSeconds > 0))
    || !['retryIfOngoing', 'failIfOngoing'].includes(resilience.recovery)) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" resilience must declare maxRetries >= 0, timeoutPerAttemptSeconds > 0, recovery retryIfOngoing|failIfOngoing`);
  }
  return {
    version: Number.isInteger(saga.version) ? saga.version : SAGA_DEFAULTS.version,
    args: saga.args,
    resilience,
    errorRules: { nonRetryable: (saga.errorRules?.nonRetryable ?? []).map(String) },
    preCheck: normalizePreCheck({ saga, argsFields, pushError }),
    onResult: typeof saga.onResult === 'string' ? saga.onResult : null,
  };
}

function exprReferencesTxId(expr) {
  if (!expr || typeof expr !== 'object') return false;
  if (expr.kind === 'var' && expr.name === TX_ID_SLOT) return true;
  if (expr.kind === 'member' && expr.field === TX_ID_SLOT) return true;
  return Object.values(expr).some(v => (Array.isArray(v)
    ? v.some(exprReferencesTxId)
    : exprReferencesTxId(v)));
}

/**
 * Reservations recorded by one event fold: state fields whose fold
 * assignment records the transactionId (as map index or as value).
 * Returns [{ reservations, kind }] with kind from the state field type.
 */
export function reservationsRecordedByFold(agg, fold) {
  const reservations = [];
  const fieldByName = new Map((agg.stateFields ?? []).map(f => [f.name, f]));
  for (const assign of fold?.assignments ?? []) {
    const segs = assign.target?.segments ?? [];
    let fieldName = null;
    if (segs.length === 1) fieldName = segs[0];
    else if (segs.length > 1) fieldName = segs[1];
    if (!fieldName || !fieldByName.has(fieldName)) continue;
    const recordsTx = exprReferencesTxId(assign.target?.index)
      || exprReferencesTxId(assign.value);
    if (recordsTx && !reservations.some(z => z.reservations === fieldName)) {
      reservations.push({ reservations: fieldName, kind: fieldByName.get(fieldName).resolvedType?.kind ?? null });
    }
  }
  return reservations;
}

/**
 * Fold gate: for every participant phase command, at least one
 * produced event must fold the txId into a valid state reservations.
 * pushError(code, message) records a compile diagnostic.
 */
function checkPhaseCommandFold({ saga, participant, agg, phase, foldByAggEvent, pushError }) {
  const ref = participant[phase];
  if (!ref) return;
  const cmd = (agg.commands ?? []).find(c => c.name === ref.command);
  if (!cmd) return;
  const reservations = (cmd.produces ?? []).flatMap(evName => {
    const fold = foldByAggEvent.get(`${agg.name}.${evName}`);
    return fold ? reservationsRecordedByFold(agg, fold) : [];
  });
  const label = `saga "${saga.name}" participant "${participant.name}" ${phase} command "${agg.name}.${cmd.name}"`;
  if (reservations.length === 0) {
    pushError('V2_SAGA_PARTICIPANT_TXID_NOT_FOLDED',
      `${label}: no produced event folds ${TX_ID_SLOT} into state; `
      + 'the fold must record the txId in the state reservations '
      + '(e.g. transferOut[transactionId] = reservation) so a duplicate prepare can answer AlreadyApplied');
    return;
  }
  if (participant.reservation && !reservations.some(z => z.reservations === participant.reservation)) {
    pushError('V2_SAGA_PARTICIPANT_RESERVATION_MISMATCH',
      `${label}: fold records txId into [${reservations.map(z => z.reservations).join(', ')}] but participant "${participant.name}" `
      + `declares reservations "${participant.reservation}"; the fold must record into the declared reservations for this role`);
  }
  for (const { reservations: fieldName, kind } of reservations) {
    if (!RESERVATION_KINDS.has(kind)) {
      pushError('V2_SAGA_PARTICIPANT_RESERVATION_INVALID',
        `${label}: reservations state field "${agg.name}.${fieldName}" has type kind "${kind}"; `
        + 'the reservations must be a Map/Seq/Optional/String state field that can answer whether a txId was seen');
    }
  }
}

export function checkSagaParticipantFolds(structures, eventFolds, pushError) {
  const aggByName = new Map((structures.aggregates ?? []).map(a => [a.name, a]));
  const foldByAggEvent = new Map(
    (eventFolds ?? []).map(f => [`${f.aggregate}.${f.event}`, f]),
  );
  for (const saga of structures.sagas ?? []) {
    for (const participant of saga.participants ?? []) {
      const agg = aggByName.get(participant.aggregate);
      if (!agg) continue;
      for (const phase of SAGA_PARTICIPANT_PHASES) {
        checkPhaseCommandFold({ saga, participant, agg, phase, foldByAggEvent, pushError });
      }
    }
  }
}

/** Reconciliation + definition metadata, normalized together. */
export function normalizeSagaWiring(saga, participants, aggByName, voMap, pushError) {
  return {
    reconciliation: normalizeSagaReconciliation(saga, participants, aggByName, pushError),
    definitionMeta: normalizeSagaDefinitionMeta(saga, voMap, pushError),
  };
}


