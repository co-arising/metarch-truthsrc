// Scala/Play Interfaces & Authz emitter of the single HTTP adapter (the Play controller family):
// framework-free HTTP contract types, the pure authn/authz decision, per-story HTTP cores, outbound connectors.
import { deriveStoryHttpRoutes, toCamel, toPascal } from '../../codegen/onion-routes.mjs';
import { buildNominalIndex } from '../../codegen/scala-type-system.mjs';
import { hasAnyTypedExternContract, renderStrictExternParamSig, renderStrictExternReturnSig } from './scala-domain.mjs';

export function emitStrictInterfacesAndAuthz(canonicalV2, packageName, commonPackage) {
  const pkgDir = packageName.split('.').join('/');
  const routes = deriveStoryHttpRoutes(canonicalV2);
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  const out = {};
  // Generator diagnostics of the server snapshot provider (see V2_SNAPSHOT_IDENTITY_UNBOUND), merged by block D.
  const snapshotDiagnostics = [];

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

  // 2. interfaces/api/ApiDto.scala (framework-free HTTP contract of the Play adapter: response envelope,
  //    status mapper, PDP port and query coercion). No routing or authn/authz logic lives here: the Play
  //    Endpoint DSL owns authn/authz and the per-story interfaces/http cores own everything after snapshot loading.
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
    '/** Success receipt of the single HTTP response envelope shared by every entry of the Play adapter. */',
    'final case class OkReceipt(id: String, ruleId: String = "", status: String = "ok")',
    '',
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
    'trait AuthorizationPort { def decide(query: AuthzDecisionQuery): Boolean }',
    '',
    'final case class HttpResponse(status: Int, body: Map[String, Any], headers: Map[String, String] = Map("content-type" -> "application/json; charset=utf-8"))',
    '',
    'object HttpResponse {',
    '  /** Uniform JSON error body `{ok:false, code, message}` for every non-2xx answer of the Play adapter. */',
    '  def error(status: Int, code: String, message: String): HttpResponse =',
    '    HttpResponse(status, Map("ok" -> false, "code" -> code, "message" -> message))',
    '}',
    '',
    '/** Liveness payload of the single /health entry of the Play adapter. */',
    'object ServiceHealth {',
    '  def report(system: String, context: String, routes: Int): HttpResponse =',
    '    HttpResponse(200, Map("status" -> "ok", "system" -> system, "context" -> context, "routes" -> routes))',
    '}',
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

  // 2b. application/authz/EndpointAuthz.scala (pure authn/authz decision + server-trusted principal binding shared
  //     by the Play Endpoint DSL, the Play controllers and the locked HTTP oracle). It lives in the application
  //     layer because Onion DIP lets both interfaces and infrastructure import application, never each other.
  out[`app/${pkgDir}/application/authz/EndpointAuthz.scala`] = [
    `package ${packageName}.application.authz`,
    '',
    '/** Caller identity resolved from gateway-injected headers, or supplied directly by a test. */',
    'final case class AuthContext(',
    '  userId: String,',
    '  roles: Seq[String],',
    '  tenantId: Option[String],',
    '  entitlements: Set[String] = Set.empty,',
    '  attributes: Map[String, String] = Map.empty',
    ')',
    '',
    'object RoleGate {',
    '  def check(allowedRoles: Seq[String], ctx: AuthContext): Boolean =',
    '    allowedRoles.isEmpty || ctx.roles.exists(allowedRoles.contains)',
    '}',
    '',
    '/** Authn/authz contract of one route as declared by truth (authenticated, tenant scope, roles, CSRF). */',
    'final case class EndpointAuthzSpec(requireAuth: Boolean, requireTenant: Boolean, allowedRoles: Seq[String], requireCsrf: Boolean)',
    '',
    'final case class EndpointDenial(status: Int, code: String, message: String)',
    '',
    'object EndpointAuthz {',
    '  val notAuthenticated: EndpointDenial = EndpointDenial(401, "NOT_AUTHENTICATED", "missing X-User-Id authentication header")',
    '  val tenantMissing: EndpointDenial = EndpointDenial(403, "NOT_AUTHORIZED", "missing X-Tenant-Id for tenant-scoped endpoint")',
    '  val insufficientRole: EndpointDenial = EndpointDenial(403, "NOT_AUTHORIZED", "insufficient role")',
    '  val csrfMissing: EndpointDenial = EndpointDenial(403, "CSRF_MISSING", "missing Csrf-Token header")',
    '',
    '  /** Pure fail-closed decision shared by the Play Endpoint DSL and the locked HTTP oracle; None = allowed. */',
    '  def decide(spec: EndpointAuthzSpec, ctx: Option[AuthContext], csrfPresent: Boolean): Option[EndpointDenial] = {',
    '    if (!spec.requireAuth) None',
    '    else ctx match {',
    '      case None => Some(notAuthenticated)',
    '      case Some(c) =>',
    '        if (spec.requireTenant && c.tenantId.isEmpty) Some(tenantMissing)',
    '        else if (!RoleGate.check(spec.allowedRoles, c)) Some(insufficientRole)',
    '        else if (spec.requireCsrf && !csrfPresent) Some(csrfMissing)',
    '        else None',
    '    }',
    '  }',
    '}',
    '',
    '/** Server-trusted principal binding (bindPrincipal); resolved before any snapshot is loaded. */',
    'object PrincipalBinding {',
    '  def resolve(ctx: AuthContext, key: String): Option[Any] = {',
    '    if (key == "id" || key == "principal.id") Some(ctx.userId)',
    '    else if (key == "tenantId" || key == "principal.tenantId") ctx.tenantId',
    '    else if (key == "roles" || key == "principal.roles") Some(ctx.roles)',
    '    else if (key.startsWith("principal.attributes.")) lookupAttr(ctx, key.drop(21))',
    '    else if (key.startsWith("attributes.")) lookupAttr(ctx, key.drop(11))',
    '    else lookupAttr(ctx, key)',
    '  }',
    '',
    '  private def lookupAttr(ctx: AuthContext, key: String): Option[String] =',
    '    ctx.attributes.get(key).orElse(ctx.attributes.collectFirst { case (k, v) if k.equalsIgnoreCase(key) => v })',
    '',
    '  /** Bind server-trusted principal fields into the payload; fail closed when a binding source is missing. */',
    '  def bind(ctx: AuthContext, bindings: Seq[(String, String)], payload: Map[String, Any]): Either[EndpointDenial, Map[String, Any]] =',
    '    bindings.foldLeft[Either[EndpointDenial, Map[String, Any]]](Right(payload)) {',
    '      case (Left(denied), _) => Left(denied)',
    '      case (Right(acc), (param, from)) =>',
    '        resolve(ctx, from) match {',
    '          case Some(v) => Right(acc + (param -> v))',
    '          case None    => Left(EndpointDenial(403, "PRINCIPAL_BINDING_MISSING", s"missing principal attribute for binding $param"))',
    '        }',
    '    }',
    '',
    '  /** Principal map handed to application handlers. */',
    '  def toRequestPrincipal(ctx: AuthContext): Map[String, Any] =',
    '    Map("id" -> ctx.userId, "roles" -> ctx.roles, "tenantId" -> ctx.tenantId.getOrElse(""), "entitlements" -> ctx.entitlements, "attributes" -> ctx.attributes)',
    '}',
    '',
  ].join('\n');

  // 3. interfaces/http/<Story>Controller.scala — framework-free HTTP core of the Play adapter for one story.
  //    It owns every check after authn/authz and server snapshot loading (external PDP, resource ownership,
  //    entitlements, dispatch context, handler call, rowScope, response envelope). The Play controller is a thin
  //    shell (authn/authz + payload/snapshot plumbing) and the locked HTTP oracle drives this same core.
  const dispatchIdFieldsExpr = `Seq(${[
    ...(canonicalV2.structures?.aggregates ?? []).map(a => a.idField || 'id'),
    'entityId',
    'id',
  ].map(f => JSON.stringify(f)).join(', ')})`;
  const storyRoutesByName = new Map();
  for (const r of routes) {
    if (!storyRoutesByName.has(r.storyName)) storyRoutesByName.set(r.storyName, []);
    storyRoutesByName.get(r.storyName).push(r);
  }
  for (const beh of appBehaviors) {
    const pascal = toPascal(beh.target);
    const storyRoutes = storyRoutesByName.get(beh.target) ?? [];
    const usesPdp = storyRoutes.some(r => r.authz?.mode !== 'public' && r.authz?.mode === 'external-pdp');
    const coreLines = [
      `// @ProvenanceId(interfaces:http:${beh.target})`,
      `package ${packageName}.interfaces.http`,
      '',
      `import ${packageName}.application.authz.{AuthContext, PrincipalBinding}`,
      `import ${packageName}.application.connectors.{AggregateCommandRefusedException, DispatchContext}`,
      `import ${packageName}.application.services.{${pascal}EffectsPort, ${pascal}ExternPorts, ${pascal}Handler, ${pascal}Request}`,
      `import ${packageName}.interfaces.api.{${[
        ...(usesPdp ? ['AuthorizationPort', 'AuthzDecisionQuery', 'AuthzEntitlement', 'AuthzResource', 'Principal'] : []),
        'HttpResponse',
        'HttpStatusMapper',
        'OkReceipt',
      ].join(', ')}}`,
      '',
      `/** Framework-free HTTP core of the Play adapter for story ${beh.target}: everything after authn/authz and snapshot loading. */`,
      `final class ${pascal}Controller(handler: ${pascal}Handler, externs: ${pascal}ExternPorts, effects: ${pascal}EffectsPort${usesPdp ? ', pdp: AuthorizationPort' : ''}) {`,
      '',
      '  def handle(operation: String, rawPayload: Map[String, Any], snap: Map[String, Any], ctx: Option[AuthContext]): HttpResponse = {',
      '    val principal: Option[Map[String, Any]] = ctx.map(PrincipalBinding.toRequestPrincipal)',
      '    operation match {',
    ];
    for (const r of storyRoutes) {
      const isPublic = r.authz?.mode === 'public';
      const isExternalPdp = !isPublic && r.authz?.mode === 'external-pdp';
      const ownerField = r.authz?.resource?.ownerField ?? null;
      const ownerKey = r.authz?.resource?.ownerPrincipalKey ?? 'id';
      const entitlements = !isPublic ? (r.authz?.requiresEntitlement ?? []) : [];
      const rowScope = !isPublic && r.rowScope?.kind && r.rowScope.kind !== 'global' && r.rowScope.matchField ? r.rowScope : null;
      const dispatchCall = `${JSON.stringify(r.operation)}, rawPayload, snap, principal, ctx${
        rowScope ? `, Some((${JSON.stringify(rowScope.matchField)}, ${JSON.stringify(rowScope.principalKey ?? 'id')}))` : ', None'
      }`;
      coreLines.push(`      case ${JSON.stringify(r.operation)} =>`);
      const checkOwner = !isPublic && Boolean(ownerField);
      if (isExternalPdp || checkOwner || entitlements.length > 0) {
        let indent = 8;
        coreLines.push(`${' '.repeat(indent)}val c: AuthContext = ctx.getOrElse(AuthContext("anonymous", Seq.empty, None))`);
        if (isExternalPdp) {
          const optStr = v => (v ? `Some(${JSON.stringify(v)})` : 'None');
          const pdpResExpr = r.authz?.resource?.type
            ? `Some(AuthzResource(resourceType = ${JSON.stringify(r.authz.resource.type)}, ownerField = ${ownerField ? `Some(${JSON.stringify(ownerField)})` : 'None'}, ownerId = ${ownerField ? `snap.get(${JSON.stringify(ownerField)}).map(_.toString)` : 'None'}))`
            : 'None';
          const pdpEntsExpr = entitlements.length > 0
            ? `Seq(${entitlements.map(e => `AuthzEntitlement(code = ${JSON.stringify(e.code)}, matchParam = ${e.matchParam ? `Some(${JSON.stringify(e.matchParam)})` : 'None'})`).join(', ')})`
            : 'Seq.empty';
          const pad = ' '.repeat(indent);
          coreLines.push(
            `${pad}val pdpPrincipal = Principal(id = c.userId, roles = c.roles.toSet, tenantId = c.tenantId, attributes = c.attributes, entitlements = c.entitlements)`,
            `${pad}val pdpQuery = AuthzDecisionQuery(principal = pdpPrincipal, callerKind = ${JSON.stringify(r.callerKind ?? 'user')}, action = ${JSON.stringify(r.authz?.action ?? r.operation)}, scope = ${optStr(r.authz?.scope)}, policyRef = ${optStr(r.authz?.policyRef)}, context = rawPayload ++ snap, resource = ${pdpResExpr}, entitlements = ${pdpEntsExpr})`,
            `${pad}if (!pdp.decide(pdpQuery)) {`,
            `${pad}  HttpResponse.error(403, "FORBIDDEN_PDP", "external PDP policy denied access")`,
            `${pad}} else {`,
          );
          indent += 2;
        }
        if (checkOwner) {
          const pad = ' '.repeat(indent);
          coreLines.push(
            `${pad}val expectedOwner = PrincipalBinding.resolve(c, ${JSON.stringify(ownerKey)}).map(_.toString)`,
            `${pad}val actualOwner = snap.get(${JSON.stringify(ownerField)}).map(_.toString)`,
            `${pad}if (expectedOwner.isEmpty || actualOwner.isEmpty || actualOwner != expectedOwner) {`,
            `${pad}  HttpResponse.error(403, "FORBIDDEN_RESOURCE", "resource ownership check failed")`,
            `${pad}} else {`,
          );
          indent += 2;
        }
        if (entitlements.length > 0) {
          const entListExpr = entitlements.map(e => `(${JSON.stringify(e.code)}, ${e.matchParam ? `Some(${JSON.stringify(e.matchParam)})` : 'None'})`).join(', ');
          const pad = ' '.repeat(indent);
          coreLines.push(
            `${pad}val missingEnt = Seq[(String, Option[String])](${entListExpr}).exists { case (code, mp) =>`,
            `${pad}  val mv = mp.flatMap(rawPayload.get).map(_.toString)`,
            `${pad}  !(c.entitlements.contains(code) || mv.exists(v => c.entitlements.contains(s"$code:$v") || c.entitlements.contains(s"$code:*")))`,
            `${pad}}`,
            `${pad}if (missingEnt) {`,
            `${pad}  HttpResponse.error(403, "ENTITLEMENT_REQUIRED", "missing required entitlement")`,
            `${pad}} else {`,
          );
          indent += 2;
        }
        coreLines.push(`${' '.repeat(indent)}dispatch(${dispatchCall})`);
        for (indent -= 2; indent >= 8; indent -= 2) coreLines.push(`${' '.repeat(indent)}}`);
      } else {
        coreLines.push(`        dispatch(${dispatchCall})`);
      }
    }
    coreLines.push(
      '      case other => HttpResponse.error(404, "ROUTE_NOT_FOUND", s"unknown operation $other")',
      '    }',
      '  }',
      '',
      '  private def dispatch(',
      '    operation: String,',
      '    rawPayload: Map[String, Any],',
      '    snap: Map[String, Any],',
      '    principal: Option[Map[String, Any]],',
      '    ctx: Option[AuthContext],',
      '    rowScope: Option[(String, String)]',
      '  ): HttpResponse = {',
      `    val appReq = ${pascal}Request(operation = operation, payload = rawPayload, stateSnapshot = snap, principal = principal)`,
      `    val dispatchEntityId: Option[String] = ${dispatchIdFieldsExpr}.flatMap(k => rawPayload.get(k).map(_.toString).filter(_.nonEmpty)).headOption.orElse(principal.flatMap(_.get("id")).map(_.toString).filter(_.nonEmpty))`,
      '    val handleResult = try {',
      '      DispatchContext.withEntityId(dispatchEntityId) {',
      '        handler.handle(appReq, externs, effects)',
      '      }',
      '    } catch {',
      '      case ex: AggregateCommandRefusedException => Left(ex.error)',
      '    }',
      '    handleResult match {',
      '      case Left(err) =>',
      '        HttpResponse(status = HttpStatusMapper.statusForRejection(err.code), body = Map("ok" -> false, "code" -> err.code, "message" -> err.message))',
      '      case Right(res) =>',
      '        val rowScopeDenied = rowScope.exists { case (matchField, principalKey) =>',
      '          res.view.nonEmpty && {',
      '            val exp = ctx.flatMap(c => PrincipalBinding.resolve(c, principalKey)).map(_.toString)',
      '            val act = res.view.get(matchField).map(_.toString)',
      '            exp.isEmpty || act.isEmpty || act != exp',
      '          }',
      '        }',
      '        if (rowScopeDenied) HttpResponse.error(403, "FORBIDDEN_ROW_SCOPE", "row scope mismatch")',
      '        else HttpResponse(200, scala.collection.immutable.ListMap("ok" -> true, "receipt" -> OkReceipt(id = res.ruleId, ruleId = res.ruleId), "response" -> res.response, "view" -> res.view))',
      '    }',
      '  }',
      '}',
      '',
    );
    out[`app/${pkgDir}/interfaces/http/${pascal}Controller.scala`] = coreLines.join('\n');
  }

  // 4. infrastructure/persistence/InMemoryStore.scala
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

  // 5. infrastructure/connectors/DefaultOutboundConnectors.scala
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
    // op -> aggregates whose state the rule reads through its own expressions (guards, responses, dispatch payloads).
    const snapshotReads = new Map();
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
        // A response or a dispatch payload built from state needs the same snapshots as a guard on state. Only an alias
        // truth declares for an aggregate counts here: `view.<field>` names a read model, never aggregate state.
        for (const act of rule.actions ?? []) {
          const actionRefs = new Map();
          collectMemberRefs(act, actionRefs);
          for (const [alias, props] of actionRefs.entries()) {
            if (paramSet.has(alias) || props.size === 0) continue;
            if (![...aggDeclaredAliasSets.values()].some(declared => declared.has(alias))) continue;
            if (!memberRefs.has(alias)) memberRefs.set(alias, new Set());
            for (const p of props) memberRefs.get(alias).add(p);
          }
        }
        for (const [alias, props] of memberRefs.entries()) {
          if (paramSet.has(alias) || alias === 'payload' || alias === 'principal' || alias === 'state' || alias === 'event') continue;
          if (props.size === 0) continue;
          for (const [aggName, stateFields] of aggStateFieldSets.entries()) {
            const declaredAliases = aggDeclaredAliasSets.get(aggName) ?? new Set();
            const allPropsMatch = [...props].every(prop => stateFields.has(prop));
            if (declaredAliases.has(alias) || (allPropsMatch && stateFields.size > 0)) {
              if (!aggAliases.has(aggName)) aggAliases.set(aggName, new Set([toCamel(aggName)]));
              aggAliases.get(aggName).add(alias);
              // Read through the rule's own expressions (not merely dispatched to): the snapshot is what the rule sees.
              if (!snapshotReads.has(opName)) snapshotReads.set(opName, new Set());
              snapshotReads.get(opName).add(aggName);
            }
          }
        }
      }
    }
    // An operation that reads an aggregate addresses it through a parameter carrying that aggregate's identity. When
    // none does, the generated provider falls back to the caller's own principal id — or loads nothing for a system
    // caller — and a guard silently judges the wrong (or an empty) snapshot. Say so instead of letting it pass.
    snapshotDiagnostics.length = 0;
    for (const [opName, aggNames] of snapshotReads) {
      const params = portOpParamSets.get(opName) ?? new Set();
      for (const aggName of aggNames) {
        const agg = aggsWithCmds.find(a => a.name === aggName);
        const idField = agg?.idField || 'id';
        if (![idField, 'entityId', 'id'].some(k => params.has(k))) {
          snapshotDiagnostics.push({
            severity: 'warning',
            code: 'V2_SNAPSHOT_IDENTITY_UNBOUND',
            message: `operation "${opName}" reads the state of aggregate "${aggName}" (identity field "${idField}") but none of its parameters carries that identity; the server snapshot falls back to the caller's principal id (empty for a system caller). Name the identity parameter "${idField}" on the operation.`,
          });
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

  return { files: out, diagnostics: snapshotDiagnostics };
}
