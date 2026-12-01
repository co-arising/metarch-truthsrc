// Block C & Block D Bridge: canonical-v2.json -> 1.0 Strict-Governance Families
//   Block C (7 curated 1.0 families):
//     - protocol-layer (#7)          -> domain/services/*Computations, application/aggregates/*Protocol, *CommandHelpers
//     - aggregate-layer (#6)         -> domain/*Aggregate, application/aggregates/*Aggregate, *Factory, *Behaviors
//     - aggregate-repository (#12)   -> application/aggregates/repository/*Repository, infrastructure/persistence/*RepositoryImpl
//     - aggregate-bootstrap (#47)    -> infrastructure/bootstrap/*Bootstrap
//     - proto-schema (#29)           -> protobuf/shared_value_objects.proto, protobuf/<agg>.proto
//     - proto-converter (#30)        -> infrastructure/persistence/converters/DomainProtoConverters, <Agg>ProtoConverter
//     - serialization-adapter (#31)  -> infrastructure/persistence/DomainProtoSerializer, <Agg>EventAdapter, <Agg>SnapshotAdapter
//   Block D (Play service runtime, project scaffold, ReadSide projection, 5-layer Authz PEP/PDP, DI Bootstrap):
//     - service-runtime (#38)        -> service/<Service>Service, <Service>Loader, ApplicationBootstrap, <Service>Configuration, conf/routes, conf/application.conf
//     - project-scaffold (#39)       -> conf/serialization.conf, build.sbt, project/build.properties, project/plugins.sbt
//     - projection-apply-event (#26) -> infrastructure/readside/*ApplyEvent, *Semantics, *ProjectionModule (when readModels map events)
//     - authz-pep-dsl (v2)           -> interfaces/api/ApiDto (5-layer Authz PEP/PDP), interfaces/http/*Controller, HttpRouter, interfaces/web/PlayHttpBridge,
//                                       application/connectors/OutboundConnectors, infrastructure/persistence/InMemoryStore, infrastructure/connectors/DefaultOutboundConnectors, modules/BootstrapModule
import { resolveCanonicalEventFields } from '../structure-loader.mjs';
import { resolveRuntimeProfile } from '../../runtime-profile.mjs';
import { deriveStoryHttpRoutes, toCamel, toPascal } from '../codegen/onion-routes.mjs';
import { family as protocolLayerFamily } from '../../../emitter/families/protocol-layer.mjs';
import { family as aggregateLayerFamily } from '../../../emitter/families/aggregate-layer.mjs';
import { family as aggregateRepositoryFamily } from '../../../emitter/families/aggregate-repository.mjs';
import { family as aggregateBootstrapFamily } from '../../../emitter/families/aggregate-bootstrap.mjs';
import { family as protoSchemaFamily } from '../../../emitter/families/proto-schema.mjs';
import { family as protoConverterFamily } from '../../../emitter/families/proto-converter.mjs';
import { family as serializationAdapterFamily } from '../../../emitter/families/serialization-adapter.mjs';
import { family as serviceRuntimeFamily } from '../../../emitter/families/service-runtime.mjs';
import { family as projectScaffoldFamily } from '../../../emitter/families/project-scaffold.mjs';
import { emitV1ReadsideSuite } from './v1-strict-readside.mjs';
import { emitV1PolicySuite } from './v1-strict-policy.mjs';
import { emitV1ApiAuthSuite } from './v1-strict-api-auth.mjs';
import { emitV1OrchestrationSuite } from './v1-strict-orchestration.mjs';
import { renderStrictExternParamSig } from './v1-strict-scala.mjs';

function toSnake(name) {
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

function buildNominalIndex(canonicalV2) {
  const exactByName = new Map();
  for (const ex of canonicalV2.structures?.exactTypes ?? []) exactByName.set(ex.name, ex);
  const voByName = new Map();
  for (const vo of canonicalV2.structures?.valueObjects ?? []) voByName.set(vo.name, vo);
  return { exactByName, voByName };
}

function toV1TypeTree(rt, context, nominalIdx) {
  if (!rt || typeof rt !== 'object') return { form: 'primitive', name: 'string' };
  switch (rt.kind) {
    case 'int': return { form: 'primitive', name: 'integer' };
    case 'bool': return { form: 'primitive', name: 'boolean' };
    case 'string': return { form: 'primitive', name: 'string' };
    case 'decimal': return { form: 'primitive', name: 'decimal' };
    case 'optional': return { form: 'optional', element: toV1TypeTree(rt.element, context, nominalIdx) };
    case 'sequence': return { form: 'sequence', element: toV1TypeTree(rt.element, context, nominalIdx) };
    case 'map':
      return { form: 'map', key: { form: 'primitive', name: 'string' }, value: toV1TypeTree(rt.value, context, nominalIdx) };
    case 'record':
      if (rt.typeName && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName))) {
        return { form: 'nominal', context, name: rt.typeName };
      }
      return { form: 'primitive', name: 'string' };
    default: return { form: 'primitive', name: 'string' };
  }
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

function isNominalRecordType(rt, nominalIdx) {
  return Boolean(
    rt?.kind === 'record'
    && rt.typeName
    && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)),
  );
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

function toProtoFieldSpec(fieldName, rt, number, nominalIdx, nestedBoxes = null) {
  if (!rt || typeof rt !== 'object') return { modifier: '', type: 'string', name: fieldName, number };
  switch (rt.kind) {
    case 'int':
    case 'bool':
    case 'string':
    case 'decimal':
      return { modifier: '', type: protoScalarType(rt.kind), name: fieldName, number };
    case 'optional': {
      const inner = rt.element;
      if (nestedBoxes && isContainerKind(inner?.kind)) {
        const box = registerNestedContainerBox(inner, nominalIdx, nestedBoxes);
        return { modifier: 'optional', type: box.poName, name: fieldName, number };
      }
      if (isNominalRecordType(inner, nominalIdx)) {
        return { modifier: 'optional', type: `${inner.typeName}PO`, name: fieldName, number };
      }
      return { modifier: 'optional', type: protoScalarType(inner?.kind), name: fieldName, number };
    }
    case 'sequence': {
      const inner = rt.element;
      if (nestedBoxes && isContainerKind(inner?.kind)) {
        const box = registerNestedContainerBox(inner, nominalIdx, nestedBoxes);
        return { modifier: 'repeated', type: box.poName, name: fieldName, number };
      }
      if (isNominalRecordType(inner, nominalIdx)) {
        return { modifier: 'repeated', type: `${inner.typeName}PO`, name: fieldName, number };
      }
      return { modifier: 'repeated', type: protoScalarType(inner?.kind), name: fieldName, number };
    }
    case 'map': {
      const v = rt.value;
      if (nestedBoxes && isContainerKind(v?.kind)) {
        const box = registerNestedContainerBox(v, nominalIdx, nestedBoxes);
        return { modifier: '', type: `map<string, ${box.poName}>`, name: fieldName, number };
      }
      const vProto = isNominalRecordType(v, nominalIdx)
        ? `${v.typeName}PO`
        : protoScalarType(v?.kind);
      return { modifier: '', type: `map<string, ${vProto}>`, name: fieldName, number };
    }
    case 'record':
      if (isNominalRecordType(rt, nominalIdx)) {
        return { modifier: '', type: `${rt.typeName}PO`, name: fieldName, number };
      }
      return { modifier: '', type: 'string', name: fieldName, number };
    default:
      return { modifier: '', type: 'string', name: fieldName, number };
  }
}

