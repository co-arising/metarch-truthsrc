// Application port Scala lines: legacy Map pipeline vs H-10 typed pilot.
import { typedCommandTypeName, typedScalaType } from '../../../../codegen/typed-pipeline.mjs';

export function typedPortTypeLines(pilot, pascal, nominalIdx) {
  const fields = params => params.map(p => `  ${p.name}: ${typedScalaType(p, nominalIdx)}`).join(',\n');
  return [
    '// H-10 typedPipeline pilot (candidate naming, pending Barry decision): fully typed port.',
    `final case class ${pascal}Request(`, fields(pilot.parameters), ')', '',
    `final case class ${typedCommandTypeName(pilot.command)}(`, fields(pilot.command.parameters ?? []), ')', '',
  ];
}

export function typedEffectsAndResponseLines(pilot, pascal) {
  return [
    `trait ${pascal}EffectsPort {`,
    `  def dispatch(command: ${typedCommandTypeName(pilot.command)}): Unit`,
    '}', '',
    `final case class ${pascal}SuccessResponse(`,
    '  ruleId: String,',
    '  responseType: Option[String] = None,',
    '  viewName: Option[String] = None',
    ')', '',
  ];
}

export function legacyPortTypeLines(pascal) {
  return [
    `final case class ${pascal}Request(`,
    '  operation: String,',
    '  payload: Map[String, Any],',
    '  stateSnapshot: Map[String, Any] = Map.empty,',
    '  principal: Option[Map[String, Any]] = None',
    ')',
    '',
  ];
}

export function legacyEffectsAndResponseLines(pascal) {
  return [
    `trait ${pascal}EffectsPort {`,
    '  def pin(artifact: String, inputs: Map[String, Any]): Unit',
    '  def dispatch(target: String, payload: Map[String, Any]): Unit',
    '}', '',
    `final case class ${pascal}SuccessResponse(`,
    '  ruleId: String,',
    '  responseType: Option[String] = None,',
    '  response: Map[String, Any] = Map.empty,',
    '  viewName: Option[String] = None,',
    '  view: Map[String, Any] = Map.empty',
    ')', '',
  ];
}
