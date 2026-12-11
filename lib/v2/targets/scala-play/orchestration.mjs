// Orchestration, Saga, Effect Host, ToolGate Connector, and External Event Bridge for scala-cqrs-play-service@2:
//   - #46 external-event-bridge     -> application/aggregates/behaviors/<Agg>ExternalEvents.scala (via real 1.0 emitter)
//   - #13 external-connector-port   -> application/toolgates/<Port>ConnectorPort.scala
//   - #25 connector-implementation  -> infrastructure/connectors/<Port>ConnectorImpl.scala
//   - #40 strict-saga-module        -> application/process/<Flow>SagaModule.scala
//   - #41 strict-fixture-host       -> application/process/<Flow>FixtureHost.scala
//   - #42 composition-invocation    -> application/process/<Flow>CompositionHost.scala
//   - #43 pipeline-invocation-face  -> application/process/<Flow>InvocationFace.scala
//   - #44 effect-face               -> application/process/<Eff>EffectFace.scala
//   - #38c saga-coordinator-boot    -> infrastructure/bootstrap/SagaCoordinatorBootstrap.scala
//   - #38d process/effect-boot      -> infrastructure/bootstrap/<Flow>ProcessBootstrap.scala + <Eff>EffectBootstrap.scala
//   - host/effect protobufs         -> protobuf/<flow>_host.proto + protobuf/<eff>_effect.proto
import { family as externalEventBridgeFamily } from './families/external-event-bridge.mjs';
import { resolveRuntimeProfile } from '../../../runtime-profile.mjs';
import { toCamel, toPascal } from '../../codegen/onion-routes.mjs';
import {
  buildNominalIndex,
  scalaTypeOf,
  typeUsesNominal,
} from '../../codegen/scala-type-system.mjs';
import {
  collectProcessOriginalNames,
  renderValueWildcardImports,
} from '../../../derivation/value-object-package.mjs';
import { resolveCanonicalEventFields } from '../../structure-loader.mjs';
import { emitParticipantSaga, participantSagaSpecs, participantSagas } from './saga-definition.mjs';

function deterministicSerializerId(fqn) {
  let h = 2166136261;
  for (let i = 0; i < fqn.length; i += 1) {
    h ^= fqn.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return 100000 + (h % 899900000);
}

function toSnake(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
    .toLowerCase();
}

function toKebab(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^A-Za-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '')
    .toLowerCase();
}

/**
 * Derive normalized pipeline specs from canonicalV2.structures.pipelines / canonicalV2.pipelines.
 */
function normalizeOutcomeEntry(entry, idx) {
  if (typeof entry === 'string') {
    const arrow = entry.split('->').map(s => s.trim());
    if (arrow.length === 2 && arrow[0] && arrow[1]) {
      const code = arrow[0];
      const action = arrow[1];
      const kind = action === 'continue' ? 'success' : code;
      return { code, kind, action };
    }
    return { code: entry.trim() || `outcome_${idx + 1}`, kind: 'outcome', action: 'continue' };
  }
  if (entry && typeof entry === 'object') {
    const code = String(entry.code ?? entry.outcome ?? entry.name ?? `outcome_${idx + 1}`);
    const defaultAction = code === 'unknown' ? 'manual-recovery' : 'continue';
    const action = String(entry.action ?? entry.onOutcome ?? defaultAction);
    const defaultKind = action === 'continue' ? 'success' : code;
    const kind = String(entry.kind ?? defaultKind);
    return {
      code,
      kind,
      action,
      ...(entry.reason ? { reason: String(entry.reason) } : {}),
    };
  }
  return { code: `outcome_${idx + 1}`, kind: 'outcome', action: 'continue' };
}

export function normalizeStepOutcomes(rawOutcomes) {
  if (Array.isArray(rawOutcomes) && rawOutcomes.length > 0) {
    return rawOutcomes.map((entry, idx) => normalizeOutcomeEntry(entry, idx));
  }
  return [
    { code: 'ok', kind: 'success', action: 'continue' },
    { code: 'unknown', kind: 'unknown', action: 'manual-recovery' },
  ];
}

function scalaIdent(raw, fallback) {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9_]+/gu, '_').replace(/^_+|_+$/gu, '');
  if (!cleaned) return fallback;
  return /^[0-9]/u.test(cleaned) ? `_${cleaned}` : cleaned;
}

function scalaLiteralForDeadlineArg(rawVal, rt, nominalIdx, paramName, idField) {
  if (rawVal === undefined) return defaultScalaLiteralForType(rt, nominalIdx, paramName, idField);
  if (rawVal === null) return rt?.kind === 'optional' ? 'None' : defaultScalaLiteralForType(rt, nominalIdx, paramName, idField);
  if (!rt || typeof rt !== 'object') return JSON.stringify(String(rawVal));
  switch (rt.kind) {
    case 'int': return `${Number.parseInt(String(rawVal), 10) || 0}L`;
    case 'bool': return rawVal === true || String(rawVal) === 'true' ? 'true' : 'false';
    case 'decimal': return `BigDecimal(${JSON.stringify(String(rawVal))})`;
    case 'string': return JSON.stringify(String(rawVal));
    case 'optional': return `Some(${scalaLiteralForDeadlineArg(rawVal, rt.element, nominalIdx, paramName, idField)})`;
    default: return defaultScalaLiteralForType(rt, nominalIdx, paramName, idField);
  }
}

export function defaultScalaLiteralForType(rt, nominalIdx, paramName, idField, seen = new Set()) {
  if (!rt || typeof rt !== 'object') {
    return paramName === idField ? 'entityId' : '""';
  }
  switch (rt.kind) {
    case 'int': return '0L';
    case 'bool': return 'false';
    case 'decimal': return 'BigDecimal(0)';
    case 'string': return paramName === idField ? 'entityId' : '""';
    case 'optional': return 'None';
    case 'sequence': return 'Vector.empty';
    case 'map': return 'Map.empty';
    case 'record': {
      const tn = rt.typeName;
      if (tn && nominalIdx.exactByName.has(tn)) return `${tn}.Zero`;
      if (tn && nominalIdx.voByName.has(tn) && !seen.has(tn)) {
        const nextSeen = new Set(seen);
        nextSeen.add(tn);
        const vo = nominalIdx.voByName.get(tn);
        const args = (vo.fields ?? []).map(f => defaultScalaLiteralForType(f.resolvedType, nominalIdx, f.name, idField, nextSeen));
        return `${tn}(${args.join(', ')})`;
      }
      return '""';
    }
    default: return '""';
  }
}

export function parseGraceWindowToScalaDuration(graceWindow) {
  if (!graceWindow) return '0.seconds';
  const s = String(graceWindow).trim();
  const m = s.match(/^(\d+)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/iu);
  if (!m) return '0.seconds';
  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  if (u === 'ms') return `${n}.millis`;
  if (u.startsWith('s')) return `${n}.seconds`;
  if (u.startsWith('m')) return `${n}.minutes`;
  if (u.startsWith('h')) return `${n}.hours`;
  if (u.startsWith('d')) return `${n}.days`;
  return '0.seconds';
}

function normalizePipelineStage(st, idx) {
  if (!st || typeof st !== 'object') {
    const label = String(st);
    return {
      id: label,
      name: toPascal(label),
      target: label,
      invokeSaga: null,
      command: null,
      compensation: null,
      outcomes: normalizeStepOutcomes(null),
    };
  }
  const fallbackName = `Stage${idx + 1}`;
  return {
    id: String(st.id || st.name || `stage_${idx + 1}`),
    name: toPascal(st.name || st.id || fallbackName),
    target: st.target || st.command || st.invokeSaga || st.name || st.id || fallbackName,
    invokeSaga: st.invokeSaga || null,
    command: st.command || null,
    compensation: st.compensation || st.compensate || null,
    outcomes: normalizeStepOutcomes(st.outcomes),
  };
}

export function derivePipelineSpecs(canonicalV2) {
  const raw = canonicalV2.structures?.pipelines ?? canonicalV2.pipelines ?? [];
  return raw.map(pl => {
    const rawName = String(pl.name || pl.id || 'Pipeline');
    let stageList = [];
    if (Array.isArray(pl.stages) && pl.stages.length > 0) stageList = pl.stages;
    else if (Array.isArray(pl.steps)) stageList = pl.steps;
    let admissionStr = null;
    if (pl.admission) {
      admissionStr = typeof pl.admission === 'string' ? pl.admission : JSON.stringify(pl.admission);
    }
    return {
      name: toPascal(rawName),
      rawName,
      kind: 'pipeline',
      description: pl.description || `Durable execution pipeline for ${rawName}`,
      triggerEvent: pl.trigger || pl.triggerEvent || `${toPascal(rawName)}Triggered`,
      admission: admissionStr,
      steps: stageList.map((st, idx) => normalizePipelineStage(st, idx)),
    };
  });
}

