// Saga participant compile gate (Barry model 2026-12-11, converged).
//
// There is no participant runtime template. The participant is a
// cluster-sharding aggregate entity; the saga adapter only wires the
// entity into the saga framework. Pin/dispatch live inside the
// aggregate and need no separate expression: command -> event
// persisted is the pin (not persisted = command never received), event
// fold into state is the dispatch. Prepare checks state for the txId:
// present -> AlreadyApplied, absent -> business event (e.g.
// TransferOutRequested, business language, not a generic Requested).
// One aggregate may play several participant roles (transfer-out /
// transfer-in) with flat parallel commands; the saga declaration wires
// participant -> prepare/confirm/cancel aggregate commands in metadata.
//
// Compile gate (truth compile time):
// - every participant phase command must carry a transactionId slot;
// - the fold of a produced event must record the txId into state
//   (the tx zone, e.g. transferOut[transactionId] = amount), and the
//   zone must be a state field that can answer "txId seen?".
// The generator prepends the AlreadyApplied check to the aggregate
// rule decide() for participant commands (see scala-domain.mjs).

export const SAGA_PARTICIPANT_PHASES = ['prepare', 'confirm', 'cancel'];
export const TX_ID_SLOT = 'transactionId';
const TX_ZONE_KINDS = new Set(['map', 'sequence', 'optional', 'string']);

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
function resolvePhaseCommand({ saga, label, aggregateName, agg, phase, rawRef, pushError }) {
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
  return { command: cmd.name };
}

