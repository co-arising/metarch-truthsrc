// Generator view of complete saga participant wiring (Barry model
// 2026-12-11): TxContext[Payload] lives only at the saga/protocol
// boundary (the phase command); domain params/event/state carry the
// domain reservation (transactionId + reservation: Payload, reservations
// Map[String, Payload]) with no TxContext dependency (18:28). Split
// from saga-participant.mjs (compile gate) to keep both modules lean.
import { SAGA_PARTICIPANT_PHASES, TX_ID_SLOT } from './saga-participant.mjs';

/** Domain name of the participant payload whole in params/event/EARS. */
export const RESERVATION_SLOT = 'reservation';

/**
 * Generator view of complete participant wiring: per aggregate, which
 * commands/events/state reservationss belong to a participant role.
 * Returns Map<aggName, { commands: Map<cmdName, shape>,
 *   events: Map<eventName, shape>, reservations: Map<reservationsName, shape>,
 *   payloadVos: Set<voName> }> where shape =
 * { role, phase, contextVo, payloadFields, reservation, direction }.
 * Only complete declarations (args + context/reservation/entity + all three
 * phases with expects) qualify; anything else keeps the legacy flat
 * aggregate shape untouched.
 */
function isCompleteParticipant(part) {
  return Boolean(part.context && part.reservation && part.entity
    && SAGA_PARTICIPANT_PHASES.every(ph => part[ph]?.command && part[ph]?.expects));
}

function addParticipantShapes(byAgg, part, payloadFields, verification) {
  if (!byAgg.has(part.aggregate)) {
    byAgg.set(part.aggregate, {
      commands: new Map(), events: new Map(), reservations: new Map(), payloadVos: new Set(),
    });
  }
  const aggShapes = byAgg.get(part.aggregate);
  aggShapes.payloadVos.add(part.context);
  for (const phase of SAGA_PARTICIPANT_PHASES) {
    const shape = {
      role: part.name, phase, contextVo: part.context, payloadFields,
      reservation: part.reservation, direction: part.direction,
    };
    aggShapes.commands.set(part[phase].command, shape);
    for (const evName of part[phase].expects ?? []) aggShapes.events.set(evName, shape);
    // The dedicated verification command exists only for verified-mode
    // participants; retry mode never queries. A reservation set shared
    // by both modes keeps the command (verified wins).
    if (!aggShapes.reservations.has(part.reservation)) {
      aggShapes.reservations.set(part.reservation, { ...shape, verification });
    } else if (verification) {
      aggShapes.reservations.get(part.reservation).verification = true;
    }
  }
}

export function deriveParticipantContextShapes(canonicalV2) {
  const structures = canonicalV2.structures ?? {};
  const voByName = new Map((structures.valueObjects ?? []).map(v => [v.name, v]));
  const byAgg = new Map();
  for (const saga of structures.sagas ?? []) {
    if (!saga.args || !(saga.participants ?? []).length) continue;
    if (!saga.participants.every(isCompleteParticipant)) continue;
    for (const part of saga.participants) {
      addParticipantShapes(byAgg, part, voByName.get(part.context)?.fields ?? [],
        saga.recovery !== 'retry');
    }
  }
  return byAgg;
}

/** Scala path of a declared flat field inside the domain event/params. */
export function domainFieldPath(fieldName) {
  return fieldName === TX_ID_SLOT ? TX_ID_SLOT : `${RESERVATION_SLOT}.${fieldName}`;
}

/**
 * Participant reservation bindings: for every participant declaring a
 * context payload, the phase commands whose EARS slices may reference
 * the payload whole as `reservation`, and the expected events whose
 * fold consumes it. Payload fields are the context VO's fields.
 */
export function participantReservationBindings(structures) {
  const voByName = new Map((structures.valueObjects ?? []).map(v => [v.name, v]));
  const bindings = [];
  for (const saga of structures.sagas ?? []) {
    for (const part of saga.participants ?? []) {
      if (!part.context || !part.aggregate) continue;
      const payloadFields = voByName.get(part.context)?.fields ?? [];
      for (const phase of SAGA_PARTICIPANT_PHASES) {
        const ref = part[phase];
        if (!ref?.command) continue;
        bindings.push({
          aggregate: part.aggregate,
          command: ref.command,
          context: part.context,
          payloadFields,
          events: ref.expects ?? [],
        });
      }
    }
  }
  return bindings;
}
