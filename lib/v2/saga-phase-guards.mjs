// Participant phase idempotency guards (L2, Barry 2026-12-12): the
// generated AlreadyApplied state guard at every participant phase
// command's decide entry. Derivation from the participant declaration
// plus Scala rendering for the three decide paths (single-branch
// rules, multi-branch rules, cloze/host delegation) live here so the
// polarity is stated once.
import { SAGA_PARTICIPANT_PHASES, TX_ID_SLOT, RESERVATION_KINDS, reservationsRecordedByFold } from './saga-participant.mjs';

/**
 * Participant phase idempotency guards (L2, Barry 2026-12-12):
 * idempotency is a state guard generated at every participant phase
 * command's decide entry, before any truth rule or handwritten cloze
 * runs. Polarity follows the reservation lifecycle, same as the
 * coordinator query: prepare answers AlreadyApplied when the
 * reservation is already held; confirm/cancel answer AlreadyApplied
 * when no reservation is held (the coordinator only sends them after
 * a confirmed prepare, so absence means the phase already closed the
 * reservation; no terminal set is kept). Returns Map
 * "<Aggregate>.<Command>" -> [{ phase, reservations, kind }].
 * The reservation set comes from the participant declaration; legacy
 * participants without a declared reservation fall back to the set
 * their produced event folds record the transactionId into. The fold
 * is never the source when a reservation is declared: confirm/cancel
 * folds remove the reservation (their EARS post still writes it back,
 * a known expression gap), so phase + declaration decide polarity.
 */
export const PARTICIPANT_ALREADY_APPLIED_REASON = 'PARTICIPANT_TXID_ALREADY_APPLIED';

function reservationsForCommand(agg, cmd, foldByAggEvent) {
  return (cmd.produces ?? []).flatMap(evName => {
    const fold = foldByAggEvent.get(`${agg.name}.${evName}`);
    return fold ? reservationsRecordedByFold(agg, fold) : [];
  }).filter(z => RESERVATION_KINDS.has(z.kind));
}

function declaredReservation(agg, participant) {
  if (!participant.reservation) return null;
  const field = (agg.stateFields ?? []).find(f => f.name === participant.reservation);
  const kind = field?.resolvedType?.kind ?? null;
  return field && RESERVATION_KINDS.has(kind)
    ? [{ reservations: participant.reservation, kind }]
    : null;
}

function phaseGuardSets(agg, participant, phase, foldByAggEvent) {
  const ref = participant[phase];
  const cmd = ref ? (agg.commands ?? []).find(c => c.name === ref.command) : null;
  if (!cmd) return null;
  const sets = declaredReservation(agg, participant)
    ?? reservationsForCommand(agg, cmd, foldByAggEvent);
  return { cmd, sets };
}

function addPhaseGuards(guardsByCommand, agg, participant, foldByAggEvent) {
  for (const phase of SAGA_PARTICIPANT_PHASES) {
    const found = phaseGuardSets(agg, participant, phase, foldByAggEvent);
    if (!found || found.sets.length === 0) continue;
    const key = `${agg.name}.${found.cmd.name}`;
    const existing = guardsByCommand.get(key) ?? [];
    for (const z of found.sets) {
      if (!existing.some(e => e.phase === phase && e.reservations === z.reservations)) {
        existing.push({ phase, ...z });
      }
    }
    guardsByCommand.set(key, existing);
  }
}

export function deriveParticipantPhaseGuards(canonicalV2) {
  const structures = canonicalV2.structures ?? {};
  const aggByName = new Map((structures.aggregates ?? []).map(a => [a.name, a]));
  const foldByAggEvent = new Map(
    (canonicalV2.eventFolds ?? []).map(f => [`${f.aggregate}.${f.event}`, f]),
  );
  const guardsByCommand = new Map();
  for (const saga of structures.sagas ?? []) {
    for (const participant of saga.participants ?? []) {
      const agg = aggByName.get(participant.aggregate);
      if (agg) addPhaseGuards(guardsByCommand, agg, participant, foldByAggEvent);
    }
  }
  return guardsByCommand;
}