export function normalizeSagaParticipants(saga, aggByName, pushError) {
  const rawList = saga.participants ?? [];
  if (!Array.isArray(rawList)) {
    pushError('V2_SAGA_PARTICIPANT_INVALID',
      `saga "${saga.name}" participants must be a list of participant declarations`);
    return [];
  }
  const normalized = [];
  for (const raw of rawList) {
    const name = raw?.name ?? raw?.role ?? null;
    if (!name) {
      pushError('V2_SAGA_PARTICIPANT_INVALID',
        `saga "${saga.name}" participant declaration is missing a name (role, e.g. transferOut)`);
      continue;
    }
    const label = `participant "${name}"`;
    const aggregateName = raw.aggregate ?? null;
    const agg = aggregateName ? aggByName.get(aggregateName) : null;
    if (!agg) {
      pushError('V2_SAGA_PARTICIPANT_UNKNOWN_AGGREGATE',
        `saga "${saga.name}" ${label} references undeclared aggregate "${aggregateName}"`);
      continue;
    }
    const entry = { name, aggregate: aggregateName, prepare: null, confirm: null, cancel: null };
    for (const phase of SAGA_PARTICIPANT_PHASES) {
      if (raw[phase] == null) {
        if (phase === 'prepare') {
          pushError('V2_SAGA_PARTICIPANT_INVALID',
            `saga "${saga.name}" ${label} must declare a prepare command on aggregate "${aggregateName}"`);
        }
        continue;
      }
      entry[phase] = resolvePhaseCommand({
        saga, label, aggregateName, agg, phase, rawRef: raw[phase], pushError,
      });
    }
    normalized.push(entry);
  }
  return normalized;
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
 * Tx zones recorded by one event fold: state fields whose fold
 * assignment records the transactionId (as map index or as value).
 * Returns [{ zone, kind }] with kind from the state field type.
 */
export function txZonesRecordedByFold(agg, fold) {
  const zones = [];
  const fieldByName = new Map((agg.stateFields ?? []).map(f => [f.name, f]));
  for (const assign of fold?.assignments ?? []) {
    const segs = assign.target?.segments ?? [];
    let zone = null;
    if (segs.length === 1) zone = segs[0];
    else if (segs.length > 1) zone = segs[1];
    if (!zone || !fieldByName.has(zone)) continue;
    const recordsTx = exprReferencesTxId(assign.target?.index)
      || exprReferencesTxId(assign.value);
    if (recordsTx && !zones.some(z => z.zone === zone)) {
      zones.push({ zone, kind: fieldByName.get(zone).resolvedType?.kind ?? null });
    }
  }
  return zones;
}

/**
 * Fold gate: for every participant phase command, at least one
 * produced event must fold the txId into a valid state tx zone.
 * pushError(code, message) records a compile diagnostic.
 */
function checkPhaseCommandFold({ saga, participant, agg, phase, foldByAggEvent, pushError }) {
  const ref = participant[phase];
  if (!ref) return;
  const cmd = (agg.commands ?? []).find(c => c.name === ref.command);
  if (!cmd) return;
  const zones = (cmd.produces ?? []).flatMap(evName => {
    const fold = foldByAggEvent.get(`${agg.name}.${evName}`);
    return fold ? txZonesRecordedByFold(agg, fold) : [];
  });
  const label = `saga "${saga.name}" participant "${participant.name}" ${phase} command "${agg.name}.${cmd.name}"`;
  if (zones.length === 0) {
    pushError('V2_SAGA_PARTICIPANT_TXID_NOT_FOLDED',
      `${label}: no produced event folds ${TX_ID_SLOT} into state; `
      + 'the fold must record the txId in the state tx zone '
      + '(e.g. transferOut[transactionId] = amount) so a duplicate prepare can answer AlreadyApplied');
    return;
  }
  for (const { zone, kind } of zones) {
    if (!TX_ZONE_KINDS.has(kind)) {
      pushError('V2_SAGA_PARTICIPANT_TX_ZONE_INVALID',
        `${label}: tx zone state field "${agg.name}.${zone}" has type kind "${kind}"; `
        + 'the tx zone must be a Map/Seq/Optional/String state field that can answer whether a txId was seen');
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

/**
 * Generator view: Map "<Aggregate>.<Command>" -> [{ zone, kind }] for
 * every participant phase command, derived from saga declarations +
 * event folds. Used to prepend the AlreadyApplied state check.
 */
function zonesForCommand(agg, cmd, foldByAggEvent) {
  return (cmd.produces ?? []).flatMap(evName => {
    const fold = foldByAggEvent.get(`${agg.name}.${evName}`);
    return fold ? txZonesRecordedByFold(agg, fold) : [];
  }).filter(z => TX_ZONE_KINDS.has(z.kind));
}

function* participantPhaseCommands(structures, aggByName) {
  for (const saga of structures.sagas ?? []) {
    for (const participant of saga.participants ?? []) {
      const agg = aggByName.get(participant.aggregate);
      if (!agg) continue;
      // Only prepare gets the AlreadyApplied state check: txId in the
      // zone means already prepared. For confirm/cancel, txId in the
      // zone is the precondition (commit/cancel closes and removes
      // it); their duplicate handling is the truth guard's business.
      const ref = participant.prepare;
      const cmd = ref ? (agg.commands ?? []).find(c => c.name === ref.command) : null;
      if (cmd) yield { agg, cmd };
    }
  }
}

export function deriveParticipantTxZones(canonicalV2) {
  const structures = canonicalV2.structures ?? {};
  const aggByName = new Map((structures.aggregates ?? []).map(a => [a.name, a]));
  const foldByAggEvent = new Map(
    (canonicalV2.eventFolds ?? []).map(f => [`${f.aggregate}.${f.event}`, f]),
  );
  const zonesByCommand = new Map();
  for (const { agg, cmd } of participantPhaseCommands(structures, aggByName)) {
    const key = `${agg.name}.${cmd.name}`;
    const existing = zonesByCommand.get(key) ?? [];
    for (const z of zonesForCommand(agg, cmd, foldByAggEvent)) {
      if (!existing.some(e => e.zone === z.zone)) existing.push(z);
    }
    if (existing.length > 0) zonesByCommand.set(key, existing);
  }
  return zonesByCommand;
}

/** Scala boolean: state tx zone already holds this transactionId. */
export function txZoneContainsScala({ zone, kind }) {
  return kind === 'string'
    ? `state.${zone} == p.${TX_ID_SLOT}`
    : `state.${zone}.contains(p.${TX_ID_SLOT})`;
}
