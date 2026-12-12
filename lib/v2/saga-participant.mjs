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
// Args/context fields may be nested value-object records to any
// depth (Barry 2026-12-12); collections/Map/Optional/exact records/
// recursive records fail closed (V2_SAGA_ARGS_FIELD_UNSUPPORTED).
// Receipt fields take a nested field whole or extract a leaf by
// path; reconciliation columns extract one scalar leaf by path.
// Recovery mode slot + mode-owned resilience: see saga-recovery.mjs
// (verified default vs idempotent retry; receipt fields are
// verified-only and rejected here in retry mode).
import {
  SAGA_PARTICIPANT_PHASES, resolveSagaFieldPath, sagaFieldScalaName, sagaRecoveryMode, typeKey,
} from './saga-recovery.mjs';

export { SAGA_PARTICIPANT_PHASES };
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
  if (sagaRecoveryMode(saga) === 'retry') {
    pushError('V2_SAGA_RECEIPT_MODE_MISMATCH',
      `saga "${saga.name}" ${label} ${phase} declares receipt fields but recovery is "retry": `
      + 'retry mode has no receipt (no codec, no query, no authorizer); '
      + 'remove the receipt declaration or switch to recovery: verified');
    return null;
  }
  const declared = (Array.isArray(raw) ? raw : [raw]).map(String);
  let ok = true;
  const scalaNames = new Map();
  for (const f of declared) {
    // A receipt field takes a payload field whole (a nested record
    // stays a record: recipient: Option[Recipient]) or extracts a
    // leaf by path (recipient.name -> recipientName). The path must
    // resolve inside the declared context payload.
    if (!resolveSagaFieldPath(payloadFields, f)) {
      pushError('V2_SAGA_RECEIPT_FIELD_UNKNOWN',
        `saga "${saga.name}" ${label} ${phase} receipt field "${f}" is not a field of the `
        + 'declared context payload; receipt fields narrow real event/context fields '
        + '(a nested leaf is named by path, e.g. recipient.name), they never redefine them');
      ok = false;
      continue;
    }
    const scalaName = sagaFieldScalaName(f);
    if (scalaNames.has(scalaName)) {
      pushError('V2_SAGA_RECEIPT_FIELD_UNKNOWN',
        `saga "${saga.name}" ${label} ${phase} receipt fields "${scalaNames.get(scalaName)}" and "${f}" `
        + `both generate receipt field "${scalaName}"; declare only one of them`);
      ok = false;
    } else scalaNames.set(scalaName, f);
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

/** Args/context field shapes the generated codec, lineage, receipt,
 * reconciliation and proto surfaces all carry: scalars and nested
 * value-object records to any depth (Barry 2026-12-12). Everything
 * else fails closed here, at compile time, naming the field path:
 * collections, Map, Optional, exact-type records (their JSON/proto
 * shape is the exact-type machinery, not a plain record) and
 * recursive self-reference (no finite codec or PO exists). */
function checkSupportedType({ saga, label, fieldPath, rt, ancestors, pushError }) {
  if (SCALAR_KINDS.has(rt?.kind)) return;
  const unsupported = reason => pushError('V2_SAGA_ARGS_FIELD_UNSUPPORTED',
    `saga "${saga.name}" ${label} field "${fieldPath}" ${reason}; saga args/context fields must be `
    + 'scalar (String/Int/Decimal/Bool) or nested value-object records of those');
  if (rt?.kind !== 'record') {
    unsupported(`has type kind "${rt?.kind}"`);
    return;
  }
  if (rt.exactForm) {
    unsupported(`is exact type "${rt.typeName}", not a plain value-object record`);
    return;
  }
  if (rt.cyclic || ancestors.includes(rt.typeName)) {
    unsupported(`is recursive (cyclic) through "${rt.typeName}"`);
    return;
  }
  const entries = Object.entries(rt.fields ?? {});
  if (!rt.typeName || entries.length === 0) {
    unsupported('is a record with no declared fields');
    return;
  }
  for (const [name, fieldType] of entries) {
    checkSupportedType({
      saga, label, fieldPath: `${fieldPath}.${name}`, rt: fieldType,
      ancestors: [...ancestors, rt.typeName], pushError,
    });
  }
}

function checkSupportedFields({ saga, label, rootName, fields, pushError }) {
  for (const f of fields ?? []) {
    checkSupportedType({
      saga, label, fieldPath: f.name, rt: f.resolvedType,
      ancestors: rootName ? [rootName] : [], pushError,
    });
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
  checkSupportedFields({ saga, label: `${label} context`, rootName: raw.context, fields: ctxVo.fields, pushError });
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
  // The entity slot names the aggregate instance: a String args field,
  // or a path to a String leaf inside a nested args record.
  const leaf = argsVo
    ? resolveSagaFieldPath([...argsFields.values()], raw.entity) : null;
  if (!raw.entity || (argsVo && leaf?.kind !== 'string')) {
    pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
      `saga "${saga.name}" ${label} entity "${raw.entity ?? ''}" is not a String field of saga args "${saga.args}"; `
      + 'declare which args field (or nested path, e.g. party.account) names the aggregate instance');
    return {};
  }
  return { entity: raw.entity };
}

function participantContextFrom({ saga, label, raw, payloadFields, argsFields, pushError }) {
  const contextFrom = (raw.contextFrom && typeof raw.contextFrom === 'object') ? raw.contextFrom : {};
  const resolvedFrom = {};
  for (const f of payloadFields) {
    const source = contextFrom[f.name] ?? f.name;
    // The source is an args field, or a path into a nested args
    // record (party.recipient); type identity is recursive (typeKey
    // walks nested record fields), so a drifted nested field fails.
    const sourceType = resolveSagaFieldPath([...argsFields.values()], source);
    if (!sourceType) {
      pushError('V2_SAGA_PARTICIPANT_INCOMPLETE',
        `saga "${saga.name}" ${label} context field "${f.name}" has no source in saga args `
        + `(looked for args field "${source}"); declare contextFrom: { ${f.name}: <argsField> }`);
    } else if (typeKey(sourceType) !== typeKey(f.resolvedType)) {
      pushError('V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE',
        `saga "${saga.name}" ${label} context field "${f.name}" type ${typeKey(f.resolvedType)} `
        + `!= args field "${source}" type ${typeKey(sourceType)}`);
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
  if (argsVo) checkSupportedFields({ saga, label: 'args', rootName: saga.args, fields: argsVo.fields, pushError });
  const argsFields = new Map((argsVo?.fields ?? []).map(f => [f.name, f]));
  return rawList
    .map(raw => normalizeParticipant({
      saga, raw, aggByName, complete, argsVo, argsFields, voMap, pushError,
    }))
    .filter(Boolean);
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
