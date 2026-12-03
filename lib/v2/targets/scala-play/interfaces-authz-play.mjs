// Scala/Play Interfaces, 5-layer Authz PEP/PDP, Outbound Connectors & OnionBootstrap emitter.
import { deriveStoryHttpRoutes, toCamel, toPascal } from '../../codegen/onion-routes.mjs';
import { buildNominalIndex } from '../../codegen/scala-type-system.mjs';
import { hasAnyTypedExternContract, renderStrictExternParamSig, renderStrictExternReturnSig } from './scala-domain.mjs';

export function emitStrictInterfacesAndAuthz(canonicalV2, packageName, commonPackage) {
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
  const anyTypedExternInApp = hasAnyTypedExternContract(canonicalV2)
    || appBehaviors.some(b => (b.externs ?? []).some(ext => renderStrictExternReturnSig(ext, canonicalV2, packageName).isTyped));
  const adaptLines = [
    `package ${packageName}.infrastructure.connectors`,
    '',
    'import scala.collection.mutable',
    `import ${packageName}.application.connectors.{OutboundConnectorsPort, OutboundEffectRecord}`,
    ...(anyTypedExternInApp ? [`import ${packageName}.application.toolgates.ExternOutcome`] : []),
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
      const retSig = renderStrictExternReturnSig(ext, canonicalV2, packageName);
      if (hasFallback) {
        adaptLines.push(`    // @warning untyped extern param fallback to Any: ${ext.name}(${fallbackParams.join(', ')})`);
      }
      if (retSig.isTyped) {
        adaptLines.push(`    override def ${ext.name}(${signature}): ${retSig.returnScalaType} = ExternOutcome.Unknown("default_outbound_stub")`);
      } else {
        adaptLines.push(`    override def ${ext.name}(${signature}): Boolean = ${defVal}`);
      }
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
  if (distinctPorts.length > 0 || aggsWithCmds.length > 0) {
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
      ...(distinctPorts.length > 0 ? ['import scala.concurrent.Await', 'import scala.concurrent.duration._', 'import scala.util.Try'] : []),
      `import ${packageName}.application.connectors.{OutboundConnectorsPort, OutboundEffectRecord}`,
      ...(anyTypedExternInApp ? [`import ${packageName}.application.toolgates.ExternOutcome`] : []),
      ...distinctPorts.map(pn => `import ${packageName}.application.toolgates.${pn}ConnectorPort`),
      ...[...nominalByType.keys()].map(tn => `import ${packageName}.domain.values.${tn}`),
      `import ${packageName}.infrastructure.persistence.InMemoryStore`,
      '',
      canonicalV2.structures?.writeAuthority === 'postgres-outbox'
        ? '/** N-12 production bridge: delegates runtime *ExternPorts to strongly-typed handwritten *ConnectorPort implementations (fail-closed on timeout/error) and dispatches aggregate commands via PgSession.current inside the active PostgreSQL transaction. */'
        : '/** N-12 production bridge: delegates runtime *ExternPorts to strongly-typed handwritten *ConnectorPort implementations (fail-closed on timeout/error) and dispatches aggregate commands via AggregateCommandDispatcher. */',
      '@Singleton',
      'final class ConnectorBackedOutboundConnectors @Inject()(',
      ...distinctPorts.map(pn => `  ${toCamel(pn)}Connector: ${pn}ConnectorPort,`),
      ...(aggsWithCmds.length > 0 && canonicalV2.structures?.writeAuthority !== 'postgres-outbox' ? ['  dispatcher: AggregateCommandDispatcher,'] : []),
      '  store: InMemoryStore',
      ') extends OutboundConnectorsPort {',
      '  private val recorded = mutable.ListBuffer.empty[OutboundEffectRecord]',
      ...(distinctPorts.length > 0 ? [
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
      ] : []),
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
        const retSig = renderStrictExternReturnSig(ext, canonicalV2, packageName);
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
          if (retSig.isTyped) {
            bridgeLines.push(`    override def ${ext.name}(${signature}): ${retSig.returnScalaType} = Try(Await.result(${portField}.${ext.name}(${callArgs}), externTimeout)).getOrElse(ExternOutcome.Unknown("extern_timeout_or_error"))`);
          } else {
            bridgeLines.push(`    override def ${ext.name}(${signature}): Boolean = Try(Await.result(${portField}.${ext.name}(${callArgs}), externTimeout)).getOrElse(false)`);
          }
        } else if (retSig.isTyped) {
          bridgeLines.push(`    override def ${ext.name}(${signature}): ${retSig.returnScalaType} = ExternOutcome.Unknown("unwired_extern")`);
        } else {
          const defVal = /exists|recorded|already/iu.test(ext.name) ? 'false' : 'true';
          bridgeLines.push(`    override def ${ext.name}(${signature}): Boolean = ${defVal}`);
        }
      }
      bridgeLines.push('  }');
      bridgeLines.push(`  override val ${camel}Effects: ${packageName}.application.services.${pascal}EffectsPort = new ${packageName}.application.services.${pascal}EffectsPort {`);
      if (canonicalV2.structures?.writeAuthority === 'postgres-outbox') {
        const sessionRef = `${packageName}.infrastructure.persistence.PgSession.current`;
        bridgeLines.push(`    override def pin(artifact: String, inputs: Map[String, Any]): Unit = ${sessionRef}.pin(artifact, inputs)`);
        bridgeLines.push(`    override def dispatch(target: String, payload: Map[String, Any]): Unit = ${sessionRef}.dispatch(target, payload)`);
      } else {
        bridgeLines.push('    override def pin(artifact: String, inputs: Map[String, Any]): Unit = { store.pin(artifact, inputs); recorded += OutboundEffectRecord("pin", artifact, inputs) }');
        bridgeLines.push(aggsWithCmds.length > 0
          ? '    override def dispatch(target: String, payload: Map[String, Any]): Unit = { store.recordDispatch(target, payload); recorded += OutboundEffectRecord("dispatch", target, payload); dispatcher.dispatch(target, payload) }'
          : '    override def dispatch(target: String, payload: Map[String, Any]): Unit = { store.recordDispatch(target, payload); recorded += OutboundEffectRecord("dispatch", target, payload) }');
      }
      bridgeLines.push('  }');
    }
    bridgeLines.push('  override def recordedEffects: Seq[OutboundEffectRecord] = recorded.toSeq', '}', '');
    out[`app/${pkgDir}/infrastructure/connectors/ConnectorBackedOutboundConnectors.scala`] = bridgeLines.join('\n');

    // GL-27: transport-level wall-clock + serial source for handwritten ConnectorWireSupport.
    // Lives in the generated scaffold (non-behavior file) so the determinism scan keeps banning
    // LocalDateTime.now/UUID.randomUUID inside handwritten behavioral code: the clock is the
    // generated infrastructure's job, and serials are timestamp+AtomicLong (process-unique,
    // monotonic) rather than UUID so idempotent-keyed retries stay traceable.
    if (distinctPorts.length > 0) {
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
