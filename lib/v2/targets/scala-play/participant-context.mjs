// Participant TxContext emission helpers (Barry 2026-12-11 17:25):
// complete participant phase commands/events/zones carry
// TxContext[Payload] whole; flat declared fields are only the lineage
// declaration reconciled by the compile gate. Nothing here unpacks a
// context into flat command/event fields.
import { toV1TypeTree } from '../../codegen/scala-type-system.mjs';

export function txContextTree(context, shape) {
  return { form: 'tx-context', context, payload: shape.contextVo };
}

export function zoneTypeTree(context, shape) {
  return {
    form: 'map',
    key: { form: 'primitive', name: 'string' },
    value: txContextTree(context, shape),
  };
}

export function contextParamSpec(context, shape, nominalIdx) {
  return {
    name: 'context',
    valueType: txContextTree(context, shape),
    accessors: [
      { name: 'transactionId', valueType: { form: 'primitive', name: 'string' }, path: 'transactionId' },
      ...shape.payloadFields.map(f => ({
        name: f.name,
        valueType: toV1TypeTree(f.resolvedType, context, nominalIdx),
        path: `payload.${f.name}`,
      })),
    ],
  };
}

export function participantParamsDecl(cmd, shape, packageName, nominalIdx, v1ScalaTypeString) {
  const accessors = [
    '    def transactionId: String = context.transactionId',
    ...shape.payloadFields.map(f =>
      `    def ${f.name}: ${v1ScalaTypeString(f.resolvedType, packageName, nominalIdx)} = context.payload.${f.name}`),
  ];
  return `  final case class ${cmd.name}Params(context: TxContext[${shape.contextVo}]) {\n${accessors.join('\n')}\n  }`;
}

export function participantZoneFoldEntry(shape, docId, pointerBase) {
  return {
    target: shape.zone,
    valueType: `Map[String, TxContext[${shape.contextVo}]]`,
    expression: participantZoneFoldExpr(shape),
    source: { document: docId, pointer: `${pointerBase}/${shape.zone}` },
  };
}

/** Tx-zone fold: prepare stores the whole context; confirm/cancel removes it. */
export function participantZoneFoldExpr(shape) {
  return shape.phase === 'prepare'
    ? `state.${shape.zone}.updated(event.context.transactionId, event.context)`
    : `state.${shape.zone} - event.context.transactionId`;
}

/** Dispatcher boundary: assemble flat dispatch payload into the context whole. */
export function dispatchContextArg(shape, converted) {
  const payload = shape.payloadFields.map(f => `${f.name} = ${converted.get(f.name)}`).join(', ');
  return `TxContext[${shape.contextVo}](${converted.get('transactionId')}, ${shape.contextVo}(${payload}))`;
}

export function generateAllCommandRuleParams(agg, commands, packageName, nominalIdx, { aggShapes = null, commonPackage = null, v1ScalaTypeString } = {}) {
  const usesValues = commands.some(cmd =>
    (cmd.parameters ?? []).some(p => {
      const rt = p.resolvedType;
      return rt?.kind === 'record' && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName));
    }),
  );
  const usesTxContext = commands.some(cmd => aggShapes?.commands.has(cmd.name));
  const lines = [`package ${packageName}.domain.invariants.params`, '',
    ...(usesValues || usesTxContext ? [`import ${packageName}.domain.values._`] : []),
    ...(usesTxContext && commonPackage ? [`import ${commonPackage}.TxContext`] : []),
    ...(usesValues || usesTxContext ? [''] : []), `object ${agg.name}RuleParams {`];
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

