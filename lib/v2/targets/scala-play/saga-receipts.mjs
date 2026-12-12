// Receipt paradigm generation (Barry 2026-12-11 late): per role/phase
// typed receipts with explicit events => receipt conversion
// (fromEvents, execute path, full information) and after-the-fact
// confirmation (fromConfirmation, AlreadyApplied/query, may carry
// less, same type). The aggregate does not expose the raw event;
// receipt fields default to the reconciliation business columns
// (+ transactionId + aggregateId) and a phase may declare
// receipt: { fields: [...] } in the truth to narrow exposure.
// Chain (Barry 2026-12-11 late): the participant depends on the
// aggregate Protocol, whose Reply already carries Vector[Event], so
// the participant sees the Event; the codec is defined at the saga
// participant level: Event => Receipt => ByteString. Cross-machine
// aggregate Reply travels Akka cluster serialization (proto
// serializer, already generated); ReceiptCodec only persists the
// receipt into the coordinator journal. Two segments, never mixed.
import { toPascal } from '../../codegen/onion-routes.mjs';
import { scalaTypeOf } from '../../codegen/scala-type-system.mjs';
import { resolveSagaFieldPath, sagaFieldScalaName } from '../../saga-recovery.mjs';
import { nestedRecordFormats } from './saga-wiring-shared.mjs';

// Receipt codec pin version: receipts are journal-persisted evidence;
// the pin versions the receipt shape independently of saga version.
const RECEIPT_CODEC_PIN_VERSION = 1;

const PHASES = [
  { key: 'prepare', strict: 'Prepare', builder: 'prepare', status: 'pending' },
  { key: 'confirm', strict: 'Commit', builder: 'commit', status: 'confirmed' },
  { key: 'cancel', strict: 'Compensate', builder: 'compensate', status: 'cancelled' },
];

function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();
}

function kebab(name) {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase();
}

export function receiptEventName(p, ph) {
  return (p[ph.key].reconcileOn ?? [])[0] ?? p[ph.key].expects[0];
}

export function receiptTypeName(p, ph) {
  return `${toPascal(p.name)}${toPascal(ph.key)}Receipt`;
}

export function receiptHelperName(p, ph) {
  return `${receiptTypeName(p, ph)}Helper`;
}

/** Receipt business fields: declared narrowing wins; default is the
 * reconciliation business columns (same source fields), so receipt
 * and reconciliation entry can be reconciled field by field. A field
 * entry is a payload field taken whole (a nested record stays a
 * record) or a path extracting a leaf (recipient.name ->
 * recipientName: Option[String]); the default mirrors column paths
 * exactly, never widening exposure to the whole record. */
function receiptBusinessFields(saga, p, ph) {
  const payload = p.contextVo?.fields ?? [];
  const declared = p[ph.key].receiptFields
    ?? [...new Set((saga.reconciliation?.columns ?? []).map(c => c.from))];
  const fields = declared
    .map(fieldPath => ({
      path: fieldPath,
      name: sagaFieldScalaName(fieldPath),
      resolvedType: resolveSagaFieldPath(payload, fieldPath),
    }))
    .filter(f => f.resolvedType);
  const seen = new Set();
  for (const f of fields) {
    if (seen.has(f.name)) {
      throw new Error(`saga "${saga.name}" receipt fields generate duplicate field "${f.name}"; `
        + 'declare receipt fields explicitly to resolve the collision');
    }
    seen.add(f.name);
  }
  return fields;
}

