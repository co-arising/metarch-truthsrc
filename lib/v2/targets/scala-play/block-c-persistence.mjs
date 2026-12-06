// Block C (Persistence & Actor Runtime): Protocol, Aggregate, Repository, Bootstrap, Proto3 Schema, Proto Converter, Serialization Adapter.
import { resolveCanonicalEventFields } from '../../structure-loader.mjs';
import { buildNominalIndex, isNominalRecord as isNominalRecordType, toV1TypeTree } from '../../codegen/scala-type-system.mjs';
import { family as protocolLayerFamily } from './families/protocol-layer.mjs';
import { family as aggregateLayerFamily } from './families/aggregate-layer.mjs';
import { family as aggregateRepositoryFamily } from './families/aggregate-repository.mjs';
import { family as aggregateBootstrapFamily } from './families/aggregate-bootstrap.mjs';
import { family as protoSchemaFamily } from './families/proto-schema.mjs';
import { family as protoConverterFamily } from './families/proto-converter.mjs';
import { family as serializationAdapterFamily } from './families/serialization-adapter.mjs';

export function toSnake(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
    .toLowerCase();
}

/**
 * ScalaPB decodes proto snake_case oneof field names by splitting on `_` and capitalizing each token.
 * Splitting on every uppercase transition ensures acronyms (e.g. `FundTASharesConfirmed` ->
 * `fund_t_a_shares_confirmed`) round-trip back to the exact ScalaPB case name `FundTASharesConfirmed`.
 */
function toProtoOneofSnake(name) {
  return String(name ?? '')
    .replace(/([A-Z])/gu, '_$1')
    .replace(/^_/u, '')
    .replace(/[^A-Za-z0-9_]+/gu, '_')
    .replace(/_+/gu, '_')
    .toLowerCase();
}

const upperDigitFollowers = s =>
  s.replace(/([0-9])([a-z])/gu, (m, digit, lower) => digit + lower.toUpperCase());

/**
 * ScalaPB proto-field -> Scala accessor (GL-22, measured against scalapb-generated
 * src_managed output rather than a documented algorithm):
 * snake-caseify at uppercase boundaries, then per-segment initial casing (lower for
 * the leading segment unless `pascal`, upper afterwards), and every lowercase letter
 * directly after a digit is uppercased (`p2b_confirmed` -> `p2BConfirmed`;
 * oneof member Pascal form `p2b_flow_confirmed` -> `P2BFlowConfirmed`).
 * Fields without a digit-lowercase boundary round-trip unchanged.
 */
function toProtoScalaName(name, pascal = false) {
  const segs = toSnake(name).split('_').filter(Boolean);
  if (segs.length === 0) return String(name ?? '');
  return segs.map((seg, i) => {
    const head = (pascal || i > 0)
      ? seg.charAt(0).toUpperCase()
      : seg.charAt(0).toLowerCase();
    return upperDigitFollowers(head + seg.slice(1));
  }).join('');
}

function protoScalarType(kind) {
  switch (kind) {
    case 'int': return 'int64';
    case 'bool': return 'bool';
    case 'decimal': return 'string';
    case 'string':
    default: return 'string';
  }
}

function isContainerKind(kind) {
  return kind === 'optional' || kind === 'sequence' || kind === 'map';
}

function boxSlugForType(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Int';
    case 'bool': return 'Bool';
    case 'string': return 'String';
    case 'decimal': return 'Decimal';
    case 'optional': return `Opt${boxSlugForType(rt.element, nominalIdx)}`;
    case 'sequence': return `Seq${boxSlugForType(rt.element, nominalIdx)}`;
    case 'map': return `Map${boxSlugForType(rt.value, nominalIdx)}`;
    case 'record':
      return isNominalRecordType(rt, nominalIdx) ? rt.typeName : 'String';
    default:
      return 'String';
  }
}

