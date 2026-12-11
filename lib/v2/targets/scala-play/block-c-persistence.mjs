// Block C (Persistence & Actor Runtime): Protocol, Aggregate, Repository, Bootstrap, Proto3 Schema, Proto Converter, Serialization Adapter.
import { resolveCanonicalEventFields } from '../../structure-loader.mjs';
import { deriveParticipantContextShapes } from '../../saga-context-shapes.mjs';
import { buildNominalIndex, toV1TypeTree } from '../../codegen/scala-type-system.mjs';
import { family as protocolLayerFamily } from './families/protocol-layer.mjs';
import { family as aggregateLayerFamily } from './families/aggregate-layer.mjs';
import { family as aggregateRepositoryFamily } from './families/aggregate-repository.mjs';
import { family as aggregateBootstrapFamily } from './families/aggregate-bootstrap.mjs';
import { family as protoSchemaFamily } from './families/proto-schema.mjs';
import { family as protoConverterFamily } from './families/proto-converter.mjs';
import { family as serializationAdapterFamily } from './families/serialization-adapter.mjs';
import {
  renderNestedBoxConverterMethods,
  toConverterTypeInfo,
  toProtoFieldSpec,
  toProtoOneofSnake,
  toProtoScalaName,
  toSnake,
} from './block-c-persistence/_internal/proto-types.mjs';

export { toSnake };