function toConverterTypeInfo(rt, nominalIdx, nestedBoxes = null) {
  if (!rt || typeof rt !== 'object') return { kind: 'primitive', primitive: 'string' };
  const PRIM_NAME = { int: 'integer', bool: 'boolean', decimal: 'decimal' };
  const primName = k => PRIM_NAME[k] ?? 'string';
  switch (rt.kind) {
    case 'int':
    case 'bool':
    case 'string':
    case 'decimal':
      return { kind: 'primitive', primitive: primName(rt.kind) };
    case 'record':
      if (isNominalRecordType(rt, nominalIdx)) {
        return { kind: 'nominal', poName: `${rt.typeName}PO`, typeId: rt.typeName };
      }
      return { kind: 'primitive', primitive: 'string' };
    case 'optional': {
      const el = rt.element;
      if (nestedBoxes && isContainerKind(el?.kind)) {
        const box = registerNestedContainerBox(el, nominalIdx, nestedBoxes);
        return { kind: 'optional-nominal', poName: box.poName, typeId: box.poName };
      }
      if (isNominalRecordType(el, nominalIdx)) {
        return { kind: 'optional-nominal', poName: `${el.typeName}PO`, typeId: el.typeName };
      }
      return { kind: 'optional-primitive', primitive: primName(el?.kind) };
    }
    case 'sequence': {
      const el = rt.element;
      if (nestedBoxes && isContainerKind(el?.kind)) {
        const box = registerNestedContainerBox(el, nominalIdx, nestedBoxes);
        return { kind: 'repeated-nominal', poName: box.poName, typeId: box.poName };
      }
      if (isNominalRecordType(el, nominalIdx)) {
        return { kind: 'repeated-nominal', poName: `${el.typeName}PO`, typeId: el.typeName };
      }
      return { kind: 'repeated-primitive', primitive: primName(el?.kind) };
    }
    case 'map': {
      const v = rt.value;
      let valueInfo;
      if (nestedBoxes && isContainerKind(v?.kind)) {
        const box = registerNestedContainerBox(v, nominalIdx, nestedBoxes);
        valueInfo = { kind: 'nominal', poName: box.poName, typeId: box.poName };
      } else if (isNominalRecordType(v, nominalIdx)) {
        valueInfo = { kind: 'nominal', poName: `${v.typeName}PO`, typeId: v.typeName };
      } else {
        valueInfo = { kind: 'primitive', primitive: primName(v?.kind) };
      }
      return { kind: 'map', keyInfo: { kind: 'primitive', primitive: 'string' }, valueInfo };
    }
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

  // 1. protocol-layer (#7) -> domain/services/<Agg>Computations, application/aggregates/<Agg>Protocol & <Agg>CommandHelpers
  if (aggsWithCmds.length > 0) {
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
  }

  // 2. aggregate-layer (#6) -> domain/<Agg>Aggregate, application/aggregates/<Agg>Aggregate, factories/<Agg>AggregateFactory, behaviors/<Agg>Behaviors
  if (aggsWithCmds.length > 0) {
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

  // 3. aggregate-repository (#12) -> application/aggregates/repository/<Agg>Repository, infrastructure/persistence/<Agg>RepositoryImpl
  const arInput = {
    schemaVersion: 'truthsrc.aggregate-repository-input/v1',
    packages: [{ context, package: packageName }],
    repositories: aggregates.map((agg) => ({
      context,
      name: agg.name,
      lookup: 'owned-local-actor-cache',
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
    })),
  };
  Object.assign(files, aggregateRepositoryFamily.renderAll(arInput));
  familiesUsed.push('aggregate-repository');

  // 4. aggregate-bootstrap (#47) -> infrastructure/bootstrap/<Agg>Bootstrap
  const abInput = {
    schemaVersion: 'truthsrc.aggregate-bootstrap-input/v1',
    packages: [{ context, package: packageName }],
    bootstraps: aggregates.map((agg) => ({
      context,
      name: agg.name,
      persistenceIdentity: 'unique-id',
      authority: authorityAggs.has(agg.name),
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
    })),
  };
  Object.assign(files, aggregateBootstrapFamily.renderAll(abInput));
  familiesUsed.push('aggregate-bootstrap');

  // 5. proto-schema (#29) -> app/protobuf/shared_value_objects.proto + app/protobuf/<agg>.proto
  const protoPackage = `${packageName}.infrastructure.proto`;
  const protoFiles = [];
  const sharedVoMessages = [];
  const serializerEntries = [];
  const converterVos = [];
  const nestedBoxes = new Map();

  (canonicalV2.structures?.exactTypes ?? []).forEach((ex) => {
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
  });

  (canonicalV2.structures?.valueObjects ?? []).forEach((vo) => {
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
  });

  const converterAggs = [];
  const adapterSpecs = [];
  const aggProtoEntries = [];

  aggsWithEvents.forEach((agg) => {
    const aggSnake = toSnake(agg.name);
    const aggProtoPath = `app/protobuf/${aggSnake}.proto`;
    const stateFieldsRaw = (agg.stateFields ?? []).length > 0
      ? agg.stateFields
      : [{ name: agg.idField || 'id', resolvedType: { kind: 'string' } }];
    const statePoName = `${agg.name}StatePO`;
    const eventUnionPoName = `${agg.name}EventPO`;
    const aggSource = { document: docId, pointer: `/aggregates/${agg.name}` };

    const messages = [
      {
        name: statePoName,
        fields: stateFieldsRaw.map((sf, fi) => toProtoFieldSpec(sf.name, sf.resolvedType, fi + 1, nominalIdx, nestedBoxes)),
      },
    ];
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

    messages.push({
      name: eventUnionPoName,
      fields: [],
      oneofs: [{ name: 'event', fields: oneofFields }],
    });
    serializerEntries.push({ poName: eventUnionPoName, sources: [aggSource] });

    aggProtoEntries.push({
      path: aggProtoPath,
      messages,
      sources: [aggSource],
    });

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
  });

  // Append any nested-container Proto3 box messages to shared_value_objects.proto
  for (const box of nestedBoxes.values()) {
    sharedVoMessages.push(box.protoMessage);
    serializerEntries.push({ poName: box.poName, sources: [{ document: docId, pointer: '/structures' }] });
  }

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

  // 6. proto-converter (#30) -> infrastructure/persistence/converters/*
  if (converterAggs.length > 0) {
    if (converterVos.length > 0) {
      const renderedConvs = protoConverterFamily.renderAll({
        schemaVersion: 'truthsrc.proto-converter-input/v1',
        ...(runtimeProfile ? { runtimeProfile } : {}),
        packages: [{ context, package: packageName }],
        contexts: [{
          context,
          deps: protoPaths,
          valueObjects: converterVos,
          aggregates: converterAggs,
        }],
      });
      if (nestedBoxes.size > 0) {
        const pkgDir = packageName.split('.').join('/');
        const sharedConvPath = `app/${pkgDir}/infrastructure/persistence/converters/SharedValueProtoConverters.scala`;
        if (renderedConvs[sharedConvPath]) {
          const boxMethods = renderNestedBoxConverterMethods(nestedBoxes);
          renderedConvs[sharedConvPath] = renderedConvs[sharedConvPath].replace(
            /\n\}\s*$/u,
            `\n${boxMethods}\n}\n`,
          );
        }
      }
      Object.assign(files, renderedConvs);
      familiesUsed.push('proto-converter');
    } else {
      // Zero-VO/ExactType bounded context: emit primitive-only (and nested-container box) per-aggregate ProtoConverters + DomainConverters
      // directly so EventAdapter & SnapshotAdapter compile cleanly without importing nonexistent domain.values._!
      const rp = resolveRuntimeProfile({ runtimeProfile });
      const pkgDir = packageName.split('.').join('/');
      const boxMethods = nestedBoxes.size > 0 ? renderNestedBoxConverterMethods(nestedBoxes) : '';
      const aggTraits = [];
      for (const agg of converterAggs) {
        const traitName = `${agg.aggId}ProtoConverters`;
        aggTraits.push(traitName);
        const lines = [
          `package ${packageName}.infrastructure.persistence.converters`,
          '',
          `import ${packageName}.domain.entities._`,
          `import ${packageName}.infrastructure.{proto => pb}`,
          `import ${rp.commonPackage}.serialization.PrimitiveConverter`,
          '',
          `trait ${traitName} extends PrimitiveConverter {`,
          ...(boxMethods ? [boxMethods] : []),
          `  def encode${agg.statePoName}(value: ${agg.aggId}Entity.State): pb.${agg.statePoName} = pb.${agg.statePoName}(${agg.stateFields.map(f => `${toProtoScalaName(f.name)} = ${renderConverterFieldEncode(f.typeInfo, `value.${f.name}`)}`).join(', ')})`,
          `  def decode${agg.statePoName}(value: pb.${agg.statePoName}): ${agg.aggId}Entity.State = ${agg.aggId}Entity.State(${agg.stateFields.map(f => `${f.name} = ${renderConverterFieldDecode(f.typeInfo, `value.${toProtoScalaName(f.name)}`)}`).join(', ')})`,
        ];
        for (const ev of agg.events) {
          lines.push(`  def encode${ev.poName}(value: ${agg.aggId}Entity.${ev.eventId}): pb.${ev.poName} = pb.${ev.poName}(${ev.fields.map(f => `${toProtoScalaName(f.name)} = ${renderConverterFieldEncode(f.typeInfo, `value.${f.name}`)}`).join(', ')})`);
          lines.push(`  def decode${ev.poName}(value: pb.${ev.poName}): ${agg.aggId}Entity.${ev.eventId} = ${agg.aggId}Entity.${ev.eventId}(${ev.fields.map(f => `${f.name} = ${renderConverterFieldDecode(f.typeInfo, `value.${toProtoScalaName(f.name)}`)}`).join(', ')})`);
        }
        lines.push(`  def encode${agg.eventUnionPoName}(value: ${agg.aggId}Entity.Event): pb.${agg.eventUnionPoName} = value match {`);
        for (const ev of agg.events) {
          lines.push(`    case e: ${agg.aggId}Entity.${ev.eventId} => pb.${agg.eventUnionPoName}(pb.${agg.eventUnionPoName}.Event.${toProtoScalaName(toProtoOneofSnake(ev.eventId), true)}(encode${ev.poName}(e)))`);
        }
        lines.push('  }');
        lines.push(`  def decode${agg.eventUnionPoName}(value: pb.${agg.eventUnionPoName}): ${agg.aggId}Entity.Event = value.event match {`);
        for (const ev of agg.events) {
          lines.push(`    case pb.${agg.eventUnionPoName}.Event.${toProtoScalaName(toProtoOneofSnake(ev.eventId), true)}(e) => decode${ev.poName}(e)`);
        }
        lines.push(`    case pb.${agg.eventUnionPoName}.Event.Empty => throw new IllegalArgumentException("empty ${agg.eventUnionPoName} event")`);
        lines.push('  }');
        lines.push('}', '');
        files[`app/${pkgDir}/infrastructure/persistence/converters/${traitName}.scala`] = lines.join('\n');
      }
      files[`app/${pkgDir}/infrastructure/persistence/converters/DomainConverters.scala`] = [
        `package ${packageName}.infrastructure.persistence.converters`,
        '',
        `import ${packageName}.infrastructure.{proto => pb}`,
        `import ${rp.commonPackage}.serialization.PrimitiveConverter`,
        '',
        `object DomainConverters extends ${aggTraits.join(' with ')}`,
        '',
      ].join('\n');
      familiesUsed.push('proto-converter');
    }
  }

  // 7. serialization-adapter (#31) -> infrastructure/persistence/DomainProtoSerializer, <Agg>EventAdapter, <Agg>SnapshotAdapter
  if (adapterSpecs.length > 0 && serializerEntries.length > 0 && protoPaths.length > 0) {
    Object.assign(files, serializationAdapterFamily.renderAll({
      schemaVersion: 'truthsrc.serialization-adapter-input/v1',
      packages: [{ context, package: packageName }],
      serializers: [{
        context,
        identifier: 741000,
        protoPaths,
        entries: serializerEntries,
      }],
      adapters: adapterSpecs,
    }));
    familiesUsed.push('serialization-adapter');
  }

  // 8. DomainEventDecoder -> decodes journal-level Protobuf *EventPO back to domain events for ReadSide & Policy projections
  {
    const pkgDir = packageName.split('.').join('/');
    const hasEventDecoders = adapterSpecs.length > 0 && converterAggs.length > 0;
    const decoderLines = hasEventDecoders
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
    files[`app/${pkgDir}/infrastructure/persistence/DomainEventDecoder.scala`] = decoderLines.join('\n');
  }

  return { files, familiesUsed, protoPaths };
}

function emitStrictInterfacesAndAuthz(canonicalV2, packageName, commonPackage) {
  const pkgDir = packageName.split('.').join('/');
  const routes = deriveStoryHttpRoutes(canonicalV2);
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  const out = {};

  // 1. application/connectors/OutboundConnectors.scala
  const connLines = [
    `package ${packageName}.application.connectors`,
    '',
    'final case class OutboundEffectRecord(kind: String, target: String, payload: Map[String, Any])',
    '',
    'trait OutboundConnectorsPort {',
  ];
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    const camel = toCamel(pascal);
    connLines.push(`  def ${camel}Externs: ${packageName}.application.services.${pascal}ExternPorts`);
    connLines.push(`  def ${camel}Effects: ${packageName}.application.services.${pascal}EffectsPort`);
  }
  connLines.push(
    '  def recordedEffects: Seq[OutboundEffectRecord]',
    '}',
    '',
    `final class AggregateCommandRefusedException(val error: ${commonPackage}.CommonTypes.iMadzError) extends RuntimeException(s"${'${error.code}'}: ${'${error.message}'}")`,
    '',
    'object DispatchContext {',
    '  private val entityIdTl = new ThreadLocal[Option[String]]() {',
    '    override def initialValue(): Option[String] = None',
    '  }',
    '  def currentEntityId: Option[String] = entityIdTl.get()',
    '  def withEntityId[A](id: Option[String])(f: => A): A = {',
    '    val prev = entityIdTl.get()',
    '    entityIdTl.set(id.map(_.trim).filter(_.nonEmpty))',
    '    try f finally entityIdTl.set(prev)',
    '  }',
    '}',
    '',
  );
  out[`app/${pkgDir}/application/connectors/OutboundConnectors.scala`] = connLines.join('\n');

  // 2. interfaces/api/ApiDto.scala (full 2.0 5-layer Authz PEP/PDP: IDOR, bindPrincipal, EntitlementPort, rowScope, External PDP + CSRF + ApiAcknowledgements marker for 1.0 proto converters)
  // GL-24 复盘随修：当真源存在 *Acknowledgement 值对象时，VO 推导已发射承载真实
  // case class 的 ApiAcknowledgements 模块文件——空标记对象退位避免同包重定义
  // （1.0 ProtoConverters 的 import FQN 不变，仍解析到该模块对象）。
  const hasAcknowledgementVo = (canonicalV2.structures?.valueObjects ?? [])
    .some(vo => /Acknowledgement$/u.test(String(vo?.name ?? '')));
  out[`app/${pkgDir}/interfaces/api/ApiDto.scala`] = [
    `package ${packageName}.interfaces.api`,
    '',
    '/** Marker object imported by 1.0 ProtoConverters for API acknowledgement extensions. */',
    ...(hasAcknowledgementVo ? [] : ['object ApiAcknowledgements {}', '']),
    'final case class Principal(',
    '  id: String,',
    '  roles: Set[String] = Set.empty,',
    '  tenantId: Option[String] = None,',
    '  attributes: Map[String, Any] = Map.empty,',
    '  entitlements: Set[String] = Set.empty',
    ')',
    '',
    'final case class AuthzResource(',
    '  resourceType: String,',
    '  id: Option[String] = None,',
    '  ownerField: Option[String] = None,',
    '  ownerId: Option[String] = None,',
    '  relation: Option[String] = None',
    ')',
    '',
    'final case class AuthzEntitlement(',
    '  code: String,',
    '  source: Option[String] = None,',
    '  matchParam: Option[String] = None',
    ')',
    '',
    'final case class AuthzDecisionQuery(',
    '  principal: Principal,',
    '  callerKind: String,',
    '  action: String,',
    '  scope: Option[String] = None,',
    '  policyRef: Option[String] = None,',
    '  context: Map[String, Any] = Map.empty,',
    '  resource: Option[AuthzResource] = None,',
    '  entitlements: Seq[AuthzEntitlement] = Seq.empty',
    ')',
    '',
    'final case class AuthzDecisionResult(allowed: Boolean, code: Option[String] = None)',
    '',
    'trait AuthorizationPort { def decide(query: AuthzDecisionQuery): Boolean }',
    'trait EntitlementPort { def hasEntitlement(principal: Principal, entitlement: AuthzEntitlement, matchValue: Option[Any]): Boolean }',
    '',
    'trait HttpAuthority {',
    '  def authenticate(req: HttpRequest): Option[Principal]',
    '  def authorize(principal: Principal, route: RouteDescriptor): Boolean',
    '  def authorizeWithRequest(principal: Principal, route: RouteDescriptor, req: HttpRequest): Boolean = authorize(principal, route)',
    '  def authorizeDetailed(principal: Principal, route: RouteDescriptor, req: HttpRequest): AuthzDecisionResult =',
    '    if (authorizeWithRequest(principal, route, req)) AuthzDecisionResult(allowed = true)',
    '    else AuthzDecisionResult(allowed = false, code = Some("NOT_AUTHORIZED"))',
    '  def verifyCsrf(req: HttpRequest): Boolean = true',
    '}',
    '',
    'object PrincipalResolver {',
    '  def resolveField(principal: Principal, key: String): Option[Any] = {',
    '    if (key == "id" || key == "principal.id") Some(principal.id)',
    '    else if (key == "tenantId" || key == "principal.tenantId") principal.tenantId',
    '    else if (key == "roles" || key == "principal.roles") Some(principal.roles)',
    '    else if (key.startsWith("principal.attributes.")) principal.attributes.get(key.drop(21))',
    '    else if (key.startsWith("attributes.")) principal.attributes.get(key.drop(11))',
    '    else principal.attributes.get(key)',
    '  }',
    '}',
    '',
    'object AllowAllAuthority extends HttpAuthority {',
    '  override def authenticate(req: HttpRequest): Option[Principal] = Some(Principal("system-default", Set("*")))',
    '  override def authorize(principal: Principal, route: RouteDescriptor): Boolean = true',
    '}',
    '',
    'final class RoleBasedAuthority(',
    '  authFn: HttpRequest => Option[Principal],',
    '  pdp: Option[AuthorizationPort] = None,',
    '  csrfFn: HttpRequest => Boolean = _ => true,',
    '  entitlementPort: Option[EntitlementPort] = None',
    ') extends HttpAuthority {',
    '  override def authenticate(req: HttpRequest): Option[Principal] = authFn(req)',
    '  override def verifyCsrf(req: HttpRequest): Boolean = csrfFn(req)',
    '  override def authorize(principal: Principal, route: RouteDescriptor): Boolean =',
    '    authorizeWithRequest(principal, route, HttpRequest(route.method, route.path))',
    '  override def authorizeWithRequest(principal: Principal, route: RouteDescriptor, req: HttpRequest): Boolean =',
    '    authorizeDetailed(principal, route, req).allowed',
    '  private def extractContext(principal: Principal, route: RouteDescriptor, req: HttpRequest): Map[String, Any] = {',
    '    val payload: Map[String, Any] = req.query.map { case (k, v) => k -> (v: Any) } ++ req.body',
    '    route.contextParams.flatMap { case (name, from) =>',
    '      if (from.startsWith("param.")) payload.get(from.drop(6)).map(v => name -> v)',
    '      else if (from == "token.tenantId") principal.tenantId.map(v => name -> (v: Any))',
    '      else if (from.startsWith("token.")) principal.attributes.get(from.drop(6)).map(v => name -> v)',
    '      else if (from.startsWith("header.")) req.headers.get(from.drop(7)).map(v => name -> (v: Any))',
    '      else None',
    '    }.toMap',
    '  }',
    '  private def extractResource(principal: Principal, route: RouteDescriptor, req: HttpRequest): Option[AuthzResource] = {',
    '    val payload: Map[String, Any] = req.query.map { case (k, v) => k -> (v: Any) } ++ req.body',
    '    route.resource.map { rSpec =>',
    '      val resId: Option[String] = rSpec.idFrom.flatMap { from =>',
    '        if (from.startsWith("param.")) payload.get(from.drop(6)).map(_.toString)',
    '        else if (from.startsWith("header.")) req.headers.get(from.drop(7))',
    '        else if (from == "token.tenantId") principal.tenantId',
    '        else if (from.startsWith("token.")) principal.attributes.get(from.drop(6)).map(_.toString)',
    '        else None',
    '      }',
    '      val ownerId: Option[String] = rSpec.ownerField.flatMap(f => req.stateSnapshot.get(f).map(_.toString))',
    '      AuthzResource(rSpec.resourceType, resId, rSpec.ownerField, ownerId, rSpec.relation)',
    '    }',
    '  }',
    '  override def authorizeDetailed(principal: Principal, route: RouteDescriptor, req: HttpRequest): AuthzDecisionResult = {',
    '    if (route.authzMode.contains("public")) return AuthzDecisionResult(allowed = true)',
    '    val resourceOpt = extractResource(principal, route, req)',
    '    val entitlements = route.requiresEntitlement',
    '    if (route.authzMode.contains("external-pdp")) {',
    '      val ok = pdp.exists(_.decide(AuthzDecisionQuery(principal, route.callerKind, route.action.getOrElse(route.operation), route.scope, route.policyRef, extractContext(principal, route, req), resourceOpt, entitlements)))',
    '      return if (ok) AuthzDecisionResult(allowed = true) else AuthzDecisionResult(allowed = false, code = Some("NOT_AUTHORIZED"))',
    '    }',
    '    val isWildcard = principal.roles.contains("*")',
    '    if (route.allowedRoles.nonEmpty && !isWildcard && !principal.roles.exists(route.allowedRoles.contains)) {',
    '      return AuthzDecisionResult(allowed = false, code = Some("NOT_AUTHORIZED"))',
    '    }',
    '    if (!isWildcard && route.resource.nonEmpty) {',
    '      val rSpec = route.resource.get',
    '      if (rSpec.ownerField.nonEmpty) {',
    '        val expectedOwner = PrincipalResolver.resolveField(principal, rSpec.ownerPrincipalKey).map(_.toString)',
    '        val actualOwner = req.stateSnapshot.get(rSpec.ownerField.get).map(_.toString)',
    '        if (expectedOwner.isEmpty || actualOwner.isEmpty || actualOwner != expectedOwner) {',
    '          return AuthzDecisionResult(allowed = false, code = Some("FORBIDDEN_RESOURCE"))',
    '        }',
    '      }',
    '      if (route.authzMode.contains("resource-policy") && (route.policyRef.nonEmpty || rSpec.ownerField.isEmpty)) {',
    '        val ok = pdp.exists(_.decide(AuthzDecisionQuery(principal, route.callerKind, route.action.getOrElse(route.operation), route.scope, route.policyRef, extractContext(principal, route, req), resourceOpt, entitlements)))',
    '        if (!ok) return AuthzDecisionResult(allowed = false, code = Some("FORBIDDEN_RESOURCE"))',
    '      }',
    '    }',
    '    if (!isWildcard && entitlements.nonEmpty) {',
    '      val payload: Map[String, Any] = req.query.map { case (k, v) => k -> (v: Any) } ++ req.body',
    '      val missing = entitlements.exists { ent =>',
    '        val matchVal = ent.matchParam.flatMap(payload.get)',
    '        val has = entitlementPort match {',
    '          case Some(ep) => ep.hasEntitlement(principal, ent, matchVal)',
    '          case None =>',
    '            principal.entitlements.contains(ent.code) ||',
    '              matchVal.exists(v => principal.entitlements.contains(s"${ent.code}:${v.toString}") || principal.entitlements.contains(s"${ent.code}:*"))',
    '        }',
    '        !has',
    '      }',
    '      if (missing) return AuthzDecisionResult(allowed = false, code = Some("ENTITLEMENT_REQUIRED"))',
    '    }',
    '    AuthzDecisionResult(allowed = true)',
    '  }',
    '}',
    '',
    'final case class HttpRequest(method: String, path: String, headers: Map[String, String] = Map.empty, query: Map[String, String] = Map.empty, body: Map[String, Any] = Map.empty, stateSnapshot: Map[String, Any] = Map.empty, principal: Option[Principal] = None)',
    'final case class HttpResponse(status: Int, body: Map[String, Any], headers: Map[String, String] = Map("content-type" -> "application/json; charset=utf-8"))',
    'final case class RouteResourceSpec(resourceType: String, idFrom: Option[String] = None, ownerField: Option[String] = None, ownerPrincipalKey: String = "id", relation: Option[String] = None)',
    'final case class RouteRowScopeSpec(kind: String, matchField: Option[String] = None, principalKey: String = "id")',
    'final case class RouteDescriptor(method: String, path: String, story: String, operation: String, callerKind: String = "human", authzMode: Option[String] = None, action: Option[String] = None, scope: Option[String] = None, allowedRoles: Seq[String] = Seq.empty, policyRef: Option[String] = None, contextParams: Seq[(String, String)] = Seq.empty, resource: Option[RouteResourceSpec] = None, bindPrincipal: Seq[(String, String)] = Seq.empty, requiresEntitlement: Seq[AuthzEntitlement] = Seq.empty, rowScope: Option[RouteRowScopeSpec] = None, queryParamTypes: Map[String, String] = Map.empty)',
    '',
    'object QueryParamCoercer {',
    '  def coerce(query: Map[String, String], paramTypes: Map[String, String]): Map[String, Any] =',
    '    query.map { case (k, v) =>',
    '      val typed: Any = paramTypes.get(k) match {',
    '        case Some("int") => scala.util.Try(v.trim.toLong).getOrElse(v)',
    '        case Some("bool") =>',
    '          v.trim.toLowerCase match {',
    '            case "true"  => true',
    '            case "false" => false',
    '            case _       => v',
    '          }',
    '        case Some("decimal") => scala.util.Try(BigDecimal(v.trim)).getOrElse(v)',
    '        case _ => v',
    '      }',
    '      k -> typed',
    '    }',
    '}',
    '',
    'object HttpStatusMapper {',
    '  def statusForRejection(code: String): Int = {',
    '    val upper = Option(code).getOrElse("").toUpperCase',
    '    if (upper.contains("FORBIDDEN") || upper.contains("NOT_AUTHORIZED")) 403',
    '    else if (upper.contains("UNAUTHORIZED") || upper.contains("NOT_AUTHENTICATED") || upper.contains("CSRF")) 401',
    '    else if (upper.contains("CONFLICT") || upper.contains("ALREADY")) 409',
    '    else if (upper.contains("NOT_FOUND") || upper.contains("UNKNOWN")) 404',
    '    else 400',
    '  }',
    '}',
    '',
  ].join('\n');

  // 3. interfaces/http/<Story>Controller.scala (wired to application.services.<Story>Handler + iMadzError)
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    out[`app/${pkgDir}/interfaces/http/${pascal}Controller.scala`] = [
      `// @ProvenanceId(interfaces:http:${beh.target})`,
      `package ${packageName}.interfaces.http`,
      '',
      `import ${packageName}.application.services.{${pascal}EffectsPort, ${pascal}ExternPorts, ${pascal}Handler, ${pascal}Request}`,
      `import ${packageName}.interfaces.api.{HttpRequest, HttpResponse, HttpStatusMapper, PrincipalResolver, QueryParamCoercer, RouteDescriptor}`,
      '',
      `final class ${pascal}Controller(handler: ${pascal}Handler, externs: ${pascal}ExternPorts, effects: ${pascal}EffectsPort) {`,
      '  def handleOperation(operation: String, req: HttpRequest, routeDesc: Option[RouteDescriptor] = None): HttpResponse = {',
      '    val queryTypes: Map[String, String] = routeDesc.map(_.queryParamTypes).getOrElse(Map.empty)',
      '    val mergedPayload: Map[String, Any] = QueryParamCoercer.coerce(req.query, queryTypes) ++ req.body',
      '    val principalMap: Option[Map[String, Any]] = req.principal.map(p => Map[String, Any]("id" -> p.id, "roles" -> p.roles, "tenantId" -> p.tenantId.getOrElse(""), "entitlements" -> p.entitlements, "attributes" -> p.attributes))',
      `    val appReq = ${pascal}Request(operation = operation, payload = mergedPayload, stateSnapshot = req.stateSnapshot, principal = principalMap)`,
      '    handler.handle(appReq, externs, effects) match {',
      '      case Left(err) =>',
      '        HttpResponse(status = HttpStatusMapper.statusForRejection(err.code), body = Map("ok" -> false, "code" -> err.code, "message" -> err.message))',
      '      case Right(res) =>',
      '        val rowScopeDenied = routeDesc.flatMap(_.rowScope).exists { rs =>',
      '          rs.kind != "global" && rs.matchField.nonEmpty && req.principal.exists { p =>',
      '            if (p.roles.contains("*")) false',
      '            else {',
      '              val expected = PrincipalResolver.resolveField(p, rs.principalKey).map(_.toString)',
      '              val actual = res.view.get(rs.matchField.get).map(_.toString)',
      '              res.view.nonEmpty && (expected.isEmpty || actual.isEmpty || actual != expected)',
      '            }',
      '          }',
      '        }',
      '        if (rowScopeDenied) HttpResponse(status = 403, body = Map("ok" -> false, "code" -> "FORBIDDEN_ROW_SCOPE", "route" -> routeDesc.map(_.path).getOrElse("")))',
      '        else {',
      '          val base: Map[String, Any] = Map("ok" -> true, "ruleId" -> res.ruleId)',
      '          val withResp = res.responseType.map(rt => base + ("responseType" -> rt) + ("response" -> res.response)).getOrElse(base)',
      '          val withView = res.viewName.map(vn => withResp + ("viewName" -> vn) + ("view" -> res.view)).getOrElse(withResp)',
      '          HttpResponse(status = 200, body = withView)',
      '        }',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
  }

  // 4. interfaces/http/HttpRouter.scala
  const routerLines = [
    `package ${packageName}.interfaces.http`,
    '',
    `import ${packageName}.interfaces.api.{AllowAllAuthority, AuthzEntitlement, HttpAuthority, HttpRequest, HttpResponse, PrincipalResolver, RouteDescriptor, RouteResourceSpec, RouteRowScopeSpec}`,
    '',
    'final class HttpRouter(',
    ...[
      ...appBehaviors.map(b => `  ${toCamel(toPascal(b.target))}Controller: Option[${toPascal(b.target)}Controller] = None`),
      '  authority: HttpAuthority = AllowAllAuthority',
    ].join(',\n').split('\n'),
    ') {',
    '  val declaredRoutes: Seq[RouteDescriptor] = Seq(',
  ];
  routes.forEach((r, i) => {
    const comma = i + 1 < routes.length ? ',' : '';
    const optStr = v => (v ? `Some(${JSON.stringify(v)})` : 'None');
    const rolesExpr = `Seq(${(r.authz?.allowedRoles ?? []).map(x => JSON.stringify(x)).join(', ')})`;
    const ctxExpr = `Seq(${(r.authz?.contextParams ?? []).map(c => `(${JSON.stringify(c.name)}, ${JSON.stringify(c.from)})`).join(', ')})`;
    const resExpr = r.authz?.resource
      ? `Some(RouteResourceSpec(${JSON.stringify(r.authz.resource.type)}, ${optStr(r.authz.resource.idFrom)}, ${optStr(r.authz.resource.ownerField)}, ${JSON.stringify(r.authz.resource.ownerPrincipalKey ?? 'id')}, ${optStr(r.authz.resource.relation)}))`
      : 'None';
    const bindExpr = `Seq(${(r.authz?.bindPrincipal ?? []).map(b => `(${JSON.stringify(b.param)}, ${JSON.stringify(b.from)})`).join(', ')})`;
    const entExpr = `Seq(${(r.authz?.requiresEntitlement ?? []).map(e => `AuthzEntitlement(${JSON.stringify(e.code)}, ${optStr(e.source)}, ${optStr(e.matchParam)})`).join(', ')})`;
    const rowScopeExpr = r.rowScope
      ? `Some(RouteRowScopeSpec(${JSON.stringify(r.rowScope.kind)}, ${optStr(r.rowScope.matchField)}, ${JSON.stringify(r.rowScope.principalKey ?? 'id')}))`
      : 'None';
    const qTypeEntries = Object.entries(r.queryParamTypes ?? {}).map(([k, v]) => `${JSON.stringify(k)} -> ${JSON.stringify(v)}`);
    const qTypesExpr = qTypeEntries.length > 0 ? `Map(${qTypeEntries.join(', ')})` : 'Map.empty';
    routerLines.push(
      `    RouteDescriptor(${JSON.stringify(r.method)}, ${JSON.stringify(r.path)}, ${JSON.stringify(r.storyName)}, ${JSON.stringify(r.operation)}, ${JSON.stringify(r.callerKind ?? 'human')}, ${optStr(r.authz?.mode)}, ${optStr(r.authz?.action)}, ${optStr(r.authz?.scope)}, ${rolesExpr}, ${optStr(r.authz?.policyRef)}, ${ctxExpr}, ${resExpr}, ${bindExpr}, ${entExpr}, ${rowScopeExpr}, ${qTypesExpr})${comma}`,
    );
  });
  routerLines.push(
    '  )',
    '  val commandRoleMap: Map[String, Seq[String]] = declaredRoutes.map(r => r.operation -> r.allowedRoles).toMap',
    '  private def enforceAuth(routeDesc: RouteDescriptor, req: HttpRequest): Either[HttpResponse, HttpRequest] = {',
    '    if (routeDesc.authzMode.contains("public")) return Right(req)',
    '    authority.authenticate(req) match {',
    '      case None => Left(HttpResponse(401, Map("ok" -> false, "code" -> "NOT_AUTHENTICATED", "route" -> routeDesc.path)))',
    '      case Some(principal) =>',
    '        val decision = authority.authorizeDetailed(principal, routeDesc, req)',
    '        if (!decision.allowed) Left(HttpResponse(403, Map("ok" -> false, "code" -> decision.code.getOrElse("NOT_AUTHORIZED"), "route" -> routeDesc.path)))',
    '        else if (routeDesc.method == "POST" && !authority.verifyCsrf(req)) Left(HttpResponse(403, Map("ok" -> false, "code" -> "CSRF_INVALID", "route" -> routeDesc.path)))',
    '        else {',
    '          val withPrincipal = req.copy(principal = Some(principal))',
    '          if (routeDesc.bindPrincipal.nonEmpty && !principal.roles.contains("*")) {',
    '            val nextBody = routeDesc.bindPrincipal.foldLeft(withPrincipal.body) { case (acc, (param, from)) => PrincipalResolver.resolveField(principal, from).map(v => acc + (param -> v)).getOrElse(acc) }',
    '            val nextQuery = routeDesc.bindPrincipal.foldLeft(withPrincipal.query) { case (acc, (param, from)) => PrincipalResolver.resolveField(principal, from).map(v => acc + (param -> v.toString)).getOrElse(acc) }',
    '            Right(withPrincipal.copy(body = nextBody, query = nextQuery))',
    '          } else Right(withPrincipal)',
    '        }',
    '    }',
    '  }',
    '  def route(req: HttpRequest): HttpResponse = {',
    '    val method = req.method.toUpperCase',
    '    val path = req.path.split("\\\\?")(0)',
    '    (method, path) match {',
    `      case ("GET", "/health") => HttpResponse(200, Map("status" -> "ok", "system" -> ${JSON.stringify(canonicalV2.system)}, "context" -> ${JSON.stringify(canonicalV2.context)}, "routes" -> declaredRoutes.size))`,
  );
  routes.forEach((r, i) => {
    const ctrlParam = `${toCamel(r.storyPascal)}Controller`;
    routerLines.push(
      `      case (${JSON.stringify(r.method)}, ${JSON.stringify(r.path)}) =>`,
      `        enforceAuth(declaredRoutes(${i}), req) match {`,
      '          case Left(denied) => denied',
      `          case Right(authedReq) => ${ctrlParam}.map(_.handleOperation(${JSON.stringify(r.operation)}, authedReq, Some(declaredRoutes(${i})))).getOrElse(HttpResponse(501, Map("ok" -> false, "code" -> "HANDLER_NOT_WIRED", "story" -> ${JSON.stringify(r.storyName)})))`,
      '        }',
    );
  });
  routerLines.push(
    '      case _ => HttpResponse(404, Map("ok" -> false, "code" -> "ROUTE_NOT_FOUND", "method" -> method, "path" -> path))',
    '    }',
    '  }',
    '}',
    '',
  );
  out[`app/${pkgDir}/interfaces/http/HttpRouter.scala`] = routerLines.join('\n');

  // 5. interfaces/web/PlayHttpBridge.scala (Play AbstractController bridge)
  out[`app/${pkgDir}/interfaces/web/PlayHttpBridge.scala`] = [
    `package ${packageName}.interfaces.web`,
    '',
    'import javax.inject._',
    'import play.api.libs.json._',
    'import play.api.mvc._',
    `import ${packageName}.interfaces.api.{HttpRequest, HttpResponse}`,
    `import ${packageName}.interfaces.http.HttpRouter`,
    '',
    '@Singleton',
    'final class PlayHttpBridge @Inject()(cc: ControllerComponents, router: HttpRouter) extends AbstractController(cc) {',
    '  private def jsValueToAny(v: JsValue): Any = v match {',
    '    case JsString(s)    => s',
    '    case JsNumber(n)    => n',
    '    case b: JsBoolean   => b.value',
    '    case obj: JsObject  => toAnyMap(obj)',
    '    case arr: JsArray   => arr.value.map(jsValueToAny).toVector',
    '    case JsNull         => null',
    '  }',
    '  private def toAnyMap(js: JsObject): Map[String, Any] = js.value.map { case (k, v) => k -> jsValueToAny(v) }.toMap',
    '  private def toJsValue(v: Any): JsValue = v match {',
    '    case null => JsNull',
    '    case s: String => JsString(s)',
    '    case b: Boolean => JsBoolean(b)',
    '    case n: Int => JsNumber(BigDecimal(n))',
    '    case n: Long => JsNumber(BigDecimal(n))',
    '    case n: BigDecimal => JsNumber(n)',
    '    case m: Map[_, _] => JsObject(m.map { case (k, vv) => k.toString -> toJsValue(vv) }.toSeq)',
    '    case seq: Iterable[_] => JsArray(seq.map(toJsValue).toSeq)',
    '    case other => JsString(other.toString)',
    '  }',
    '  private def render(resp: HttpResponse): Result = Status(resp.status)(toJsValue(resp.body))',
    '  def health: Action[AnyContent] = Action { render(router.route(HttpRequest("GET", "/health"))) }',
    '  def dispatch(path: String): Action[AnyContent] = Action { req =>',
    '    val bodyMap = req.body.asJson match { case Some(obj: JsObject) => toAnyMap(obj); case _ => Map.empty[String, Any] }',
    '    val queryMap = req.queryString.collect { case (k, v) if v.nonEmpty => k -> v.head }',
    '    val headersMap = req.headers.toSimpleMap',
    '    val normalized = if (path.startsWith("/")) path else s"/$path"',
    '    render(router.route(HttpRequest(req.method, normalized, headersMap, queryMap, bodyMap)))',
    '  }',
    '}',
    '',
  ].join('\n');

  // 6. infrastructure/persistence/InMemoryStore.scala
  out[`app/${pkgDir}/infrastructure/persistence/InMemoryStore.scala`] = [
    `package ${packageName}.infrastructure.persistence`,
    '',
    'import scala.collection.mutable',
    '',
    'final case class PinnedRecord(artifact: String, inputs: Map[String, Any])',
    'final case class DispatchedRecord(target: String, payload: Map[String, Any])',
    '',
    'final class InMemoryStore {',
    '  private val pinsBuf = mutable.LinkedHashMap.empty[String, PinnedRecord]',
    '  private val dispatchesBuf = mutable.ListBuffer.empty[DispatchedRecord]',
    '  def pin(artifact: String, inputs: Map[String, Any]): Unit = {',
    '    val key = s"$artifact:${inputs.toSeq.sortBy(_._1).mkString(",")}"',
    '    if (!pinsBuf.contains(key)) pinsBuf.put(key, PinnedRecord(artifact, inputs))',
    '  }',
    '  def recordDispatch(target: String, payload: Map[String, Any]): Unit = { dispatchesBuf += DispatchedRecord(target, payload) }',
    '  def pins: Seq[PinnedRecord] = pinsBuf.values.toSeq',
    '  def dispatches: Seq[DispatchedRecord] = dispatchesBuf.toSeq',
    '}',
    '',
  ].join('\n');

  // 7. infrastructure/connectors/DefaultOutboundConnectors.scala
  const adaptLines = [
    `package ${packageName}.infrastructure.connectors`,
    '',
    'import scala.collection.mutable',
    `import ${packageName}.application.connectors.{OutboundConnectorsPort, OutboundEffectRecord}`,
    `import ${packageName}.infrastructure.persistence.InMemoryStore`,
    '',
    'final class DefaultOutboundConnectors(store: InMemoryStore) extends OutboundConnectorsPort {',
    '  private val recorded = mutable.ListBuffer.empty[OutboundEffectRecord]',
  ];
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    const camel = toCamel(pascal);
    adaptLines.push(`  override val ${camel}Externs: ${packageName}.application.services.${pascal}ExternPorts = new ${packageName}.application.services.${pascal}ExternPorts {`);
    for (const ext of beh.externs ?? []) {
      const defVal = /exists|recorded|already/iu.test(ext.name) ? 'false' : 'true';
      const { signature, hasFallback, fallbackParams } = renderStrictExternParamSig(ext, canonicalV2, packageName);
      if (hasFallback) {
        adaptLines.push(`    // @warning untyped extern param fallback to Any: ${ext.name}(${fallbackParams.join(', ')})`);
      }
      adaptLines.push(`    override def ${ext.name}(${signature}): Boolean = ${defVal}`);
    }
    adaptLines.push('  }');
    adaptLines.push(`  override val ${camel}Effects: ${packageName}.application.services.${pascal}EffectsPort = new ${packageName}.application.services.${pascal}EffectsPort {`);
    adaptLines.push('    override def pin(artifact: String, inputs: Map[String, Any]): Unit = { store.pin(artifact, inputs); recorded += OutboundEffectRecord("pin", artifact, inputs) }');
    adaptLines.push('    override def dispatch(target: String, payload: Map[String, Any]): Unit = { store.recordDispatch(target, payload); recorded += OutboundEffectRecord("dispatch", target, payload) }');
    adaptLines.push('  }');
  }
  adaptLines.push('  override def recordedEffects: Seq[OutboundEffectRecord] = recorded.toSeq', '}', '');
  out[`app/${pkgDir}/infrastructure/connectors/DefaultOutboundConnectors.scala`] = adaptLines.join('\n');

  // Generic IR-driven Akka Cluster Sharding command dispatcher for production *EffectsPort.dispatch calls.
  const aggsWithCmds = (canonicalV2.structures?.aggregates ?? []).filter(a => (a.commands ?? []).length > 0);
  if (aggsWithCmds.length > 0) {
    const dispNominalIdx = buildNominalIndex(canonicalV2);
    const dispNominalByType = new Map();
    const collectNominalTypes = (rt) => {
      if (!rt || typeof rt !== 'object') return;
      if (rt.kind === 'optional' || rt.kind === 'sequence') {
        collectNominalTypes(rt.element);
      } else if (rt.kind === 'map') {
        collectNominalTypes(rt.value);
      } else if (rt.kind === 'record' && rt.typeName) {
        if ((dispNominalIdx.exactByName.has(rt.typeName) || dispNominalIdx.voByName.has(rt.typeName)) && !dispNominalByType.has(rt.typeName)) {
          dispNominalByType.set(rt.typeName, dispNominalIdx.exactByName.has(rt.typeName)
            ? { kind: 'exact', ex: dispNominalIdx.exactByName.get(rt.typeName) }
            : { kind: 'vo', vo: dispNominalIdx.voByName.get(rt.typeName) });
        }
      }
    };
    for (const agg of aggsWithCmds) {
      for (const cmd of agg.commands ?? []) {
        for (const param of cmd.parameters ?? []) {
          collectNominalTypes(param.resolvedType);
        }
      }
    }
    const dispConvertExpr = (rt, vExpr) => {
      if (!rt || typeof rt !== 'object') return `toStr(${vExpr})`;
      switch (rt.kind) {
        case 'int': return `toLongVal(${vExpr})`;
        case 'bool': return `toBoolVal(${vExpr})`;
        case 'decimal': return `toBigDecimalVal(${vExpr})`;
        case 'string': return `toStr(${vExpr})`;
        case 'optional': return `toOpt(${vExpr}, x => ${dispConvertExpr(rt.element, 'x')})`;
        case 'sequence': return `toVec(${vExpr}, x => ${dispConvertExpr(rt.element, 'x')})`;
        case 'map': return `toStrMap(${vExpr}, x => ${dispConvertExpr(rt.value, 'x')})`;
        case 'record':
          if (rt.typeName && dispNominalByType.has(rt.typeName)) {
            return `to${rt.typeName}(${vExpr})`;
          }
          return `toStr(${vExpr})`;
        default: return `toStr(${vExpr})`;
      }
    };
    const dispVoFieldExpr = (field) => {
      const k = JSON.stringify(field.name);
      if (field.resolvedType && typeof field.resolvedType === 'object') {
        return dispConvertExpr(field.resolvedType, `m.getOrElse(${k}, null)`);
      }
      const t = String(field.type ?? 'string').trim().toLowerCase();
      if (t.startsWith('optional') || t.startsWith('option')) return `toOpt(m.getOrElse(${k}, null), toStr)`;
      if (t === 'int' || t === 'integer' || t === 'long' || t === 'int64') return `toLongVal(m.getOrElse(${k}, 0L))`;
      if (t === 'bool' || t === 'boolean') return `toBoolVal(m.getOrElse(${k}, false))`;
      if (t.startsWith('decimal') || t === 'bigdecimal' || t === 'number') return `toBigDecimalVal(m.getOrElse(${k}, BigDecimal(0)))`;
      return `toStr(m.getOrElse(${k}, ""))`;
    };
    const dispLines = [
      `package ${packageName}.infrastructure.connectors`,
      '',
      'import akka.util.Timeout',
      'import javax.inject.{Inject, Singleton}',
      'import scala.concurrent.{Await, ExecutionContext}',
      'import scala.concurrent.duration._',
      'import scala.util.Try',
      ...aggsWithCmds.map(a => `import ${packageName}.application.aggregates.${a.name}Protocol`),
      ...aggsWithCmds.map(a => `import ${packageName}.application.aggregates.repository.${a.name}Repository`),
      `import ${packageName}.application.connectors.{AggregateCommandRefusedException, DispatchContext}`,
      ...[...dispNominalByType.keys()].map(tn => `import ${packageName}.domain.values.${tn}`),
      '',
      '/** Generic IR-driven Akka Cluster Sharding command dispatcher for runtime *EffectsPort.dispatch calls. */',
      '@Singleton',
      'final class AggregateCommandDispatcher @Inject()(',
      ...aggsWithCmds.map((a, idx) => `  ${toCamel(a.name)}Repository: ${a.name}Repository${idx < aggsWithCmds.length - 1 ? ',' : ''}`),
      ')(implicit ec: ExecutionContext) {',
      '  private implicit val askTimeout: Timeout = Timeout(10.seconds)',
      '  private val awaitDuration: FiniteDuration = 12.seconds',
      '  private def toStr(v: Any): String = v match {',
      '    case null => ""',
      '    case None => ""',
      '    case Some(inner) => toStr(inner)',
      '    case other => other.toString',
      '  }',
      '  private def toBoolVal(v: Any): Boolean = v match {',
      '    case b: Boolean => b',
      '    case Some(inner) => toBoolVal(inner)',
      '    case s: String => s.trim.equalsIgnoreCase("true")',
      '    case _ => false',
      '  }',
      '  private def toBigDecimalVal(v: Any): BigDecimal = v match {',
      '    case bd: BigDecimal => bd',
      '    case jbd: java.math.BigDecimal => BigDecimal(jbd)',
      '    case Some(inner) => toBigDecimalVal(inner)',
      '    case l: Long => BigDecimal(l)',
      '    case i: Int => BigDecimal(i)',
      '    case d: Double => BigDecimal(d)',
      '    case s: String => Try(BigDecimal(s.trim)).getOrElse(BigDecimal(0))',
      '    case _ => BigDecimal(0)',
      '  }',
      '  private def toLongVal(v: Any): Long = v match {',
      '    case l: Long => l',
      '    case i: Int => i.toLong',
      '    case Some(inner) => toLongVal(inner)',
      '    case bd: BigDecimal if bd.isWhole => Try(bd.toLongExact).getOrElse(0L)',
      '    case jbd: java.math.BigDecimal => Try(jbd.longValueExact()).getOrElse(0L)',
      '    case s: String => Try(s.trim.toLong).getOrElse(0L)',
      '    case _ => 0L',
      '  }',
      '  private def toOpt[A](v: Any, conv: Any => A): Option[A] = v match {',
      '    case null | None => None',
      '    case Some(inner) => toOpt(inner, conv)',
      '    case s: String if s.trim.isEmpty => None',
      '    case other => Some(conv(other))',
      '  }',
      '  private def toVec[A](v: Any, conv: Any => A): Vector[A] = v match {',
      '    case null | None => Vector.empty',
      '    case Some(inner) => toVec(inner, conv)',
      '    case it: Iterable[_] => it.iterator.map(conv).toVector',
      '    case other => Vector(conv(other))',
      '  }',
      '  private def toStrMap[A](v: Any, conv: Any => A): Map[String, A] = v match {',
      '    case m: scala.collection.Map[_, _] => m.iterator.map { case (k, vv) => toStr(k) -> conv(vv) }.toMap',
      '    case _ => Map.empty',
      '  }',
      '  private def resolveEntityId(payload: Map[String, Any], primaryKey: String): String =',
      '    payload.get(primaryKey)',
      '      .orElse(payload.get("entityId"))',
      '      .orElse(payload.get("id"))',
      '      .map(toStr).find(_.nonEmpty)',
      '      .orElse(DispatchContext.currentEntityId.filter(_.nonEmpty))',
      '      .getOrElse(throw new IllegalArgumentException(s"missing entityId ($primaryKey) for aggregate dispatch"))',
    ];
    for (const [typeName, info] of dispNominalByType.entries()) {
      if (info.kind === 'exact') {
        const ex = info.ex;
        const amtField = ex.amountField ?? (ex.form === 'unit-decimal' ? 'amount' : 'value');
        if (ex.form === 'unit-decimal') {
          const unitField = ex.unitField ?? 'currency';
          const defaultUnit = Array.isArray(ex.units) && ex.units.length > 0 ? String(ex.units[0]) : 'CNY';
          dispLines.push(
            `  private def to${typeName}(v: Any): ${typeName} = v match {`,
            `    case m: ${typeName} => m`,
            '    case m: scala.collection.Map[_, _] =>',
            `      val mm = m.iterator.map { case (k, vv) => toStr(k) -> vv }.toMap`,
            `      ${typeName}.create(toBigDecimalVal(mm.getOrElse(${JSON.stringify(amtField)}, BigDecimal(0))), toStr(mm.getOrElse(${JSON.stringify(unitField)}, ${JSON.stringify(defaultUnit)}))).getOrElse(throw new IllegalArgumentException("invalid ${typeName} payload"))`,
            '    case other =>',
            `      ${typeName}.create(toBigDecimalVal(other), ${JSON.stringify(defaultUnit)}).getOrElse(throw new IllegalArgumentException("invalid ${typeName} payload: " + toStr(other)))`,
            '  }',
          );
        } else {
          dispLines.push(
            `  private def to${typeName}(v: Any): ${typeName} = v match {`,
            `    case m: ${typeName} => m`,
            '    case other =>',
            `      ${typeName}.create(toBigDecimalVal(other)).getOrElse(throw new IllegalArgumentException("invalid ${typeName} payload: " + toStr(other)))`,
            '  }',
          );
        }
      } else {
        const fieldExprs = (info.vo.fields ?? []).map(f => dispVoFieldExpr(f));
        dispLines.push(
          `  private def to${typeName}(v: Any): ${typeName} = v match {`,
          `    case m: ${typeName} => m`,
          '    case raw: scala.collection.Map[_, _] =>',
          '      val m = raw.iterator.map { case (k, vv) => toStr(k) -> vv }.toMap',
          `      new ${typeName}(${fieldExprs.join(', ')})`,
          `    case _ => throw new IllegalArgumentException("invalid ${typeName} payload: " + toStr(v))`,
          '  }',
        );
      }
    }
    dispLines.push('  def dispatch(target: String, payload: Map[String, Any]): Unit = target match {');
    for (const agg of aggsWithCmds) {
      const aggCamel = toCamel(agg.name);
      const idField = agg.idField || 'id';
      for (const cmd of agg.commands ?? []) {
        const argExprs = (cmd.parameters ?? []).map(p => dispConvertExpr(p.resolvedType, `payload.getOrElse(${JSON.stringify(p.name)}, null)`));
        argExprs.push('replyTo');
        dispLines.push(
          `    case ${JSON.stringify(`${agg.name}.${cmd.name}`)} =>`,
          `      val entityId = resolveEntityId(payload, ${JSON.stringify(idField)})`,
          `      val reply = Await.result(${aggCamel}Repository.entityRefFor(entityId).ask[${agg.name}Protocol.Reply](replyTo => ${agg.name}Protocol.${cmd.name}(${argExprs.join(', ')})), awaitDuration)`,
          '      reply match {',
          `        case _: ${agg.name}Protocol.Accepted => ()`,
          `        case ${agg.name}Protocol.Refused(err) => throw new AggregateCommandRefusedException(err)`,
          '      }',
        );
      }
    }
    dispLines.push('    case _ => ()', '  }', '}', '');
    out[`app/${pkgDir}/infrastructure/connectors/AggregateCommandDispatcher.scala`] = dispLines.join('\n');

    // Generic IR/AST-derived AggregateBackedServerSnapshotProvider: loads write-side aggregate state via Akka Cluster Sharding
    // and maps both camelCase aggregate names and AST-referenced state aliases into `stateSnapshot` for Play controllers.
    const getAggStateFields = (agg) => agg.stateFields ?? agg.state?.fields ?? [];
    const aggStateFieldSets = new Map(
      aggsWithCmds.map(a => [a.name, new Set(getAggStateFields(a).map(f => f.name))])
    );
    const aggDeclaredAliasSets = new Map(
      aggsWithCmds.map(a => [
        a.name,
        new Set([toCamel(a.name), ...((a.aliases ?? []).filter(al => al && al !== 'state'))]),
      ])
    );
    const portOpParamSets = new Map();
    for (const port of canonicalV2.structures?.ports ?? []) {
      for (const op of port.operations ?? []) {
        portOpParamSets.set(`${port.name}.${op.name}`, new Set((op.parameters ?? []).map(p => p.name)));
      }
    }
    const collectMemberRefs = (node, refs) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) collectMemberRefs(item, refs);
        return;
      }
      let memberField = null;
      if (typeof node.field === 'string') memberField = node.field;
      else if (typeof node.property === 'string') memberField = node.property;
      if (node.kind === 'member' && node.object?.kind === 'var' && typeof node.object.name === 'string' && memberField) {
        if (!refs.has(node.object.name)) refs.set(node.object.name, new Set());
        refs.get(node.object.name).add(memberField);
      }
      for (const v of Object.values(node)) collectMemberRefs(v, refs);
    };
    const opBindings = new Map();
    for (const beh of appBehaviors) {
      for (const rule of beh.rules ?? []) {
        const opName = rule.command;
        if (!opName || rule.triggerKind === 'event') continue;
        if (!opBindings.has(opName)) opBindings.set(opName, new Map());
        const aggAliases = opBindings.get(opName);
        const paramSet = portOpParamSets.get(opName) ?? new Set();
        for (const act of rule.actions ?? []) {
          if (act.kind === 'dispatch' && act.target) {
            const [aggName] = act.target.split('.');
            if (aggStateFieldSets.has(aggName)) {
              if (!aggAliases.has(aggName)) aggAliases.set(aggName, new Set([toCamel(aggName)]));
            }
          }
        }
        const memberRefs = new Map();
        collectMemberRefs(rule.guard, memberRefs);
        for (const [alias, props] of memberRefs.entries()) {
          if (paramSet.has(alias) || alias === 'payload' || alias === 'principal' || alias === 'state' || alias === 'event') continue;
          if (props.size === 0) continue;
          for (const [aggName, stateFields] of aggStateFieldSets.entries()) {
            const declaredAliases = aggDeclaredAliasSets.get(aggName) ?? new Set();
            const allPropsMatch = [...props].every(prop => stateFields.has(prop));
            if (declaredAliases.has(alias) || (allPropsMatch && stateFields.size > 0)) {
              if (!aggAliases.has(aggName)) aggAliases.set(aggName, new Set([toCamel(aggName)]));
              aggAliases.get(aggName).add(alias);
            }
          }
        }
      }
    }

    const snapLines = [
      `package ${packageName}.infrastructure.api`,
      '',
      'import akka.util.Timeout',
      'import javax.inject.{Inject, Singleton}',
      'import scala.concurrent.{ExecutionContext, Future}',
      'import scala.concurrent.duration._',
      ...aggsWithCmds.map(a => `import ${packageName}.application.aggregates.${a.name}Protocol`),
      ...aggsWithCmds.map(a => `import ${packageName}.application.aggregates.repository.${a.name}Repository`),
      ...aggsWithCmds.map(a => `import ${packageName}.domain.entities.${a.name}Entity`),
      '',
      '/** Generic IR/AST-derived ServerSnapshotProvider backed by Akka Cluster Sharding aggregate repositories.',
      '  * Handwritten ServerSnapshotProviderImpl can delegate to this class and layer external API enrichments on top. */',
      '@Singleton',
      'final class AggregateBackedServerSnapshotProvider @Inject()(',
      ...aggsWithCmds.map((a, idx) => `  ${toCamel(a.name)}Repository: ${a.name}Repository${idx < aggsWithCmds.length - 1 ? ',' : ''}`),
      ')(implicit ec: ExecutionContext) extends ServerSnapshotProvider {',
      '  private implicit val askTimeout: Timeout = Timeout(5.seconds)',
      '',
      '  private def resolveEntityId(payload: Map[String, Any], principal: Option[Map[String, Any]], idField: String): Option[String] =',
      '    Seq(idField, "entityId", "id")',
      '      .flatMap(k => payload.get(k).map(_.toString.trim).filter(_.nonEmpty))',
      '      .headOption',
      '      .orElse(principal.flatMap(_.get("id")).map(_.toString.trim).filter(_.nonEmpty))',
      '',
      '  private def stateValue(v: Any): Any = v match {',
      '    case Some(inner) => inner',
      '    case None => null',
      '    case other => other',
      '  }',
      '',
    ];
    const SCALA_RESERVED = new Set(['type', 'match', 'object', 'class', 'trait', 'val', 'var', 'def', 'case', 'yield', 'return', 'import', 'package', 'extends', 'with', 'new', 'this', 'super', 'private', 'protected', 'override', 'final', 'sealed', 'abstract', 'lazy', 'implicit', 'for', 'while', 'do', 'if', 'else', 'try', 'catch', 'finally', 'throw', 'true', 'false', 'null']);
    const scalaIdent = (name) => (SCALA_RESERVED.has(name) ? `\`${name}\`` : name);
    for (const agg of aggsWithCmds) {
      const repoField = `${toCamel(agg.name)}Repository`;
      const stateFields = getAggStateFields(agg);
      snapLines.push(
        `  def load${agg.name}(entityId: String): Future[Map[String, Any]] =`,
        `    ${repoField}.entityRefFor(entityId)`,
        `      .ask[${agg.name}Entity.State](replyTo => ${agg.name}Protocol.GetState(replyTo))`,
        '      .map { st =>',
        '        Map[String, Any](',
        ...stateFields.map((f, idx) => `          ${JSON.stringify(f.name)} -> stateValue(st.${scalaIdent(f.name)})${idx < stateFields.length - 1 ? ',' : ''}`),
        '        )',
        '      }',
        '',
      );
    }
    snapLines.push(
      '  private def loadWithAliases(',
      '    payload: Map[String, Any],',
      '    principal: Option[Map[String, Any]],',
      '    idField: String,',
      '    loader: String => Future[Map[String, Any]],',
      '    aliases: Seq[String]',
      '  ): Future[Map[String, Any]] =',
      '    resolveEntityId(payload, principal, idField) match {',
      '      case Some(entityId) =>',
      '        loader(entityId).map(stMap => aliases.map(_ -> (stMap: Any)).toMap)',
      '      case None =>',
      '        Future.successful(Map.empty)',
      '    }',
      '',
      '  override def load(operation: String, payload: Map[String, Any], principal: Option[Map[String, Any]]): Future[Map[String, Any]] =',
      '    operation match {',
    );
    for (const [opName, aggAliases] of [...opBindings.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const entries = [...aggAliases.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      if (entries.length === 0) continue;
      snapLines.push(`      case ${JSON.stringify(opName)} =>`);
      if (entries.length === 1) {
        const [aggName, aliasSet] = entries[0];
        const aggObj = aggsWithCmds.find(a => a.name === aggName);
        const idField = aggObj?.idField || 'id';
        const aliasesLit = [...aliasSet].sort().map(a => JSON.stringify(a)).join(', ');
        snapLines.push(`        loadWithAliases(payload, principal, ${JSON.stringify(idField)}, load${aggName}, Seq(${aliasesLit}))`);
      } else {
        snapLines.push('        Future.sequence(Seq(');
        entries.forEach(([aggName, aliasSet], idx) => {
          const aggObj = aggsWithCmds.find(a => a.name === aggName);
          const idField = aggObj?.idField || 'id';
          const aliasesLit = [...aliasSet].sort().map(a => JSON.stringify(a)).join(', ');
          snapLines.push(`          loadWithAliases(payload, principal, ${JSON.stringify(idField)}, load${aggName}, Seq(${aliasesLit}))${idx < entries.length - 1 ? ',' : ''}`);
        });
        snapLines.push('        )).map(_.foldLeft(Map.empty[String, Any])(_ ++ _))');
      }
    }
    snapLines.push(
      '      case _ => Future.successful(Map.empty)',
      '    }',
      '}',
      '',
    );
    out[`app/${pkgDir}/infrastructure/api/AggregateBackedServerSnapshotProvider.scala`] = snapLines.join('\n');
  }

  // N-12: ConnectorBackedOutboundConnectors bridges strongly-typed handwritten toolgates.*ConnectorPort (Future[Boolean])
  // into synchronous *ExternPorts (Boolean) with fail-closed timeout, enabling 1-line production activation in HandwrittenBindingsModule.
  const allExternContracts = canonicalV2.structures?.externContracts ?? [];
  const externByName = new Map(allExternContracts.map(ec => [ec.name, ec]));
  const distinctPorts = [...new Set(allExternContracts.map(ec => toPascal(ec.ownerPort || `${canonicalV2.context}ToolGate`)))].sort();
  if (distinctPorts.length > 0) {
    // N-12 nominal bridge: strongly-typed ConnectorPort params may be exact types / value objects
    // (scalaTypeOf renders the nominal typeName), while *ExternPorts params are untyped Any from
    // state snapshots. Emit a faithful per-type converter (payload map or "amount|unit" pipe form
    // -> smart constructor, fail-closed throw on unmappable payloads) so the delegation compiles
    // for every nominal param actually declared across the extern contracts.
    const nominalIdx = buildNominalIndex(canonicalV2);
    const nominalByType = new Map();
    for (const ec0 of allExternContracts) {
      for (const ep of ec0.params ?? []) {
        const rt = ep.resolvedType;
        if (rt && rt.kind === 'record' && rt.typeName && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)) && !nominalByType.has(rt.typeName)) {
          nominalByType.set(rt.typeName, nominalIdx.exactByName.has(rt.typeName)
            ? { kind: 'exact', ex: nominalIdx.exactByName.get(rt.typeName) }
            : { kind: 'vo', vo: nominalIdx.voByName.get(rt.typeName) });
        }
      }
    }
    const bridgeLines = [
      `package ${packageName}.infrastructure.connectors`,
      '',
      'import javax.inject.{Inject, Singleton}',
      'import scala.collection.mutable',
      'import scala.concurrent.Await',
      'import scala.concurrent.duration._',
      'import scala.util.Try',
      `import ${packageName}.application.connectors.{OutboundConnectorsPort, OutboundEffectRecord}`,
      ...distinctPorts.map(pn => `import ${packageName}.application.toolgates.${pn}ConnectorPort`),
      ...[...nominalByType.keys()].map(tn => `import ${packageName}.domain.values.${tn}`),
      `import ${packageName}.infrastructure.persistence.InMemoryStore`,
      '',
      '/** N-12 production bridge: delegates runtime *ExternPorts to strongly-typed handwritten *ConnectorPort implementations (fail-closed on timeout/error). */',
      '@Singleton',
      'final class ConnectorBackedOutboundConnectors @Inject()(',
      ...distinctPorts.map(pn => `  ${toCamel(pn)}Connector: ${pn}ConnectorPort,`),
      ...(aggsWithCmds.length > 0 ? ['  dispatcher: AggregateCommandDispatcher,'] : []),
      '  store: InMemoryStore',
      ') extends OutboundConnectorsPort {',
      '  private val recorded = mutable.ListBuffer.empty[OutboundEffectRecord]',
      '  private val externTimeout: FiniteDuration = 15.seconds',
      '  private def toStr(v: Any): String = if (v == null) "" else v.toString',
      '  private def toBoolVal(v: Any): Boolean = v match {',
      '    case b: Boolean => b',
      '    case s: String => s.trim.equalsIgnoreCase("true")',
      '    case _ => false',
      '  }',
      '  private def toBigDecimalVal(v: Any): BigDecimal = v match {',
      '    case bd: BigDecimal => bd',
      '    case jbd: java.math.BigDecimal => BigDecimal(jbd)',
      '    case l: Long => BigDecimal(l)',
      '    case i: Int => BigDecimal(i)',
      '    case s: String => Try(BigDecimal(s.trim)).getOrElse(BigDecimal(0))',
      '    case _ => BigDecimal(0)',
      '  }',
      '  private def toLongVal(v: Any): Long = v match {',
      '    case l: Long => l',
      '    case i: Int => i.toLong',
      '    case bd: BigDecimal if bd.isWhole => Try(bd.toLongExact).getOrElse(0L)',
      '    case s: String => Try(s.trim.toLong).getOrElse(0L)',
      '    case _ => 0L',
      '  }',
    ];
    const scalarExprForVoField = (fieldName, typeText) => {
      const t = String(typeText ?? 'String');
      if (/^Int/iu.test(t)) return `toLongVal(m.getOrElse(${JSON.stringify(fieldName)}, ""))`;
      if (/^Decimal/iu.test(t)) return `scala.util.Try(BigDecimal(toStr(m.getOrElse(${JSON.stringify(fieldName)}, "")))).getOrElse(BigDecimal(0))`;
      if (/^Bool/iu.test(t)) return `scala.util.Try(toStr(m.getOrElse(${JSON.stringify(fieldName)}, ""))).getOrElse("").toBoolean`;
      return `toStr(m.getOrElse(${JSON.stringify(fieldName)}, ""))`;
    };
    for (const [typeName, info] of nominalByType) {
      if (info.kind === 'exact') {
        const ex = info.ex;
        const amtField = ex.amountField ?? (ex.form === 'unit-decimal' ? 'amount' : 'value');
        if (ex.form === 'unit-decimal') {
          const unitField = ex.unitField ?? 'currency';
          const defaultUnit = Array.isArray(ex.units) && ex.units.length > 0 ? String(ex.units[0]) : 'CNY';
          bridgeLines.push(
            '  private def to' + typeName + '(v: Any): ' + typeName + ' = v match {',
            '    case m: ' + typeName + ' => m',
            '    case m: scala.collection.Map[String, Any] =>',
            '      val raw = s"${toStr(m.getOrElse("' + amtField + '", ""))}|${toStr(m.getOrElse("' + unitField + '", ""))}"',
            '      val parts = raw.split("\\\\|", 2)',
            '      if (parts.length == 2) ' + typeName + '.create(scala.util.Try(BigDecimal(parts(0))).getOrElse(BigDecimal(0)), parts(1)).getOrElse(throw new IllegalArgumentException("invalid ' + typeName + ' payload: " + raw))',
            '      else throw new IllegalArgumentException("invalid ' + typeName + ' payload: " + raw)',
            '    case other =>',
            '      ' + typeName + '.create(toBigDecimalVal(other), ' + JSON.stringify(defaultUnit) + ').getOrElse(throw new IllegalArgumentException("invalid ' + typeName + ' payload: " + toStr(other)))',
            '  }',
          );
        } else {
          bridgeLines.push(
            '  private def to' + typeName + '(v: Any): ' + typeName + ' = v match {',
            '    case m: ' + typeName + ' => m',
            '    case other =>',
            '      ' + typeName + '.create(toBigDecimalVal(other)).getOrElse(throw new IllegalArgumentException("invalid ' + typeName + ' payload: " + toStr(other)))',
            '  }',
          );
        }
      } else {
        const fieldExprs = (info.vo.fields ?? []).map(f => scalarExprForVoField(f.name, f.type));
        bridgeLines.push(
          '  private def to' + typeName + '(v: Any): ' + typeName + ' = v match {',
          '    case m: ' + typeName + ' => m',
          '    case m: scala.collection.Map[String, Any] => new ' + typeName + '(' + fieldExprs.join(', ') + ')',
          '    case _ => throw new IllegalArgumentException("invalid ' + typeName + ' payload: " + toStr(v))',
          '  }',
        );
      }
    }
    for (const beh of appBehaviors) {
      const pascal = toPascal(beh.target);
      const camel = toCamel(pascal);
      bridgeLines.push(`  override val ${camel}Externs: ${packageName}.application.services.${pascal}ExternPorts = new ${packageName}.application.services.${pascal}ExternPorts {`);
      for (const ext of beh.externs ?? []) {
        const { signature, typedParams, hasFallback, fallbackParams } = renderStrictExternParamSig(ext, canonicalV2, packageName);
        if (hasFallback) {
          bridgeLines.push(`    // @warning untyped extern param fallback to Any: ${ext.name}(${fallbackParams.join(', ')})`);
        }
        const ec = externByName.get(ext.name);
        if (ec) {
          const portField = `${toCamel(toPascal(ec.ownerPort || `${canonicalV2.context}ToolGate`))}Connector`;
          const callArgs = (ec.params ?? []).map((ep, idx) => {
            const tp = typedParams[idx];
            const pName = tp?.name || (ext.params ?? [])[idx] || ep.name;
            // Issue #5: when *ExternPorts carries the exact declared type, pass through directly without Any runtime casts.
            if (tp?.matched) return pName;
            const kind = ep.resolvedType?.kind ?? 'string';
            if (kind === 'int') return `toLongVal(${pName})`;
            if (kind === 'bool') return `toBoolVal(${pName})`;
            if (kind === 'decimal') return `toBigDecimalVal(${pName})`;
            if (kind === 'record' && ep.resolvedType?.typeName && nominalByType.has(ep.resolvedType.typeName)) {
              return `to${ep.resolvedType.typeName}(${pName})`;
            }
            return `toStr(${pName})`;
          }).join(', ');
          bridgeLines.push(`    override def ${ext.name}(${signature}): Boolean = Try(Await.result(${portField}.${ext.name}(${callArgs}), externTimeout)).getOrElse(false)`);
        } else {
          const defVal = /exists|recorded|already/iu.test(ext.name) ? 'false' : 'true';
          bridgeLines.push(`    override def ${ext.name}(${signature}): Boolean = ${defVal}`);
        }
      }
      bridgeLines.push('  }');
      bridgeLines.push(`  override val ${camel}Effects: ${packageName}.application.services.${pascal}EffectsPort = new ${packageName}.application.services.${pascal}EffectsPort {`);
      bridgeLines.push('    override def pin(artifact: String, inputs: Map[String, Any]): Unit = { store.pin(artifact, inputs); recorded += OutboundEffectRecord("pin", artifact, inputs) }');
      bridgeLines.push(aggsWithCmds.length > 0
        ? '    override def dispatch(target: String, payload: Map[String, Any]): Unit = { store.recordDispatch(target, payload); recorded += OutboundEffectRecord("dispatch", target, payload); dispatcher.dispatch(target, payload) }'
        : '    override def dispatch(target: String, payload: Map[String, Any]): Unit = { store.recordDispatch(target, payload); recorded += OutboundEffectRecord("dispatch", target, payload) }');
      bridgeLines.push('  }');
    }
    bridgeLines.push('  override def recordedEffects: Seq[OutboundEffectRecord] = recorded.toSeq', '}', '');
    out[`app/${pkgDir}/infrastructure/connectors/ConnectorBackedOutboundConnectors.scala`] = bridgeLines.join('\n');

    // GL-27: transport-level wall-clock + serial source for handwritten ConnectorWireSupport.
    // Lives in the generated scaffold (non-behavior file) so the determinism scan keeps banning
    // LocalDateTime.now/UUID.randomUUID inside handwritten behavioral code: the clock is the
    // generated infrastructure's job, and serials are timestamp+AtomicLong (process-unique,
    // monotonic) rather than UUID so idempotent-keyed retries stay traceable.
    out[`app/${pkgDir}/infrastructure/connectors/WireClock.scala`] = [
      '// GL-27 transport clock & serial facility for handwritten ConnectorWireSupport (generated; determinism-scan-exempt infrastructure).',
      `package ${packageName}.infrastructure.connectors`,
      '',
      'import java.time.LocalDateTime',
      'import java.time.format.DateTimeFormatter',
      'import java.util.concurrent.atomic.AtomicLong',
      '',
      'private[connectors] object WireClock {',
      '  private val DateFmt = DateTimeFormatter.ofPattern("yyyyMMdd")',
      '  private val TimeFmt = DateTimeFormatter.ofPattern("HHmmss")',
      '  private val CompactFmt = DateTimeFormatter.ofPattern("yyyyMMddHHmmss")',
      '  private val counter = new AtomicLong(0L)',
      '',
      '  def transDate(now: LocalDateTime = LocalDateTime.now()): String = now.format(DateFmt)',
      '  def transTime(now: LocalDateTime = LocalDateTime.now()): String = now.format(TimeFmt)',
      '  def nextSerial(prefix: String, now: LocalDateTime = LocalDateTime.now()): String =',
      `    s"$prefix-\${now.format(CompactFmt)}-\${counter.incrementAndGet()}"`,
      '}',
      '',
    ].join('\n');
  }

  // 8. modules/OnionBootstrap.scala (pure-Scala DI Composition Root for standalone scalac/ScalaTest & runtime wiring;
  //    coexists alongside 1.0 service-runtime's Guice modules/BootstrapModule.scala)
  const bootLines = [
    `package ${packageName}.modules`,
    '',
    `import ${packageName}.application.connectors.OutboundConnectorsPort`,
    `import ${packageName}.infrastructure.connectors.DefaultOutboundConnectors`,
    `import ${packageName}.infrastructure.persistence.InMemoryStore`,
    `import ${packageName}.interfaces.api.{AllowAllAuthority, HttpAuthority}`,
    `import ${packageName}.interfaces.http.HttpRouter`,
    '',
    'final case class OnionRuntime(router: HttpRouter, store: InMemoryStore, connectors: OutboundConnectorsPort)',
    '',
    'object OnionBootstrap {',
    '  def createRuntime(',
  ];
  const params = [];
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    const camel = toCamel(pascal);
    params.push(`    ${camel}Handler: Option[${packageName}.application.services.${pascal}Handler] = None`);
    params.push(`    ${camel}Externs: Option[${packageName}.application.services.${pascal}ExternPorts] = None`);
  }
  params.push('    authority: HttpAuthority = AllowAllAuthority');
  params.push('    store: InMemoryStore = new InMemoryStore()');
  bootLines.push(params.join(',\n'), '  ): OnionRuntime = {', '    val connectors = new DefaultOutboundConnectors(store)', '    val router = new HttpRouter(');
  const ctrlArgs = [
    ...appBehaviors.map(b => {
      const pascal = toPascal(b.target);
      const camel = toCamel(pascal);
      return `      ${camel}Controller = ${camel}Handler.map(h => new ${packageName}.interfaces.http.${pascal}Controller(h, ${camel}Externs.getOrElse(connectors.${camel}Externs), connectors.${camel}Effects))`;
    }),
    '      authority = authority',
  ];
  bootLines.push(ctrlArgs.join(',\n'), '    )', '    OnionRuntime(router = router, store = store, connectors = connectors)', '  }', '}', '');
  out[`app/${pkgDir}/modules/OnionBootstrap.scala`] = bootLines.join('\n');

  return out;
}

