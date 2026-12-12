// Shared participant-saga wiring helpers for both recovery modes
// (verified strict + idempotent retry, Barry 2026-12-12): the DSL
// declaration surface is shared — participant roles, three phase
// commands, TxContext command construction, preCheck — only the
// coordinator assembly differs per mode. One copy, no drift.
import { toCamel } from '../../codegen/onion-routes.mjs';
import { valueObjectTypeQualifier } from '../../../derivation/value-object-package.mjs';

export const SAGA_PHASES = [
  { key: 'prepare', strict: 'Prepare', builder: 'prepare', status: 'pending' },
  { key: 'confirm', strict: 'Commit', builder: 'commit', status: 'confirmed' },
  { key: 'cancel', strict: 'Compensate', builder: 'compensate', status: 'cancelled' },
];

export function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();
}

/** Play-JSON formats for nested record types reachable from the given
 * field types (Barry 2026-12-12): Json.format[Args] needs an implicit
 * Format for every nested value-object record, innermost first so
 * each format is in scope for the record that contains it. Scalar
 * fields need none, so a scalar-only saga emits nothing here and its
 * generated code is unchanged. One helper for the args codec (both
 * recovery modes) and the receipt codec: same conversion, one copy. */
export function nestedRecordFormats({ rootTypes, valueObjects, packageName, indent = '  ' }) {
  const ordered = [];
  const seen = new Set();
  const visit = rt => {
    if (!rt || rt.kind !== 'record' || !rt.typeName || rt.exactForm) return;
    if (seen.has(rt.typeName)) return;
    seen.add(rt.typeName);
    const vo = valueObjects?.get(rt.typeName);
    const fieldTypes = vo
      ? (vo.fields ?? []).map(f => f.resolvedType)
      : Object.values(rt.fields ?? {});
    for (const fieldType of fieldTypes) visit(fieldType);
    ordered.push(rt.typeName);
  };
  for (const rt of rootTypes ?? []) visit(rt);
  return {
    imports: ordered.map(name => `import ${valueObjectTypeQualifier(packageName, name)}`),
    lines: ordered.map(name =>
      `${indent}private implicit val ${toCamel(name)}Format: Format[${name}] = Json.format[${name}]`),
  };
}

export function payloadExpr(p, argsVar) {
  const fields = (p.contextVo?.fields ?? []).map(f => `${f.name} = ${argsVar}.${p.contextFrom?.[f.name] ?? f.name}`);
  return `${p.context}(${fields.join(', ')})`;
}

export function commandExpr(p, phase, txVar, argsVar, replyVar) {
  // The command carries TxContext[Payload] whole (Barry 2026-12-11
  // 17:25): construct the context and pass it as-is, never unpack it
  // into flat command fields.
  return `${p.protocol}.${p[phase.key].command}(context = TxContext[${p.context}](${txVar}, ${payloadExpr(p, argsVar)}), replyTo = ${replyVar})`;
}

export function commandFnNames(participants) {
  // Command constructors are named after the command (reserveTransferOut);
  // a name reused across participants gets its role as prefix so the
  // wiring functions never collide.
  const counts = new Map();
  for (const p of participants) {
    for (const ph of SAGA_PHASES) {
      const name = toCamel(p[ph.key].command);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const names = new Map();
  for (const p of participants) {
    for (const ph of SAGA_PHASES) {
      const base = toCamel(p[ph.key].command);
      names.set(`${p.name}:${ph.key}`,
        counts.get(base) > 1 ? `${toCamel(p.name)}${p[ph.key].command}` : base);
    }
  }
  return names;
}

/** preCheck declaration -> Either.cond chain over args (shared slot:
 * both coordinators enforce it before Started is persisted). */
export function preCheckExprs(saga) {
  return (saga.preCheck ?? []).map(check => check.positive
    ? `Either.cond(args.${check.positive} > 0, args, "${check.positive} must be positive")`
    : `Either.cond(args.${check.distinct[0]} != args.${check.distinct[1]}, args, "${check.distinct[0]} and ${check.distinct[1]} must differ")`);
}

export function preCheckLambda(saga) {
  const exprs = preCheckExprs(saga);
  if (exprs.length === 0) return null;
  return 'args => ' + exprs[0] + exprs.slice(1).map(e => `\n        .flatMap(_ => ${e})`).join('');
}
