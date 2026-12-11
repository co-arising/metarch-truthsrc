// Participant boundary emission helpers (Barry 2026-12-11 17:25 +
// 18:28): the protocol command carries TxContext[Payload] whole and
// is never unpacked into flat command fields; domain params, event
// and state reservations carry the domain reservation instead
// (transactionId + reservation: Payload, Map[String, Payload]) and
// never depend on TxContext. Conversion happens once, at the
// CommandHelper.toParam boundary.
import { toV1TypeTree } from '../../codegen/scala-type-system.mjs';

function nominalTree(context, shape) {
  return { form: 'nominal', context, name: shape.contextVo };
}

export function reservationTypeTree(context, shape) {
  return {
    form: 'map',
    key: { form: 'primitive', name: 'string' },
    value: nominalTree(context, shape),
  };
}

/** Domain event slots: transactionId + reservation: Payload. */
export function participantEventSlots(context, shape) {
  return [
    { name: 'transactionId', valueType: { form: 'primitive', name: 'string' } },
    { name: 'reservation', valueType: nominalTree(context, shape) },
  ];
}

/**
 * Decide params spec for the rules family: domain-shaped parameters
 * with flat accessors into the reservation so EARS guard vocabulary
 * (amount, counterparty, ...) is unchanged.
 */
export function participantParamsSpec(context, shape, nominalIdx) {
  return [
    { name: 'transactionId', valueType: { form: 'primitive', name: 'string' } },
    {
      name: 'reservation',
      valueType: nominalTree(context, shape),
      accessors: shape.payloadFields.map(f => ({
        name: f.name,
        valueType: toV1TypeTree(f.resolvedType, context, nominalIdx),
        path: f.name,
      })),
    },
  ];
}

export function participantParamsDecl(cmd, shape, packageName, nominalIdx, v1ScalaTypeString) {
  const accessors = shape.payloadFields.map(f =>
    `    def ${f.name}: ${v1ScalaTypeString(f.resolvedType, packageName, nominalIdx)} = reservation.${f.name}`);
  return `  final case class ${cmd.name}Params(transactionId: String, reservation: ${shape.contextVo}) {\n${accessors.join('\n')}\n  }`;
}

export function participantReservationFoldEntry(shape, docId, pointerBase) {
  return {
    target: shape.reservation,
    valueType: `Map[String, ${shape.contextVo}]`,
    expression: participantReservationFoldExpr(shape),
    source: { document: docId, pointer: `${pointerBase}/${shape.reservation}` },
  };
}

/** Reservation fold: prepare stores the reservation; confirm/cancel removes it. */
function participantReservationFoldExpr(shape) {
  return shape.phase === 'prepare'
    ? `state.${shape.reservation}.updated(event.transactionId, event.reservation)`
    : `state.${shape.reservation} - event.transactionId`;
}

/** Dispatcher boundary: assemble flat dispatch payload into the context whole. */
export function dispatchContextArg(shape, converted) {
  const payload = shape.payloadFields.map(f => `${f.name} = ${converted.get(f.name)}`).join(', ');
  return `TxContext[${shape.contextVo}](${converted.get('transactionId')}, ${shape.contextVo}(${payload}))`;
}

export function generateAllCommandRuleParams(agg, commands, packageName, nominalIdx, { aggShapes = null, v1ScalaTypeString } = {}) {
  const usesValues = commands.some(cmd =>
    aggShapes?.commands.has(cmd.name)
    || (cmd.parameters ?? []).some(p => {
      const rt = p.resolvedType;
      return rt?.kind === 'record' && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName));
    }),
  );
  const lines = [`package ${packageName}.domain.invariants.params`, '',
    ...(usesValues ? [`import ${packageName}.domain.values._`, ''] : []),
    `object ${agg.name}RuleParams {`];
  for (const cmd of commands) {
    const shape = aggShapes?.commands.get(cmd.name);
    if (shape) { lines.push(participantParamsDecl(cmd, shape, packageName, nominalIdx, v1ScalaTypeString)); continue; }
    const fields = (cmd.parameters ?? [])
      .map(p => `${p.name}: ${v1ScalaTypeString(p.resolvedType, packageName, nominalIdx)}`)
      .join(', ');
    lines.push(`  final case class ${cmd.name}Params(${fields})`);
  }
  lines.push('}', '');
  return lines.join('\n');
}