// Derive normalized saga & pipeline specs from canonical structures/stories.
function deriveSagaSpecs(canonicalV2) {
  const pipelines = derivePipelineSpecs(canonicalV2);
  const explicit = canonicalV2.structures?.sagas ?? canonicalV2.sagas ?? [];
  const sagas = explicit.length > 0
    ? explicit.map(s => ({
        name: toPascal(s.name),
        rawName: s.name,
        kind: 'saga',
        description: s.description || `Strict saga orchestration for ${s.name}`,
        triggerEvent: s.triggerEvent || s.trigger || `${toPascal(s.name)}Started`,
        admission: null,
        steps: (s.steps ?? []).map((st, idx) => ({
          name: toPascal(typeof st === 'string' ? st : (st.name || `Step${idx + 1}`)),
          target: typeof st === 'string' ? st : (st.target || st.command || st.name || `Step${idx + 1}`),
          compensation: typeof st === 'object' ? (st.compensation || st.compensate || null) : null,
        })),
      }))
    : (canonicalV2.structures?.stories ?? [])
        .filter(st => (st.dispatches ?? []).length >= 2)
        .map(st => ({
          name: `${toPascal(st.name)}Saga`,
          rawName: st.name,
          kind: 'saga',
          description: st.description || `Coordinated multi-step orchestration for ${st.name}`,
          triggerEvent: `${toPascal(st.name)}Initiated`,
          admission: null,
          steps: (st.dispatches ?? []).map((d, idx) => ({
            name: toPascal(String(d).split('.').pop() || `Step${idx + 1}`),
            target: String(d),
            compensation: null,
          })),
        }));

  const seen = new Set();
  const combined = [];
  for (const item of [...pipelines, ...sagas]) {
    const key = item.name.replace(/Saga$/u, '');
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(item);
  }
  return combined;
}

// Derive effect boundary specs from canonical effects / story pins.
export function deriveEffectSpecs(canonicalV2) {
  const explicit = canonicalV2.structures?.effects ?? canonicalV2.effects ?? [];
  if (explicit.length > 0) {
    return explicit.map(e => ({
      name: toPascal(e.name),
      rawName: e.name,
      protocol: e.protocol || 'at-least-once',
      operations: (e.operations ?? ['execute', 'reconcile']).map(String),
    }));
  }
  const stories = canonicalV2.structures?.stories ?? [];
  const derived = [];
  for (const st of stories) {
    if ((st.pins ?? []).length > 0) {
      derived.push({
        name: `${toPascal(st.name)}Effect`,
        rawName: st.name,
        protocol: st.callerContract?.retryPolicy?.includes('three-phase') ? 'three-phase-reconcile' : 'idempotent-pin',
        operations: ['pin', 'dispatch', 'reconcile'],
      });
    }
  }
  return derived;
}

function synthesizeExternalPayloadType({ id, agg, evName, evFields, context, packageName, pkgDir, docId, rp, nominalIdx, emittedExternalPayloads, files }) {
  const payloadName = `${toPascal(id)}Payload`;
  const stringField = evFields.find(f => f.resolvedType?.kind === 'string');
  const idFieldName = stringField ? stringField.name : 'correlationId';
  if (!emittedExternalPayloads.has(payloadName)) {
    emittedExternalPayloads.add(payloadName);
    const payloadFields = evFields.map(f => `${f.name}: ${scalaTypeOf(f.resolvedType, nominalIdx)}`);
    if (!stringField) payloadFields.unshift('correlationId: String');
    files[`app/${pkgDir}/domain/values/${payloadName}.scala`] = [
      `// @knowledge source:${docId}#/aggregates/${agg.name}/externalProducers/${id}`,
      `package ${packageName}.domain.values`,
      '',
      `import ${rp.commonPackage}.CborSerializable`,
      '',
      `/** Typed ACL inbound payload for external producer "${id}" -> ${agg.name}Entity.${evName}. */`,
      `final case class ${payloadName}(${payloadFields.join(', ')}) extends CborSerializable`,
      '',
    ].join('\n');
  }
  return {
    outputType: { form: 'nominal', context, name: payloadName },
    defaultIdentityKeys: [{ member: idFieldName, unwrapDepth: 0 }],
  };
}

function resolveProducerIdAndEvent(p, agg) {
  const rawId = p.id || p.name || `${p.fromContext || 'ext'}-${p.event || 'event'}`;
  const id = toKebab(rawId).replace(/[^a-z0-9_-]/gu, '') || 'external-event';
  const evName = toPascal(p.event || p.targetEvent || (agg.events?.[0]?.name ?? 'ExternalEventReceived'));
  const matchedEv = (agg.events ?? []).find(e => e.name === evName);
  const evFields = matchedEv ? resolveCanonicalEventFields(agg, matchedEv) : [];
  return { id, evName, evFields };
}

function buildExternalEventProducer({ p, agg, context, packageName, pkgDir, docId, rp, nominalIdx, emittedExternalPayloads, files }) {
  const { id, evName, evFields } = resolveProducerIdAndEvent(p, agg);
  let outputType = p.outputType ?? null;
  const slotMembers = Array.isArray(p.slotMembers) ? p.slotMembers : evFields.map(f => f.name);
  let identityKeys = Array.isArray(p.identityKeys) && p.identityKeys.length > 0 ? p.identityKeys : null;

  if (!outputType) {
    const synth = synthesizeExternalPayloadType({
      id, agg, evName, evFields, context, packageName, pkgDir, docId, rp, nominalIdx, emittedExternalPayloads, files,
    });
    outputType = synth.outputType;
    if (!identityKeys) identityKeys = synth.defaultIdentityKeys;
  } else if (!identityKeys) {
    identityKeys = [{ member: evFields[0]?.name || 'id', unwrapDepth: 0 }];
  }

  return {
    id,
    event: evName,
    outputType,
    slotMembers,
    identityKeys,
    source: { document: docId, pointer: `/aggregates/${agg.name}/externalProducers/${id}` },
  };
}

function emitExternalEventBridges({ aggregates, externalIntegrations, context, packageName, pkgDir, docId, rp, nominalIdx, files, familiesUsed, authorityAggs, externalProducersByAgg }) {
  const bridges = [];
  const emittedExternalPayloads = new Set();
  for (const agg of aggregates) {
    const aggProducers = [
      ...(agg.externalProducers ?? []),
      ...externalIntegrations.filter(intg => intg.targetAggregate === agg.name || intg.aggregate === agg.name),
    ];
    if (aggProducers.length === 0) continue;
    const producers = aggProducers.map(p => buildExternalEventProducer({
      p, agg, context, packageName, pkgDir, docId, rp, nominalIdx, emittedExternalPayloads, files,
    }));
    if (producers.length > 0) {
      bridges.push({ context, aggregate: agg.name, producers });
      authorityAggs.add(agg.name);
      externalProducersByAgg.set(agg.name, producers);
    }
  }
  if (bridges.length === 0) return;
  try {
    Object.assign(files, externalEventBridgeFamily.renderAll({
      schemaVersion: 'truthsrc.external-event-bridge-input/v1',
      packages: [{ context, package: packageName }],
      bridges,
    }));
    familiesUsed.push('external-event-bridge');
  } catch {
    authorityAggs.clear();
    externalProducersByAgg.clear();
  }
}

function collectNominalNamesFromType(rt, nominalIdx, outSet) {
  if (!rt || typeof rt !== 'object') return;
  if (rt.kind === 'optional' || rt.kind === 'sequence') {
    collectNominalNamesFromType(rt.element, nominalIdx, outSet);
  } else if (rt.kind === 'map') {
    collectNominalNamesFromType(rt.key, nominalIdx, outSet);
    collectNominalNamesFromType(rt.value, nominalIdx, outSet);
  } else if (rt.kind === 'record' && rt.typeName && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName))) {
    outSet.add(rt.typeName);
  }
}