function emitProtocolAndAggregateLayers({
  aggsWithCmds,
  contextShapes = new Map(),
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
        // Participant phase command carries TxContext[Payload] whole.
        parameters: contextShapes.get(agg.name)?.commands.has(cmd.name)
          ? [{ name: 'context', valueType: { form: 'tx-context', context, payload: contextShapes.get(agg.name).commands.get(cmd.name).contextVo } }]
          : (cmd.parameters ?? []).map(p => ({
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
      ...(agg.tagCount !== undefined ? { tagCount: agg.tagCount } : {}),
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

function collectSharedVoProtoData({ canonicalV2, docId, nominalIdx, nestedBoxes, txContextVos = new Set() }) {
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

  // TxContext[Payload] journal shape: transactionId + payload VO message.
  for (const voName of txContextVos) {
    const poName = `${voName}TxContextPO`;
    sharedVoMessages.push({
      name: poName,
      fields: [
        { modifier: '', type: 'string', name: 'transactionId', number: 1 },
        { modifier: '', type: `${voName}PO`, name: 'payload', number: 2 },
      ],
    });
    const src = { document: docId, pointer: `/valueObjects/${voName}` };
    serializerEntries.push({ poName, sources: [src] });
    converterVos.push({ kind: 'tx-context', poName, typeId: voName, sources: [src] });
  }

  return { sharedVoMessages, serializerEntries, converterVos };
}

function collectAggregateProtoData({ aggsWithEvents, context, docId, nominalIdx, nestedBoxes, serializerEntries, contextShapes = new Map() }) {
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

    const aggShapes = contextShapes.get(agg.name);
    const messages = [{
      name: statePoName,
      fields: stateFieldsRaw.map((sf, fi) => (aggShapes?.zones.has(sf.name)
        // Tx zone snapshot: map<txId, TxContextPO>, context stored whole.
        ? { modifier: '', type: `map<string, ${aggShapes.zones.get(sf.name).contextVo}TxContextPO>`, name: sf.name, number: fi + 1 }
        : toProtoFieldSpec(sf.name, sf.resolvedType, fi + 1, nominalIdx, nestedBoxes))),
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
      const evShape = aggShapes?.events.get(ev.name);
      convEvents.push({
        eventId: ev.name,
        poName: evPoName,
        oneofMember: toProtoScalaName(toProtoOneofSnake(ev.name), true),
        // Event PO stays flat (journal format); domain event carries
        // context whole, converter maps between the two.
        ...(evShape ? { contextPayloadVo: evShape.contextVo } : {}),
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
      stateFields: stateFieldsRaw.map(sf => ({
        name: sf.name,
        scalaName: toProtoScalaName(sf.name),
        typeInfo: aggShapes?.zones.has(sf.name)
          ? { kind: 'map', keyInfo: { kind: 'primitive', primitive: 'string' }, valueInfo: { kind: 'nominal', poName: `${aggShapes.zones.get(sf.name).contextVo}TxContextPO`, typeId: aggShapes.zones.get(sf.name).contextVo } }
          : toConverterTypeInfo(sf.resolvedType, nominalIdx, nestedBoxes),
      })),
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
  protoSubdir = null,
  serializerId = 741000,
}) {
  const protoPackage = `${packageName}.infrastructure.proto`;
  const nestedBoxes = new Map();
  const contextShapes = deriveParticipantContextShapes(canonicalV2);
  const txContextVos = new Set([...contextShapes.values()].flatMap(a => [...a.payloadVos]));
  const { sharedVoMessages, serializerEntries, converterVos } = collectSharedVoProtoData({
    canonicalV2,
    docId,
    nominalIdx,
    nestedBoxes,
    txContextVos,
  });
  const { converterAggs, adapterSpecs, aggProtoEntries } = collectAggregateProtoData({
    aggsWithEvents,
    context,
    docId,
    nominalIdx,
    nestedBoxes,
    serializerEntries,
    contextShapes,
  });

  for (const box of nestedBoxes.values()) {
    sharedVoMessages.push(box.protoMessage);
    serializerEntries.push({ poName: box.poName, sources: [{ document: docId, pointer: '/structures' }] });
  }

  const protoFiles = [];
  const hasSharedVos = sharedVoMessages.length > 0;
  const protoPrefix = protoSubdir ? `${protoSubdir}/` : '';
  const sharedVoImport = `${protoPrefix}shared_value_objects.proto`;
  if (hasSharedVos) {
    protoFiles.push({
      path: `app/protobuf/${sharedVoImport}`,
      kind: 'proto',
      packageName: protoPackage,
      imports: ['scalapb/scalapb.proto'],
      messages: sharedVoMessages,
      deps: [],
      sources: [{ document: docId, pointer: '/structures' }],
    });
  }
  for (const ap of aggProtoEntries) {
    const aggFileName = ap.path.startsWith('app/protobuf/') ? ap.path.slice('app/protobuf/'.length) : ap.path;
    protoFiles.push({
      path: `app/protobuf/${protoPrefix}${aggFileName}`,
      kind: 'proto',
      packageName: protoPackage,
      imports: hasSharedVos ? ['scalapb/scalapb.proto', sharedVoImport] : ['scalapb/scalapb.proto'],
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
      serializers: [{ context, identifier: serializerId, protoPaths, entries: serializerEntries }],
      adapters: adapterSpecs,
    }));
    familiesUsed.push('serialization-adapter');
  }

  files[`app/${pkgDir}/infrastructure/persistence/DomainEventDecoder.scala`] = renderDomainEventDecoderScala(
    packageName,
    adapterSpecs,
    converterAggs,
  );
  return { protoPaths, serializerPoNames: serializerEntries.map(e => e.poName) };
}

/**
 * Block C: Emit all 7 curated 1.0 Aggregate + Protocol + Repository + Bootstrap + Protobuf families.
 */
export function emitV1BlockC(canonicalV2, {
  packageName = 'example.v2',
  runtimeProfile = null,
  authorityAggs = new Set(),
  externalProducersByAgg = new Map(),
  protoSubdir = null,
  serializerId = 741000,
} = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const nominalIdx = buildNominalIndex(canonicalV2);
  const aggregates = canonicalV2.structures?.aggregates ?? [];
  const files = {};
  const familiesUsed = [];

  if (aggregates.length === 0) return { files, familiesUsed, protoPaths: [], serializerPoNames: [] };

  const aggsWithCmds = aggregates.filter(a => (a.commands ?? []).length > 0);
  const aggsWithEvents = aggregates.filter(a => (a.events ?? []).length > 0);

  emitProtocolAndAggregateLayers({
    aggsWithCmds,
    contextShapes: deriveParticipantContextShapes(canonicalV2),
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

  const { protoPaths, serializerPoNames } = emitProtoSchemaConverterAndAdapters({
    canonicalV2,
    aggsWithEvents,
    context,
    packageName,
    runtimeProfile,
    docId,
    nominalIdx,
    files,
    familiesUsed,
    protoSubdir,
    serializerId,
  });

  return { files, familiesUsed, protoPaths, serializerPoNames };
}