/**
 * Block D: Full ReadSide/Projection Suite (#15,#23,#24,#26,#27,#28,#38b),
 * auth-core Play Controllers + CommandDsl + AggregateStateApiController + conf/routes (#34,#35,#36,#37),
 * Orchestration/Saga/Effect/ToolGate/ExternalEventBridge (#13,#25,#40-#44,#46,#38c,#38d),
 * Play service-runtime (#38), project-scaffold (#39), and 5-layer Authz PEP/PDP.
 */
export function emitV1BlockD(canonicalV2, {
  packageName = 'example.v2',
  runtimeProfile = null,
  protoPaths = [],
  orchestration = null,
  externalIntegrations = [],
  nonEmptyComputationsAggs = new Set(),
  installProjectionInGeneratedBindings = true,
} = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const rp = resolveRuntimeProfile({ runtimeProfile });
  const pkgDir = packageName.split('.').join('/');
  const serviceName = `${toPascal(context)}Service`;
  const files = {};
  const handwrittenFiles = {};
  const handwrittenMethodSpecs = {};
  const familiesUsed = [];

  // 1. 2.0 5-layer Authz PEP/PDP + Pure-Scala Runnable Onion Interfaces + PlayHttpBridge
  Object.assign(files, emitStrictInterfacesAndAuthz(canonicalV2, packageName, rp.commonPackage));
  familiesUsed.push('authz-pep-dsl');

  // 2. Full ReadSide & Projection Suite (#15,#23,#24,#26,#27,#28,#38b)
  const readside = emitV1ReadsideSuite(canonicalV2, { packageName, runtimeProfile });
  Object.assign(files, readside.files);
  Object.assign(handwrittenFiles, readside.handwrittenFiles ?? {});
  for (const f of readside.familiesUsed) familiesUsed.push(f);

  // 2b. Reactive Policy Projection & PolicyMachine Suite (Event -> Command)
  const policy = emitV1PolicySuite(canonicalV2, { packageName, runtimeProfile });
  Object.assign(files, policy.files);
  Object.assign(handwrittenFiles, policy.handwrittenFiles ?? {});
  for (const f of policy.familiesUsed) familiesUsed.push(f);

  // 3. Orchestration, Saga, Effect Host, ToolGate Connectors, External Event Bridge (#13,#25,#40-#44,#46,#38c,#38d)
  const orch = orchestration ?? emitV1OrchestrationSuite(canonicalV2, {
    packageName,
    runtimeProfile,
    externalIntegrations,
  });
  Object.assign(files, orch.files);
  Object.assign(handwrittenFiles, orch.handwrittenFiles ?? {});
  Object.assign(handwrittenMethodSpecs, orch.handwrittenMethodSpecs ?? {});
  for (const f of orch.familiesUsed) familiesUsed.push(f);

  if (orch.hasSagaCoordinator) {
    files[`app/${pkgDir}/modules/OrchestrationModule.scala`] = [
      `// @knowledge source:${docId}#/service/orchestration`,
      `package ${packageName}.modules`,
      '',
      'import com.google.inject.AbstractModule',
      `import ${packageName}.infrastructure.bootstrap.SagaCoordinatorBootstrap`,
      '',
      '/** Guice module mounting SagaCoordinatorBootstrap alongside ApplicationBootstrap. */',
      'final class OrchestrationModule extends AbstractModule {',
      '  override def configure(): Unit = {',
      '    bind(classOf[SagaCoordinatorBootstrap]).asEagerSingleton()',
      '  }',
      '}',
      '',
    ].join('\n');
  }

  // 3b. modules/GeneratedBindingsModule.scala:
  //     Default Guice bindings installed by handwritten/scala/<pkg>/modules/HandwrittenBindingsModule.scala
  //     (which BootstrapModule loads via installOptionalModule). Ensures Computations, ReadSide repos/bindings,
  //     ToolGate connectors, Story handlers (*Impl), and SagaCoordinatorBootstrap are all wired cleanly!
  {
    const aggregates = canonicalV2.structures?.aggregates ?? [];
    const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
    const gbImports = [
      'import com.google.inject.{AbstractModule, Provides}',
      'import javax.inject.Singleton',
      `import ${packageName}.application.connectors.OutboundConnectorsPort`,
      `import ${packageName}.infrastructure.api.{AuthorizationPortImpl, ServerSnapshotProvider, ServerSnapshotProviderImpl}`,
      `import ${packageName}.infrastructure.connectors.DefaultOutboundConnectors`,
      `import ${packageName}.infrastructure.persistence.InMemoryStore`,
      `import ${packageName}.interfaces.api.AuthorizationPort`,
      `import ${packageName}.interfaces.http.{HttpRouter${appBehaviors.length > 0 ? `, ${appBehaviors.map(b => `${toPascal(b.target)}Controller`).join(', ')}` : ''}}`,
    ];
    const gbBinds = [
      '    bind(classOf[OutboundConnectorsPort]).to(classOf[DefaultOutboundConnectors])',
      '    bind(classOf[ServerSnapshotProvider]).to(classOf[ServerSnapshotProviderImpl])',
      '    bind(classOf[AuthorizationPort]).to(classOf[AuthorizationPortImpl])',
    ];
    const gbProviders = [
      '',
      '  @Provides @Singleton',
      '  def provideInMemoryStore(): InMemoryStore = new InMemoryStore()',
      '',
      '  @Provides @Singleton',
      '  def provideOutboundConnectors(store: InMemoryStore): DefaultOutboundConnectors =',
      '    new DefaultOutboundConnectors(store)',
    ];

    for (const agg of aggregates) {
      gbImports.push(`import ${packageName}.domain.services.${agg.name}Computations`);
      if (nonEmptyComputationsAggs.has(agg.name)) {
        gbImports.push(`import ${packageName}.domain.services.impl.${agg.name}ComputationsImpl`);
        gbBinds.push(`    bind(classOf[${agg.name}Computations]).to(classOf[${agg.name}ComputationsImpl])`);
      } else {
        gbBinds.push(`    bind(classOf[${agg.name}Computations]).toInstance(${agg.name}Computations.Noop) // L1-only: 0 abstract methods`);
      }
    }
    for (const rpSpec of readside.readsideProjections) {
      gbImports.push(`import ${packageName}.${rpSpec.subpackage}.${rpSpec.name}ProjectionHandler`);
      gbImports.push(`import ${packageName}.${rpSpec.subpackage}.repository.${rpSpec.name}Repository`);
      gbImports.push(`import ${packageName}.infrastructure.repositories.projection.${rpSpec.name}RepositoryImpl`);
      gbBinds.push(`    bind(classOf[${rpSpec.name}Repository]).to(classOf[${rpSpec.name}RepositoryImpl])`);
      if (rpSpec.hasDerived) {
        gbImports.push(`import ${packageName}.${rpSpec.subpackage}.${rpSpec.name}DerivedSemantics`);
        gbImports.push(`import ${packageName}.infrastructure.projection.${rpSpec.name}DerivedSemanticsImpl`);
        gbBinds.push(`    bind(classOf[${rpSpec.name}DerivedSemantics]).to(classOf[${rpSpec.name}DerivedSemanticsImpl])`);
        gbBinds.push(`    bind(classOf[${rpSpec.name}ProjectionHandler.Bindings]).to(classOf[${rpSpec.name}ProjectionHandler.DerivedBindings])`);
      } else {
        gbBinds.push(`    bind(classOf[${rpSpec.name}ProjectionHandler.Bindings]).toInstance(${rpSpec.name}ProjectionHandler.DefaultBindings)`);
      }
    }
    if (policy.policyProjections.length > 0) {
      gbImports.push(`import ${packageName}.application.projection.policy.{PolicyDlqBury, PolicyDlqSink}`);
      gbBinds.push('    bind(classOf[PolicyDlqSink]).to(classOf[PolicyDlqBury])');
      for (const ppSpec of policy.policyProjections) {
        gbImports.push(`import ${packageName}.application.projection.policy.{${ppSpec.name}, ${ppSpec.name}Semantics}`);
        gbBinds.push(`    bind(classOf[${ppSpec.name}Semantics]).toInstance(${ppSpec.name}.DefaultSemantics)`);
      }
    }
    for (const portName of orch.connectorPorts ?? []) {
      gbImports.push(`import ${packageName}.application.toolgates.${portName}ConnectorPort`);
      gbImports.push(`import ${packageName}.infrastructure.connectors.${portName}ConnectorImpl`);
      gbBinds.push(`    bind(classOf[${portName}ConnectorPort]).to(classOf[${portName}ConnectorImpl])`);
    }
    for (const effName of orch.effectPorts ?? []) {
      gbImports.push(`import ${packageName}.application.process.${effName}EffectFace`);
      gbImports.push(`import ${packageName}.infrastructure.effects.${effName}EffectPortImpl`);
      gbBinds.push(`    bind(classOf[${effName}EffectFace.Port]).to(classOf[${effName}EffectPortImpl])`);
    }
    const routerArgs = [];
    for (const beh of appBehaviors) {
      const pascal = toPascal(beh.target);
      const camel = toCamel(pascal);
      gbImports.push(`import ${packageName}.application.services.{${pascal}EffectsPort, ${pascal}ExternPorts, ${pascal}Handler, ${pascal}Impl}`);
      gbBinds.push(`    bind(classOf[${pascal}Handler]).toInstance(${pascal}Impl)`);
      gbProviders.push(
        '',
        '  @Provides @Singleton',
        // N-12: consume the OutboundConnectorsPort INTERFACE (not DefaultOutboundConnectors) so a
        // Modules.override of the interface binding (HandwrittenBindingsModule -> ConnectorBacked
        // OutboundConnectors) actually flows to every *ExternPorts / *EffectsPort consumer.
        `  def provide${pascal}ExternPorts(connectors: OutboundConnectorsPort): ${pascal}ExternPorts = connectors.${camel}Externs`,
        '',
        '  @Provides @Singleton',
        `  def provide${pascal}EffectsPort(connectors: OutboundConnectorsPort): ${pascal}EffectsPort = connectors.${camel}Effects`,
      );
      routerArgs.push(`      ${camel}Controller = Some(new ${pascal}Controller(${pascal}Impl, connectors.${camel}Externs, connectors.${camel}Effects))`);
    }
    gbProviders.push(
      '',
      '  @Provides @Singleton',
      '  def provideHttpRouter(connectors: OutboundConnectorsPort): HttpRouter =',
      '    new HttpRouter(',
      ...(routerArgs.length > 0 ? [`${routerArgs.join(',\n')}`] : []),
      '    )',
    );
    if (orch.hasSagaCoordinator) {
      gbImports.push(`import ${packageName}.infrastructure.bootstrap.SagaCoordinatorBootstrap`);
      gbBinds.push('    bind(classOf[SagaCoordinatorBootstrap]).asEagerSingleton()');
    }
    for (const mb of orch.monarchBootstraps ?? []) {
      gbImports.push(`import ${packageName}.infrastructure.bootstrap.${mb.className}`);
      gbBinds.push(`    bind(classOf[${mb.className}]).asEagerSingleton()`);
    }
    for (const ds of orch.deadlineSchedulers ?? []) {
      gbImports.push(`import ${packageName}.infrastructure.bootstrap.${ds.className}`);
      gbBinds.push(`    bind(classOf[${ds.className}]).asEagerSingleton()`);
    }
    if (installProjectionInGeneratedBindings && readside.projectionModuleClass) {
      const projModSimple = readside.projectionModuleClass.split('.').pop();
      gbImports.push(`import ${readside.projectionModuleClass}`);
      gbBinds.push(`    install(new ${projModSimple}())`);
    }

    files[`app/${pkgDir}/modules/GeneratedBindingsModule.scala`] = [
      `// @knowledge source:${docId}#/service/bindings`,
      `package ${packageName}.modules`,
      '',
      ...gbImports,
      '',
      '/** Generated default Guice bindings for domain Computations, ReadSide projections, ToolGates, Story *Impl handlers, HttpRouter, and SagaCoordinatorBootstrap.',
      '  * Installed by handwritten/scala/<pkg>/modules/HandwrittenBindingsModule.scala (which BootstrapModule loads automatically). */',
      'final class GeneratedBindingsModule extends AbstractModule {',
      '  override def configure(): Unit = {',
      ...gbBinds,
      '  }',
      ...gbProviders,
      '}',
      '',
    ].join('\n');
  }

  // 4. service-runtime (#38) -> infrastructure/bootstrap/*Contract, *Loader, ApplicationBootstrap (with Aggregates + ReadSide Projections!), *Configuration, modules/BootstrapModule, conf/*.conf
  const routes = deriveStoryHttpRoutes(canonicalV2);
  const seenEndpointIds = new Set();
  const endpoints = routes.length > 0
    ? routes.map((r, idx) => {
        const baseId = `${toSnake(r.portName)}-${toSnake(r.opName)}`.replaceAll('_', '-') || `op-${idx}`;
        const id = seenEndpointIds.has(baseId) ? `${baseId}-${idx}` : baseId;
        seenEndpointIds.add(id);
        return {
          id,
          name: `${r.portName}${toPascal(r.opName)}${seenEndpointIds.size > 1 && id !== baseId ? idx : ''}`,
          method: r.method,
          path: r.path,
          audience: r.callerKind || 'human',
          csrf: r.method === 'POST',
          inputType: 'JsValue',
          outputType: 'JsValue',
          implId: `${packageName}.interfaces.http.${r.storyPascal}Controller`,
          implVersion: 'v2-service-1',
        };
      })
    : [{
        id: 'health',
        name: `${toPascal(context)}HealthEndpoint`,
        method: 'GET',
        path: `/api/v1/${toSnake(context).replaceAll('_', '-')}/health`,
        audience: 'public',
        csrf: false,
        inputType: 'JsValue',
        outputType: 'JsValue',
        implId: `${packageName}.interfaces.web.PlayHttpBridge`,
        implVersion: 'v2-service-1',
      }];

  const configScala = [
    `package ${packageName}.infrastructure.bootstrap`,
    '',
    'import play.api.Configuration',
    '',
    `object ${serviceName}Configuration {`,
    `  val serviceName: String = ${JSON.stringify(serviceName)}`,
    `  val system: String = ${JSON.stringify(canonicalV2.system || 'app')}`,
    `  val context: String = ${JSON.stringify(context)}`,
    '  def validate(config: Configuration): Unit = ()',
    '}',
    '',
  ].join('\n');

  const srInput = {
    schemaVersion: 'truthsrc.service-runtime-input/v1',
    package: packageName,
    serviceName,
    bootstrap: { id: `${packageName}.modules.BootstrapModule`, version: 'v2-service-1' },
    journalConnection: `${context}-journal`,
    readSideConnection: `${context}-readside`,
    endpoints,
    pages: null,
    artifactSource: { document: docId, pointer: '/service' },
    configurationScala: configScala,
    aggregates: (canonicalV2.structures?.aggregates ?? []).map(a => ({
      name: a.name,
      authority: orch.authorityAggs.has(a.name),
    })),
    readsideProjections: readside.readsideProjections.map(({ name, subpackage, sourceAggregates }) => ({ name, subpackage, ...(sourceAggregates?.length ? { sourceAggregates } : {}) })),
    ...(policy.policyProjections.length > 0 ? { policyProjections: policy.policyProjections } : {}),
    readsideFiles: [],
  };
  Object.assign(files, serviceRuntimeFamily.renderAll(srInput));
  // Ensure MongoDB ReadJournal ObjectIdOffset serializes cleanly with allow-java-serialization = off
  if (typeof files['conf/persistence.conf'] === 'string' && files['conf/persistence.conf'].includes('akka-contrib-mongodb-persistence-readjournal') && !files['conf/persistence.conf'].includes('ObjectIdOffset')) {
    files['conf/persistence.conf'] = [
      files['conf/persistence.conf'].trimEnd(),
      '',
      'akka.actor.serialization-bindings {',
      '  "akka.contrib.persistence.mongodb.ObjectIdOffset" = jackson-cbor',
      '}',
      '',
    ].join('\n');
  }
  // A04 fix: scala-cqrs-play-service:2 wires PlayControllers & ApplicationBootstrap via Guice BootstrapModule.
  // Replace v1 play.application.loader (which casts BootstrapModule to Contract.Factory) with Guice module enablement.
  files['conf/service.conf'] = [
    'include "persistence.conf"',
    `play.modules.enabled += ${JSON.stringify(`${packageName}.modules.BootstrapModule`)}`,
    'play.filters.enabled += "play.filters.csrf.CSRFFilter"',
    'play.http.secret.key = ${PLAY_SECRET}',
    `service.connections.${JSON.stringify(`${context}-journal`)} = \${MONGO_URI}`,
    `service.connections.${JSON.stringify(`${context}-readside`)} = \${MYSQL_JDBC_URL}`,
    'db.default.driver = "com.mysql.cj.jdbc.Driver"',
    `db.default.url = \${service.connections.${JSON.stringify(`${context}-readside`)}}`,
    'db.default.username = ${MYSQL_USER}',
    'db.default.password = ${MYSQL_PASSWORD}',
    ...(() => {
      const keys = [...new Set(
        (canonicalV2.structures?.externContracts ?? [])
          .map(ec => ec?.protocol?.endpoint?.urlKey)
          .filter(Boolean)
      )].sort();
      if (keys.length === 0) return [];
      return [
        '',
        '# GL-27 external connector endpoints (config keys only; values injected by deployment environment)',
        ...keys.map(k => {
          const envVar = k.replace(/[^A-Za-z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').toUpperCase();
          return `${k} = \${${envVar}}`;
        }),
      ];
    })(),
    '',
  ].join('\n');
  if (readside.readsideProjections.length > 0 || policy.policyProjections.length > 0) {
    files[`app/${pkgDir}/infrastructure/persistence/ScalikeJdbcProjectionSession.scala`] = [
      `// @knowledge source:${docId}#/service/projection-jdbc-session`,
      `package ${packageName}.infrastructure.persistence`,
      '',
      'import akka.japi.function.{Function => JFunction}',
      'import akka.projection.jdbc.JdbcSession',
      'import java.sql.Connection',
      'import scalikejdbc.ConnectionPool',
      '',
      '/** Thin Akka Projection JdbcSession backed by ScalikeJDBC ConnectionPool. */',
      'final class ScalikeJdbcProjectionSession(poolName: Any = ConnectionPool.DEFAULT_NAME) extends JdbcSession {',
      '  private lazy val conn: Connection = {',
      '    val c = ConnectionPool.borrow(poolName)',
      '    c.setReadOnly(false)',
      '    c.setAutoCommit(false)',
      '    c',
      '  }',
      '  override def withConnection[Result](func: JFunction[Connection, Result]): Result = func.apply(conn)',
      '  override def commit(): Unit = conn.commit()',
      '  override def rollback(): Unit = conn.rollback()',
      '  override def close(): Unit = conn.close()',
      '}',
      '',
    ].join('\n');
    files[`app/${pkgDir}/infrastructure/persistence/ProjectionOffsetStoreSchema.scala`] = [
      `// @knowledge source:${docId}#/service/projection-offset-store-schema`,
      `package ${packageName}.infrastructure.persistence`,
      '',
      '/** Canonical Akka Projection JDBC offset store, management & DLQ DDL.',
      '  * Uses VARCHAR(255) for `manifest` so custom Akka serializers (e.g., MongoDB ObjectIdOffset via jackson-cbor) never truncate. */',
      'object ProjectionOffsetStoreSchema {',
      '  val OffsetStoreDdl: String =',
      '    """CREATE TABLE IF NOT EXISTS akka_projection_offset_store (',
      '      |  projection_name VARCHAR(255) NOT NULL,',
      '      |  projection_key VARCHAR(255) NOT NULL,',
      '      |  current_offset VARCHAR(255) NOT NULL,',
      '      |  manifest VARCHAR(255) NOT NULL,',
      '      |  mergeable BOOLEAN NOT NULL,',
      '      |  last_updated BIGINT NOT NULL,',
      '      |  PRIMARY KEY (projection_name, projection_key)',
      '      |)""".stripMargin',
      '',
      '  val ManagementDdl: String =',
      '    """CREATE TABLE IF NOT EXISTS akka_projection_management (',
      '      |  projection_name VARCHAR(255) NOT NULL,',
      '      |  projection_key VARCHAR(255) NOT NULL,',
      '      |  paused BOOLEAN NOT NULL,',
      '      |  last_updated BIGINT NOT NULL,',
      '      |  PRIMARY KEY (projection_name, projection_key)',
      '      |)""".stripMargin',
      '',
      '  val DlqDdl: String =',
      '    """CREATE TABLE IF NOT EXISTS kn_projection_dlq (',
      '      |  id BIGSERIAL PRIMARY KEY,',
      '      |  projection_name VARCHAR(255) NOT NULL,',
      '      |  persistence_id VARCHAR(255) NOT NULL,',
      '      |  sequence_nr BIGINT NOT NULL,',
      '      |  reason TEXT NOT NULL,',
      '      |  buried_at BIGINT NOT NULL',
      '      |)""".stripMargin',
      '',
      '  val AllDdl: Seq[String] = Seq(OffsetStoreDdl, ManagementDdl, DlqDdl)',
      '}',
      '',
    ].join('\n');
  }
  familiesUsed.push('service-runtime');

  // 5. auth-core Play Controllers (#35), AggregateStateApiController (#34), CommandDsl (#36), conf/routes (#37)
  //    Emitted after service-runtime so conf/routes includes PlayController + AggregateStateApiController + health!
  const apiAuth = emitV1ApiAuthSuite(canonicalV2, { packageName, runtimeProfile });
  Object.assign(files, apiAuth.files);
  Object.assign(handwrittenFiles, apiAuth.handwrittenFiles ?? {});
  for (const f of apiAuth.familiesUsed) familiesUsed.push(f);

  // 6. project-scaffold (#39) -> conf/serialization.conf (with domain + host + effect serializers!), build.sbt, project/*
  const aggs = canonicalV2.structures?.aggregates ?? [];
  const scaffoldSources = aggs.length > 0
    ? aggs.map(a => ({ document: docId, pointer: `/aggregates/${a.name}` }))
    : [{ document: docId, pointer: '/structures' }];
  const buildSbt = [
    `name := ${JSON.stringify(`${canonicalV2.system || 'app'}-${context}`)}`,
    'version := "0.1.0-SNAPSHOT"',
    'scalaVersion := "2.13.14"',
    'ThisBuild / libraryDependencySchemes += "org.scala-lang.modules" %% "scala-xml" % VersionScheme.Always',
    ...(orch.hasMonarchPipelines ? [
      'ThisBuild / resolvers ++= sys.props.get("truthsrc.repositories").toSeq.flatMap(_.split(",").toSeq).map(_.trim).filter(_.nonEmpty).zipWithIndex.map { case (u, i) => s"truthsrc-repo-$i" at u }',
    ] : []),
    '',
    'lazy val root = (project in file("."))',
    '  .enablePlugins(PlayScala)',
    '  .settings(',
    '    Compile / unmanagedSourceDirectories ++= Seq(',
    '      baseDirectory.value / "scala",',
    '      baseDirectory.value.getParentFile / "handwritten" / "scala"',
    '    ),',
    '    Compile / PB.protoSources := Seq(baseDirectory.value / "protobuf"),',
    '    Compile / PB.targets := Seq(scalapb.gen() -> (Compile / sourceManaged).value),',
    '    Test / unmanagedSourceDirectories ++= Seq(',
    '      baseDirectory.value.getParentFile / "generated-tests" / "scala",',
    '      baseDirectory.value.getParentFile / "handwritten" / "test"',
    '    ),',
    '    coverageExcludedPackages := ".*\\\\.infrastructure\\\\.proto\\\\..*;router\\\\..*;controllers\\\\.Reverse.*",',
    '    libraryDependencies ++= Seq(',
    '      guice,',
    '      jdbc,',
    `      ${JSON.stringify(rp.organization)} %% ${JSON.stringify(rp.commonCoreArtifact)} % ${JSON.stringify(rp.commonCoreVersion)},`,
    `      ${JSON.stringify(rp.organization)} %% ${JSON.stringify(rp.sagaArtifact)} % ${JSON.stringify(rp.sagaVersion)},`,
    ...(orch.hasMonarchPipelines
      ? (rp.monarchArtifacts ?? []).map(a => `      ${JSON.stringify(rp.organization)} %% ${JSON.stringify(a.name)} % ${JSON.stringify(a.version)},`)
      : []),
    '      "com.typesafe.akka" %% "akka-persistence-typed" % "2.6.20",',
    '      "com.typesafe.akka" %% "akka-cluster-sharding-typed" % "2.6.20",',
    '      "com.typesafe.akka" %% "akka-serialization-jackson" % "2.6.20",',
    '      "com.lightbend.akka" %% "akka-projection-eventsourced" % "1.2.5",',
    '      "com.lightbend.akka" %% "akka-projection-jdbc" % "1.2.5",',
    '      "com.lightbend.akka" %% "akka-projection-slick" % "1.2.5",',
    '      "org.scalikejdbc" %% "scalikejdbc" % "3.5.0",',
    '      "com.thesamet.scalapb" %% "scalapb-runtime" % "0.11.14" % "protobuf",',
    ...(
      (canonicalV2.structures?.externContracts ?? []).some(ec => ec?.protocol?.transport === 'sftp')
        ? [
            '      "org.apache.sshd" % "sshd-sftp" % "2.12.1",',
            '      "org.scalatest" %% "scalatest" % "3.2.19" % Test',
          ]
        : ['      "org.scalatest" %% "scalatest" % "3.2.19" % Test']
    ),
    '    )',
    '  )',
    '',
  ].join('\n');

  const devConf = [
    '# Local self-contained roadshow configuration (inmem persistence + single-node Akka cluster; zero external Mongo/MySQL required)',
    '# Boot with: sbt -Dconfig.resource=dev.conf "run 9000"',
    'include "serialization.conf"',
    '',
    'play.http.secret.key = "dev-local-roadshow-secret-change-in-prod-0123456789abcdef"',
    'play.filters.hosts.allowed = ["localhost", "127.0.0.1", "."]',
    '# CSRF enforcement must be identical to service.conf: the e2e roadshow boots via -Dconfig.resource=dev.conf',
    'play.filters.enabled += "play.filters.csrf.CSRFFilter"',
    `play.modules.enabled += "${packageName}.modules.BootstrapModule"`,
    'play.modules.disabled += "play.api.db.DBModule"',
    '',
    'akka {',
    '  actor.provider = "cluster"',
    '  remote.artery {',
    '    canonical.hostname = "127.0.0.1"',
    '    canonical.port = 25551',
    '    bind.hostname = "127.0.0.1"',
    '    bind.port = 25551',
    '  }',
    '  cluster {',
    '    seed-nodes = ["akka://application@127.0.0.1:25551"]',
    '    downing-provider-class = "akka.cluster.sbr.SplitBrainResolverProvider"',
    '    sharding.remember-entities = off',
    '  }',
    '  persistence {',
    '    journal.plugin = "akka.persistence.journal.inmem"',
    '    snapshot-store.plugin = "akka.persistence.snapshot-store.local"',
    '    query.journal.id = "disabled"',
    '  }',
    '}',
    '',
  ].join('\n');

  files['conf/dev.conf'] = devConf;

  const pscInput = {
    schemaVersion: 'truthsrc.project-scaffold-input/v1',
    ...(runtimeProfile ? { runtimeProfile } : {}),
    serialization: {
      domainSerializers: [{ key: 'domainProto0', className: `${packageName}.infrastructure.persistence.DomainProtoSerializer` }],
      hosts: orch.hostSerializers,
      effects: orch.effectSerializers,
      sources: scaffoldSources,
    },
    files: [
      { path: 'build.sbt', kind: 'build', content: buildSbt, deps: [], sources: scaffoldSources },
      { path: 'project/build.properties', kind: 'build', content: 'sbt.version=1.9.9\n', deps: [], sources: scaffoldSources },
      {
        path: 'project/plugins.sbt',
        kind: 'build',
        content: [
          'ThisBuild / libraryDependencySchemes += "org.scala-lang.modules" %% "scala-xml" % VersionScheme.Always',
          'addSbtPlugin("com.thesamet" % "sbt-protoc" % "1.0.6")',
          'libraryDependencies += "com.thesamet.scalapb" %% "compilerplugin" % "0.11.14"',
          'addSbtPlugin("com.typesafe.play" % "sbt-plugin" % "2.8.18")',
          'addSbtPlugin("org.scoverage" % "sbt-scoverage" % "2.2.2")',
          '',
        ].join('\n'),
        deps: [],
        sources: scaffoldSources,
      },
    ],
  };
  Object.assign(files, projectScaffoldFamily.renderAll(pscInput));
  familiesUsed.push('project-scaffold');

  return {
    files,
    handwrittenFiles,
    handwrittenMethodSpecs,
    projectionModuleClass: readside.projectionModuleClass ?? null,
    familiesUsed,
    protoPaths,
    diagnostics: readside.diagnostics ?? [],
  };
}