function scalaTypeForConverter(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${scalaTypeForConverter(rt.element, nominalIdx)}]`;
    case 'sequence': return `Vector[${scalaTypeForConverter(rt.element, nominalIdx)}]`;
    case 'map': return `Map[String, ${scalaTypeForConverter(rt.value, nominalIdx)}]`;
    case 'record':
      return isNominalRecordType(rt, nominalIdx) ? rt.typeName : 'String';
    default:
      return 'String';
  }
}

function registerNestedContainerBox(rt, nominalIdx, nestedBoxes) {
  const slug = boxSlugForType(rt, nominalIdx);
  const poName = `${slug}BoxPO`;
  if (nestedBoxes.has(poName)) return nestedBoxes.get(poName);
  let fieldName;
  if (rt.kind === 'optional') fieldName = 'value';
  else if (rt.kind === 'sequence') fieldName = 'items';
  else fieldName = 'entries';
  const protoField = toProtoFieldSpec(fieldName, rt, 1, nominalIdx, nestedBoxes);
  const typeInfo = toConverterTypeInfo(rt, nominalIdx, nestedBoxes);
  const box = {
    poName,
    kind: rt.kind,
    fieldName,
    scalaType: scalaTypeForConverter(rt, nominalIdx),
    protoMessage: { name: poName, fields: [protoField] },
    typeInfo,
  };
  nestedBoxes.set(poName, box);
  return box;
}

function resolveProtoInnerType(inner, nominalIdx, nestedBoxes) {
  if (nestedBoxes && isContainerKind(inner?.kind)) {
    return registerNestedContainerBox(inner, nominalIdx, nestedBoxes).poName;
  }
  if (isNominalRecordType(inner, nominalIdx)) {
    return `${inner.typeName}PO`;
  }
  return protoScalarType(inner?.kind);
}

function toProtoFieldSpec(fieldName, rt, number, nominalIdx, nestedBoxes = null) {
  if (!rt || typeof rt !== 'object') return { modifier: '', type: 'string', name: fieldName, number };
  switch (rt.kind) {
    case 'int':
    case 'bool':
    case 'string':
    case 'decimal':
      return { modifier: '', type: protoScalarType(rt.kind), name: fieldName, number };
    case 'optional':
      return { modifier: 'optional', type: resolveProtoInnerType(rt.element, nominalIdx, nestedBoxes), name: fieldName, number };
    case 'sequence':
      return { modifier: 'repeated', type: resolveProtoInnerType(rt.element, nominalIdx, nestedBoxes), name: fieldName, number };
    case 'map':
      return { modifier: '', type: `map<string, ${resolveProtoInnerType(rt.value, nominalIdx, nestedBoxes)}>`, name: fieldName, number };
    case 'record':
      return { modifier: '', type: isNominalRecordType(rt, nominalIdx) ? `${rt.typeName}PO` : 'string', name: fieldName, number };
    default:
      return { modifier: '', type: 'string', name: fieldName, number };
  }
}

const PRIM_NAME = { int: 'integer', bool: 'boolean', decimal: 'decimal' };
const converterPrimName = k => PRIM_NAME[k] ?? 'string';

function resolveContainerElementTypeInfo(el, prefix, nominalIdx, nestedBoxes) {
  if (nestedBoxes && isContainerKind(el?.kind)) {
    const box = registerNestedContainerBox(el, nominalIdx, nestedBoxes);
    return { kind: `${prefix}nominal`, poName: box.poName, typeId: box.poName };
  }
  if (isNominalRecordType(el, nominalIdx)) {
    return { kind: `${prefix}nominal`, poName: `${el.typeName}PO`, typeId: el.typeName };
  }
  return { kind: `${prefix}primitive`, primitive: converterPrimName(el?.kind) };
}

function toConverterTypeInfo(rt, nominalIdx, nestedBoxes = null) {
  if (!rt || typeof rt !== 'object') return { kind: 'primitive', primitive: 'string' };
  switch (rt.kind) {
    case 'int':
    case 'bool':
    case 'string':
    case 'decimal':
      return { kind: 'primitive', primitive: converterPrimName(rt.kind) };
    case 'record':
      return isNominalRecordType(rt, nominalIdx)
        ? { kind: 'nominal', poName: `${rt.typeName}PO`, typeId: rt.typeName }
        : { kind: 'primitive', primitive: 'string' };
    case 'optional':
      return resolveContainerElementTypeInfo(rt.element, 'optional-', nominalIdx, nestedBoxes);
    case 'sequence':
      return resolveContainerElementTypeInfo(rt.element, 'repeated-', nominalIdx, nestedBoxes);
    case 'map':
      return {
        kind: 'map',
        keyInfo: { kind: 'primitive', primitive: 'string' },
        valueInfo: resolveContainerElementTypeInfo(rt.value, '', nominalIdx, nestedBoxes),
      };
    default:
      return { kind: 'primitive', primitive: 'string' };
  }
}

function renderConverterFieldEncode(ti, expr) {
  switch (ti.kind) {
    case 'primitive': return ti.primitive === 'decimal' ? `${expr}.bigDecimal.toPlainString` : expr;
    case 'nominal': return `Some(encode${ti.poName}(${expr}))`;
    case 'optional-primitive': return ti.primitive === 'decimal' ? `${expr}.map(_.bigDecimal.toPlainString)` : expr;
    case 'optional-nominal': return `${expr}.map(encode${ti.poName})`;
    case 'repeated-primitive': return ti.primitive === 'decimal' ? `${expr}.map(_.bigDecimal.toPlainString)` : expr;
    case 'repeated-nominal': return `${expr}.map(encode${ti.poName})`;
    case 'map': {
      let vEnc = 'v';
      if (ti.valueInfo?.kind === 'nominal') vEnc = `encode${ti.valueInfo.poName}(v)`;
      else if (ti.valueInfo?.primitive === 'decimal') vEnc = 'v.bigDecimal.toPlainString';
      return vEnc === 'v' ? expr : `${expr}.map { case (k, v) => k -> ${vEnc} }`;
    }
    default: return expr;
  }
}

function renderConverterFieldDecode(ti, expr) {
  switch (ti.kind) {
    case 'primitive': return ti.primitive === 'decimal' ? `BigDecimal(${expr})` : expr;
    case 'nominal': return `decode${ti.poName}(req(${expr}))`;
    case 'optional-primitive': return ti.primitive === 'decimal' ? `${expr}.map(BigDecimal(_))` : expr;
    case 'optional-nominal': return `${expr}.map(decode${ti.poName})`;
    case 'repeated-primitive': return ti.primitive === 'decimal' ? `${expr}.map(BigDecimal(_)).toVector` : `${expr}.toVector`;
    case 'repeated-nominal': return `${expr}.map(decode${ti.poName}).toVector`;
    case 'map': {
      let vDec = 'v';
      if (ti.valueInfo?.kind === 'nominal') vDec = `decode${ti.valueInfo.poName}(v)`;
      else if (ti.valueInfo?.primitive === 'decimal') vDec = 'BigDecimal(v)';
      return vDec === 'v' ? expr : `${expr}.map { case (k, v) => k -> ${vDec} }`;
    }
    default: return expr;
  }
}

function renderNestedBoxConverterMethods(nestedBoxes) {
  const lines = [];
  for (const box of nestedBoxes.values()) {
    const enc = renderConverterFieldEncode(box.typeInfo, 'value');
    const dec = renderConverterFieldDecode(box.typeInfo, `value.${box.fieldName}`);
    lines.push(`  def encode${box.poName}(value: ${box.scalaType}): pb.${box.poName} = pb.${box.poName}(${box.fieldName} = ${enc})`);
    lines.push(`  def decode${box.poName}(value: pb.${box.poName}): ${box.scalaType} = ${dec}`);
  }
  return lines.join('\n');
}

function emitProtocolAndAggregateLayers({
  aggsWithCmds,
  context,
  packageName,
  runtimeProfile,
  docId,
  nominalIdx,
  externalProducersByAgg,
  files,
  familiesUsed,
}) {
  if (aggsWithCmds.length === 0) return;
  const plInput = {
    schemaVersion: 'truthsrc.protocol-layer-input/v1',
    ...(runtimeProfile ? { runtimeProfile } : {}),
    packages: [{ context, package: packageName }],
    aggregates: aggsWithCmds.map((agg) => ({
      context,
      name: agg.name,
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
      commands: (agg.commands ?? []).map((cmd) => ({
        name: cmd.name,
        source: { document: docId, pointer: `/aggregates/${agg.name}/commands/${cmd.name}` },
        parameters: (cmd.parameters ?? []).map(p => ({
          name: p.name,
          valueType: toV1TypeTree(p.resolvedType, context, nominalIdx),
        })),
      })),
      hosts: [],
      externalProducers: (externalProducersByAgg.get(agg.name) ?? []).map(ep => ({
        id: ep.id,
        outputType: ep.outputType,
      })),
    })),
  };
  Object.assign(files, protocolLayerFamily.renderAll(plInput));
  familiesUsed.push('protocol-layer');

  const alInput = {
    schemaVersion: 'truthsrc.aggregate-layer-input/v1',
    ...(runtimeProfile ? { runtimeProfile } : {}),
    packages: [{ context, package: packageName }],
    aggregates: aggsWithCmds.map((agg) => ({
      context,
      name: agg.name,
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
      commands: (agg.commands ?? []).map((cmd) => ({
        name: cmd.name,
        source: { document: docId, pointer: `/aggregates/${agg.name}/commands/${cmd.name}` },
      })),
      externalProducers: (externalProducersByAgg.get(agg.name) ?? []).map(ep => ({
        id: ep.id,
        outputType: ep.outputType,
        source: ep.source,
      })),
    })),
  };
  Object.assign(files, aggregateLayerFamily.renderAll(alInput));
  familiesUsed.push('aggregate-layer');
}

function collectSharedVoProtoData({ canonicalV2, docId, nominalIdx, nestedBoxes }) {
  const sharedVoMessages = [];
  const serializerEntries = [];
  const converterVos = [];

  for (const ex of canonicalV2.structures?.exactTypes ?? []) {
    const poName = `${ex.name}PO`;
    const amountField = ex.amountField ?? (ex.form === 'unit-decimal' ? 'amount' : 'value');
    const unitField = ex.form === 'unit-decimal' ? (ex.unitField ?? 'currency') : null;
    const fields = [{ modifier: '', type: 'string', name: amountField, number: 1 }];
    if (unitField) fields.push({ modifier: '', type: 'string', name: unitField, number: 2 });
    sharedVoMessages.push({ name: poName, fields });
    const src = { document: docId, pointer: `/exactTypes/${ex.name}` };
    serializerEntries.push({ poName, sources: [src] });
    converterVos.push({
      kind: 'exact',
      poName,
      typeId: ex.name,
      sources: [src],
      exact: {
        domainName: ex.name[0].toLowerCase() + ex.name.slice(1),
        amountField,
        ...(unitField ? { unitField } : {}),
        scale: Number.isInteger(ex.scale) && ex.scale > 0 ? ex.scale : 2,
        minor: false,
        representations: [{ capital: 'PO' }],
      },
    });
  }

  for (const vo of canonicalV2.structures?.valueObjects ?? []) {
    const poName = `${vo.name}PO`;
    const voFields = (vo.fields ?? []).length > 0
      ? vo.fields
      : [{ name: 'value', resolvedType: { kind: 'string' } }];
    sharedVoMessages.push({
      name: poName,
      fields: voFields.map((f, fi) => toProtoFieldSpec(f.name, f.resolvedType, fi + 1, nominalIdx, nestedBoxes)),
    });
    const src = { document: docId, pointer: `/valueObjects/${vo.name}` };
    serializerEntries.push({ poName, sources: [src] });
    converterVos.push({
      kind: 'record',
      poName,
      typeId: vo.name,
      sources: [src],
      fields: voFields.map(f => ({ name: f.name, typeInfo: toConverterTypeInfo(f.resolvedType, nominalIdx, nestedBoxes) })),
    });
  }

  return { sharedVoMessages, serializerEntries, converterVos };
}

function collectAggregateProtoData({ aggsWithEvents, context, docId, nominalIdx, nestedBoxes, serializerEntries }) {
  const converterAggs = [];
  const adapterSpecs = [];
  const aggProtoEntries = [];

  for (const agg of aggsWithEvents) {
    const aggProtoPath = `app/protobuf/${toSnake(agg.name)}.proto`;
    const stateFieldsRaw = (agg.stateFields ?? []).length > 0
      ? agg.stateFields
      : [{ name: agg.idField || 'id', resolvedType: { kind: 'string' } }];
    const statePoName = `${agg.name}StatePO`;
    const eventUnionPoName = `${agg.name}EventPO`;
    const aggSource = { document: docId, pointer: `/aggregates/${agg.name}` };

    const messages = [{
      name: statePoName,
      fields: stateFieldsRaw.map((sf, fi) => toProtoFieldSpec(sf.name, sf.resolvedType, fi + 1, nominalIdx, nestedBoxes)),
    }];
    serializerEntries.push({ poName: statePoName, sources: [aggSource] });

    const oneofFields = [];
    const convEvents = [];
    const adapterEvents = [];

    (agg.events ?? []).forEach((ev, eIdx) => {
      const evPoName = `${agg.name}${ev.name}PO`;
      const evFields = resolveCanonicalEventFields(agg, ev);
      const evSource = { document: docId, pointer: `/aggregates/${agg.name}/events/${ev.name}` };
      messages.push({
        name: evPoName,
        fields: evFields.map((f, fi) => toProtoFieldSpec(f.name, f.resolvedType, fi + 1, nominalIdx, nestedBoxes)),
      });
      oneofFields.push({ modifier: '', type: evPoName, name: toProtoOneofSnake(ev.name), number: eIdx + 1 });
      serializerEntries.push({ poName: evPoName, sources: [evSource] });
      convEvents.push({
        eventId: ev.name,
        poName: evPoName,
        oneofMember: toProtoScalaName(toProtoOneofSnake(ev.name), true),
        fields: evFields.map(f => ({ name: f.name, scalaName: toProtoScalaName(f.name), typeInfo: toConverterTypeInfo(f.resolvedType, nominalIdx, nestedBoxes) })),
      });
      adapterEvents.push({ eventName: ev.name, poName: evPoName, source: evSource });
    });

    messages.push({ name: eventUnionPoName, fields: [], oneofs: [{ name: 'event', fields: oneofFields }] });
    serializerEntries.push({ poName: eventUnionPoName, sources: [aggSource] });

    aggProtoEntries.push({ path: aggProtoPath, messages, sources: [aggSource] });
    converterAggs.push({
      aggId: agg.name,
      statePoName,
      eventUnionPoName,
      stateSources: [aggSource],
      stateFields: stateFieldsRaw.map(sf => ({ name: sf.name, scalaName: toProtoScalaName(sf.name), typeInfo: toConverterTypeInfo(sf.resolvedType, nominalIdx, nestedBoxes) })),
      events: convEvents,
    });
    adapterSpecs.push({
      context,
      aggregate: agg.name,
      eventUnionPoName,
      statePoName,
      aggregateSource: aggSource,
      events: adapterEvents,
    });
  }

  return { converterAggs, adapterSpecs, aggProtoEntries };
}

function renderDomainEventDecoderScala(packageName, adapterSpecs, converterAggs) {
  const hasEventDecoders = adapterSpecs.length > 0 && converterAggs.length > 0;
  const lines = hasEventDecoders
    ? [
        `package ${packageName}.infrastructure.persistence`,
        '',
        `import ${packageName}.infrastructure.persistence.converters.DomainConverters`,
        `import ${packageName}.infrastructure.{proto => pb}`,
        '',
        '/** Decodes journal-level Protobuf event envelopes back to domain events for Akka Persistence Query / Projection consumers. */',
        'object DomainEventDecoder {',
        '  def decode(raw: Any): Any = raw match {',
        ...converterAggs.map(agg => `    case po: pb.${agg.eventUnionPoName} => DomainConverters.decode${agg.eventUnionPoName}(po)`),
        '    case other => other',
        '  }',
        '}',
        '',
      ]
    : [
        `package ${packageName}.infrastructure.persistence`,
        '',
        '/** Pass-through decoder when no aggregate Protobuf event envelopes are configured. */',
        'object DomainEventDecoder {',
        '  def decode(raw: Any): Any = raw',
        '}',
        '',
      ];
  return lines.join('\n');
}

function emitProtoSchemaConverterAndAdapters({
  canonicalV2,
  aggsWithEvents,
  context,
  packageName,
  runtimeProfile,
  docId,
  nominalIdx,
  files,
  familiesUsed,
}) {
  const protoPackage = `${packageName}.infrastructure.proto`;
  const nestedBoxes = new Map();
  const { sharedVoMessages, serializerEntries, converterVos } = collectSharedVoProtoData({
    canonicalV2,
    docId,
    nominalIdx,
    nestedBoxes,
  });
  const { converterAggs, adapterSpecs, aggProtoEntries } = collectAggregateProtoData({
    aggsWithEvents,
    context,
    docId,
    nominalIdx,
    nestedBoxes,
    serializerEntries,
  });

  for (const box of nestedBoxes.values()) {
    sharedVoMessages.push(box.protoMessage);
    serializerEntries.push({ poName: box.poName, sources: [{ document: docId, pointer: '/structures' }] });
  }

  const protoFiles = [];
  const hasSharedVos = sharedVoMessages.length > 0;
  if (hasSharedVos) {
    protoFiles.push({
      path: 'app/protobuf/shared_value_objects.proto',
      kind: 'proto',
      packageName: protoPackage,
      imports: ['scalapb/scalapb.proto'],
      messages: sharedVoMessages,
      deps: [],
      sources: [{ document: docId, pointer: '/structures' }],
    });
  }
  for (const ap of aggProtoEntries) {
    protoFiles.push({
      path: ap.path,
      kind: 'proto',
      packageName: protoPackage,
      imports: hasSharedVos ? ['scalapb/scalapb.proto', 'shared_value_objects.proto'] : ['scalapb/scalapb.proto'],
      messages: ap.messages,
      deps: [],
      sources: ap.sources,
    });
  }

  const protoPaths = protoFiles.map(f => f.path);
  if (protoFiles.length > 0) {
    Object.assign(files, protoSchemaFamily.renderAll({
      schemaVersion: 'truthsrc.proto-schema-input/v1',
      files: protoFiles,
    }));
    familiesUsed.push('proto-schema');
  }

  const pkgDir = packageName.split('.').join('/');
  if (converterAggs.length > 0) {
    const renderedConvs = protoConverterFamily.renderAll({
      schemaVersion: 'truthsrc.proto-converter-input/v1',
      ...(runtimeProfile ? { runtimeProfile } : {}),
      packages: [{ context, package: packageName }],
      contexts: [{ context, deps: protoPaths, valueObjects: converterVos, aggregates: converterAggs }],
    });
    if (nestedBoxes.size > 0) {
      const sharedConvPath = `app/${pkgDir}/infrastructure/persistence/converters/SharedValueProtoConverters.scala`;
      if (renderedConvs[sharedConvPath]) {
        const boxMethods = renderNestedBoxConverterMethods(nestedBoxes);
        renderedConvs[sharedConvPath] = renderedConvs[sharedConvPath].replace(/\n\}\s*$/u, `\n${boxMethods}\n}\n`);
      }
    }
    Object.assign(files, renderedConvs);
    familiesUsed.push('proto-converter');
  }

  if (adapterSpecs.length > 0 && serializerEntries.length > 0 && protoPaths.length > 0) {
    Object.assign(files, serializationAdapterFamily.renderAll({
      schemaVersion: 'truthsrc.serialization-adapter-input/v1',
      packages: [{ context, package: packageName }],
      serializers: [{ context, identifier: 741000, protoPaths, entries: serializerEntries }],
      adapters: adapterSpecs,
    }));
    familiesUsed.push('serialization-adapter');
  }

  files[`app/${pkgDir}/infrastructure/persistence/DomainEventDecoder.scala`] = renderDomainEventDecoderScala(
    packageName,
    adapterSpecs,
    converterAggs,
  );
  return protoPaths;
}

/**
 * Block C: Emit all 7 curated 1.0 Aggregate + Protocol + Repository + Bootstrap + Protobuf families.
 */
export function emitV1BlockC(canonicalV2, {
  packageName = 'example.v2',
  runtimeProfile = null,
  authorityAggs = new Set(),
  externalProducersByAgg = new Map(),
} = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const nominalIdx = buildNominalIndex(canonicalV2);
  const aggregates = canonicalV2.structures?.aggregates ?? [];
  const files = {};
  const familiesUsed = [];

  if (aggregates.length === 0) return { files, familiesUsed, protoPaths: [] };

  const aggsWithCmds = aggregates.filter(a => (a.commands ?? []).length > 0);
  const aggsWithEvents = aggregates.filter(a => (a.events ?? []).length > 0);

  emitProtocolAndAggregateLayers({
    aggsWithCmds,
    context,
    packageName,
    runtimeProfile,
    docId,
    nominalIdx,
    externalProducersByAgg,
    files,
    familiesUsed,
  });

  Object.assign(files, aggregateRepositoryFamily.renderAll({
    schemaVersion: 'truthsrc.aggregate-repository-input/v1',
    packages: [{ context, package: packageName }],
    repositories: aggregates.map((agg) => ({
      context,
      name: agg.name,
      lookup: 'owned-local-actor-cache',
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
    })),
  }));
  familiesUsed.push('aggregate-repository');

  Object.assign(files, aggregateBootstrapFamily.renderAll({
    schemaVersion: 'truthsrc.aggregate-bootstrap-input/v1',
    packages: [{ context, package: packageName }],
    bootstraps: aggregates.map((agg) => ({
      context,
      name: agg.name,
      persistenceIdentity: 'unique-id',
      authority: authorityAggs.has(agg.name),
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
    })),
  }));
  familiesUsed.push('aggregate-bootstrap');

  const protoPaths = emitProtoSchemaConverterAndAdapters({
    canonicalV2,
    aggsWithEvents,
    context,
    packageName,
    runtimeProfile,
    docId,
    nominalIdx,
    files,
    familiesUsed,
  });

  return { files, familiesUsed, protoPaths };
}
