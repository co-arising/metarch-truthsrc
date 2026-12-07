// Bridge: co-arising 2.0 Canonical Model v2 (EARS + Z3 PASS) -> 1.0 Strict-Governance Scala Architecture.
// Directly invokes the curated 1.0 unified emitters (emitter/families/*) so v2 Z3-verified truth
// produces the exact 1.0 strict-governance Onion/DDD layout:
//   domain/values/*.scala                         <- emitter/families/value-object.mjs (#1)
//   domain/entities/<Agg>Entity.scala             <- emitter/families/domain-entity.mjs (#2)
//   domain/entities/<Agg>Axioms.scala             <- 2.0 Z3-verified checkAxioms + pure replay
//   domain/entities/behaviors/<Agg>EventHandler.scala <- emitter/families/event-handler.mjs (#3)
//   domain/invariants/<Agg>Rules.scala            <- emitter/families/aggregate-invariant-rules.mjs (#45)
//   domain/invariants/params/<Agg>RuleParams.scala<- emitter/families/aggregate-invariant-rules.mjs (#45)
//   domain/services/<Agg>Computations.scala       <- pure domain computation port (1.0 ABI)
//   application/services/<Story>Port.scala        <- application story inbound/outbound ports + typed CallerContractSpec
//   handwritten/scala/<pkg>/domain/services/impl/<Target>Impl.scala     <- L2 @cloze isolation zone
//   handwritten/scala/<pkg>/application/services/<Story>Impl.scala      <- L3 @cloze isolation zone
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { registerCodegenPlugin } from '../../codegen/interface.mjs';
import { resolveCanonicalEventFields } from '../../structure-loader.mjs';
import { buildNominalIndex, toV1TypeTree } from '../../codegen/scala-type-system.mjs';
import { resolveRuntimeProfile } from '../../../runtime-profile.mjs';
import { family as valueObjectFamily } from './families/value-object.mjs';
import {
  collectProcessOriginalNames,
  valueObjectSubpackage,
  valueObjectTypeQualifier,
} from '../../../derivation/value-object-package.mjs';
import { family as domainEntityFamily } from './families/domain-entity.mjs';
import { family as aggregateInvariantRulesFamily } from './families/aggregate-invariant-rules.mjs';
import { family as eventHandlerFamily } from './families/event-handler.mjs';
import {
  renderAssignValScala,
  renderCleanBoolScala,
  renderPathScala,
  renderValScala,
} from './ears-simplify.mjs';

function toSlug(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^A-Za-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '')
    .toLowerCase();
}

function toPascal(name) {
  return String(name ?? '')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(p => p[0].toUpperCase() + p.slice(1))
    .join('');
}

function toUpperSnake(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
    .toUpperCase();
}

/**
 * Render an idiomatic Scala string literal.
 * Uses triple-quoted `"""...""".stripMargin` whenever a string is multiline or contains
 * quotes/backslashes (avoiding ugly `\"` escapes).
 */
export function scalaTripleQuoted(text, indent = '    ') {
  const raw = String(text ?? '');
  if (!raw.includes('\n') && !raw.includes('"') && !raw.includes('\\')) {
    return JSON.stringify(raw);
  }
  const safe = raw.replaceAll('"""', '"\\""');
  const lines = safe.split('\n');
  if (lines.length === 1) {
    return `"""${lines[0]}"""`;
  }
  return ['"""|' + lines[0], ...lines.slice(1).map(l => `${indent}   |${l}`)].join('\n') + '""".stripMargin';
}

function stripAppPrefix(relPath) {
  return relPath.startsWith('app/') ? relPath.slice(4) : relPath;
}