export function receiptsFile({ saga, ctx, packageName, docId, rp }) {
  const { flow, participants, nominalIdx } = ctx;
  const imports = new Set([
    'import com.google.protobuf.ByteString',
    'import play.api.libs.json.{Format, Json}',
    'import scala.util.Try',
    `import ${rp.strictSagaPackage}.{CodecPin, PayloadCodec, ReceiptHelper}`,
  ]);
  for (const p of participants) {
    imports.add(`import ${packageName}.domain.entities.${p.entityType}`);
    imports.add(`import ${p.contextType}`);
  }
  const receiptFormats = nestedRecordFormats({
    rootTypes: participants.flatMap(p => PHASES.flatMap(ph =>
      receiptBusinessFields(saga, p, ph).map(f => f.resolvedType))),
    valueObjects: ctx.valueObjects, packageName,
  });
  for (const line of receiptFormats.imports) imports.add(line);
  const bodies = participants.flatMap(p => PHASES.map(ph => {
    const type = receiptTypeName(p, ph);
    const helper = receiptHelperName(p, ph);
    const evName = receiptEventName(p, ph);
    const fields = receiptBusinessFields(saga, p, ph);
    const narrowed = p[ph.key].receiptFields != null;
    const fieldDecls = fields.map(f =>
      `    ${f.name}: Option[${scalaTypeOf(f.resolvedType, nominalIdx)}]`);
    const collects = p[ph.key].expects.map(ev => {
      const v = `present${ev}`;
      return { ev, v, line: `      val ${v} = events.collect { case e: ${p.entityType}.${ev} => e }` };
    });
    const receiptCollect = collects.find(c => c.ev === evName) ?? collects[0];
    const fromEventsFields = fields.map(f =>
      `        ${f.name} = Some(${receiptCollect.v}.head.reservation.${f.path})`);
    const fromConfirmationFields = fields.map(f =>
      `        ${f.name} = reservation.map(_.${f.path})`);
    return [
      `  /** Receipt for ${p.name} ${ph.key}: persisted evidence of the`,
      `    * ${evName} fact, converted — never the raw event. Business`,
      narrowed
        ? '    * fields are the declared receipt.fields narrowing.'
        : '    * fields default to the reconciliation business columns;',
      ...(narrowed ? [] : ['    * declare receipt: { fields: [...] } in the truth to narrow.']),
      '    * Option-wrapped: after-the-fact confirmation may honestly',
      '    * carry less than the execute path; same type either way. */',
      `  final case class ${type}(`,
      '    transactionId: String,',
      '    aggregateId: String,',
      '    eventType: String,',
      '    source: String' + (fieldDecls.length ? ',' : ''),
      ...fieldDecls.map((l, i) => l + (i < fieldDecls.length - 1 ? ',' : '')),
      '  )',
      '',
      `  object ${helper} extends ReceiptHelper[${p.entityType}.Event, ${p.context}, ${type}] {`,
      `    val EventType: String = ${JSON.stringify(evName)}`,
      '',
      '    /** Execute path: every declared expected event must actually',
      '      * be present (matched by type); the receipt is converted',
      '      * from the reconciled event. Missing event = None, the',
      '      * caller answers Unknown — never fabricate a receipt. */',
      `    override def fromEvents(aggregateId: String): Vector[${p.entityType}.Event] => Option[${type}] = events => {`,
      ...collects.map(c => c.line),
      `      if (${collects.map(c => `${c.v}.isEmpty`).join(' || ')}) None`,
      `      else Some(${type}(`,
      `        transactionId = ${receiptCollect.v}.head.transactionId,`,
      '        aggregateId = aggregateId,',
      '        eventType = EventType,',
      '        source = "events"' + (fromEventsFields.length ? ',' : ''),
      ...fromEventsFields.map((l, i) => l + (i < fromEventsFields.length - 1 ? ',' : '')),
      '      ))',
      '    }',
      '',
      '    /** After-the-fact confirmation (AlreadyApplied / query): the',
      '      * event-building scene is gone. The reservation reservation, when',
      '      * still present, supplies the business fields; once the reservation',
      '      * entry is closed they are honestly absent (None). */',
      `    override def fromConfirmation(transactionId: String, aggregateId: String,`,
      `        reservation: Option[${p.context}]): ${type} =`,
      `      ${type}(`,
      '        transactionId = transactionId,',
      '        aggregateId = aggregateId,',
      '        eventType = EventType,',
      '        source = "confirmation"' + (fromConfirmationFields.length ? ',' : ''),
      ...fromConfirmationFields.map((l, i) => l + (i < fromConfirmationFields.length - 1 ? ',' : '')),
      '      )',
      '',
      `    private implicit val format: Format[${type}] = Json.format[${type}]`,
      '',
      `    override val codec: PayloadCodec[${type}] = new PayloadCodec[${type}] {`,
      `      // receipt codec pin version ${RECEIPT_CODEC_PIN_VERSION}: first receipt shape; bump only with a receipt field change`,
      `      def pin: CodecPin = CodecPin(${JSON.stringify(`${snake(flow)}-${kebab(p.name)}-${ph.key}-receipt`)}, ${RECEIPT_CODEC_PIN_VERSION})`,
      `      def encode(value: ${type}): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))`,
      `      def decode(bytes: ByteString): Try[${type}] = Try(Json.parse(bytes.toStringUtf8).as[${type}])`,
      '    }',
      '  }',
    ].join('\n');
  }));
  return [
    `// @knowledge source:${docId}#/sagas/${saga.name}`,
    `package ${packageName}.application.process`,
    '',
    ...[...imports].sort(),
    '',
    `/** [generated] Receipt paradigm for sagas.${saga.name}: per role/phase`,
    '  * typed receipts with explicit events => receipt conversion',
    '  * (fromEvents: Vector[Event] => Option[Receipt]) and',
    '  * after-the-fact confirmation (fromConfirmation). The participant',
    '  * depends on the aggregate Protocol whose Reply already carries',
    '  * Vector[Event], so it sees the Event; the codec lives at this',
    '  * participant level: Event => Receipt => ByteString, persisting',
    '  * into the coordinator journal only. Cross-machine Reply travels',
    '  * Akka cluster serialization (proto serializer) — a separate',
    '  * segment, never mixed with the receipt codec. The aggregate',
    '  * does not expose the raw event beyond the declared receipt',
    '  * fields. Do not hand-edit; change the truth. */',
    `object ${flow}Receipts {`,
    ...(receiptFormats.lines.length ? [
      '',
      '  // Nested record formats for the receipt codecs, innermost',
      '  // first: a receipt field taken whole (recipient) resolves',
      '  // through these; leaf-path fields need no format.',
      ...receiptFormats.lines,
    ] : []),
    '',
    bodies.join('\n\n'),
    '}',
    '',
  ].join('\n');
}