function appendMqProtocolComments(lines, mq) {
  lines.push(`  //   mq: channel=${mq.channel} (${mq.channelKind}) direction=${mq.direction} delivery=${mq.delivery} ack=${mq.ack} ordering=${mq.ordering}${mq.partitionKeyField ? ` partitionKey=${mq.partitionKeyField}` : ''}`);
  if (mq.dlq) lines.push(`  //   mq.dlq: channel=${mq.dlq.channel} maxRedeliveries=${mq.dlq.maxRedeliveries}`);
  if (mq.outbox) lines.push(`  //   mq.outbox: tableKey=${mq.outbox.tableKey ?? ''} aggregateId=${mq.outbox.aggregateIdField ?? ''}`);
  if (mq.inbox) lines.push(`  //   mq.inbox: dedupKey=${mq.inbox.dedupKeyField ?? ''} ttl=${mq.inbox.ttl ?? ''}`);
}

function appendOutcomeAndResilienceComments(lines, pr) {
  if (Array.isArray(pr.outcomeMapping) && pr.outcomeMapping.length > 0) {
    const rules = pr.outcomeMapping.map(r => {
      let cond = `${r.when?.field}==${r.when?.eq}`;
      if (r.when?.default) cond = 'default';
      else if (r.when?.in) cond = `${r.when.field} in [${r.when.in.join('|')}]`;
      return `${cond} => ${r.result}${r.semantics ? ` (${r.semantics})` : ''}`;
    });
    lines.push(`  //   outcomes (First-Hit): ${rules.join(' ; ')}`);
  }
  const parts = [];
  if (pr.idempotencyKey) parts.push(`idempotencyKey=${pr.idempotencyKey}`);
  if (pr.timeout) parts.push(`timeout=${pr.timeout}`);
  if (pr.retries) parts.push(`retries=${pr.retries.max}${pr.retries.backoff ? `/${pr.retries.backoff}` : ''}`);
  if (parts.length > 0) lines.push(`  //   resilience: ${parts.join(' | ')}`);
  if (pr.legacyAnchor) lines.push(`  //   legacy: ${pr.legacyAnchor}`);
}

function formatProtocolComments(ec) {
  const pr = ec?.protocol;
  if (!pr) return [];
  const ep = pr.endpoint ?? {};
  const lines = [
    `  // [GL-27 protocol] transport=${pr.transport ?? 'unknown'} urlKey=${ep.urlKey ?? ''}${ep.method ? ` method=${ep.method}` : ''}${ep.serviceCode ? ` serviceCode=${ep.serviceCode}` : ''}`,
  ];
  if (pr.wire) {
    const env = (pr.wire.envelope ?? []).join(', ');
    const body = (pr.wire.bodyFields ?? []).join(', ');
    const resp = (pr.wire.responseFields ?? []).join(', ');
    lines.push(`  //   wire: format=${pr.wire.format}${env ? ` envelope=[${env}]` : ''}${body ? ` body=[${body}]` : ''}${resp ? ` response=[${resp}]` : ''}`);
  }
  if (pr.sftp) lines.push(`  //   sftp: op=${pr.sftp.op} remotePath=${pr.sftp.remotePath}`);
  if (pr.mq) appendMqProtocolComments(lines, pr.mq);
  appendOutcomeAndResilienceComments(lines, pr);
  return lines;
}