function writeArtifact(outDir, relPath, content, { overwrite = true } = {}) {
  const dest = join(outDir, relPath);
  if (!overwrite && existsSync(dest)) {
    return { path: relPath, absPath: dest, skippedExisting: true, sha256: null };
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content, 'utf8');
  return {
    path: relPath,
    absPath: dest,
    skippedExisting: false,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}


function toV1RecordDefaultLiteral(rt, context, nominalIdx) {
  const ex = nominalIdx.exactByName.get(rt.typeName);
  if (ex) {
    const scale = ex.scale ?? 2;
    const zeroStr = scale > 0 ? `0.${'0'.repeat(scale)}` : '0';
    if (ex.form === 'unit-decimal') {
      const unit = ex.units?.[0] ? String(ex.units[0]) : 'CNY';
      return { kind: 'nominal-exact-unit-decimal', context, name: ex.name, amount: zeroStr, unit };
    }
    return { kind: 'nominal-exact-decimal', context, name: ex.name, amount: zeroStr };
  }
  const vo = nominalIdx.voByName.get(rt.typeName);
  if (vo) {
    const args = (vo.fields ?? []).map(f => toV1DefaultLiteral(f, context, nominalIdx));
    return { kind: 'nominal-record', context, name: vo.name, args };
  }
  return { kind: 'string', value: '' };
}

function toV1DecimalDefaultLiteral(rt, def) {
  const scale = rt.scale ?? 2;
  const fallback = scale > 0 ? `0.${'0'.repeat(scale)}` : '0';
  const raw = def !== undefined ? String(def) : fallback;
  return { kind: 'decimal', value: /^-?\d+(?:\.\d+)?$/u.test(raw) ? raw : fallback };
}

function toV1OptionalDefaultLiteral(rt, def, context, nominalIdx) {
  if (def === undefined || def === null || def === 'null' || def === 'none') {
    return { kind: 'optional', present: false };
  }
  return {
    kind: 'optional',
    present: true,
    value: toV1DefaultLiteral({ resolvedType: rt.element, defaultValue: def }, context, nominalIdx),
  };
}

function toV1DefaultLiteral(field, context, nominalIdx) {
  const rt = field.resolvedType;
  const def = field.defaultValue;
  if (!rt || typeof rt !== 'object') return { kind: 'string', value: '' };
  switch (rt.kind) {
    case 'int': {
      const n = def !== undefined ? Math.trunc(Number(def)) : 0;
      return { kind: 'integer', value: String(Number.isFinite(n) ? n : 0) };
    }
    case 'bool':
      return { kind: 'boolean', value: def !== undefined ? Boolean(def) : false };
    case 'string':
      return { kind: 'string', value: def !== undefined ? String(def) : '' };
    case 'decimal':
      return toV1DecimalDefaultLiteral(rt, def);
    case 'optional':
      return toV1OptionalDefaultLiteral(rt, def, context, nominalIdx);
    case 'sequence':
      return { kind: 'sequence', elements: [] };
    case 'map':
      return { kind: 'map', entries: [] };
    case 'record':
      return toV1RecordDefaultLiteral(rt, context, nominalIdx);
    default:
      return { kind: 'string', value: '' };
  }
}

function v1ScalaTypeString(rt, pkg, nominalIdx, processOriginals = null) {
  if (!rt || typeof rt !== 'object') return 'String';
  switch (rt.kind) {
    case 'int': return 'Long';
    case 'bool': return 'Boolean';
    case 'string': return 'String';
    case 'decimal': return 'BigDecimal';
    case 'optional': return `Option[${v1ScalaTypeString(rt.element, pkg, nominalIdx, processOriginals)}]`;
    case 'sequence': return `Vector[${v1ScalaTypeString(rt.element, pkg, nominalIdx, processOriginals)}]`;
    case 'map': return `Map[String, ${v1ScalaTypeString(rt.value, pkg, nominalIdx, processOriginals)}]`;
    case 'record':
      if (rt.typeName && nominalIdx.exactByName.has(rt.typeName)) {
        return `${pkg}.domain.values.${rt.typeName}`;
      }
      if (rt.typeName && nominalIdx.voByName.has(rt.typeName)) {
        const vo = nominalIdx.voByName.get(rt.typeName);
        return valueObjectTypeQualifier(pkg, rt.typeName, vo?.subpackage ?? null, processOriginals);
      }
      return 'String';
    default: return 'String';
  }
}

export function isTypedExternContract(ec) {
  return Boolean(ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool');
}

export function hasAnyTypedExternContract(canonicalV2) {
  return (canonicalV2?.structures?.externContracts ?? []).some(isTypedExternContract);
}

export function generateExternOutcomeScala(packageName) {
  return [
    `package ${packageName}.application.toolgates`,
    '',
    '/** Tri-state fail-closed outcome for typed external RPC connectors (externContracts[].returns != Bool). */',
    'sealed trait ExternOutcome[+T] {',
    '  def isOk: Boolean = this match {',
    '    case ExternOutcome.Ok(_) => true',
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

function typeUsesNominalIdx(rt, nominalIdx) {
  if (!rt || typeof rt !== 'object') return false;
  if (rt.kind === 'optional' || rt.kind === 'sequence') return typeUsesNominalIdx(rt.element, nominalIdx);
  if (rt.kind === 'map') return typeUsesNominalIdx(rt.key, nominalIdx) || typeUsesNominalIdx(rt.value, nominalIdx);
  return rt.kind === 'record' && Boolean(rt.typeName && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName)));
}

export function renderStrictExternReturnSig(ext, canonicalV2, packageName) {
  const nominalIdx = buildNominalIndex(canonicalV2);
  const processOriginals = collectProcessOriginalNames((canonicalV2?.structures?.valueObjects ?? []).map(v => v.name));
  const externByName = new Map((canonicalV2?.structures?.externContracts ?? []).map(ec => [ec.name, ec]));
  const ec = externByName.get(ext?.name);
  const rt = ec?.returnsResolvedType ?? ext?.returnsResolvedType ?? null;
  if (!rt || rt.kind === 'bool') {
    return {
      isTyped: false,
      returnScalaType: 'Boolean',
      innerScalaType: 'Boolean',
      resolvedType: { kind: 'bool' },
      usesNominalValue: false,
      contract: ec ?? null,
    };
  }
  const innerScalaType = v1ScalaTypeString(rt, packageName, nominalIdx, processOriginals);
  return {
    isTyped: true,
    returnScalaType: `ExternOutcome[${innerScalaType}]`,
    innerScalaType,
    resolvedType: rt,
    usesNominalValue: typeUsesNominalIdx(rt, nominalIdx),
    contract: ec ?? null,
  };
}

function renderScalaScalarSample(val, rt, fieldHint) {
  if (rt.kind === 'int') {
    const n = val !== undefined && val !== null && Number.isFinite(Number(val)) ? Math.trunc(Number(val)) : 100;
    return `${n}L`;
  }
  if (rt.kind === 'bool') {
    if (val === undefined) return 'true';
    return val ? 'true' : 'false';
  }
  if (rt.kind === 'string') {
    if (val !== undefined && val !== null && String(val).length > 0) return JSON.stringify(String(val));
    if (Array.isArray(rt.enumValues) && rt.enumValues.length > 0) return JSON.stringify(String(rt.enumValues[0]));
    return JSON.stringify(`sample-${fieldHint}`);
  }
  const s = val !== undefined && val !== null ? String(val) : '100.00';
  return `BigDecimal(${JSON.stringify(s)})`;
}

function renderScalaExactSample(val, typeName, ex, packageName) {
  if (ex.form === 'unit-decimal') {
    const amtField = ex.amountField ?? 'amount';
    const unitField = ex.unitField ?? 'currency';
    const isObj = Boolean(val && typeof val === 'object');
    const rawAmt = isObj ? (val[amtField] ?? '100.00') : (val ?? '100.00');
    const defaultUnit = ex.units?.[0] ?? 'CNY';
    const rawUnit = isObj ? (val[unitField] ?? defaultUnit) : defaultUnit;
    return `${packageName}.domain.values.${typeName}.create(BigDecimal(${JSON.stringify(String(rawAmt))}), ${JSON.stringify(String(rawUnit))}).toOption.get`;
  }
  const amtField = ex.amountField ?? 'value';
  const rawAmt = val && typeof val === 'object' ? (val[amtField] ?? '100.00') : (val ?? '100.00');
  return `${packageName}.domain.values.${typeName}.create(BigDecimal(${JSON.stringify(String(rawAmt))})).toOption.get`;
}

function renderScalaRecordSample(val, rt, ctx) {
  if (rt.typeName && ctx.nominalIdx.exactByName.has(rt.typeName)) {
    return renderScalaExactSample(val, rt.typeName, ctx.nominalIdx.exactByName.get(rt.typeName), ctx.packageName);
  }
  if (rt.typeName && ctx.nominalIdx.voByName.has(rt.typeName)) {
    const vo = ctx.nominalIdx.voByName.get(rt.typeName);
    const fqn = valueObjectTypeQualifier(ctx.packageName, rt.typeName, vo?.subpackage ?? null, ctx.processOriginals);
    const args = (vo.fields ?? []).map(f => {
      const fv = val && typeof val === 'object' ? val[f.name] : undefined;
      return renderScalaTypedSampleValue(fv, f.resolvedType, ctx.nominalIdx, ctx.packageName, {
        fieldHint: f.name,
        processOriginals: ctx.processOriginals,
      });
    });
    return `${fqn}(${args.join(', ')})`;
  }
  return 'Map.empty[String, Any]';
}

const SCALA_SCALAR_KINDS = new Set(['int', 'bool', 'string', 'decimal']);

function renderScalaCollectionSample(val, rt, ctx) {
  const { nominalIdx, packageName, fieldHint, processOriginals } = ctx;
  if (rt.kind === 'sequence') {
    const items = Array.isArray(val) ? val : [];
    if (items.length === 0) return `Vector.empty[${v1ScalaTypeString(rt.element, packageName, nominalIdx, processOriginals)}]`;
    return `Vector(${items.map((el, i) => renderScalaTypedSampleValue(el, rt.element, nominalIdx, packageName, { fieldHint: `${fieldHint}${i}`, processOriginals })).join(', ')})`;
  }
  const entries = val && typeof val === 'object' ? Object.entries(val) : [];
  if (entries.length === 0) return `Map.empty[String, ${v1ScalaTypeString(rt.value, packageName, nominalIdx, processOriginals)}]`;
  return `Map(${entries.map(([k, v]) => `${JSON.stringify(k)} -> ${renderScalaTypedSampleValue(v, rt.value, nominalIdx, packageName, { fieldHint: k, processOriginals })}`).join(', ')})`;
}

export function renderScalaTypedSampleValue(val, rt, nominalIdx, packageName, hintOrOpts = 'sample') {
  const fieldHint = typeof hintOrOpts === 'string' ? hintOrOpts : (hintOrOpts?.fieldHint ?? 'sample');
  const processOriginals = typeof hintOrOpts === 'object' && hintOrOpts !== null ? (hintOrOpts.processOriginals ?? null) : null;
  if (!rt || typeof rt !== 'object') return JSON.stringify(String(val ?? `sample-${fieldHint}`));
  if (SCALA_SCALAR_KINDS.has(rt.kind)) return renderScalaScalarSample(val, rt, fieldHint);
  if (rt.kind === 'optional') {
    return val === null || val === undefined
      ? 'None'
      : `Some(${renderScalaTypedSampleValue(val, rt.element, nominalIdx, packageName, { fieldHint, processOriginals })})`;
  }
  if (rt.kind === 'sequence' || rt.kind === 'map') {
    return renderScalaCollectionSample(val, rt, { nominalIdx, packageName, fieldHint, processOriginals });
  }
  if (rt.kind === 'record') {
    return renderScalaRecordSample(val, rt, { nominalIdx, packageName, processOriginals });
  }
  return JSON.stringify(String(val ?? `sample-${fieldHint}`));
}

export function renderScalaExternOutcomeLiteral(witnessVal, resolvedType, canonicalV2, packageName) {
  const nominalIdx = buildNominalIndex(canonicalV2);
  const processOriginals = collectProcessOriginalNames((canonicalV2?.structures?.valueObjects ?? []).map(v => v.name));
  if (witnessVal && typeof witnessVal === 'object' && witnessVal.__externOutcome) {
    const outcome = String(witnessVal.outcome ?? 'ok').toLowerCase();
    if (outcome === 'rejected') {
      const code = String(witnessVal.code ?? 'EXTERN_REJECTED');
      return `ExternOutcome.Rejected(${JSON.stringify(code)}, "witness")`;
    }
    if (outcome === 'unknown') {
      return 'ExternOutcome.Unknown("witness_unknown")';
    }
    const payloadVal = resolvedType?.kind === 'record'
      ? (witnessVal.fields ?? {})
      : witnessVal.value;
    return `ExternOutcome.Ok(${renderScalaTypedSampleValue(payloadVal, resolvedType, nominalIdx, packageName, { fieldHint: 'extern', processOriginals })})`;
  }
  return `ExternOutcome.Ok(${renderScalaTypedSampleValue(undefined, resolvedType, nominalIdx, packageName, { fieldHint: 'extern', processOriginals })})`;
}

export function renderStrictExternParamSig(ext, canonicalV2, packageName) {
  const nominalIdx = buildNominalIndex(canonicalV2);
  const processOriginals = collectProcessOriginalNames((canonicalV2?.structures?.valueObjects ?? []).map(v => v.name));
  const externByName = new Map((canonicalV2.structures?.externContracts ?? []).map(ec => [ec.name, ec]));
  const ec = externByName.get(ext?.name);
  const fallbackParams = [];
  const typedParams = (ext?.params ?? []).map((p, idx) => {
    const ep = (ec?.params ?? []).find(x => x.name === p) || (ec?.params ?? [])[idx];
    if (ep?.resolvedType) {
      const scalaType = v1ScalaTypeString(ep.resolvedType, packageName, nominalIdx, processOriginals);
      return { name: p, scalaType, resolvedType: ep.resolvedType, matched: true };
    }
    fallbackParams.push(p);
    return { name: p, scalaType: 'Any', resolvedType: null, matched: false };
  });
  return {
    signature: typedParams.map(x => `${x.name}: ${x.scalaType}`).join(', '),
    typedParams,
    fallbackParams,
    hasFallback: fallbackParams.length > 0,
    contract: ec ?? null,
  };
}

/**
 * Derive truthsrc.value-object-input/v1 from canonical-v2.json.
 */
export function deriveV1ValueObjectInput(canonicalV2, { packageName = 'example.v2', runtimeProfile = null } = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const nominalIdx = buildNominalIndex(canonicalV2);
  const values = [];

  (canonicalV2.structures?.exactTypes ?? []).forEach((ex) => {
    const scale = Number.isInteger(ex.scale) && ex.scale > 0 ? ex.scale : 2;
    const precision = Number.isInteger(ex.precision) && ex.precision > 0 ? ex.precision : 38;
    const shape = ex.form === 'unit-decimal'
      ? {
          kind: 'exact',
          amountMember: ex.amountField ?? 'amount',
          unitMember: ex.unitField ?? 'currency',
          units: Array.isArray(ex.units) && ex.units.length > 0 ? ex.units.map(String) : ['CNY'],
          scale,
          precision,
        }
      : {
          kind: 'exact',
          amountMember: ex.amountField ?? 'value',
          scale,
          precision,
        };
    values.push({
      context,
      name: ex.name,
      source: { document: docId, pointer: `/exactTypes/${ex.name}` },
      shape,
    });
  });

  (canonicalV2.structures?.valueObjects ?? []).forEach((vo) => {
    const members = (vo.fields ?? []).map(f => ({
      name: f.name,
      type: toV1TypeTree(f.resolvedType, context, nominalIdx),
    }));
    if (members.length === 0) {
      members.push({ name: 'value', type: { form: 'primitive', name: 'string' } });
    }
    values.push({
      context,
      name: vo.name,
      source: { document: docId, pointer: `/valueObjects/${vo.name}` },
      shape: { kind: 'record', members },
      // GL-12: apply the multi-kind VO subpackage routing (domain.values / interfaces.api /
      // application.process.protocol / application.connectors / application.readmodels).
      // Without this every VO was flattened into domain.values while proto-converter imports
      // were derived from the routed packages — dangling `process.protocol.<Op>Messages` refs.
      subpackage: valueObjectSubpackage(vo.name),
    });
  });

  if (values.length === 0) return null;
  return {
    schemaVersion: 'truthsrc.value-object-input/v1',
    ...(runtimeProfile ? { runtimeProfile } : {}),
    packages: [{ context, package: packageName }],
    values,
  };
}

/**
 * Derive truthsrc.domain-entity-input/v1 from canonical-v2.json.
 */
export function deriveV1DomainEntityInput(canonicalV2, { packageName = 'example.v2', runtimeProfile = null } = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const nominalIdx = buildNominalIndex(canonicalV2);
  const aggregates = [];

  (canonicalV2.structures?.aggregates ?? []).forEach((agg) => {
    const rawFields = agg.stateFields ?? [];
    const fields = rawFields.length > 0
      ? rawFields.map((sf) => ({
          name: sf.name,
          type: toV1TypeTree(sf.resolvedType, context, nominalIdx),
          default: toV1DefaultLiteral(sf, context, nominalIdx),
          source: { document: docId, pointer: `/aggregates/${agg.name}/stateFields/${sf.name}` },
        }))
      : [{
          name: agg.idField || 'id',
          type: { form: 'primitive', name: 'string' },
          default: { kind: 'string', value: '' },
          source: { document: docId, pointer: `/aggregates/${agg.name}/idField` },
        }];

    const events = (agg.events ?? []).map((ev) => {
      const resolvedFields = resolveCanonicalEventFields(agg, ev);
      return {
        name: ev.name,
        source: { document: docId, pointer: `/aggregates/${agg.name}/events/${ev.name}` },
        slots: resolvedFields.map(f => ({
          name: f.name,
          valueType: toV1TypeTree(f.resolvedType, context, nominalIdx),
        })),
      };
    });

    aggregates.push({
      context,
      name: agg.name,
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
      fields,
      events,
    });
  });

  if (aggregates.length === 0) return null;
  return {
    schemaVersion: 'truthsrc.domain-entity-input/v1',
    ...(runtimeProfile ? { runtimeProfile } : {}),
    packages: [{ context, package: packageName }],
    aggregates,
  };
}

function buildV1EventSlotProducer(binding, context, nominalIdx) {
  if (binding.source === '@FROM_STATE') {
    return { op: 'ref', scope: 'state-field', name: binding.stateField };
  }
  if (binding.source === '@CONSTANT') {
    const valueType = toV1TypeTree(binding.eventFieldType, context, nominalIdx);
    let value = binding.constValue;
    if (valueType.form === 'primitive') {
      if (valueType.name === 'integer') value = Math.trunc(Number(value ?? 0));
      else if (valueType.name === 'boolean') value = Boolean(value);
      else if (valueType.name === 'decimal') value = String(value ?? '0.00');
      else value = String(value ?? '');
    }
    return { op: 'literal', value, valueType };
  }
  return { op: 'ref', scope: 'parameter', name: binding.paramName ?? binding.eventField };
}

function renderV1SlotProducerScala(producer) {
  if (producer.op === 'ref') {
    if (producer.scope === 'state-field') return `state.${producer.name}`;
    return `p.${producer.name}`;
  }
  if (producer.op === 'literal') {
    const vt = producer.valueType;
    if (vt?.form === 'primitive') {
      if (vt.name === 'integer') return `${producer.value}L`;
      if (vt.name === 'boolean') return producer.value ? 'true' : 'false';
      if (vt.name === 'decimal') return `BigDecimal(${JSON.stringify(String(producer.value ?? '0.00'))})`;
    }
    return JSON.stringify(String(producer.value ?? ''));
  }
  return '""';
}

function renderMultiBranchL1RuleClass({ agg, cmd, entry, docId, context, nominalIdx, stateTypes, aliases }) {
  const cmdEnv = {
    aliases,
    stateTypes,
    paramTypes: new Map((cmd.parameters ?? []).map(p => [p.name, p.resolvedType])),
    paramPrefix: 'p',
  };
  const renderOutcome = (rule) => {
    const rejectAct = rule.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
    if (rejectAct) {
      return `Left(iMadzError(${JSON.stringify(rejectAct.code)}, ${JSON.stringify(rejectAct.code)}))`;
    }
    const emitActs = rule.actions.filter(a => a.kind === 'emit' && a.modality === 'SHALL');
    if (emitActs.length === 0) return 'Right(Nil)';
    const evExprs = emitActs.map(act => {
      const prop = (entry.behavior.eventPropagations ?? []).find(
        p => p.ruleId === rule.id && p.event === act.event,
      );
      const bindings = prop?.bindings ?? (cmd.parameters ?? []).map(p => ({
        eventField: p.name,
        source: '@PROPAGATED',
        paramName: p.name,
        eventFieldType: p.resolvedType,
      }));
      const args = bindings.map(b => renderV1SlotProducerScala(buildV1EventSlotProducer(b, context, nominalIdx))).join(', ');
      return `${act.event}(${args})`;
    });
    return `Right(List(${evExprs.join(', ')}))`;
  };

  const lines = [
    `  // @knowledge source:${docId}#/aggregates/${agg.name}/commands/${cmd.name}`,
    `  final class ${cmd.name}Rule(hosts: ${agg.name}Computations)`,
    `      extends InvariantRule[Event, State, ${cmd.name}Params] {`,
    `    override def apply(state: State, p: ${cmd.name}Params): Either[iMadzError, List[Event]] = {`,
  ];
  const rules = entry.rules ?? [];
  rules.forEach((rule, idx) => {
    const isLast = idx === rules.length - 1;
    const outcomeExpr = renderOutcome(rule);
    if (isLast && idx > 0) {
      lines.push(`      else ${outcomeExpr}`);
    } else {
      const cleanCond = renderCleanBoolScala(rule.guard, cmdEnv);
      const kw = idx === 0 ? 'if' : 'else if';
      lines.push(`      // @knowledge source:${docId}#/behaviors/${entry.behavior.target}/rules/${rule.id}`);
      lines.push(`      ${kw} ((${cleanCond})) ${outcomeExpr}`);
    }
  });
  if (rules.length === 1) {
    lines.push(`      else Left(iMadzError("UNMATCHED_RULE", ${JSON.stringify(`${agg.name}.${cmd.name}`)}))`);
  }
  lines.push('    }', '  }');
  return lines.join('\n');
}

function needsMultiBranchL1(rules) {
  const emitRuleIndices = [];
  let hasRejectAfterEmit = false;
  rules.forEach((rule, rIdx) => {
    const rejectAct = rule.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
    const emitActs = rule.actions.filter(a => a.kind === 'emit' && a.modality === 'SHALL');
    if (emitActs.length > 0 && !rejectAct) emitRuleIndices.push(rIdx);
    else if (rejectAct && emitRuleIndices.length > 0) hasRejectAfterEmit = true;
  });
  return emitRuleIndices.length > 1 || hasRejectAfterEmit;
}

function buildSingleL1CommandSpec({ agg, cmd, entry, docId, context, nominalIdx, stateTypes, aliases }) {
  const cmdEnv = {
    aliases,
    stateTypes,
    paramTypes: new Map((cmd.parameters ?? []).map(p => [p.name, p.resolvedType])),
    paramPrefix: 'p',
  };
  const guards = [];
  let emittedEvents = [];

  for (const rule of entry.rules) {
    const rejectAct = rule.actions.find(a => a.kind === 'reject' && a.modality === 'SHALL');
    const succeedEmpty = rule.actions.find(a => a.kind === 'succeed-empty' && a.modality === 'SHALL');
    const emitActs = rule.actions.filter(a => a.kind === 'emit' && a.modality === 'SHALL');

    if (rejectAct || (succeedEmpty && emitActs.length === 0)) {
      const cleanCond = renderCleanBoolScala(rule.guard, cmdEnv);
      guards.push({
        source: { document: docId, pointer: `/behaviors/${entry.behavior.target}/rules/${rule.id}` },
        text: `!(${cleanCond})`,
        outcome: rejectAct
          ? { kind: 'reject', code: rejectAct.code, message: rejectAct.code }
          : { kind: 'succeed-empty' },
      });
    } else if (emitActs.length > 0 && emittedEvents.length === 0) {
      emittedEvents = emitActs.map(act => {
        const prop = (entry.behavior.eventPropagations ?? []).find(
          p => p.ruleId === rule.id && p.event === act.event,
        );
        const bindings = prop?.bindings ?? (cmd.parameters ?? []).map(p => ({
          eventField: p.name,
          source: '@PROPAGATED',
          paramName: p.name,
          eventFieldType: p.resolvedType,
        }));
        return {
          name: act.event,
          slots: bindings.map(b => ({ producer: buildV1EventSlotProducer(b, context, nominalIdx) })),
        };
      });
    }
  }

  if (emittedEvents.length === 0) return null;
  return {
    command: cmd.name,
    source: { document: docId, pointer: `/aggregates/${agg.name}/commands/${cmd.name}` },
    parameters: (cmd.parameters ?? []).map(p => ({
      name: p.name,
      valueType: toV1TypeTree(p.resolvedType, context, nominalIdx),
    })),
    guards,
    events: emittedEvents,
  };
}

function collectAggregateRulePostconditions(agg, nominalIdx) {
  const eventPostconditions = [];
  for (const ev of agg.events ?? []) {
    const evFields = resolveCanonicalEventFields(agg, ev);
    const checks = [];
    for (const f of evFields) {
      if (f.resolvedType?.kind === 'string') {
        checks.push({
          slot: f.name,
          kind: 'non-empty-text',
          code: `${toUpperSnake(agg.name)}_${toUpperSnake(ev.name)}_${toUpperSnake(f.name)}_EMPTY`,
          message: `${ev.name}.${f.name} must not be empty`,
        });
      } else if (f.resolvedType?.kind === 'record' && (nominalIdx.exactByName.has(f.resolvedType.typeName) || nominalIdx.voByName.has(f.resolvedType.typeName))) {
        checks.push({
          slot: f.name,
          kind: 'non-null',
          code: `${toUpperSnake(agg.name)}_${toUpperSnake(ev.name)}_${toUpperSnake(f.name)}_MISSING`,
          message: `${ev.name}.${f.name} must not be null`,
        });
      }
    }
    if (checks.length > 0) eventPostconditions.push({ event: ev.name, checks });
  }
  return eventPostconditions;
}

function deriveRulesForAggregate(agg, ctx) {
  const { canonicalV2, packageName, context, docId, nominalIdx, aggregates, l2ClozeCommandsByAgg, multiBranchL1CommandsByAgg } = ctx;
  const aggBehaviors = (canonicalV2.behaviors ?? []).filter(
    b => b.kind === 'slice' && b.target.split('.')[0] === agg.name,
  );
  const behaviorByCmd = new Map();
  for (const beh of aggBehaviors) {
    for (const rule of beh.rules) {
      if (!behaviorByCmd.has(rule.command)) behaviorByCmd.set(rule.command, { behavior: beh, rules: [] });
      behaviorByCmd.get(rule.command).rules.push(rule);
    }
  }

  const stateTypes = new Map((agg.stateFields ?? []).map(sf => [sf.name, sf.resolvedType]));
  const aliases = new Set(['state', ...(agg.aliases ?? []), agg.name.toLowerCase()]);
  const l1Commands = [];
  const l2Commands = [];
  const multiBranchL1 = [];

  (agg.commands ?? []).forEach((cmd, cIdx) => {
    const entry = behaviorByCmd.get(cmd.name);
    if (!entry) return;
    if (entry.behavior.theory.codegenChannel === 'cloze-tdd') {
      l2Commands.push({ cmd, behavior: entry.behavior, cIdx });
      return;
    }
    if (needsMultiBranchL1(entry.rules)) {
      multiBranchL1.push({
        cmd,
        entry,
        renderedRuleClass: renderMultiBranchL1RuleClass({ agg, cmd, entry, docId, context, nominalIdx, stateTypes, aliases }),
      });
      return;
    }
    const spec = buildSingleL1CommandSpec({ agg, cmd, entry, docId, context, nominalIdx, stateTypes, aliases });
    if (spec) l1Commands.push(spec);
  });

  if (l2Commands.length > 0) l2ClozeCommandsByAgg.set(agg.name, l2Commands);
  if (multiBranchL1.length > 0) multiBranchL1CommandsByAgg.set(agg.name, multiBranchL1);

  if (l1Commands.length > 0) {
    const eventPostconditions = collectAggregateRulePostconditions(agg, nominalIdx);
    aggregates.push({
      context,
      aggregate: agg.name,
      package: packageName,
      name: agg.name,
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
      commands: l1Commands,
      ...(eventPostconditions.length > 0 ? { eventPostconditions } : {}),
    });
  }
}

/**
 * Derive truthsrc.aggregate-invariant-rules-input/v1 from Z3-verified EARS behaviors
 * using algebraic NNF simplification so emitted guards are clean and double-negation-free.
 */
export function deriveV1AggregateRulesInput(canonicalV2, { packageName = 'example.v2', runtimeProfile = null } = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const nominalIdx = buildNominalIndex(canonicalV2);
  const aggregates = [];
  const l2ClozeCommandsByAgg = new Map();
  const multiBranchL1CommandsByAgg = new Map();

  for (const agg of canonicalV2.structures?.aggregates ?? []) {
    deriveRulesForAggregate(agg, {
      canonicalV2,
      packageName,
      context,
      docId,
      nominalIdx,
      aggregates,
      l2ClozeCommandsByAgg,
      multiBranchL1CommandsByAgg,
    });
  }

  return {
    rulesInput: aggregates.length > 0
      ? {
          schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
          ...(runtimeProfile ? { runtimeProfile } : {}),
          packages: [{ context, package: packageName }],
          aggregates,
        }
      : null,
    l2ClozeCommandsByAgg,
    multiBranchL1CommandsByAgg,
  };
}

function buildExactNestedCopy(ownerExpr, ownerType, exact, entries, { evEnv, pkg }) {
  const overrides = new Map();
  for (const e of entries) {
    if (e.subSegs.length === 1 && !e.index) {
      const fieldName = e.subSegs[0];
      const childType = ownerType.fields?.[fieldName] ?? null;
      overrides.set(fieldName, renderAssignValScala(e.value, childType, evEnv));
    }
  }
  const amtField = exact.amountField ?? (exact.form === 'unit-decimal' ? 'amount' : 'value');
  const amtExpr = overrides.get(amtField) ?? `${ownerExpr}.${amtField}`;
  if (exact.form === 'unit-decimal') {
    const unitField = exact.unitField ?? 'currency';
    const unitExpr = overrides.get(unitField) ?? `${ownerExpr}.${unitField}`;
    return `${pkg}.domain.values.${exact.name}.create(${amtExpr}, ${unitExpr}).getOrElse(${ownerExpr})`;
  }
  return `${pkg}.domain.values.${exact.name}.create(${amtExpr}).getOrElse(${ownerExpr})`;
}

function formatNestedLeafAssignment(ownerExpr, head, e, childType, evEnv) {
  if (e.index) {
    const elemType = childType?.kind === 'map' ? childType.value : null;
    return `${head} = ${ownerExpr}.${head}.updated(${renderValScala(e.index, evEnv)}, ${renderAssignValScala(e.value, elemType, evEnv)})`;
  }
  return `${head} = ${renderAssignValScala(e.value, childType, evEnv)}`;
}

function buildNestedRecordCopy(ownerExpr, ownerType, entries, ctx) {
  const { evEnv, nominalIdx } = ctx;
  if (ownerType?.kind === 'optional' && ownerType.element) {
    return `${ownerExpr}.map(cur => ${buildNestedRecordCopy('cur', ownerType.element, entries, ctx)})`;
  }
  const exact = ownerType?.kind === 'record' && ownerType.typeName
    ? nominalIdx.exactByName.get(ownerType.typeName) ?? null
    : null;
  if (exact) return buildExactNestedCopy(ownerExpr, ownerType, exact, entries, ctx);

  const leafParts = [];
  const deeper = new Map();
  for (const e of entries) {
    const [head, ...rest] = e.subSegs;
    const childType = ownerType?.kind === 'record' ? ownerType.fields?.[head] : null;
    if (rest.length === 0) {
      leafParts.push(formatNestedLeafAssignment(ownerExpr, head, e, childType, evEnv));
    } else {
      if (!deeper.has(head)) deeper.set(head, { type: childType, list: [] });
      deeper.get(head).list.push({ subSegs: rest, value: e.value, index: e.index });
    }
  }
  for (const [childField, info] of deeper) {
    leafParts.push(`${childField} = ${buildNestedRecordCopy(`${ownerExpr}.${childField}`, info.type, info.list, ctx)}`);
  }
  return `${ownerExpr}.copy(${leafParts.join(', ')})`;
}

function buildV1FoldAssignmentEntries(assignments, { stateTypes, evEnv, pkg, nominalIdx, docId, pointerBase }) {
  const flat = [];
  const nestedByRoot = new Map();

  for (const assign of assignments) {
    const segs = assign.target?.segments ?? [];
    const pathSegs = segs.length > 1 && evEnv.aliases.has(segs[0]) ? segs.slice(1) : segs;
    if (pathSegs.length === 1) {
      const fieldName = pathSegs[0];
      const fieldType = stateTypes.get(fieldName) ?? null;
      let exprStr;
      if (assign.target.index) {
        const keyExpr = renderValScala(assign.target.index, evEnv);
        const elemType = fieldType?.kind === 'map' ? fieldType.value : null;
        const valExpr = renderAssignValScala(assign.value, elemType, evEnv);
        exprStr = `state.${fieldName}.updated(${keyExpr}, ${valExpr})`;
      } else {
        exprStr = renderAssignValScala(assign.value, fieldType, evEnv);
      }
      flat.push({
        target: fieldName,
        valueType: v1ScalaTypeString(fieldType, pkg, nominalIdx),
        expression: exprStr,
        source: { document: docId, pointer: `${pointerBase}/${fieldName}` },
      });
    } else if (pathSegs.length > 1) {
      const rootField = pathSegs[0];
      if (!nestedByRoot.has(rootField)) nestedByRoot.set(rootField, []);
      nestedByRoot.get(rootField).push({
        subSegs: pathSegs.slice(1),
        value: assign.value,
        index: assign.target.index,
      });
    }
  }

  for (const [rootField, entries] of nestedByRoot) {
    const rootType = stateTypes.get(rootField) ?? null;
    flat.push({
      target: rootField,
      valueType: v1ScalaTypeString(rootType, pkg, nominalIdx),
      expression: buildNestedRecordCopy(`state.${rootField}`, rootType, entries, { evEnv, pkg, nominalIdx }),
      source: { document: docId, pointer: `${pointerBase}/${rootField}` },
    });
  }

  return flat;
}

/**
 * Derive truthsrc.event-handler-input/v1 from canonical-v2.json eventFolds.
 */
export function deriveV1EventHandlerInput(canonicalV2, { packageName = 'example.v2' } = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const nominalIdx = buildNominalIndex(canonicalV2);
  const handlers = [];

  (canonicalV2.structures?.aggregates ?? []).forEach((agg) => {
    const stateTypes = new Map((agg.stateFields ?? []).map(sf => [sf.name, sf.resolvedType]));
    const aliases = new Set(['state', ...(agg.aliases ?? []), agg.name.toLowerCase()]);

    const events = (agg.events ?? []).map((ev) => {
      const fold = (canonicalV2.eventFolds ?? []).find(f => f.aggregate === agg.name && f.event === ev.name);
      const evFields = resolveCanonicalEventFields(agg, ev);
      // Note: 1.0 event-handler.mjs binds the pattern variable as `event`!
      const evEnv = {
        aliases,
        stateTypes,
        paramTypes: new Map(evFields.map(f => [f.name, f.resolvedType])),
        paramPrefix: 'event',
      };
      const assignments = fold?.assignments?.length
        ? buildV1FoldAssignmentEntries(fold.assignments, {
            stateTypes,
            evEnv,
            pkg: packageName,
            nominalIdx,
            docId,
            pointerBase: `/aggregates/${agg.name}/events/${ev.name}/fold`,
          })
        : [];
      return {
        name: ev.name,
        source: { document: docId, pointer: `/aggregates/${agg.name}/events/${ev.name}` },
        assignments,
      };
    });

    handlers.push({
      context,
      name: agg.name,
      source: { document: docId, pointer: `/aggregates/${agg.name}` },
      events,
    });
  });

  if (handlers.length === 0) return null;
  return {
    schemaVersion: 'truthsrc.event-handler-input/v1',
    packages: [{ context, package: packageName }],
    handlers,
  };
}

function findMapIndexChain(expr) {
  if (!expr || typeof expr !== 'object') return null;
  if (expr.kind === 'index' && expr.index?.kind === 'var') {
    const chain = [];
    let cur = expr;
    while (cur && cur.kind === 'index' && cur.index?.kind === 'var') {
      chain.unshift({ mapExpr: cur.collection, indexVar: cur.index.name });
      cur = cur.collection;
    }
    return chain;
  }
  for (const k of ['left', 'right', 'argument', 'element', 'target', 'min', 'max']) {
    const found = findMapIndexChain(expr[k]);
    if (found) return found;
  }
  return null;
}

function toCamel(name) {
  const p = toPascal(name);
  return p ? p[0].toLowerCase() + p.slice(1) : '';
}

function deriveEventPostconditions(agg, nominalIdx) {
  const eventPostconditions = [];
  for (const ev of agg.events ?? []) {
    const evFields = resolveCanonicalEventFields(agg, ev);
    const checks = [];
    for (const f of evFields) {
      if (f.resolvedType?.kind === 'string') {
        checks.push({
          slot: f.name,
          kind: 'non-empty-text',
          code: `${toUpperSnake(agg.name)}_${toUpperSnake(ev.name)}_${toUpperSnake(f.name)}_EMPTY`,
          message: `${ev.name}.${f.name} must not be empty`,
        });
      } else if (f.resolvedType?.kind === 'record' && (nominalIdx.exactByName.has(f.resolvedType.typeName) || nominalIdx.voByName.has(f.resolvedType.typeName))) {
        checks.push({
          slot: f.name,
          kind: 'non-null',
          code: `${toUpperSnake(agg.name)}_${toUpperSnake(ev.name)}_${toUpperSnake(f.name)}_MISSING`,
          message: `${ev.name}.${f.name} must not be null`,
        });
      }
    }
    if (checks.length > 0) {
      eventPostconditions.push({ event: ev.name, checks });
    }
  }
  return eventPostconditions;
}

function renderPostconditionsScala(eventPostconditions) {
  if (!eventPostconditions || eventPostconditions.length === 0) {
    return ['  def checkEventPostconditions(events: List[Event]): Option[iMadzError] = None'];
  }
  const lines = [
    '  def checkEventPostconditions(events: List[Event]): Option[iMadzError] =',
    '    events.iterator.map(checkEventPostcondition).collectFirst { case Some(error) => error }',
    '',
    '  private def checkEventPostcondition(event: Event): Option[iMadzError] = event match {',
  ];
  for (const ep of eventPostconditions) {
    lines.push(`    case e: ${ep.event} =>`);
    ep.checks.forEach((chk, ci) => {
      const branch = ci === 0 ? 'if' : 'else if';
      const cond = chk.kind === 'non-empty-text'
        ? `Option(e.${chk.slot}).forall(_.trim.isEmpty)`
        : `Option(e.${chk.slot}).isEmpty`;
      lines.push(`      ${branch} (${cond}) Some(iMadzError(${JSON.stringify(chk.code)}, ${JSON.stringify(chk.message)}))`);
    });
    lines.push('      else None');
  }
  lines.push('    case _ => None', '  }');
  return lines;
}

function inferHostArgScalaType(argExpr, stateTypes, paramTypes, packageName, nominalIdx) {
  if (!argExpr || typeof argExpr !== 'object') return 'Any';
  if (argExpr.kind === 'var') {
    const rt = paramTypes.get(argExpr.name) ?? stateTypes.get(argExpr.name);
    if (rt) return v1ScalaTypeString(rt, packageName, nominalIdx);
  }
  if (argExpr.kind === 'member' && argExpr.object?.kind === 'var') {
    const rt = stateTypes.get(argExpr.field);
    if (rt) return v1ScalaTypeString(rt, packageName, nominalIdx);
  }
  if (argExpr.kind === 'number') return (argExpr.scale ?? 0) > 0 ? 'BigDecimal' : 'Long';
  if (argExpr.kind === 'string') return 'String';
  if (argExpr.kind === 'boolean') return 'Boolean';
  return 'Any';
}

export function collectAggregateHostFnDecls(agg, aggBehaviors, packageName, nominalIdx) {
  const stateTypes = new Map((agg.stateFields ?? []).map(sf => [sf.name, sf.resolvedType]));
  const byName = new Map();
  const walk = (node, paramTypes, isBoolCtx) => {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'host') {
      if (!byName.has(node.name)) {
        const argTypes = (node.args ?? []).map(a => inferHostArgScalaType(a, stateTypes, paramTypes, packageName, nominalIdx));
        byName.set(node.name, {
          name: node.name,
          argTypes,
          returnType: isBoolCtx ? 'Boolean' : 'BigDecimal',
        });
      }
      return;
    }
    if (node.kind === 'not') {
      walk(node.argument, paramTypes, true);
      return;
    }
    if (node.kind === 'binary') {
      walk(node.left, paramTypes, true);
      walk(node.right, paramTypes, true);
      return;
    }
    for (const k of ['left', 'right', 'argument', 'element', 'target', 'min', 'max', 'object', 'collection', 'index', 'body']) {
      if (node[k]) walk(node[k], paramTypes, false);
    }
    for (const k of ['elements', 'args']) {
      if (Array.isArray(node[k])) node[k].forEach(c => walk(c, paramTypes, false));
    }
  };
  for (const beh of aggBehaviors ?? []) {
    const cmdName = String(beh.target ?? '').split('.')[1];
    const cmd = (agg.commands ?? []).find(c => c.name === cmdName);
    const paramTypes = new Map((cmd?.parameters ?? []).map(p => [p.name, p.resolvedType]));
    for (const r of beh.rules ?? []) {
      walk(r.guard ?? r.expandedGuard, paramTypes, true);
      for (const p of r.post ?? []) walk(p.expr ?? p.value, paramTypes, false);
    }
    for (const ax of beh.axioms ?? []) walk(ax.expr, new Map(), true);
  }
  return [...byName.values()];
}

function generateComputationsTrait(agg, hostCommands, packageName, commonPackage, hostFnDecls = []) {
  const fnLines = hostFnDecls.map(fn => {
    const params = fn.argTypes.map((t, i) => `arg${i}: ${t}`).join(', ');
    return `  def ${fn.name}(${params}): ${fn.returnType}`;
  });
  const noopFnLines = hostFnDecls.map(fn => {
    const params = fn.argTypes.map((t, i) => `arg${i}: ${t}`).join(', ');
    const defVal = fn.returnType === 'Boolean' ? 'false' : 'BigDecimal(0)';
    return `    override def ${fn.name}(${params}): ${fn.returnType} = ${defVal}`;
  });
  if ((!hostCommands || hostCommands.length === 0) && fnLines.length === 0) {
    return [
      `package ${packageName}.domain.services`,
      '',
      `import ${commonPackage}.CommonTypes.DomainService`,
      '',
      `// L1-only aggregate: 0 abstract domain computation methods (all rules generated deterministically in ${agg.name}Rules).`,
      `trait ${agg.name}Computations extends DomainService`,
      `object ${agg.name}Computations {`,
      `  val Noop: ${agg.name}Computations = new ${agg.name}Computations {}`,
      '}',
      '',
    ].join('\n');
  }
  if (!hostCommands || hostCommands.length === 0) {
    return [
      `package ${packageName}.domain.services`,
      '',
      `import ${commonPackage}.CommonTypes.DomainService`,
      '',
      `// Pure @host(...) domain computation port for ${agg.name}.`,
      `trait ${agg.name}Computations extends DomainService {`,
      ...fnLines,
      '}',
      `object ${agg.name}Computations {`,
      `  val Noop: ${agg.name}Computations = new ${agg.name}Computations {`,
      ...noopFnLines,
      '  }',
      '}',
      '',
    ].join('\n');
  }
  return [
    `package ${packageName}.domain.services`,
    '',
    `import ${packageName}.domain.entities.${agg.name}Entity.{Event, State}`,
    `import ${packageName}.domain.invariants.params.${agg.name}RuleParams._`,
    `import ${commonPackage}.CommonTypes.{DomainService, iMadzError}`,
    '',
    `// Non-deterministic / L2 domain computation port (bound to ${agg.name}ComputationsImpl in DI).`,
    `trait ${agg.name}Computations extends DomainService {`,
    ...hostCommands.map(hc => `  def ${toCamel(hc.cmd.name)}(state: State, p: ${hc.cmd.name}Params): Either[iMadzError, List[Event]]`),
    ...fnLines,
    '}',
    '',
  ].join('\n');
}

/**
 * Non-destructively append any missing Scala `override def` stubs into an existing
 * handwritten isolation class without overwriting or altering existing user code.
 */
export function syncMissingScalaMethods(absPath, methodEntries) {
  if (!existsSync(absPath) || !Array.isArray(methodEntries) || methodEntries.length === 0) {
    return { synced: false, addedMethods: [] };
  }
  const existing = readFileSync(absPath, 'utf8');
  const stripped = existing.replace(/\/\/[^\n]*/gu, '');
  const missing = methodEntries.filter(m => {
    const escaped = String(m.name).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return !new RegExp(`\\bdef\\s+${escaped}\\b`, 'u').test(stripped);
  });
  if (missing.length === 0) {
    return { synced: false, addedMethods: [] };
  }
  const closeIdx = existing.lastIndexOf('}');
  if (closeIdx < 0) {
    return { synced: false, addedMethods: [] };
  }
  const before = existing.slice(0, closeIdx).replace(/\s*$/u, '');
  const after = existing.slice(closeIdx);
  const block = missing.map(m => m.snippet).join('\n\n');
  writeFileSync(absPath, `${before}\n\n${block}\n${after}`, 'utf8');
  return { synced: true, addedMethods: missing.map(m => m.name) };
}

function buildComputationsMethodEntries(agg, hostCommands, hostFnDecls = []) {
  const cmdEntries = (hostCommands ?? []).map(hc => {
    const methodName = toCamel(hc.cmd.name);
    const snippetLines = [];
    if (hc.l2Target) {
      const implObj = `${toPascal(hc.l2Target)}Impl`;
      snippetLines.push(`  override def ${methodName}(state: State, p: ${hc.cmd.name}Params): Either[iMadzError, List[Event]] =`);
      snippetLines.push(`    ${implObj}.apply(state, p)`);
    } else {
      const producedName = hc.cmd.produces?.[0];
      const producedEv = producedName ? (agg.events ?? []).find(e => e.name === producedName) : null;
      const paramNames = new Set((hc.cmd.parameters ?? []).map(p => p.name));
      const evFields = producedEv ? resolveCanonicalEventFields(agg, producedEv) : [];
      const canConstruct = producedEv && evFields.every(f => paramNames.has(f.name));
      snippetLines.push(`  override def ${methodName}(state: State, p: ${hc.cmd.name}Params): Either[iMadzError, List[Event]] = {`);
      if (canConstruct) {
        const args = evFields.map(f => `p.${f.name}`).join(', ');
        snippetLines.push(`    Right(List(${producedEv.name}(${args})))`);
      } else {
        snippetLines.push(`    Left(iMadzError("DOMAIN_COMPUTATION_NOT_IMPLEMENTED", ${JSON.stringify(`${agg.name}.${hc.cmd.name}`)}))`);
      }
      snippetLines.push('  }');
    }
    return { name: methodName, snippet: snippetLines.join('\n') };
  });
  const fnEntries = (hostFnDecls ?? []).map(fn => {
    const params = fn.argTypes.map((t, i) => `arg${i}: ${t}`).join(', ');
    const defVal = fn.returnType === 'Boolean' ? 'false' : 'BigDecimal(0)';
    return {
      name: fn.name,
      snippet: `  override def ${fn.name}(${params}): ${fn.returnType} = ${defVal}`,
    };
  });
  return [...cmdEntries, ...fnEntries];
}

function generateComputationsImplSkeleton(agg, hostCommands, packageName, commonPackage, hostFnDecls = []) {
  const hasCmds = (hostCommands ?? []).length > 0;
  const lines = [
    `// Handwritten domain computations isolation zone for ${agg.name}.`,
    '// Delegates L2 @cloze behaviors to their dedicated *Impl objects; customize any remaining non-L1 command handlers below.',
    `package ${packageName}.domain.services.impl`,
    '',
    ...(hasCmds ? [
      `import ${packageName}.domain.entities.${agg.name}Entity._`,
      `import ${packageName}.domain.invariants.params.${agg.name}RuleParams._`,
      `import ${commonPackage}.CommonTypes.iMadzError`,
    ] : []),
    `import ${packageName}.domain.services.${agg.name}Computations`,
    '',
    `final class ${agg.name}ComputationsImpl extends ${agg.name}Computations {`,
  ];
  for (const entry of buildComputationsMethodEntries(agg, hostCommands, hostFnDecls)) {
    lines.push(entry.snippet, '');
  }
  lines.push('}', '');
  return lines.join('\n');
}

function generateDelegatedAggregateRules(agg, { hostCommands, multiBranchL1, docId, packageName, commonPackage, nominalIdx }) {
  const postconditions = deriveEventPostconditions(agg, nominalIdx);
  const lines = [
    `package ${packageName}.domain.invariants`,
    '',
    `import ${packageName}.domain.entities.${agg.name}Entity._`,
    `import ${packageName}.domain.invariants.params.${agg.name}RuleParams._`,
    `import ${packageName}.domain.services.${agg.name}Computations`,
    `import ${commonPackage}.CommonTypes.{InvariantRule, iMadzError}`,
    '',
    `object ${agg.name}Rules {`,
  ];
  for (const mb of multiBranchL1 ?? []) {
    lines.push(mb.renderedRuleClass);
    lines.push('');
  }
  for (const hc of hostCommands) {
    lines.push(`  // @knowledge source:${docId}#/aggregates/${agg.name}/commands/${hc.cmd.name}`);
    lines.push(`  final class ${hc.cmd.name}Rule(hosts: ${agg.name}Computations)`);
    lines.push(`      extends InvariantRule[Event, State, ${hc.cmd.name}Params] {`);
    lines.push(`    override def apply(state: State, p: ${hc.cmd.name}Params): Either[iMadzError, List[Event]] =`);
    lines.push(`      hosts.${toCamel(hc.cmd.name)}(state, p)`);
    lines.push('  }');
    lines.push('');
  }
  lines.push(...renderPostconditionsScala(postconditions));
  lines.push('}', '');
  return lines.join('\n');
}

function generateAllCommandRuleParams(agg, commands, packageName, nominalIdx) {
  const usesValues = commands.some(cmd =>
    (cmd.parameters ?? []).some(p => {
      const rt = p.resolvedType;
      return rt?.kind === 'record' && (nominalIdx.exactByName.has(rt.typeName) || nominalIdx.voByName.has(rt.typeName));
    }),
  );
  const lines = [
    `package ${packageName}.domain.invariants.params`,
    '',
    ...(usesValues ? [`import ${packageName}.domain.values._`, ''] : []),
    `object ${agg.name}RuleParams {`,
  ];
  for (const cmd of commands) {
    const fields = (cmd.parameters ?? [])
      .map(p => `${p.name}: ${v1ScalaTypeString(p.resolvedType, packageName, nominalIdx)}`)
      .join(', ');
    lines.push(`  final case class ${cmd.name}Params(${fields})`);
  }
  lines.push('}', '');
  return lines.join('\n');
}

function generateAggregateAxioms(agg, behaviors, packageName) {
  const aggName = agg.name;
  const stateTypes = new Map((agg.stateFields ?? []).map(sf => [sf.name, sf.resolvedType]));
  const aliases = new Set(['state', ...(agg.aliases ?? []), aggName.toLowerCase()]);
  const allAxioms = behaviors.flatMap(b => (b.axioms ?? []).filter(a => a.kind === 'invariant'));

  const lines = [
    `package ${packageName}.domain.entities`,
    '',
    `import ${packageName}.domain.entities.${aggName}Entity._`,
    `import ${packageName}.domain.entities.behaviors.${aggName}EventHandler`,
    '',
    `object ${aggName}Axioms {`,
    '  def replay(initial: State, events: Seq[Event]): State =',
    `    events.foldLeft(initial)(${aggName}EventHandler.apply)`,
    '',
    '  def checkAxioms(state: State): Seq[String] = {',
    '    val _ = state',
    '    val checks: Seq[Option[String]] = Seq(',
  ];

  const axiomEntries = [];
  for (const ax of allAxioms) {
    const mapChain = findMapIndexChain(ax.expr);
    const axEnv = { aliases, stateTypes, paramTypes: new Map(), paramPrefix: '' };
    if (mapChain && mapChain.length > 0) {
      let body = `!(${renderCleanBoolScala(ax.expr, axEnv)})`;
      for (let i = mapChain.length - 1; i >= 0; i -= 1) {
        const step = mapChain[i];
        const mapPath = renderPathScala(step.mapExpr, axEnv);
        body = `${mapPath}.keys.exists(${step.indexVar} => ${body})`;
      }
      axiomEntries.push(`      // @ProvenanceId(axiom:${aggName}#${ax.id})\n      if (${body}) Some(${JSON.stringify(ax.id)}) else None`);
    } else {
      axiomEntries.push(`      // @ProvenanceId(axiom:${aggName}#${ax.id})\n      if (!(${renderCleanBoolScala(ax.expr, axEnv)})) Some(${JSON.stringify(ax.id)}) else None`);
    }
  }
  lines.push(axiomEntries.join(',\n'), '    )', '    checks.flatten', '  }');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

function generateL2ClozeParamsAndSkeleton(agg, l2Entries, packageName, commonPackage) {
  const pkgDir = packageName.split('.').join('/');
  const out = [];
  // Always unify L1 + L2 params under <Agg>RuleParams so hybrid aggregates share one type-safe Params object
  // across <Agg>Rules, <Agg>Computations, <Agg>ComputationsImpl, and <Target>Impl.
  const paramsObjName = `${agg.name}RuleParams`;

  const byBehavior = new Map();
  for (const entry of l2Entries) {
    if (!byBehavior.has(entry.behavior.target)) byBehavior.set(entry.behavior.target, { behavior: entry.behavior, cmds: [] });
    byBehavior.get(entry.behavior.target).cmds.push(entry.cmd);
  }
  for (const [target, { behavior, cmds }] of byBehavior) {
    const slotId = toSlug(target);
    const objName = `${toPascal(target)}Impl`;
    const lines = [
      `// Handwritten L2 domain isolation-zone implementation for ${target} (${behavior.theory.tier} / ${behavior.theory.logic})`,
      `// Edit ONLY inside the bounded @cloze slot "${slotId}" below.`,
      `package ${packageName}.domain.services.impl`,
      '',
      `import ${packageName}.domain.entities.${agg.name}Entity._`,
      `import ${packageName}.domain.invariants.params.${paramsObjName}._`,
      `import ${commonPackage}.CommonTypes.{InvariantRule, iMadzError}`,
      '',
    ];
    if (cmds.length === 1) {
      const cmd = cmds[0];
      lines.push(`object ${objName} extends InvariantRule[Event, State, ${cmd.name}Params] {`);
      lines.push(`  override def apply(state: State, p: ${cmd.name}Params): Either[iMadzError, List[Event]] = {`);
      lines.push(`    // @cloze:start(${slotId})`);
      lines.push(`    throw new UnsupportedOperationException(${JSON.stringify(`CLOZE_NOT_IMPLEMENTED: ${slotId}`)})`);
      lines.push(`    // @cloze:end(${slotId})`);
      lines.push('  }');
      lines.push('}');
    } else {
      lines.push(`object ${objName} {`);
      for (const cmd of cmds) {
        lines.push(`  def apply(state: State, p: ${cmd.name}Params): Either[iMadzError, List[Event]] = {`);
        lines.push(`    // @cloze:start(${slotId})`);
        lines.push(`    throw new UnsupportedOperationException(${JSON.stringify(`CLOZE_NOT_IMPLEMENTED: ${slotId}`)})`);
        lines.push(`    // @cloze:end(${slotId})`);
        lines.push('  }');
      }
      lines.push('}');
    }
    lines.push('');
    out.push({
      path: `handwritten/scala/${pkgDir}/domain/services/impl/${objName}.scala`,
      content: lines.join('\n'),
      isCloze: true,
    });
  }
  return out;
}

function generateStrictApplicationPort(behavior, storyStruct, canonicalV2, packageName, commonPackage) {
  const storyName = behavior.target;
  const pascal = toPascal(storyName);
  const docId = `${canonicalV2.system || 'v2'}/${canonicalV2.context || canonicalV2.subdomain || 'core'}`;
  const coveredUcs = Array.isArray(storyStruct?.coversUseCases) ? storyStruct.coversUseCases : [];
  const extReturnSigs = (behavior.externs ?? []).map(ext => renderStrictExternReturnSig(ext, canonicalV2, packageName));
  const hasTypedExtern = extReturnSigs.some(r => r.isTyped);
  const lines = [
    '// @generated by co-arising 2.0 strict-governance bridge (DO NOT MODIFY)',
    `// @ProvenanceId(story:${storyName})`,
    ...coveredUcs.map(ucId => `// @knowledge source:${docId}#/useCases/${ucId}`),
    `// canonicalSha256: ${canonicalV2.canonicalSha256}`,
    `package ${packageName}.application.services`,
    '',
    ...(hasTypedExtern ? [`import ${packageName}.application.toolgates.ExternOutcome`] : []),
    `import ${commonPackage}.CommonTypes.{ApplicationService, iMadzError}`,
    '',
    `final case class ${pascal}Request(`,
    '  operation: String,',
    '  payload: Map[String, Any],',
    '  stateSnapshot: Map[String, Any] = Map.empty,',
    '  principal: Option[Map[String, Any]] = None',
    ')',
    '',
    `trait ${pascal}ExternPorts {`,
  ];
  (behavior.externs ?? []).forEach((ext, idx) => {
    const { signature, hasFallback, fallbackParams } = renderStrictExternParamSig(ext, canonicalV2, packageName);
    const retSig = extReturnSigs[idx];
    if (hasFallback) {
      lines.push(`  // @warning untyped extern param fallback to Any: ${ext.name}(${fallbackParams.join(', ')})`);
    }
    lines.push(`  def ${ext.name}(${signature}): ${retSig.returnScalaType}`);
  });
  lines.push('}', '');
  lines.push(`trait ${pascal}EffectsPort {`);
  lines.push('  def pin(artifact: String, inputs: Map[String, Any]): Unit');
  lines.push('  def dispatch(target: String, payload: Map[String, Any]): Unit');
  lines.push('}', '');
  lines.push(`final case class ${pascal}SuccessResponse(`);
  lines.push('  ruleId: String,');
  lines.push('  responseType: Option[String] = None,');
  lines.push('  response: Map[String, Any] = Map.empty,');
  lines.push('  viewName: Option[String] = None,');
  lines.push('  view: Map[String, Any] = Map.empty');
  lines.push(')', '');
  lines.push(`trait ${pascal}Handler extends ApplicationService {`);
  lines.push(`  def handle(req: ${pascal}Request, externs: ${pascal}ExternPorts, effects: ${pascal}EffectsPort): Either[iMadzError, ${pascal}SuccessResponse]`);
  lines.push('}', '');
  if (storyStruct?.callerContract) {
    const cc = storyStruct.callerContract;
    const forbidden = Array.isArray(cc.forbiddenUntrustedFields) ? cc.forbiddenUntrustedFields : [];
    for (const ax of behavior.axioms ?? []) {
      lines.push(`// @ProvenanceId(axiom:${storyName}#${ax.id})`);
      lines.push(`// @knowledge source:${storyName}#/axioms/${ax.id}`);
    }
    lines.push(`object ${pascal}CallerContract {`);
    lines.push('  val spec: CallerContractSpec = CallerContractSpec(');
    lines.push(`    idempotencyKey = ${scalaTripleQuoted(cc.idempotencyKey ?? '', '    ')},`);
    lines.push(`    retryPolicy = ${scalaTripleQuoted(cc.retryPolicy ?? '', '    ')},`);
    if (forbidden.length === 0) {
      lines.push('    forbiddenUntrustedFields = Seq.empty');
    } else {
      lines.push('    forbiddenUntrustedFields = Seq(');
      forbidden.forEach((f, idx) => {
        lines.push(`      ${scalaTripleQuoted(f, '      ')}${idx + 1 < forbidden.length ? ',' : ''}`);
      });
      lines.push('    )');
    }
    lines.push('  )');
    lines.push('}', '');
  }
  return lines.join('\n');
}

function generateCallerContractSpec(packageName) {
  return [
    `package ${packageName}.application.services`,
    '',
    '/** Strongly-typed caller idempotency & trust-boundary contract (replaces escaped JSON strings). */',
    'final case class CallerContractSpec(',
    '  idempotencyKey: String,',
    '  retryPolicy: String,',
    '  forbiddenUntrustedFields: Seq[String] = Seq.empty',
    ')',
    '',
  ].join('\n');
}

function generateStrictApplicationImpl(behavior, packageName, commonPackage, canonicalV2 = null) {
  const storyName = behavior.target;
  const pascal = toPascal(storyName);
  const slug = toSlug(storyName);
  const hasTypedExtern = (behavior.externs ?? []).some(ext => renderStrictExternReturnSig(ext, canonicalV2, packageName).isTyped);
  return [
    `// Handwritten L3 application isolation-zone implementation for ${storyName}`,
    `// Edit ONLY inside the bounded @cloze slot "${slug}" below.`,
    `package ${packageName}.application.services`,
    '',
    ...(hasTypedExtern ? [`import ${packageName}.application.toolgates.ExternOutcome`] : []),
    `import ${commonPackage}.CommonTypes.iMadzError`,
    '',
    `object ${pascal}Impl extends ${pascal}Handler {`,
    `  override def handle(req: ${pascal}Request, externs: ${pascal}ExternPorts, effects: ${pascal}EffectsPort): Either[iMadzError, ${pascal}SuccessResponse] = {`,
    `    // @cloze:start(${slug})`,
    `    throw new UnsupportedOperationException(${JSON.stringify(`CLOZE_NOT_IMPLEMENTED: ${slug}`)})`,
    `    // @cloze:end(${slug})`,
    '  }',
    '}',
    '',
  ].join('\n');
}

function generateStandaloneCommonKernel(commonPackage) {
  const pkgDir = commonPackage.split('.').join('/');
  const cbor = [
    `package ${commonPackage}`,
    '',
    'trait CborSerializable',
    '',
  ].join('\n');
  const commonTypes = [
    `package ${commonPackage}`,
    '',
    'object CommonTypes {',
    '  final case class iMadzError(code: String, message: String) extends Throwable with CborSerializable',
    '  trait ReadModel',
    '  trait InvariantRule[Event, State, Param] {',
    '    def apply(state: State, param: Param): Either[iMadzError, List[Event]]',
    '  }',
    '  trait DomainService',
    '  trait ApplicationService',
    '}',
    '',
  ].join('\n');
  return [
    { path: `generated-scaffold/scala/${pkgDir}/CborSerializable.scala`, content: cbor },
    { path: `generated-scaffold/scala/${pkgDir}/CommonTypes.scala`, content: commonTypes },
  ];
}

function patchL1AggregateRulesAndParams({ agg, multiBranchL1, hostCommands, renderedRulesByPath, docId, packageName, pkgDir, nominalIdx }) {
  const rulesRel = `app/${pkgDir}/domain/invariants/${agg.name}Rules.scala`;
  const paramsRel = `app/${pkgDir}/domain/invariants/params/${agg.name}RuleParams.scala`;
  const extraRuleBlocks = [
    ...multiBranchL1.map(mb => mb.renderedRuleClass),
    ...hostCommands.map(hc => [
      `  // @knowledge source:${docId}#/aggregates/${agg.name}/commands/${hc.cmd.name}`,
      `  final class ${hc.cmd.name}Rule(hosts: ${agg.name}Computations)`,
      `      extends InvariantRule[Event, State, ${hc.cmd.name}Params] {`,
      `    override def apply(state: State, p: ${hc.cmd.name}Params): Either[iMadzError, List[Event]] =`,
      `      hosts.${toCamel(hc.cmd.name)}(state, p)`,
      '  }',
    ].join('\n')),
  ];
  if (extraRuleBlocks.length > 0 && renderedRulesByPath[rulesRel]) {
    renderedRulesByPath[rulesRel] = renderedRulesByPath[rulesRel].replace(
      /\n\s*def checkEventPostconditions/u,
      `\n\n${extraRuleBlocks.join('\n\n')}\n\n  def checkEventPostconditions`,
    );
  }
  const extraParamCmds = [...multiBranchL1.map(m => m.cmd), ...hostCommands.map(h => h.cmd)];
  if (extraParamCmds.length > 0 && renderedRulesByPath[paramsRel]) {
    const extraParams = extraParamCmds.map(cmd => {
      const fields = (cmd.parameters ?? [])
        .map(p => `${p.name}: ${v1ScalaTypeString(p.resolvedType, packageName, nominalIdx)}`)
        .join(', ');
      return `  final case class ${cmd.name}Params(${fields})`;
    }).join('\n');
    renderedRulesByPath[paramsRel] = renderedRulesByPath[paramsRel].replace(/\n\}\s*$/u, `\n${extraParams}\n}\n`);
  }
}

function emitAggregateDomainArtifacts(agg, ctx) {
  const {
    canonicalV2, root, pkgDir, docId, packageName, commonPackage, nominalIdx, overwriteCloze,
    l1AggNames, l1CmdNamesByAgg, multiBranchL1CommandsByAgg, l2ClozeCommandsByAgg,
    renderedRulesByPath, nonEmptyComputationsAggs, syncedHandwrittenMethods, written,
  } = ctx;
  const aggBehaviors = (canonicalV2.behaviors ?? []).filter(
    b => b.kind === 'slice' && b.target.split('.')[0] === agg.name,
  );
  const l1CmdSet = l1CmdNamesByAgg.get(agg.name) ?? new Set();
  const multiBranchL1 = multiBranchL1CommandsByAgg.get(agg.name) ?? [];
  const multiBranchCmdSet = new Set(multiBranchL1.map(m => m.cmd.name));
  const l2Entries = l2ClozeCommandsByAgg.get(agg.name) ?? [];
  const l2ByCmd = new Map(l2Entries.map(e => [e.cmd.name, e]));
  const hostCommands = (agg.commands ?? [])
    .filter(cmd => !l1CmdSet.has(cmd.name) && !multiBranchCmdSet.has(cmd.name))
    .map(cmd => ({ cmd, l2Target: l2ByCmd.get(cmd.name)?.behavior?.target ?? null }));

  if (hostCommands.length > 0) nonEmptyComputationsAggs.push(agg.name);

  if (l1AggNames.has(agg.name)) {
    patchL1AggregateRulesAndParams({ agg, multiBranchL1, hostCommands, renderedRulesByPath, docId, packageName, pkgDir, nominalIdx });
  } else if ((agg.commands ?? []).length > 0) {
    written.push(writeArtifact(
      root,
      `generated-scaffold/scala/${pkgDir}/domain/invariants/${agg.name}Rules.scala`,
      generateDelegatedAggregateRules(agg, { hostCommands, multiBranchL1, docId, packageName, commonPackage, nominalIdx }),
    ));
    written.push(writeArtifact(
      root,
      `generated-scaffold/scala/${pkgDir}/domain/invariants/params/${agg.name}RuleParams.scala`,
      generateAllCommandRuleParams(agg, agg.commands, packageName, nominalIdx),
    ));
  }

  const hostFnDecls = collectAggregateHostFnDecls(agg, aggBehaviors, packageName, nominalIdx);
  if (hostCommands.length === 0 && hostFnDecls.length > 0) nonEmptyComputationsAggs.push(agg.name);
  written.push(writeArtifact(
    root,
    `generated-scaffold/scala/${pkgDir}/domain/services/${agg.name}Computations.scala`,
    generateComputationsTrait(agg, hostCommands, packageName, commonPackage, hostFnDecls),
  ));
  if (hostCommands.length > 0 || hostFnDecls.length > 0) {
    const compImplRel = `handwritten/scala/${pkgDir}/domain/services/impl/${agg.name}ComputationsImpl.scala`;
    const compImplRec = writeArtifact(
      root,
      compImplRel,
      generateComputationsImplSkeleton(agg, hostCommands, packageName, commonPackage, hostFnDecls),
      { overwrite: overwriteCloze },
    );
    if (compImplRec.skippedExisting) {
      const syncRes = syncMissingScalaMethods(
        compImplRec.absPath,
        buildComputationsMethodEntries(agg, hostCommands, hostFnDecls),
      );
      if (syncRes.synced) syncedHandwrittenMethods.push({ path: compImplRel, addedMethods: syncRes.addedMethods });
    }
    written.push(compImplRec);
  }
  written.push(writeArtifact(
    root,
    `generated-scaffold/scala/${pkgDir}/domain/entities/${agg.name}Axioms.scala`,
    generateAggregateAxioms(agg, aggBehaviors, packageName),
  ));
  if (l2Entries.length > 0) {
    for (const art of generateL2ClozeParamsAndSkeleton(agg, l2Entries, packageName, commonPackage)) {
      written.push(writeArtifact(root, art.path, art.content, { overwrite: art.isCloze ? overwriteCloze : true }));
    }
  }
}

function emitApplicationLayerArtifacts({ canonicalV2, root, pkgDir, packageName, commonPackage, overwriteCloze, written }) {
  const storyMap = new Map((canonicalV2.structures?.stories ?? []).map(s => [s.name, s]));
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  if (appBehaviors.some(b => Boolean(storyMap.get(b.target)?.callerContract))) {
    written.push(writeArtifact(
      root,
      `generated-scaffold/scala/${pkgDir}/application/services/CallerContractSpec.scala`,
      generateCallerContractSpec(packageName),
    ));
  }
  if (hasAnyTypedExternContract(canonicalV2)) {
    written.push(writeArtifact(
      root,
      `generated-scaffold/scala/${pkgDir}/application/toolgates/ExternOutcome.scala`,
      generateExternOutcomeScala(packageName),
    ));
  }
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    written.push(writeArtifact(
      root,
      `generated-scaffold/scala/${pkgDir}/application/services/${pascal}Port.scala`,
      generateStrictApplicationPort(beh, storyMap.get(beh.target) ?? null, canonicalV2, packageName, commonPackage),
    ));
    written.push(writeArtifact(
      root,
      `handwritten/scala/${pkgDir}/application/services/${pascal}Impl.scala`,
      generateStrictApplicationImpl(beh, packageName, commonPackage, canonicalV2),
      { overwrite: overwriteCloze },
    ));
  }
}