/** Scala boolean: state reservations already holds this transactionId. */
export function reservationContainsScala({ reservations, kind }) {
  return kind === 'string'
    ? `state.${reservations} == p.${TX_ID_SLOT}`
    : `state.${reservations}.contains(p.${TX_ID_SLOT})`;
}

/**
 * Scala boolean for the AlreadyApplied branch of a phase guard:
 * prepare fires when the reservation is held, confirm/cancel when it
 * is absent. Several guards on one command (several roles/phases)
 * fire when any of them is already consumed.
 */
export function participantGuardAlreadyAppliedScala(guards) {
  return guards.map(g => (g.phase === 'prepare'
    ? reservationContainsScala(g)
    : `!(${reservationContainsScala(g)})`)).join(' || ');
}

/**
 * Proceed condition for the same guard, as the aggregate-rules family
 * guard text expects it (the family negates it into the branch):
 * prepare proceeds while no reservation is held, confirm/cancel
 * proceed while the reservation is held.
 */
export function participantGuardProceedScala(guards) {
  return guards.map(g => (g.phase === 'prepare'
    ? `!(${reservationContainsScala(g)})`
    : reservationContainsScala(g))).join(' && ');
}

/** Generated-code comment lines stating the guard semantics. */
export function participantGuardCommentLines(guards) {
  return guards.flatMap(g => (g.phase === 'prepare'
    ? [
        'participant prepare idempotency: reservation already held',
        'for this transactionId -> AlreadyApplied, emit nothing;',
        'no terminal set is kept, the held reservation is the evidence.',
      ]
    : [
        `participant ${g.phase} idempotency: no reservation held for this`,
        'transactionId -> AlreadyApplied, settle/release nothing; the',
        `coordinator only sends ${g.phase} after a confirmed prepare, so`,
        'absence means already closed (no terminal set is kept, and',
        'query reads the same absence as confirmation).',
      ]));
}

/**
 * Host/cloze command rule block: a participant phase command gets the
 * generated guard at decide entry, handwritten code runs only after
 * it; a non-participant host command keeps its exact previous shape.
 */
export function renderHostCommandRuleBlock(agg, hc, docId, participantPhaseGuards, methodName) {
  const head = [
    `  // @knowledge source:${docId}#/aggregates/${agg.name}/commands/${hc.cmd.name}`,
    `  final class ${hc.cmd.name}Rule(hosts: ${agg.name}Computations)`,
    `      extends DecisionInvariantRule[Event, State, ${hc.cmd.name}Params] {`,
  ];
  const delegate = `hosts.${methodName}(state, p).flatMap(events => ${agg.name}Axioms.checkAfter(state, events)).map(events => Decision.fromEvents(events))`;
  const phaseGuards = participantPhaseGuards?.get(`${agg.name}.${hc.cmd.name}`) ?? [];
  if (phaseGuards.length === 0) {
    return [...head,
      `    override def decide(state: State, p: ${hc.cmd.name}Params): Either[iMadzError, Decision[Event]] =`,
      `      ${delegate}`,
      '  }',
    ].join('\n');
  }
  // Participant phase command on the cloze/host path: the generated
  // idempotency guard runs first, handwritten code only after it.
  return [...head,
    `    override def decide(state: State, p: ${hc.cmd.name}Params): Either[iMadzError, Decision[Event]] = {`,
    `      // @knowledge source:${docId}#/sagas/participants/${agg.name}.${hc.cmd.name}`,
    ...participantGuardCommentLines(phaseGuards).map(line => `      // ${line}`),
    `      if (${participantGuardAlreadyAppliedScala(phaseGuards)}) Right(Decision.AlreadyApplied("${PARTICIPANT_ALREADY_APPLIED_REASON}"))`,
    `      else ${delegate}`,
    '    }',
    '  }',
  ].join('\n');
}
