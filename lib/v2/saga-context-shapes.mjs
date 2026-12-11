// Generator view of complete saga participant wiring (Barry model
// 2026-12-11): which commands/events/state zones carry
// TxContext[Payload] whole in generated code. Split from
// saga-participant.mjs (compile gate) to keep both modules lean.
import { SAGA_PARTICIPANT_PHASES, TX_ID_SLOT } from './saga-participant.mjs';

/**
 * Generator view of complete participant wiring: per aggregate, which
 * commands/events/state zones carry TxContext[Payload] whole.
 * Returns Map<aggName, { commands: Map<cmdName, shape>,
 *   events: Map<eventName, shape>, zones: Map<zoneName, shape>,
 *   payloadVos: Set<voName> }> where shape =
 * { role, phase, contextVo, payloadFields, zone, direction }.
 * Only complete declarations (args + context/zone/entity + all three
 * phases with expects) qualify; anything else keeps the legacy flat
 * aggregate shape untouched.
 */
function isCompleteParticipant(part) {
  return Boolean(part.context && part.zone && part.entity
    && SAGA_PARTICIPANT_PHASES.every(ph => part[ph]?.command && part[ph]?.expects));
}

function addParticipantShapes(byAgg, part, payloadFields) {
  if (!byAgg.has(part.aggregate)) {
    byAgg.set(part.aggregate, {
      commands: new Map(), events: new Map(), zones: new Map(), payloadVos: new Set(),
    });
  }
  const aggShapes = byAgg.get(part.aggregate);
  aggShapes.payloadVos.add(part.context);
  for (const phase of SAGA_PARTICIPANT_PHASES) {
    const shape = {
      role: part.name, phase, contextVo: part.context, payloadFields,
      zone: part.zone, direction: part.direction,
    };
    aggShapes.commands.set(part[phase].command, shape);
    for (const evName of part[phase].expects ?? []) aggShapes.events.set(evName, shape);
    if (!aggShapes.zones.has(part.zone)) aggShapes.zones.set(part.zone, shape);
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
      addParticipantShapes(byAgg, part, voByName.get(part.context)?.fields ?? []);
    }
  }
  return byAgg;
}

/** Scala path of a declared flat field inside the carried context. */
export function contextFieldPath(fieldName) {
  return fieldName === TX_ID_SLOT ? 'context.transactionId' : `context.payload.${fieldName}`;
}
