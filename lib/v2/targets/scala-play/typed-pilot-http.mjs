// H-10 typedPipeline pilot: generated boundary-adapter Scala lines.
// Map -> typed conversion lives only here (HTTP boundary, fail-closed 400)
// and typed command -> legacy Map dispatch (removed by H-14).
import { typedCommandTypeName } from '../../codegen/typed-pipeline.mjs';

export function typedControllerHelperLines() {
  return [
    '    def typedRaw(field: String): Option[Any] =',
    '      rawPayload.get(field).orElse(snap.get(field)).orElse(principal.flatMap(_.get(field)))',
    '        .orElse(if (field == "principalId" || field == "actorId") principal.flatMap(_.get("id")) else None)',
    '    def typedRequired(field: String): Any =',
    '      typedRaw(field).getOrElse(throw new IllegalArgumentException(s"missing typed request field $field"))',
    '    def typedStringValue(field: String, v: Any): String = v match {',
    '      case s: String => s',
    '      case other => throw new IllegalArgumentException(s"typed request field $field must be a string: $other")',
    '    }',
    '    def typedLongValue(field: String, v: Any): Long = v match {',
    '      case l: Long => l',
    '      case i: Int => i.toLong',
    '      case bd: BigDecimal if bd.isWhole => bd.toLong',
    '      case s: String => scala.util.Try(s.trim.toLong).getOrElse(throw new IllegalArgumentException(s"typed request field $field must be an integer: $s"))',
    '      case other => throw new IllegalArgumentException(s"typed request field $field must be an integer: $other")',
    '    }',
    '    def typedDecimalValue(field: String, v: Any): BigDecimal = v match {',
    '      case bd: BigDecimal => bd',
    '      case l: Long => BigDecimal(l)',
    '      case i: Int => BigDecimal(i)',
    '      case s: String => scala.util.Try(BigDecimal(s.trim)).getOrElse(throw new IllegalArgumentException(s"typed request field $field must be a decimal: $s"))',
    '      case other => throw new IllegalArgumentException(s"typed request field $field must be a decimal: $other")',
    '    }',
    '    def typedBoolValue(field: String, v: Any): Boolean = v match {',
    '      case b: Boolean => b',
    '      case s: String if s.trim.equalsIgnoreCase("true") => true',
    '      case s: String if s.trim.equalsIgnoreCase("false") => false',
    '      case other => throw new IllegalArgumentException(s"typed request field $field must be a boolean: $other")',
    '    }',
    '    def typedString(field: String): String = typedStringValue(field, typedRequired(field))',
    '    def typedLong(field: String): Long = typedLongValue(field, typedRequired(field))',
    '    def typedDecimal(field: String): BigDecimal = typedDecimalValue(field, typedRequired(field))',
    '    def typedBool(field: String): Boolean = typedBoolValue(field, typedRequired(field))',
    '    def typedOptional[A](field: String, conv: Any => A): Option[A] = typedRaw(field).map(conv)',
  ];
}

export function typedRequestConstructionLines(pilot, pascal) {
  const fnByKind = { string: 'typedString', int: 'typedLong', decimal: 'typedDecimal', bool: 'typedBool' };
  return [
    '    // H-10 typedPipeline pilot: Map -> typed request conversion happens only',
    '    // at this HTTP boundary and fails closed (400) on missing/wrong-typed fields.',
    `    val appReqOrError: Either[HttpResponse, ${pascal}Request] = try {`,
    `      Right(${pascal}Request(`,
    ...pilot.parameters.map((param, i) => {
      const kind = param.resolvedType?.kind === 'optional' ? param.resolvedType.element?.kind : param.resolvedType?.kind;
      const fn = fnByKind[kind] ?? 'typedString';
      const expr = param.resolvedType?.kind === 'optional'
        ? `typedOptional(${JSON.stringify(param.name)}, v => ${fn}Value(${JSON.stringify(param.name)}, v))`
        : `${fn}(${JSON.stringify(param.name)})`;
      return `        ${param.name} = ${expr}${i + 1 < pilot.parameters.length ? ',' : ''}`;
    }),
    '      ))',
    '    } catch {',
    '      case ex: IllegalArgumentException => Left(HttpResponse.error(400, "INVALID_TYPED_REQUEST", ex.getMessage))',
    '    }',
    '    val appReq = appReqOrError match { case Right(req) => req; case Left(resp) => return resp }',
  ];
}