function emitRenderedScaffoldFiles(root, renderedMap, written) {
  for (const [relPath, content] of Object.entries(renderedMap)) {
    written.push(writeArtifact(root, `generated-scaffold/scala/${stripAppPrefix(relPath)}`, content));
  }
}

function emitBaseDomainFamilies({ canonicalV2, root, packageName, runtimeProfile, commonPackage, includeCommonKernel, written }) {
  if (includeCommonKernel) {
    for (const k of generateStandaloneCommonKernel(commonPackage)) {
      written.push(writeArtifact(root, k.path, k.content));
    }
  }
  const voInput = deriveV1ValueObjectInput(canonicalV2, { packageName, runtimeProfile });
  if (voInput) emitRenderedScaffoldFiles(root, valueObjectFamily.renderAll(voInput), written);

  const deInput = deriveV1DomainEntityInput(canonicalV2, { packageName, runtimeProfile });
  if (deInput) emitRenderedScaffoldFiles(root, domainEntityFamily.renderAll(deInput), written);

  const ehInput = deriveV1EventHandlerInput(canonicalV2, { packageName });
  if (ehInput) emitRenderedScaffoldFiles(root, eventHandlerFamily.renderAll(ehInput), written);
}

export const scalaStrictCodegenPlugin = registerCodegenPlugin({
  target: 'scala-strict',
  generate(canonicalV2, {
    outDir,
    packageName = 'example.v2',
    overwriteCloze = false,
    runtimeProfile = null,
    includeCommonKernel = true,
  } = {}) {
    const root = resolve(outDir);
    const pkgDir = packageName.split('.').join('/');
    const commonPackage = resolveRuntimeProfile({ runtimeProfile }).commonPackage;
    const nominalIdx = buildNominalIndex(canonicalV2);
    const written = [];

    emitBaseDomainFamilies({ canonicalV2, root, packageName, runtimeProfile, commonPackage, includeCommonKernel, written });

    const context = canonicalV2.context || canonicalV2.subdomain || 'core';
    const docId = `${canonicalV2.system || 'v2'}/${context}`;
    const { rulesInput, l2ClozeCommandsByAgg, multiBranchL1CommandsByAgg } = deriveV1AggregateRulesInput(canonicalV2, { packageName, runtimeProfile });
    const l1AggNames = new Set((rulesInput?.aggregates ?? []).map(a => a.aggregate));
    const l1CmdNamesByAgg = new Map(
      (rulesInput?.aggregates ?? []).map(a => [a.aggregate, new Set((a.commands ?? []).map(c => c.command))]),
    );
    const renderedRulesByPath = rulesInput ? aggregateInvariantRulesFamily.renderAll(rulesInput) : {};
    const nonEmptyComputationsAggs = [];
    const syncedHandwrittenMethods = [];

    const aggCtx = {
      canonicalV2, root, pkgDir, docId, packageName, commonPackage, nominalIdx, overwriteCloze,
      l1AggNames, l1CmdNamesByAgg, multiBranchL1CommandsByAgg, l2ClozeCommandsByAgg,
      renderedRulesByPath, nonEmptyComputationsAggs, syncedHandwrittenMethods, written,
    };
    for (const agg of canonicalV2.structures?.aggregates ?? []) {
      emitAggregateDomainArtifacts(agg, aggCtx);
    }
    emitRenderedScaffoldFiles(root, renderedRulesByPath, written);
    emitApplicationLayerArtifacts({ canonicalV2, root, pkgDir, packageName, commonPackage, overwriteCloze, written });

    return {
      schemaVersion: 'co-arising.generate-v2/v1',
      target: 'scala-strict',
      architecture: '1.0-strict-governance',
      familiesUsed: ['value-object', 'domain-entity', 'event-handler', 'aggregate-invariant-rules'],
      nonEmptyComputationsAggs,
      syncedHandwrittenMethods,
      packageName,
      canonicalSha256: canonicalV2.canonicalSha256,
      outDir: root,
      files: written,
    };
  },
});