function emitSingleToolGatePort({ portName, contracts, packageName, pkgDir, docId, nominalIdx, processOriginals, files, handwrittenFiles, handwrittenMethodSpecs }) {
  const anchor = `// @knowledge source:${docId}#/externContracts/${portName}`;
  const portTrait = `${portName}ConnectorPort`;
  const implClass = `${portName}ConnectorImpl`;
  const usedNominalNames = new Set();
  for (const ec of contracts) {
    for (const p of ec.params ?? []) collectNominalNamesFromType(p.resolvedType, nominalIdx, usedNominalNames);
    if (ec.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool') {
      collectNominalNamesFromType(ec.returnsResolvedType, nominalIdx, usedNominalNames);
    }
  }
  const portHasTyped = contracts.some(ec => ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool');
  const valuesImport = usedNominalNames.size > 0
    ? renderValueWildcardImports(packageName, [...usedNominalNames], 'application.toolgates', processOriginals)
    : [];
  const implValuesImport = usedNominalNames.size > 0
    ? renderValueWildcardImports(packageName, [...usedNominalNames], 'infrastructure.connectors', processOriginals)
    : [];
  const methods = contracts.map(ec => {
    const params = (ec.params ?? []).map(p => `${p.name}: ${scalaTypeOf(p.resolvedType, nominalIdx)}`).join(', ');
    const isTyped = Boolean(ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool');
    const retType = isTyped ? `ExternOutcome[${scalaTypeOf(ec.returnsResolvedType, nominalIdx)}]` : 'Boolean';
    return { name: ec.name, params, retType, isTyped, ec };
  });

  files[`app/${pkgDir}/application/toolgates/${portTrait}.scala`] = [
    anchor,
    `package ${packageName}.application.toolgates`,
    '',
    ...valuesImport,
    'import scala.concurrent.Future\n',
    `/** Business-only external connector port for ${portName} (family #13). */`,
    `trait ${portTrait} {`,
    ...methods.map(m => `  def ${m.name}(${m.params}): Future[${m.retType}]`),
    '}\n',
  ].join('\n');

  const connSlotSlug = `${portName.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase()}-connector`;
  const connMethodEntries = methods.map(m => {
    const protoDoc = formatProtocolComments(m.ec);
    const docPrefix = protoDoc.length > 0 ? `${protoDoc.join('\n')}\n` : '';
    return {
      name: m.name,
      snippet: `${docPrefix}  override def ${m.name}(${m.params}): Future[${m.retType}] =\n    throw new UnsupportedOperationException(${JSON.stringify(`CLOZE_NOT_IMPLEMENTED: ${connSlotSlug}`)})`,
    };
  });
  const connHwRel = `handwritten/scala/${pkgDir}/infrastructure/connectors/${implClass}.scala`;
  handwrittenMethodSpecs[connHwRel] = connMethodEntries;
  handwrittenFiles[connHwRel] = [
    `// Handwritten external ToolGate connector isolation zone for ${portTrait} (family #25).`,
    '// Replace default stub responses with real external client integrations; truthsrc generate-v2 will never overwrite this file.',
    anchor,
    `package ${packageName}.infrastructure.connectors`,
    '',
    ...(portHasTyped ? [`import ${packageName}.application.toolgates.{ExternOutcome, ${portTrait}}`] : [`import ${packageName}.application.toolgates.${portTrait}`]),
    ...implValuesImport,
    'import scala.concurrent.Future\n',
    `final class ${implClass} extends ${portTrait} {`,
    `  // @cloze:start(${connSlotSlug})`,
    ...connMethodEntries.map(m => m.snippet),
    `  // @cloze:end(${connSlotSlug})`,
    '}\n',
  ].join('\n');
}

function emitToolGateConnectors({ canonicalV2, context, packageName, pkgDir, docId, nominalIdx, files, handwrittenFiles, handwrittenMethodSpecs, familiesUsed }) {
  const externContracts = canonicalV2.structures?.externContracts ?? [];
  const anyTypedExtern = externContracts.some(ec => ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool');
  if (anyTypedExtern) {
    files[`app/${pkgDir}/application/toolgates/ExternOutcome.scala`] = [
      `package ${packageName}.application.toolgates`,
      '\n/** Tri-state fail-closed outcome for typed external RPC connectors (externContracts[].returns != Bool). */\nsealed trait ExternOutcome[+T] {',
      '  def isOk: Boolean = this match {\n    case ExternOutcome.Ok(_) => true',
      '    case _ => false',
      '  }',
      '  def toOption: Option[T] = this match {',
      '    case ExternOutcome.Ok(v) => Some(v)',
      '    case _ => None',
      '  }',
      '}',
      '',
      'object ExternOutcome {',
      '  final case class Ok[+T](value: T) extends ExternOutcome[T]',
      '  final case class Rejected(code: String, detail: String = "") extends ExternOutcome[Nothing]',
      '  final case class Unknown(reason: String) extends ExternOutcome[Nothing]',
      '}',
      '',
    ].join('\n');
  }
  const contractsByPort = new Map();
  for (const ec of externContracts) {
    const portKey = toPascal(ec.ownerPort || `${context}ToolGate`);
    if (!contractsByPort.has(portKey)) contractsByPort.set(portKey, []);
    contractsByPort.get(portKey).push(ec);
  }
  const processOriginals = collectProcessOriginalNames((canonicalV2.structures?.valueObjects ?? []).map(v => v.name));
  for (const [portName, contracts] of contractsByPort) {
    emitSingleToolGatePort({
      portName, contracts, packageName, pkgDir, docId, nominalIdx, processOriginals, files, handwrittenFiles, handwrittenMethodSpecs,
    });
  }
  if (contractsByPort.size > 0) {
    familiesUsed.push('external-connector-port', 'connector-implementation');
  }
  return [...contractsByPort.keys()];
}

function buildMonarchStepOutcomeLines(stKey, stPascal, outcomes) {
  const stepLines = [
    `  final case class ${stPascal}Request(correlationId: String, state: State)`,
    `  sealed trait ${stPascal}Result`,
  ];
  let firstContinueCtor = null;
  const outcomeCaseLines = [];
  for (const o of outcomes) {
    const codePart = toPascal(scalaIdent(o.code, 'Outcome'));
    const ctor = `${stPascal}_${codePart}`;
    if (o.action === 'continue') {
      if (!firstContinueCtor) firstContinueCtor = `${ctor}(Map.empty)`;
      stepLines.push(`  final case class ${ctor}(output: Map[String, String] = Map.empty) extends ${stPascal}Result`);
      outcomeCaseLines.push(
        `        case result: ${ctor} =>`,
        `          val nextConfirmed = if (state.confirmedSteps.contains(${JSON.stringify(stKey)})) state.confirmedSteps else state.confirmedSteps :+ ${JSON.stringify(stKey)}`,
        `          state.copy(confirmedSteps = nextConfirmed, stepOutputs = state.stepOutputs.updated(${JSON.stringify(stKey)}, result.output))`,
      );
    } else {
      stepLines.push(`  case object ${ctor} extends ${stPascal}Result`);
      const detail = `${o.kind}:${o.code}:${o.action}`;
      outcomeCaseLines.push(
        `        case ${ctor} =>`,
        `          throw StageFailedException(StageError(${JSON.stringify(stKey)}, Some(${JSON.stringify(o.code)}), ${JSON.stringify(o.kind)}, ${JSON.stringify(detail)}))`,
      );
    }
  }
  return { stepLines, firstContinueCtor, outcomeCaseLines };
}

function emitMonarchPipelineFiles({ saga, flow, anchor, packageName, pkgDir, rp, files, monarchBootstraps }) {
  const flowKebab = toKebab(flow);
  const execName = `${flow}MonarchExecution`;
  const stepLines = [];
  const stageTraitMethods = [];
  const noopTraitMethods = [];
  const matchCases = [];

  for (const st of saga.steps) {
    const stKey = st.id || st.name;
    const stPascal = toPascal(scalaIdent(stKey, 'Step'));
    const stCamel = toCamel(scalaIdent(stKey, 'step'));
    const built = buildMonarchStepOutcomeLines(stKey, stPascal, normalizeStepOutcomes(st.outcomes));
    stepLines.push(...built.stepLines);
    stageTraitMethods.push(`    def ${stCamel}(request: ${stPascal}Request): Future[${stPascal}Result]`);
    const noopExpr =  `Future.failed(new IllegalStateException(${JSON.stringify(`stages not wired for pipeline step ${stKey}: NoopStages is not a production implementation`)}))`;
    noopTraitMethods.push(`    override def ${stCamel}(request: ${stPascal}Request): Future[${stPascal}Result] = ${noopExpr}`);
    matchCases.push(
      `      case ${JSON.stringify(stKey)} =>`,
      `        stages.${stCamel}(${stPascal}Request(state.inputs.correlationId, state)).map {`,
      ...built.outcomeCaseLines,
      '        }',
    );
  }

  const planIds = saga.steps.map(st => JSON.stringify(st.id || st.name)).join(', ');
  files[`app/${pkgDir}/application/process/${execName}.scala`] = [
    anchor,
    `package ${packageName}.application.process`,
    '',
    `import ${rp.monarchPackage}.{StageError, StageFailedException}`,
    'import scala.concurrent.{ExecutionContext, Future}',
    '',
    `/** Pure Monarch 0.3.0 execution plan for pipeline ${saga.rawName} (confirmed-prefix + outcomes).`,
    '  * Host assembly lives in infrastructure.bootstrap; persisted-state encoding in infrastructure.persistence. */',
    `object ${execName} {`,
    '  val PlanVersion: String = "v2.1"',
    `  val Plan: Vector[String] = Vector(${planIds})`,
    '',
    '  final case class Inputs(correlationId: String, payload: Map[String, String] = Map.empty)',
    '  final case class State(',
    '    inputs: Inputs,',
    '    confirmedSteps: Vector[String] = Vector.empty,',
    '    stepOutputs: Map[String, Map[String, String]] = Map.empty',
    '  )',
    '',
    ...stepLines,
    '',
    '  trait Stages {',
    ...stageTraitMethods,
    '  }',
    '',
    '  object NoopStages extends Stages {',
    ...noopTraitMethods,
    '  }',
    '',
    '  /** Monarch `interpreter` for this plan: dispatches one static step through `stages`',
    '    * and folds continue-outcomes onto the confirmed prefix (no host/persistence integration). */',
    '  def stepInterpreter(',
    '    stages: Stages',
    '  )(implicit ec: ExecutionContext): (String, State) => Future[State] =',
    '    (step, state) => step match {',
    ...matchCases,
    '        case other => Future.failed(new IllegalArgumentException(s"unknown static step: $other"))',
    '    }',
    '}',
    '',
  ].join('\n');

  const monarchCodecClass = `${flow}MonarchStateCodec`;
  files[`app/${pkgDir}/infrastructure/persistence/${monarchCodecClass}.scala`] = [
    anchor,
    `package ${packageName}.infrastructure.persistence`,
    '',
    'import java.nio.charset.StandardCharsets',
    `import ${rp.monarchPersistencePackage}.StateCodec`,
    `import ${packageName}.application.process.${execName}`,
    'import play.api.libs.json.{Format, Json}',
    '',
    `/** Persisted-state codec for pipeline ${saga.rawName} (play-json envelope pinned to ${execName}.PlanVersion). */`,
    `object ${monarchCodecClass} {`,
    `  private final case class PersistedEnvelope(planVersion: String, state: ${execName}.State)`,
    '',
    `  private implicit val inputsFormat: Format[${execName}.Inputs] = Json.format[${execName}.Inputs]`,
    `  private implicit val stateFormat: Format[${execName}.State] = Json.format[${execName}.State]`,
    '  private implicit val envelopeFormat: Format[PersistedEnvelope] = Json.format[PersistedEnvelope]',
    '',
    `  val codec: StateCodec[${execName}.State] = StateCodec[${execName}.State](`,
    `    state => Json.stringify(Json.toJson(PersistedEnvelope(${execName}.PlanVersion, state))).getBytes(StandardCharsets.UTF_8),`,
    '    bytes => {',
    '      val env = Json.parse(new String(bytes, StandardCharsets.UTF_8)).as[PersistedEnvelope]',
    `      require(env.planVersion == ${execName}.PlanVersion, ` + 's"incompatible Monarch plan version: ${env.planVersion}")',
    '      env.state',
    '    }',
    ')',
    '}',
    '',
  ].join('\n');

  const monarchBootClass = `${flow}MonarchBootstrap`;
  files[`app/${pkgDir}/infrastructure/bootstrap/${monarchBootClass}.scala`] = [
    anchor,
    `package ${packageName}.infrastructure.bootstrap`,
    '',
    'import akka.actor.typed.Behavior',
    'import akka.cluster.sharding.typed.scaladsl.{ClusterSharding, Entity, EntityTypeKey}',
    'import akka.persistence.typed.PersistenceId',
    'import javax.inject.{Inject, Singleton}',
    `import ${rp.monarchPersistencePackage}.{PersistentMonarch, RunObserver}`,
    `import ${packageName}.application.process.${execName}`,
    `import ${packageName}.infrastructure.persistence.${monarchCodecClass}`,
    'import scala.concurrent.ExecutionContext',
    '',
    `/** Guice singleton host factory mounting Monarch 0.3.0 execution plan for ${saga.rawName}. */`,
    '@Singleton',
    `final class ${monarchBootClass} @Inject()()(implicit ec: ExecutionContext) {`,
    `  val planSteps: Vector[String] = ${execName}.Plan`,
    '',
    '  private def persistenceIdFor(correlationId: String): PersistenceId =',
    `    PersistenceId.ofUniqueId(s"${flowKebab}-$correlationId")`,
    '',
    '  def persistenceId(correlationId: String): String = persistenceIdFor(correlationId).id',
    '',
    '  def behaviorFor(',
    '    correlationId: String,',
    `    stages: ${execName}.Stages,`,
    `    observer: RunObserver[${execName}.State] = RunObserver.nop[${execName}.State]`,
    `  ): Behavior[PersistentMonarch.Command[${execName}.State]] = {`,
    '    require(correlationId != null && correlationId.nonEmpty, "correlationId must be non-empty")',
    '    require(stages != null && observer != null, "stages and observer are required")',
    `    PersistentMonarch.behavior[String, ${execName}.State](`,
    '      persistenceIdFor(correlationId),',
    `      ${execName}.Plan,`,
    `      ${execName}.stepInterpreter(stages),`,
    `      ${monarchCodecClass}.codec,`,
    '      identity[String],',
    '      None,',
    '      observer',
    '    )',
    '  }',
    '',
    `  val EntityKey: EntityTypeKey[PersistentMonarch.Command[${execName}.State]] =`,
    `    EntityTypeKey[PersistentMonarch.Command[${execName}.State]](${JSON.stringify(`${flow}Monarch`)})`,
    '',
    '  def initSharding(',
    '    sharding: ClusterSharding,',
    `    stages: ${execName}.Stages,`,
    `    observer: RunObserver[${execName}.State] = RunObserver.nop[${execName}.State]`,
    '  ): Unit = {',
    '    sharding.init(Entity(EntityKey)(ctx => behaviorFor(ctx.entityId, stages, observer)))',
    '  }',
    '}',
    '',
  ].join('\n');

  monarchBootstraps.push({ flow, className: monarchBootClass });
}

function emitSagasAndPipelines({ canonicalV2, packageName, pkgDir, docId, rp, files, handwrittenFiles, hostSerializers, sagaBootstraps, monarchBootstraps, familiesUsed }) {
  // Participant sagas generate real definition/adapter/reconciliation
  // (H-22), never the string-fold shadow module; pipelines unchanged.
  const participant = participantSagas(canonicalV2);
  for (const saga of participant) emitParticipantSaga({ saga, canonicalV2, packageName, pkgDir, docId, rp, files, handwrittenFiles });
  if (participant.length > 0) familiesUsed.push('strict-saga-module', 'pipeline-invocation-face');
  const pNames = new Set(participant.map(s => s.name));
  const sagas = deriveSagaSpecs(canonicalV2).filter(s => !(s.kind === 'saga' && pNames.has(s.rawName)));
  for (const saga of sagas) {
    const flow = saga.name.replace(/Saga$/u, '') || saga.name;
    const flowSnake = toSnake(flow);
    const anchorSection = saga.kind === 'pipeline' ? 'pipelines' : 'sagas';
    const anchor = `// @knowledge source:${docId}#/${anchorSection}/${saga.rawName}`;

    files[`app/${pkgDir}/application/process/${flow}InvocationFace.scala`] = [
      anchor,
      `package ${packageName}.application.process`,
      '',
      `import ${rp.commonPackage}.CommonTypes.iMadzError`,
      'import scala.concurrent.Future',
      '',
      `object ${flow}InvocationFace {`,
      `  final case class StartRequest(correlationId: String, payload: Map[String, Any] = Map.empty)`,
      `  final case class StepOutcome(step: String, succeeded: Boolean, detail: String = "")`,
      `  final case class ExecutionResult(correlationId: String, completed: Boolean, outcomes: Seq[StepOutcome])`,
      '',
      '  trait Client {',
      '    def start(req: StartRequest): Future[Either[iMadzError, ExecutionResult]]',
      '  }',
      '}',
      '',
    ].join('\n');

    const stepNames = saga.steps.map(s => JSON.stringify(s.target)).join(', ');
    files[`app/${pkgDir}/application/process/${flow}SagaModule.scala`] = [
      anchor,
      `package ${packageName}.application.process`,
      '',
      `import ${rp.commonPackage}.CborSerializable`,
      '',
      `object ${flow}SagaModule {`,
      `  val FlowName: String = ${JSON.stringify(flow)}`,
      `  val TriggerEvent: String = ${JSON.stringify(saga.triggerEvent)}`,
      `  val OrderedSteps: Vector[String] = Vector(${stepNames})`,
      ...(saga.kind === 'pipeline' ? [
        `  val OrderedStepOutcomes: Map[String, Vector[String]] = Map(${saga.steps.map(s => `${JSON.stringify(s.id || s.target)} -> Vector(${(s.outcomes ?? []).map(o => JSON.stringify(`${o.code}->${o.action}`)).join(', ')})`).join(', ')})`,
      ] : []),
      '',
      '  sealed trait SagaEvent extends CborSerializable',
      `  final case class Started(correlationId: String) extends SagaEvent`,
      `  final case class StepCompleted(correlationId: String, step: String) extends SagaEvent`,
      `  final case class Compensated(correlationId: String, failedStep: String, reason: String) extends SagaEvent`,
      `  final case class Completed(correlationId: String) extends SagaEvent`,
      '',
      '  final case class SagaState(',
      '    correlationId: String = "",',
      '    completedSteps: Vector[String] = Vector.empty,',
      '    status: String = "pending"',
      '  ) {',
      '    def isTerminal: Boolean = status == "completed" || status == "compensated"',
      '    def applyEvent(ev: SagaEvent): SagaState = ev match {',
      '      case Started(cid)                => if (isTerminal) this else copy(correlationId = cid, status = "running")',
      '      case StepCompleted(_, step)      => if (isTerminal || completedSteps.contains(step)) this else copy(completedSteps = completedSteps :+ step)',
      '      case Compensated(_, _, _)        => if (status == "completed") this else copy(status = "compensated")',
      '      case Completed(_)                => if (status == "compensated") this else copy(status = "completed")',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');

    files[`app/${pkgDir}/application/process/${flow}FixtureHost.scala`] = [
      anchor,
      `package ${packageName}.application.process`,
      '',
      `import ${packageName}.application.process.${flow}SagaModule._`,
      '',
      `/** Deterministic fixture host for testing ${flow} replay and compensation paths (family #41). */`,
      `object ${flow}FixtureHost {`,
      '  def replay(events: Seq[SagaEvent]): SagaState =',
      '    events.foldLeft(SagaState())(_.applyEvent(_))',
      '',
      '  def nextPendingStep(state: SagaState): Option[String] =',
      '    if (state.isTerminal) None else OrderedSteps.find(step => !state.completedSteps.contains(step))',
      '}',
      '',
    ].join('\n');

    const compHostLines = saga.kind === 'pipeline'
      ? [
          anchor,
          `package ${packageName}.application.process`,
          '',
          'import akka.actor.typed.{ActorRef, Behavior}',
          'import akka.actor.typed.scaladsl.Behaviors',
          'import akka.cluster.sharding.typed.scaladsl.EntityTypeKey',
          `import ${rp.monarchPackage}.StageFailedException`,
          `import ${packageName}.application.process.${flow}InvocationFace._`,
          'import scala.concurrent.{ExecutionContext, Future}',
          'import scala.util.{Failure, Success}',
          '',
          `object ${flow}CompositionHost {`,
          '  sealed trait Command',
          '  final case class Start(req: StartRequest, replyTo: ActorRef[ExecutionResult]) extends Command',
          '  private final case class RunFinished(replyTo: ActorRef[ExecutionResult], result: ExecutionResult) extends Command',
          '',
          `  val TypeKey: EntityTypeKey[Command] = EntityTypeKey[Command](${JSON.stringify(`${flow}Host`)})`,
          '',
          `  def apply(entityId: String, stages: ${flow}MonarchExecution.Stages): Behavior[Command] =`,
          '    Behaviors.setup { ctx =>',
          '      implicit val ec: ExecutionContext = ctx.executionContext',
          `      val interpreter = ${flow}MonarchExecution.stepInterpreter(stages)`,
          '      Behaviors.receiveMessage {',
          '        case Start(req, replyTo) =>',
          '          val strPayload = req.payload.map { case (k, v) => k -> Option(v).map(_.toString).getOrElse("") }',
          `          val initState = ${flow}MonarchExecution.State(${flow}MonarchExecution.Inputs(req.correlationId, strPayload))`,
          `          val runFuture: Future[ExecutionResult] = ${flow}MonarchExecution.Plan`,
          `            .foldLeft(Future.successful[(Option[String], ${flow}MonarchExecution.State, Vector[StepOutcome])]((None, initState, Vector.empty))) { (accF, step) =>`,
          '              accF.flatMap {',
          '                case halted @ (Some(_), _, _) => Future.successful(halted)',
          '                case (None, st, acc) =>',
          '                  interpreter(step, st)',
          '                    .map(nextSt => (None, nextSt, acc :+ StepOutcome(step, succeeded = true)))',
          '                    .recover {',
          '                      case sf: StageFailedException =>',
          '                        (Some(step), st, acc :+ StepOutcome(step, succeeded = false, detail = Option(sf.getMessage).getOrElse(sf.error.detail)))',
          '                      case ex: Throwable =>',
          '                        (Some(step), st, acc :+ StepOutcome(step, succeeded = false, detail = Option(ex.getMessage).getOrElse(ex.getClass.getSimpleName)))',
          '                    }',
          '              }',
          '            }',
          '            .map { case (failedOpt, _, outcomes) => ExecutionResult(req.correlationId, completed = failedOpt.isEmpty, outcomes = outcomes) }',
          '          ctx.pipeToSelf(runFuture) {',
          '            case Success(res) => RunFinished(replyTo, res)',
          '            case Failure(ex)  => RunFinished(replyTo, ExecutionResult(req.correlationId, completed = false, outcomes = Vector(StepOutcome("pipeline", succeeded = false, detail = Option(ex.getMessage).getOrElse(ex.getClass.getSimpleName)))))',
          '          }',
          '          Behaviors.same',
          '        case RunFinished(replyTo, result) =>',
          '          replyTo ! result',
          '          Behaviors.same',
          '      }',
          '    }',
          '}',
          '',
        ]
      : [
          anchor,
          `package ${packageName}.application.process`,
          '',
          'import akka.actor.typed.{ActorRef, Behavior}',
          'import akka.actor.typed.scaladsl.Behaviors',
          'import akka.cluster.sharding.typed.scaladsl.EntityTypeKey',
          `import ${packageName}.application.process.${flow}InvocationFace._`,
          `import ${packageName}.application.process.${flow}SagaModule._`,
          '',
          `object ${flow}CompositionHost {`,
          '  sealed trait Command',
          '  final case class Start(req: StartRequest, replyTo: ActorRef[ExecutionResult]) extends Command',
          '',
          `  val TypeKey: EntityTypeKey[Command] = EntityTypeKey[Command](${JSON.stringify(`${flow}Host`)})`,
          '',
          '  def apply(entityId: String): Behavior[Command] =',
          '    Behaviors.receiveMessage {',
          '      case Start(req, replyTo) =>',
          '        val outcomes = OrderedSteps.map(s => StepOutcome(s, succeeded = false, detail = "stages not wired: saga execution not implemented"))',
          '        replyTo ! ExecutionResult(req.correlationId, completed = false, outcomes = outcomes)',
          '        Behaviors.same',
          '    }',
          '}',
          '',
        ];
    files[`app/${pkgDir}/application/process/${flow}CompositionHost.scala`] = compHostLines.join('\n');

    files[`app/${pkgDir}/infrastructure/bootstrap/${flow}ProcessBootstrap.scala`] = [
      anchor,
      `package ${packageName}.infrastructure.bootstrap`,
      '',
      'import akka.cluster.sharding.typed.scaladsl.{ClusterSharding, Entity}',
      `import ${packageName}.application.process.${flow}CompositionHost`,
      ...(saga.kind === 'pipeline' ? [`import ${packageName}.application.process.${flow}MonarchExecution`] : []),
      '',
      `trait ${flow}ProcessBootstrap {`,
      ...(saga.kind === 'pipeline' // H-06: pipeline stages are a required wiring input
        ? [`  protected def init${flow}Process(sharding: ClusterSharding, stages: ${flow}MonarchExecution.Stages): Unit = {`, `    sharding.init(Entity(${flow}CompositionHost.TypeKey)(ctx => ${flow}CompositionHost(ctx.entityId, stages)))`]
        : [`  protected def init${flow}Process(sharding: ClusterSharding): Unit = {`, `    sharding.init(Entity(${flow}CompositionHost.TypeKey)(ctx => ${flow}CompositionHost(ctx.entityId)))`]),
      '  }',
      '}',
      '',
    ].join('\n');

    files[`app/protobuf/${flowSnake}_host.proto`] = [
      'syntax = "proto3";',
      '',
      `package ${packageName}.infrastructure.proto;`,
      '',
      `message ${flow}StartedPO {`,
      '  string correlation_id = 1;',
      '}',
      '',
      `message ${flow}StepCompletedPO {`,
      '  string correlation_id = 1;',
      '  string step = 2;',
      '}',
      '',
      `message ${flow}CompletedPO {`,
      '  string correlation_id = 1;',
      '}',
      '',
    ].join('\n');

    files[`app/${pkgDir}/infrastructure/persistence/${flow}HostSerializer.scala`] = [
      anchor,
      `package ${packageName}.infrastructure.persistence`,
      '',
      'import akka.serialization.SerializerWithStringManifest',
      `import ${packageName}.application.process.${flow}SagaModule._`,
      'import java.nio.charset.StandardCharsets',
      'import play.api.libs.json.{Format, Json}',
      '',
      `final class ${flow}HostSerializer extends SerializerWithStringManifest {`,
      '  private implicit val startedFmt: Format[Started] = Json.format[Started]',
      '  private implicit val stepCompletedFmt: Format[StepCompleted] = Json.format[StepCompleted]',
      '  private implicit val compensatedFmt: Format[Compensated] = Json.format[Compensated]',
      '  private implicit val completedFmt: Format[Completed] = Json.format[Completed]',
      '',
      `  override def identifier: Int = ${deterministicSerializerId(`${packageName}.infrastructure.persistence.${flow}HostSerializer`)}`,
      '',
      '  override def manifest(o: AnyRef): String = o match {',
      '    case _: Started       => "Started"',
      '    case _: StepCompleted => "StepCompleted"',
      '    case _: Compensated   => "Compensated"',
      '    case _: Completed     => "Completed"',
      `    case other => throw new IllegalArgumentException(s"Unsupported ${flow}Host event: \${other.getClass.getName}")`,
      '  }',
      '',
      '  override def toBinary(o: AnyRef): Array[Byte] = {',
      '    val js = o match {',
      '      case e: Started       => Json.toJson(e)',
      '      case e: StepCompleted => Json.toJson(e)',
      '      case e: Compensated   => Json.toJson(e)',
      '      case e: Completed     => Json.toJson(e)',
      `      case other => throw new IllegalArgumentException(s"Unsupported ${flow}Host event: \${other.getClass.getName}")`,
      '    }',
      '    Json.stringify(js).getBytes(StandardCharsets.UTF_8)',
      '  }',
      '',
      '  override def fromBinary(bytes: Array[Byte], manifest: String): AnyRef = {',
      '    val js = Json.parse(new String(bytes, StandardCharsets.UTF_8))',
      '    manifest match {',
      '      case "Started"       => js.as[Started]',
      '      case "StepCompleted" => js.as[StepCompleted]',
      '      case "Compensated"   => js.as[Compensated]',
      '      case "Completed"     => js.as[Completed]',
      `      case other => throw new IllegalArgumentException(s"Unknown ${flow}Host manifest: $other")`,
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');

    hostSerializers.push({
      key: `${toKebab(flow)}-host`,
      serializerClass: `${packageName}.infrastructure.persistence.${flow}HostSerializer`,
      eventClass: `${packageName}.application.process.${flow}SagaModule$SagaEvent`,
    });
    sagaBootstraps.push({ flow, method: `init${flow}Process`, traitName: `${flow}ProcessBootstrap`, kind: saga.kind });

    if (saga.kind === 'pipeline') {
      emitMonarchPipelineFiles({ saga, flow, anchor, packageName, pkgDir, rp, files, monarchBootstraps });
    }
  }
  if (sagas.length > 0) {
    familiesUsed.push(
      'strict-saga-module',
      'strict-fixture-host',
      'composition-invocation-host',
      'pipeline-invocation-face',
      'process-bootstrap',
    );
  }
}

function emitEffectBoundaries({ canonicalV2, packageName, pkgDir, docId, rp, files, handwrittenFiles, effectSerializers, effectBootstraps, effectPorts, familiesUsed }) {
  const effects = deriveEffectSpecs(canonicalV2);
  for (const eff of effects) {
    const effName = eff.name.replace(/Effect$/u, '') || eff.name;
    const effSnake = toSnake(effName);
    const anchor = `// @knowledge source:${docId}#/effects/${eff.rawName}`;

    files[`app/${pkgDir}/application/process/${effName}EffectFace.scala`] = [
      anchor,
      `package ${packageName}.application.process`,
      '',
      `import ${rp.commonPackage}.CborSerializable`,
      'import scala.concurrent.Future',
      '',
      `object ${effName}EffectFace {`,
      `  val Protocol: String = ${JSON.stringify(eff.protocol)}`,
      '',
      '  sealed trait EffectEvent extends CborSerializable',
      '  final case class EffectRequested(idempotencyKey: String, operation: String) extends EffectEvent',
      '  final case class EffectConfirmed(idempotencyKey: String, externalRef: String) extends EffectEvent',
      '  final case class EffectReconciled(idempotencyKey: String, status: String) extends EffectEvent',
      '',
      '  trait Port {',
      ...eff.operations.map(op => `    def ${toCamel(toPascal(op))}(idempotencyKey: String, payload: Map[String, Any]): Future[EffectEvent]`),
      '  }',
      '}',
      '',
    ].join('\n');

    files[`app/${pkgDir}/infrastructure/bootstrap/${effName}EffectBootstrap.scala`] = [
      anchor,
      `package ${packageName}.infrastructure.bootstrap`,
      '',
      'import akka.actor.typed.ActorSystem',
      `import ${packageName}.application.process.${effName}EffectFace`,
      '',
      `trait ${effName}EffectBootstrap {`,
      `  protected def init${effName}Effect(system: ActorSystem[Nothing]): Unit = {`,
      `    val _ = (${effName}EffectFace.Protocol, system.name)`,
      '  }',
      '}',
      '',
    ].join('\n');

    files[`app/protobuf/${effSnake}_effect.proto`] = [
      'syntax = "proto3";',
      '',
      `package ${packageName}.infrastructure.proto;`,
      '',
      `message ${effName}RequestedPO {`,
      '  string idempotency_key = 1;',
      '  string operation = 2;',
      '}',
      '',
      `message ${effName}ConfirmedPO {`,
      '  string idempotency_key = 1;',
      '  string external_ref = 2;',
      '}',
      '',
    ].join('\n');

    files[`app/${pkgDir}/infrastructure/persistence/${effName}EffectSerializer.scala`] = [
      anchor,
      `package ${packageName}.infrastructure.persistence`,
      '',
      'import akka.serialization.SerializerWithStringManifest',
      `import ${packageName}.application.process.${effName}EffectFace._`,
      'import java.nio.charset.StandardCharsets',
      'import play.api.libs.json.{Format, Json}',
      '',
      `final class ${effName}EffectSerializer extends SerializerWithStringManifest {`,
      '  private implicit val requestedFmt: Format[EffectRequested] = Json.format[EffectRequested]',
      '  private implicit val confirmedFmt: Format[EffectConfirmed] = Json.format[EffectConfirmed]',
      '  private implicit val reconciledFmt: Format[EffectReconciled] = Json.format[EffectReconciled]',
      '',
      `  override def identifier: Int = ${deterministicSerializerId(`${packageName}.infrastructure.persistence.${effName}EffectSerializer`)}`,
      '',
      '  override def manifest(o: AnyRef): String = o match {',
      '    case _: EffectRequested  => "EffectRequested"',
      '    case _: EffectConfirmed  => "EffectConfirmed"',
      '    case _: EffectReconciled => "EffectReconciled"',
      `    case other => throw new IllegalArgumentException(s"Unsupported ${effName}Effect event: \${other.getClass.getName}")`,
      '  }',
      '',
      '  override def toBinary(o: AnyRef): Array[Byte] = {',
      '    val js = o match {',
      '      case e: EffectRequested  => Json.toJson(e)',
      '      case e: EffectConfirmed  => Json.toJson(e)',
      '      case e: EffectReconciled => Json.toJson(e)',
      `      case other => throw new IllegalArgumentException(s"Unsupported ${effName}Effect event: \${other.getClass.getName}")`,
      '    }',
      '    Json.stringify(js).getBytes(StandardCharsets.UTF_8)',
      '  }',
      '',
      '  override def fromBinary(bytes: Array[Byte], manifest: String): AnyRef = {',
      '    val js = Json.parse(new String(bytes, StandardCharsets.UTF_8))',
      '    manifest match {',
      '      case "EffectRequested"  => js.as[EffectRequested]',
      '      case "EffectConfirmed"  => js.as[EffectConfirmed]',
      '      case "EffectReconciled" => js.as[EffectReconciled]',
      `      case other => throw new IllegalArgumentException(s"Unknown ${effName}Effect manifest: $other")`,
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');

    effectSerializers.push({
      key: `${toKebab(effName)}-effect`,
      serializerClass: `${packageName}.infrastructure.persistence.${effName}EffectSerializer`,
      eventClass: `${packageName}.application.process.${effName}EffectFace$EffectEvent`,
    });
    effectBootstraps.push({ effName, method: `init${effName}Effect`, traitName: `${effName}EffectBootstrap` });
    effectPorts.push(effName);

    handwrittenFiles[`handwritten/scala/${pkgDir}/infrastructure/effects/${effName}EffectPortImpl.scala`] = [
      `// Handwritten S1 side-effect adapter isolation zone for ${effName}EffectFace.Port (protocol: ${eff.protocol}).`,
      '// Replace default stub responses with real external gateway/reconcile calls; truthsrc generate-v2 will never overwrite this file.',
      anchor,
      `package ${packageName}.infrastructure.effects`,
      '',
      `import ${packageName}.application.process.${effName}EffectFace`,
      `import ${packageName}.application.process.${effName}EffectFace.{EffectEvent, EffectRequested}`,
      'import scala.concurrent.Future',
      '',
      `final class ${effName}EffectPortImpl extends ${effName}EffectFace.Port {`,
      ...eff.operations.map(op => {
        const method = toCamel(toPascal(op));
        return `  override def ${method}(idempotencyKey: String, payload: Map[String, Any]): Future[EffectEvent] = Future.successful(EffectRequested(idempotencyKey, ${JSON.stringify(op)}))`;
      }),
      '}',
      '',
    ].join('\n');
  }
  if (effects.length > 0) {
    familiesUsed.push('effect-face', 'effect-bootstrap');
  }
}

function emitAggregateDeadlineSchedulers({ aggregates, packageName, pkgDir, docId, nominalIdx, files, deadlineSchedulers }) {
  for (const agg of aggregates) {
    const deadlines = agg.deadlines ?? [];
    if (deadlines.length === 0) continue;
    const aggName = agg.name;
    const aggKebab = toKebab(aggName);
    const idField = agg.idField ?? 'id';
    const cmdByName = new Map((agg.commands ?? []).map(c => [c.name, c]));
    let needsValuesImport = false;
    const cmdDecls = [];
    const matchLines = [];
    const helperMethods = [];

    for (const dl of deadlines) {
      const dlPascal = toPascal(scalaIdent(dl.name, 'Deadline'));
      const timerKey = `${aggKebab}-${toKebab(dl.name)}`;
      const defaultDur = parseGraceWindowToScalaDuration(dl.graceWindow);
      const triggerCmd = dl.triggerCommand ? cmdByName.get(dl.triggerCommand) : null;

      cmdDecls.push(`  final case class Schedule${dlPascal}(entityId: String, delay: FiniteDuration = ${defaultDur}) extends Command`);
      cmdDecls.push(`  final case class Cancel${dlPascal}(entityId: String) extends Command`);
      cmdDecls.push(`  private final case class Fire${dlPascal}(entityId: String) extends Command`);

      let dispatchExpr = '// No triggerCommand configured on this deadline';
      if (triggerCmd) {
        const dlArgs = dl.commandArgs && typeof dl.commandArgs === 'object' ? dl.commandArgs : {};
        const paramExprs = (triggerCmd.params ?? triggerCmd.parameters ?? []).map(p => {
          if (typeUsesNominal(p.resolvedType, nominalIdx)) needsValuesImport = true;
          return Object.hasOwn(dlArgs, p.name)
            ? scalaLiteralForDeadlineArg(dlArgs[p.name], p.resolvedType, nominalIdx, p.name, idField)
            : defaultScalaLiteralForType(p.resolvedType, nominalIdx, p.name, idField);
        });
        dispatchExpr = `sharding.entityRefFor(${aggName}Aggregate.EntityKey, entityId) ! ${aggName}Protocol.${triggerCmd.name}(${[...paramExprs, 'replyAdapter'].join(', ')})`;
      }

      matchLines.push(
        `        case Schedule${dlPascal}(entityId, delay) =>`,
        `          timers.startSingleTimer(s"${timerKey}-$entityId", Fire${dlPascal}(entityId), delay)`,
        '          Behaviors.same',
        `        case Cancel${dlPascal}(entityId) =>`,
        `          timers.cancel(s"${timerKey}-$entityId")`,
        '          Behaviors.same',
        `        case Fire${dlPascal}(entityId) =>`,
        `          ${dispatchExpr}`,
        '          Behaviors.same',
      );

      helperMethods.push(
        `  def schedule${dlPascal}(entityId: String, delay: FiniteDuration = ${defaultDur}): Unit =`,
        `    schedulerRef ! ${aggName}DeadlineScheduler.Schedule${dlPascal}(entityId, delay)`,
        '',
        `  def cancel${dlPascal}(entityId: String): Unit =`,
        `    schedulerRef ! ${aggName}DeadlineScheduler.Cancel${dlPascal}(entityId)`,
        '',
      );
    }

    const schedClass = `${aggName}DeadlineScheduler`;
    files[`app/${pkgDir}/infrastructure/bootstrap/${schedClass}.scala`] = [
      `// @knowledge source:${docId}#/aggregates/${aggName}/deadlines`,
      `package ${packageName}.infrastructure.bootstrap`,
      '',
      'import akka.actor.typed.{ActorRef, Behavior}',
      'import akka.actor.typed.scaladsl.Behaviors',
      'import akka.actor.typed.scaladsl.adapter._',
      'import akka.cluster.sharding.typed.scaladsl.ClusterSharding',
      'import javax.inject.{Inject, Singleton}',
      `import ${packageName}.application.aggregates.{${aggName}Aggregate, ${aggName}Protocol}`,
      ...(needsValuesImport ? [`import ${packageName}.domain.values._`] : []),
      'import scala.concurrent.duration._',
      '',
      `/** Akka Typed Timer deadline scheduler for ${aggName} aggregate deadlines (GL-15). */`,
      `object ${schedClass} {`,
      '  sealed trait Command',
      ...cmdDecls,
      `  private final case class DispatchReply(reply: ${aggName}Protocol.Reply) extends Command`,
      '',
      '  def behavior(sharding: ClusterSharding): Behavior[Command] =',
      '    Behaviors.setup { context =>',
      `      val replyAdapter: ActorRef[${aggName}Protocol.Reply] = context.messageAdapter(DispatchReply.apply)`,
      '      Behaviors.withTimers { timers =>',
      '        Behaviors.receiveMessage {',
      ...matchLines,
      '          case DispatchReply(_) => Behaviors.same',
      '        }',
      '      }',
      '    }',
      '}',
      '',
      '@Singleton',
      `final class ${schedClass} @Inject()(`,
      '  classicSystem: akka.actor.ActorSystem,',
      '  sharding: ClusterSharding',
      ') {',
      `  private val schedulerRef: ActorRef[${schedClass}.Command] =`,
      `    classicSystem.toTyped.systemActorOf(${schedClass}.behavior(sharding), ${JSON.stringify(`${aggKebab}-deadline-scheduler`)})`,
      '',
      ...helperMethods,
      '}',
      '',
    ].join('\n');

    deadlineSchedulers.push({ aggName, className: schedClass });
  }
}

/**
 * Emit Orchestration, Saga, Effect Host, ToolGate Connectors, and External Event Bridges.
 */
export function emitV1OrchestrationSuite(canonicalV2, {
  packageName = 'example.v2',
  runtimeProfile = null,
  externalIntegrations = [],
} = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const rp = resolveRuntimeProfile({ runtimeProfile });
  const pkgDir = packageName.split('.').join('/');
  const aggregates = canonicalV2.structures?.aggregates ?? [];
  const nominalIdx = buildNominalIndex(canonicalV2);
  const files = {};
  const handwrittenFiles = {};
  const handwrittenMethodSpecs = {};
  const familiesUsed = [];
  const authorityAggs = new Set();
  const externalProducersByAgg = new Map();
  const hostSerializers = [];
  const effectSerializers = [];
  const sagaBootstraps = [];
  const monarchBootstraps = [];
  const deadlineSchedulers = [];
  const effectBootstraps = [];
  const effectPorts = [];

  emitExternalEventBridges({
    aggregates, externalIntegrations, context, packageName, pkgDir, docId, rp, nominalIdx,
    files, familiesUsed, authorityAggs, externalProducersByAgg,
  });

  const connectorPorts = emitToolGateConnectors({
    canonicalV2, context, packageName, pkgDir, docId, nominalIdx,
    files, handwrittenFiles, handwrittenMethodSpecs, familiesUsed,
  });

  emitSagasAndPipelines({
    canonicalV2, packageName, pkgDir, docId, rp,
    files, handwrittenFiles, hostSerializers, sagaBootstraps, monarchBootstraps, familiesUsed,
  });

  emitEffectBoundaries({
    canonicalV2, packageName, pkgDir, docId, rp,
    files, handwrittenFiles, effectSerializers, effectBootstraps, effectPorts, familiesUsed,
  });

  if (sagaBootstraps.length > 0 || effectBootstraps.length > 0) {
    const allTraits = [...sagaBootstraps.map(b => b.traitName), ...effectBootstraps.map(b => b.traitName)];
    const pipelineBoots = sagaBootstraps.filter(b => b.kind === 'pipeline');
    const stageParams = pipelineBoots.map(b => `  ${b.flow[0].toLowerCase() + b.flow.slice(1)}Stages: ${packageName}.application.process.${b.flow}MonarchExecution.Stages,`);
    const initLines = [...sagaBootstraps.map(b => b.kind === 'pipeline'
      ? `  ${b.method}(sharding, ${b.flow[0].toLowerCase() + b.flow.slice(1)}Stages)`
      : `  ${b.method}(sharding)`), ...effectBootstraps.map(b => `  ${b.method}(system)`)];
    files[`app/${pkgDir}/infrastructure/bootstrap/SagaCoordinatorBootstrap.scala`] = [
      `// @knowledge source:${docId}#/service/orchestration`,
      `package ${packageName}.infrastructure.bootstrap`,
      '',
      'import akka.actor.typed.ActorSystem',
      'import akka.actor.typed.scaladsl.adapter._',
      'import akka.cluster.sharding.typed.scaladsl.ClusterSharding',
      'import javax.inject.{Inject, Singleton}',
      '',
      '/** Guice eager-singleton orchestration bootstrap mounting all Saga Process & Effect engines. */',
      '@Singleton',
      'final class SagaCoordinatorBootstrap @Inject()(',
      '  classicSystem: akka.actor.ActorSystem,',
      ...stageParams,
      '  sharding: ClusterSharding',
      `) extends ${allTraits.join('\n  with ')} {`,
      '  private val system: ActorSystem[Nothing] = classicSystem.toTyped',
      '',
      ...initLines,
      '}',
      '',
    ].join('\n');
    familiesUsed.push('saga-coordinator-bootstrap');
  }

  emitAggregateDeadlineSchedulers({
    aggregates, packageName, pkgDir, docId, nominalIdx, files, deadlineSchedulers,
  });

  return {
    files,
    handwrittenFiles,
    handwrittenMethodSpecs,
    authorityAggs,
    externalProducersByAgg,
    hostSerializers,
    effectSerializers,
    connectorPorts,
    effectPorts,
    participantSagaSpecs: participantSagaSpecs(canonicalV2, packageName, rp),
    hasSagaCoordinator: sagaBootstraps.length > 0 || effectBootstraps.length > 0,
    hasMonarchPipelines: monarchBootstraps.length > 0,
    monarchBootstraps,
    deadlineSchedulers,
    familiesUsed,
  };
}