export function typedDispatchPayloadExpr(pilot) {
  const entries = (pilot.command.parameters ?? [])
    .map(param => `${JSON.stringify(param.name)} -> command.${param.name}`).join(', ');
  return `Map[String, Any](${entries})`;
}

export function typedEffectsDispatchLine(pilot, packageName, sink) {
  const cmdType = `${packageName}.application.services.${typedCommandTypeName(pilot.command)}`;
  const targetLit = JSON.stringify(pilot.dispatchTarget);
  const payloadExpr = typedDispatchPayloadExpr(pilot);
  if (sink === 'pg-outbox') {
    return `    override def dispatch(command: ${cmdType}): Unit = ${packageName}.infrastructure.persistence.PgSession.current.dispatch(${targetLit}, ${payloadExpr})`;
  }
  const record = `val payload = ${payloadExpr}; store.recordDispatch(${targetLit}, payload); recorded += OutboundEffectRecord("dispatch", ${targetLit}, payload)`;
  return sink === 'dispatcher'
    ? `    override def dispatch(command: ${cmdType}): Unit = { ${record}; dispatcher.dispatch(${targetLit}, payload) }`
    : `    override def dispatch(command: ${cmdType}): Unit = { ${record} }`;
}

export function controllerSuccessLines(pilot) {
  if (pilot) {
    return ['        HttpResponse(200, scala.collection.immutable.ListMap("ok" -> true, "receipt" -> OkReceipt(id = res.ruleId, ruleId = res.ruleId), "responseType" -> res.responseType, "viewName" -> res.viewName))'];
  }
  return [
    '        val rowScopeDenied = rowScope.exists { case (matchField, principalKey) =>',
    '          res.view.nonEmpty && {',
    '            val exp = ctx.flatMap(c => PrincipalBinding.resolve(c, principalKey)).map(_.toString)',
    '            val act = res.view.get(matchField).map(_.toString)',
    '            exp.isEmpty || act.isEmpty || act != exp',
    '          }',
    '        }',
    '        if (rowScopeDenied) HttpResponse.error(403, "FORBIDDEN_ROW_SCOPE", "row scope mismatch")',
    '        else HttpResponse(200, scala.collection.immutable.ListMap("ok" -> true, "receipt" -> OkReceipt(id = res.ruleId, ruleId = res.ruleId), "response" -> res.response, "view" -> res.view))',
  ];
}

export function pushEffectsLines(lines, pilot, packageName, sink) {
  if (pilot) {
    lines.push(typedEffectsDispatchLine(pilot, packageName, sink));
    return;
  }
  if (sink === 'pg-outbox') {
    const sessionRef = `${packageName}.infrastructure.persistence.PgSession.current`;
    lines.push(`    override def pin(artifact: String, inputs: Map[String, Any]): Unit = ${sessionRef}.pin(artifact, inputs)`);
    lines.push(`    override def dispatch(target: String, payload: Map[String, Any]): Unit = ${sessionRef}.dispatch(target, payload)`);
    return;
  }
  lines.push('    override def pin(artifact: String, inputs: Map[String, Any]): Unit = { store.pin(artifact, inputs); recorded += OutboundEffectRecord("pin", artifact, inputs) }');
  lines.push(sink === 'dispatcher'
    ? '    override def dispatch(target: String, payload: Map[String, Any]): Unit = { store.recordDispatch(target, payload); recorded += OutboundEffectRecord("dispatch", target, payload); dispatcher.dispatch(target, payload) }'
    : '    override def dispatch(target: String, payload: Map[String, Any]): Unit = { store.recordDispatch(target, payload); recorded += OutboundEffectRecord("dispatch", target, payload) }');
}
