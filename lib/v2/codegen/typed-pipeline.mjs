// H-10 typed-pipeline pilot resolution (Wave 2 group C).
//
// A story opts in with `typedPipeline: true` in truth (slot name is a
// candidate, pending Barry's naming decision). Pilot criteria are narrow on
// purpose: exactly one dispatch target, no pins, and scalar story/command
// parameters. That is the smallest chain that exercises HTTP boundary ->
// typed request -> typed handler -> typed dispatch command -> boundary
// adapter without snapshot/extern/pin surfaces owned by H-14/H-18.
// Declaring typedPipeline outside these criteria fails generation closed
// instead of silently falling back to the Map pipeline.
import { scalaTypeOf } from './scala-type-system.mjs';

const SCALAR_KINDS = new Set(['string', 'int', 'decimal', 'bool']);

function isScalarParam(param) {
  const rt = param?.resolvedType;
  if (!rt) return false;
  if (SCALAR_KINDS.has(rt.kind)) return true;
  return rt.kind === 'optional' && SCALAR_KINDS.has(rt.element?.kind);
}

function fail(storyName, reason) {
  throw new Error(`typedPipeline: story "${storyName}" ${reason} (H-10 pilot criteria; see hardening plan H-10)`);
}

function checkPilotStory(story, storyName) {
  const parameters = story.parameters ?? [];
  if (parameters.length === 0) fail(storyName, 'declares typedPipeline but has no typed story parameters');
  if (!parameters.every(isScalarParam)) fail(storyName, 'has non-scalar story parameters');
  const dispatches = story.dispatches ?? [];
  if (dispatches.length !== 1) fail(storyName, `must dispatch exactly one command, declares ${dispatches.length}`);
  if ((story.pins ?? []).length > 0) fail(storyName, 'declares pins; pin typing belongs to H-18');
  return { parameters, target: String(dispatches[0]) };
}

function resolvePilotCommand(canonicalV2, storyName, target) {
  const dot = target.indexOf('.');
  const aggName = dot >= 0 ? target.slice(0, dot) : '';
  const cmdName = dot >= 0 ? target.slice(dot + 1) : target;
  const aggregate = (canonicalV2?.structures?.aggregates ?? []).find(a => a.name === aggName) ?? null;
  const command = aggregate?.commands?.find(c => c.name === cmdName) ?? null;
  if (!command) fail(storyName, `dispatch target "${target}" does not resolve to an aggregate command`);
  if (!(command.parameters ?? []).every(isScalarParam)) {
    fail(storyName, `dispatch command "${target}" has non-scalar parameters`);
  }
  return { aggregate, command };
}

export function resolveTypedPipeline(canonicalV2, storyName) {
  const story = (canonicalV2?.structures?.stories ?? []).find(s => s.name === storyName) ?? null;
  if (!story || story.typedPipeline !== true) return null;
  const { parameters, target } = checkPilotStory(story, storyName);
  const { aggregate, command } = resolvePilotCommand(canonicalV2, storyName, target);
  return { story, parameters, dispatchTarget: target, aggregate, command };
}

export function typedCommandTypeName(command) {
  // Candidate naming, pending Barry's decision (hardening plan H-10/H-14).
  return `${command.name}Command`;
}

export function typedScalaType(param, nominalIdx) {
  return scalaTypeOf(param.resolvedType, nominalIdx, { seqType: 'Vector' });
}


// H-12 sealed phase/status: canonical state field -> domain-entity input
// field, or null when the field did not opt in with sealedEnum.
export function sealedEnumEntityField(sf, aggName, docId) {
  if (!sf.resolvedType?.sealedEnum || !sf.resolvedType.enumValues?.length) return null;
  return {
    name: sf.name,
    type: {
      form: 'sealed-enum',
      name: sf.name[0].toUpperCase() + sf.name.slice(1),
      values: sf.resolvedType.enumValues.map(wire => ({
        name: String(wire).split(/[^A-Za-z0-9]+/u).filter(Boolean)
          .map(w => w[0].toUpperCase() + w.slice(1)).join(''),
        wire: String(wire),
      })),
    },
    default: { kind: 'sealed-enum', value: String(sf.defaultValue ?? sf.resolvedType.enumValues[0]) },
    source: { document: docId, pointer: `/aggregates/${aggName}/stateFields/${sf.name}` },
  };
}
