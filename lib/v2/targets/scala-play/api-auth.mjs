// API & Auth-Core Play Controller Bridge for scala-cqrs-play-service@2 — the generator's SINGLE HTTP adapter.
// Every business route is served by exactly one chain:
//   conf/routes -> controllers.<Story>PlayController (Play shell: authn/authz via the Endpoint DSL, payload plumbing,
//   server snapshot loading) -> interfaces.http.<Story>Controller (framework-free core: external PDP, resource
//   ownership, entitlements, dispatch, rowScope, response envelope) -> application handler.
// /health is the only non-business route. No second routing/authn implementation is emitted any more: the onion
// router, the Play-to-onion bridge, the onion bootstrap module were removed so that "route" and "wiring" have exactly
// one meaning (see lib/v2/targets/scala-play/interfaces-authz-play.mjs).
// The GetState API (GET /api/v1/<ctx>/aggregates/<agg>/:id, identity parameter always `id`) is opt-in through truth
// `stateApi` and follows the same chain: controllers.AggregateStatePlayController (gate + the typed
// <Agg>Protocol.GetState ask) -> interfaces.http.AggregateStateController (framework-free core). Nothing of it is
// emitted, and conf/routes carries no state route, unless truth opts in.
//   - #36 command-endpoint-dsl       -> infrastructure/api/{CommandDsl,AuthEndpointDsl}.scala (ApiError, Endpoint, IdGuard, InstantGuard)
//   - #35 http-controller            -> controllers/{<Story>PlayController,HealthController,HttpContract}.scala
//   - #34 aggregate-state-controller -> controllers/AggregateStatePlayController + interfaces/http/AggregateStateController (opt-in)
//   - #37 routes                     -> conf/routes (Play HTTP route table mounting PlayController + health)
import { resolveRuntimeProfile } from '../../../runtime-profile.mjs';
import { deriveStateApiRoutes, deriveStoryHttpRoutes, hasExternalPdpRoute, toCamel, toPascal } from '../../codegen/onion-routes.mjs';
import { hasHttpApiDeclaration } from '../../codegen/http-api-declaration.mjs';
import {
  emitPostgresAuthority,
  emitPostgresAuthoritySql,
  emitPostgresDispatcherReferenceConf,
  emitRocketMqOutbox,
  pgContextIdentifiers,
} from './postgres-authority.mjs';
import { buildAuthCoreEndpointCall } from './endpoint-authz-spec.mjs';
import { emitAggregateStateApi } from './aggregate-state-api.mjs';

// The authn/authz contract of a route and the Endpoint DSL call enforcing it live in endpoint-authz-spec.mjs and are
// re-exported here for the locked HTTP oracle and the tools.
export { buildEndpointAuthzSpec } from './endpoint-authz-spec.mjs';

function emitPostgresAuthorityFiles(canonicalV2, packageName, pkgDir, files) {
  if (canonicalV2.structures?.writeAuthority !== 'postgres-outbox') return;
  const { slug } = pgContextIdentifiers(canonicalV2);
  files[`app/${pkgDir}/infrastructure/persistence/PgAuthority.scala`] = emitPostgresAuthority(canonicalV2, packageName);
  files[`conf/evolutions/postgres/001_${slug}_authority.sql`] = emitPostgresAuthoritySql(canonicalV2);
  files['conf/reference.conf'] = emitPostgresDispatcherReferenceConf(canonicalV2);
  if (canonicalV2.structures?.outboxTopic) {
    files[`app/${pkgDir}/infrastructure/persistence/RocketMqOutbox.scala`] = emitRocketMqOutbox(
      canonicalV2,
      packageName,
      canonicalV2.structures.outboxTopic,
    );
  }
}

function renderServerSnapshotFiles({ packageName, docId, postgres }) {
  const provider = [
    `// @knowledge source:${docId}#/service/server-snapshot-provider`,
    `package ${packageName}.infrastructure.api`,
    '',
    'import scala.concurrent.Future',
    '',
    '/** Server-trusted snapshot loader resolving aggregate/read-model state on the server.',
    '  * Client HTTP payloads must NEVER supply `stateSnapshot` directly. */',
    'trait ServerSnapshotProvider {',
    ...(postgres
      ? [
          '  /** Execute the handler synchronously inside a PostgreSQL transaction on PgAuthority.jdbcExecutor. */',
          '  def within[A](operation: String, payload: Map[String, Any], principal: Option[Map[String, Any]])(handle: Map[String, Any] => Either[ApiError, A]): Future[Either[ApiError, A]] = Future.failed(new IllegalStateException("PostgreSQL transaction provider required"))',
        ]
      : []),
    '  def load(operation: String, payload: Map[String, Any], principal: Option[Map[String, Any]]): Future[Map[String, Any]]',
    '}',
    '',
    'object DefaultServerSnapshotProvider extends ServerSnapshotProvider {',
    '  override def load(operation: String, payload: Map[String, Any], principal: Option[Map[String, Any]]): Future[Map[String, Any]] =',
    '    Future.successful(Map.empty)',
    '}',
    '',
  ].join('\n');

  const impl = [
    '// Handwritten server-side trusted snapshot loader isolation zone for Play controllers.',
    '// Query aggregate/read-model repositories here based on `operation`, bound `payload`, and `principal`.',
    ...(postgres
      ? [
          '// With writeAuthority=postgres-outbox, override `within[A]` using `db.transaction` on `db.jdbcExecutor`',
          '// so snapshot loading and PgSession-backed aggregate mutations commit or roll back atomically.',
        ]
      : []),
    '// truthsrc generate-v2 will NEVER overwrite this file once created.',
    `package ${packageName}.infrastructure.api`,
    '',
    'import javax.inject.{Inject, Singleton}',
    'import scala.concurrent.Future',
    ...(postgres ? [`import ${packageName}.infrastructure.persistence.PgAuthority`] : []),
    '',
    '@Singleton',
    postgres
      ? 'final class ServerSnapshotProviderImpl @Inject()(db: PgAuthority) extends ServerSnapshotProvider {'
      : 'final class ServerSnapshotProviderImpl @Inject()() extends ServerSnapshotProvider {',
    '  // @cloze:start(server-snapshot-provider)',
    ...(postgres
      ? [
          '  override def within[A](operation: String, payload: Map[String, Any], principal: Option[Map[String, Any]])(handle: Map[String, Any] => Either[ApiError, A]): Future[Either[ApiError, A]] =',
          `    throw new UnsupportedOperationException(${JSON.stringify('CLOZE_NOT_IMPLEMENTED: server-snapshot-provider')})`,
          '',
        ]
      : []),
    '  override def load(operation: String, payload: Map[String, Any], principal: Option[Map[String, Any]]): Future[Map[String, Any]] =',
    `    throw new UnsupportedOperationException(${JSON.stringify('CLOZE_NOT_IMPLEMENTED: server-snapshot-provider')})`,
    '  // @cloze:end(server-snapshot-provider)',
    '}',
    '',
  ].join('\n');

  const authzImpl = [
    `// @knowledge source:${docId}#/service/authorization-port`,
    `package ${packageName}.infrastructure.api`,
    '',
    'import javax.inject.{Inject, Singleton}',
    `import ${packageName}.interfaces.api.{AuthorizationPort, AuthzDecisionQuery}`,
    '',
    '/** Default fail-closed external PDP adapter; replace with real policy engine client for external-pdp routes. */',
    '@Singleton',
    'final class AuthorizationPortImpl @Inject()() extends AuthorizationPort {',
    '  override def decide(query: AuthzDecisionQuery): Boolean = false',
    '}',
    '',
  ].join('\n');

  return { provider, impl, authzImpl };
}

function renderSharedApiInfrastructure({ packageName, docId, rp, canonicalV2, context, totalRouteCount }) {
  const pkgDir = packageName.split('.').join('/');
  const files = {};

  files[`app/${pkgDir}/infrastructure/api/AuthEndpointDsl.scala`] = [
    `// @knowledge source:${docId}#/service/auth-endpoint-dsl`,
    `package ${packageName}.infrastructure.api`,
    '',
    'import javax.inject.{Inject, Singleton}',
    `import ${packageName}.application.authz.{AuthContext, EndpointAuthz, EndpointAuthzSpec, EndpointDenial}`,
    'import play.api.libs.json.{JsValue, Json, OWrites, Reads, Writes}',
    'import play.api.mvc.{AbstractController, Action, AnyContent, ControllerComponents, Request, Result}',
    'import scala.concurrent.{ExecutionContext, Future}',
    '',
    'final case class ApiError(status: Int, code: String, message: String)',
    'object ApiError {',
    '  def badRequest(msg: String): ApiError = ApiError(400, "BAD_REQUEST", msg)',
    '  def unauthorized(msg: String): ApiError = ApiError(401, "NOT_AUTHENTICATED", msg)',
    '  def forbidden(msg: String): ApiError = ApiError(403, "NOT_AUTHORIZED", msg)',
    '  def notFound(msg: String): ApiError = ApiError(404, "NOT_FOUND", msg)',
    '  implicit val writes: OWrites[ApiError] = Json.writes[ApiError]',
    '}',
    '',
    '/** Play Endpoint DSL trusting gateway-injected X-User-Id / X-Roles / X-Tenant-Id headers.',
    '  * Deploy strictly behind an authenticating API Gateway / BFF; never expose directly to untrusted public traffic.',
    '  * Every builder routes its decision through the pure EndpointAuthz.decide, so production and the locked HTTP',
    '  * oracle enforce one shared fail-closed gate. */',
    '@Singleton',
    'final class Endpoint @Inject()(cc: ControllerComponents)(implicit ec: ExecutionContext) extends AbstractController(cc) {',
    '',
    '  // Play-compatible Csrf-Token gate: unsafe authenticated methods require the header.',
    '  private def csrfAllows(req: Request[AnyContent]): Boolean = req.headers.get("Csrf-Token").isDefined',
    '',
    '  /** Resolve the caller from gateway headers; None only when auth is required and X-User-Id is missing. */',
    '  private def parseContext(req: Request[AnyContent], requireAuth: Boolean): Option[AuthContext] = {',
    '    val userOpt = req.headers.get("X-User-Id").map(_.trim).filter(_.nonEmpty)',
    '    if (requireAuth && userOpt.isEmpty) {',
    '      None',
    '    } else {',
    '      val roles = req.headers.get("X-Roles").toSeq.flatMap(_.split(",")).map(_.trim).filter(_.nonEmpty)',
    '      val tenantOpt = req.headers.get("X-Tenant-Id").map(_.trim).filter(_.nonEmpty)',
    '      val entitlements = req.headers.get("X-Entitlements").toSeq.flatMap(_.split(",")).map(_.trim).filter(_.nonEmpty).toSet',
    '      val attributes = req.headers.toSimpleMap.collect {',
    '        case (k, v) if k.toLowerCase.startsWith("x-principal-attr-") && v.trim.nonEmpty =>',
    '          k.substring("x-principal-attr-".length) -> v.trim',
    '      }',
    '      Some(AuthContext(userOpt.getOrElse("anonymous"), roles, tenantOpt, entitlements, attributes))',
    '    }',
    '  }',
    '',
    '  private def render(denied: EndpointDenial): Result =',
    '    Status(denied.status)(Json.obj("ok" -> false, "code" -> denied.code, "message" -> denied.message))',
    '',
    '  private def foldResult[R: Writes](res: Future[Either[ApiError, R]]) = {',
    '    res.map {',
    '      case Left(err) => Status(err.status)(Json.obj("ok" -> false, "code" -> err.code, "message" -> err.message))',
    '      case Right(ok) => Ok(Json.toJson(ok))',
    '    }',
    '  }',
    '',
    '  /** Single authn/authz gate: resolve the caller, then apply the pure decision shared with the locked HTTP oracle. */',
    '  private def gate(req: Request[AnyContent], spec: EndpointAuthzSpec): Either[Result, AuthContext] = {',
    '    val caller = parseContext(req, spec.requireAuth)',
    '    EndpointAuthz.decide(spec, caller, csrfAllows(req)) match {',
    '      case Some(denied) => Left(render(denied))',
    '      case None         => caller.toRight(render(EndpointDenial(401, "UNAUTHENTICATED", "missing caller")))',
    '    }',
    '  }',
    '',
    '  private def read[R: Writes](spec: EndpointAuthzSpec, fn: (AuthContext, Request[AnyContent]) => Future[Either[ApiError, R]]): Action[AnyContent] =',
    '    Action.async { req =>',
    '      gate(req, spec.copy(requireCsrf = false)) match {',
    '        case Left(denied) => Future.successful(denied)',
    '        case Right(ctx)   => foldResult(fn(ctx, req))',
    '      }',
    '    }',
    '',
    '  private def write[A, R](spec: EndpointAuthzSpec, fn: (AuthContext, Request[AnyContent], A) => Future[Either[ApiError, R]])(implicit reads: Reads[A], writes: Writes[R]): Action[AnyContent] =',
    '    Action.async { req =>',
    '      gate(req, spec.copy(requireCsrf = true)) match {',
    '        case Left(denied) => Future.successful(denied)',
    '        case Right(ctx)   =>',
    '          req.body.asJson.getOrElse(Json.obj()).validate[A].asEither match {',
    '            case Left(errs) => Future.successful(BadRequest(Json.obj("ok" -> false, "code" -> "INVALID_JSON", "message" -> errs.toString)))',
    '            case Right(payload) => foldResult(fn(ctx, req, payload))',
    '          }',
    '      }',
    '    }',
    '',
    '  final class AuthedReadBuilder(spec: EndpointAuthzSpec) {',
    '    def apply[R: Writes](fn: (AuthContext, Request[AnyContent]) => Future[Either[ApiError, R]]): Action[AnyContent] = read(spec, fn)',
    '  }',
    '',
    '  final class AuthedWriteBuilder[A](spec: EndpointAuthzSpec) {',
    '    def withRequest[R](fn: (AuthContext, Request[AnyContent], A) => Future[Either[ApiError, R]])(implicit reads: Reads[A], writes: Writes[R]): Action[AnyContent] = write(spec, fn)',
    '    def apply[R](fn: (AuthContext, A) => Future[Either[ApiError, R]])(implicit reads: Reads[A], writes: Writes[R]): Action[AnyContent] =',
    '      write(spec, (ctx: AuthContext, _: Request[AnyContent], payload: A) => fn(ctx, payload))',
    '  }',
    '',
    '  final class AnonymousReadBuilder {',
    '    def apply[R](fn: Request[AnyContent] => Future[Either[ApiError, R]])(implicit writes: Writes[R]): Action[AnyContent] =',
    '      Action.async { req => foldResult(fn(req)) }',
    '  }',
    '',
    '  final class AnonymousWriteBuilder[A] {',
    '    private val anonymous = EndpointAuthzSpec(requireAuth = false, requireTenant = false, allowedRoles = Seq.empty, requireCsrf = false)',
    '    def apply[R](fn: (Request[AnyContent], A) => Future[Either[ApiError, R]])(implicit reads: Reads[A], writes: Writes[R]): Action[AnyContent] =',
    '      write(anonymous, (_: AuthContext, req: Request[AnyContent], payload: A) => fn(req, payload))',
    '  }',
    '',
    '  object global {',
    '    def read(roles: String*): AuthedReadBuilder = new AuthedReadBuilder(EndpointAuthzSpec(requireAuth = true, requireTenant = false, allowedRoles = roles, requireCsrf = false))',
    '    def write[A](roles: String*): AuthedWriteBuilder[A] = new AuthedWriteBuilder[A](EndpointAuthzSpec(requireAuth = true, requireTenant = false, allowedRoles = roles, requireCsrf = true))',
    '  }',
    '',
    '  object tenant {',
    '    def read(roles: String*): AuthedReadBuilder = new AuthedReadBuilder(EndpointAuthzSpec(requireAuth = true, requireTenant = true, allowedRoles = roles, requireCsrf = false))',
    '    def write[A](roles: String*): AuthedWriteBuilder[A] = new AuthedWriteBuilder[A](EndpointAuthzSpec(requireAuth = true, requireTenant = true, allowedRoles = roles, requireCsrf = true))',
    '  }',
    '',
    '  object anonymous {',
    '    def read: AnonymousReadBuilder = new AnonymousReadBuilder()',
    '    def write[A]: AnonymousWriteBuilder[A] = new AnonymousWriteBuilder[A]()',
    '  }',
    '}',
    '',
  ].join('\n');

  files[`app/${pkgDir}/infrastructure/api/CommandDsl.scala`] = [
    `// @knowledge source:${docId}#/service`,
    `package ${packageName}.infrastructure.api`,
    '',
    'import java.time.Instant',
    'import java.util.UUID',
    `import ${rp.commonPackage}.Id`,
    'import play.api.libs.json.{Json, JsValue, OWrites, Writes}',
    'import scala.util.Try',
    '',
    'final case class ViewItem(id: String, data: JsValue)',
    'object ViewItem {',
    '  implicit val writes: OWrites[ViewItem] = Json.writes[ViewItem]',
    '}',
    '',
    'final case class ViewListDto[T](items: Seq[T], page: Int, pageSize: Int, total: Long)',
    'object ViewListDto {',
    '  implicit def writes[T: Writes]: OWrites[ViewListDto[T]] = Json.writes[ViewListDto[T]]',
    '}',
    '',
    'object IdGuard {',
    '  def parse(raw: String, field: String = "id"): Either[ApiError, String] = {',
    '    val trimmed = Option(raw).map(_.trim).getOrElse("")',
    '    if (trimmed.isEmpty) Left(ApiError.badRequest(s"$field must not be blank"))',
    '    else Right(trimmed)',
    '  }',
    '',
    '  def parseUuid(raw: String, field: String = "id"): Either[ApiError, UUID] =',
    '    Try(Id.of(raw)).toEither.left.map(_ => ApiError.badRequest(s"invalid UUID $field: $raw"))',
    '}',
    '',
    'object InstantGuard {',
    '  def parse(raw: String, field: String = "timestamp"): Either[ApiError, Instant] =',
    '    Try(Instant.parse(raw)).toEither.left.map(_ => ApiError.badRequest(s"invalid ISO-8601 $field: $raw"))',
    '}',
    '',
  ].join('\n');

  files['app/controllers/HttpContract.scala'] = [
    `// @knowledge source:${docId}#/service/http-contract`,
    'package controllers',
    '',
    `import ${packageName}.application.authz.EndpointDenial`,
    `import ${packageName}.infrastructure.api.ApiError`,
    `import ${packageName}.interfaces.api.{HttpResponse, QueryParamCoercer}`,
    'import play.api.libs.json.{JsArray, JsBoolean, JsNull, JsNumber, JsObject, JsString, JsValue}',
    '',
    '/** JSON bridge of the single HTTP adapter: Play bodies in, framework-free HttpResponse out. */',
    'object ApiJson {',
    '  def toAny(v: JsValue): Any = v match {',
    '    case JsString(s)    => s',
    '    case JsNumber(n)    => if (n.isValidLong) n.toLongExact else n',
    '    case b: JsBoolean   => b.value',
    '    case obj: JsObject  => toMap(obj)',
    '    case arr: JsArray   => arr.value.map(toAny).toVector',
    '    case JsNull         => null',
    '  }',
    '',
    '  def toMap(js: JsObject): Map[String, Any] =',
    '    js.value.map { case (k, v) => k -> toAny(v) }.toMap',
    '',
    '  /** Coerced single-value query parameters (multi-valued keys become a Vector of coerced values). */',
    '  def queryPayload(queryString: Map[String, Seq[String]], queryTypes: Map[String, String]): Map[String, Any] =',
    '    queryString.collect {',
    '      case (k, Seq(single)) => k -> QueryParamCoercer.coerce(Map(k -> single), queryTypes).apply(k)',
    '      case (k, many) if many.nonEmpty => k -> many.map(x => QueryParamCoercer.coerce(Map(k -> x), queryTypes).apply(k)).toVector',
    '    }',
    '',
    '  def toJsValue(v: Any): JsValue = v match {',
    '    case null               => JsNull',
    '    case s: String          => JsString(s)',
    '    case b: Boolean         => JsBoolean(b)',
    '    case n: Int             => JsNumber(BigDecimal(n))',
    '    case n: Long            => JsNumber(BigDecimal(n))',
    '    case n: BigDecimal      => JsNumber(n)',
    '    case Some(inner)        => toJsValue(inner)',
    '    case None               => JsNull',
    '    case m: Map[_, _]       => JsObject(m.map { case (k, vv) => k.toString -> toJsValue(vv) }.toSeq)',
    '    case seq: Iterable[_]   => JsArray(seq.map(toJsValue).toSeq)',
    '    case p: Product         => JsObject(p.productElementNames.zip(p.productIterator).map { case (k, vv) => k -> toJsValue(vv) }.toSeq)',
    '    case other              => JsString(other.toString)',
    '  }',
    '',
    '  def toApiError(denied: EndpointDenial): ApiError = ApiError(denied.status, denied.code, denied.message)',
    '',
    '  /** A 200 answer keeps its envelope; every other status becomes an ApiError (fail-closed; rolls back a PG transaction). */',
    '  def fromHttpResponse(resp: HttpResponse): Either[ApiError, JsObject] =',
    '    if (resp.status == 200) Right(JsObject(resp.body.toSeq.map { case (k, v) => k -> toJsValue(v) }))',
    '    else Left(ApiError(resp.status, resp.body.get("code").map(_.toString).getOrElse(""), resp.body.get("message").map(_.toString).getOrElse("")))',
    '}',
    '',
  ].join('\n');

  files['app/controllers/HealthController.scala'] = [
    `// @knowledge source:${docId}#/service/health`,
    'package controllers',
    '',
    'import javax.inject.{Inject, Singleton}',
    `import ${packageName}.interfaces.api.ServiceHealth`,
    'import play.api.mvc.{AbstractController, Action, AnyContent, ControllerComponents}',
    '',
    '/** Liveness entry of the single HTTP adapter (GET /health). */',
    '@Singleton',
    'final class HealthController @Inject()(cc: ControllerComponents) extends AbstractController(cc) {',
    '  def health: Action[AnyContent] = Action { _ =>',
    `    val resp = ServiceHealth.report(${JSON.stringify(canonicalV2.system)}, ${JSON.stringify(context)}, ${totalRouteCount})`,
    '    Status(resp.status)(ApiJson.toJsValue(resp.body))',
    '  }',
    '}',
    '',
  ].join('\n');

  return files;
}

function collectForbiddenFields(beh, storyStruct) {
  const forbiddenFields = new Set(['stateSnapshot']);
  for (const ax of beh.axioms ?? []) {
    const supplyActions = (ax.actions ?? []).filter(act => act.kind === 'supply' && act.modality === 'SHALL_NOT');
    for (const act of supplyActions) {
      for (const f of act.fields ?? []) forbiddenFields.add(f);
    }
  }
  for (const f of storyStruct?.callerContract?.forbiddenUntrustedFields ?? []) {
    forbiddenFields.add(f);
  }
  return forbiddenFields;
}

function formatRouteActionHeader(isRead, isPublic, actionName, endpointExpr) {
  if (isRead) return `  def ${actionName}(): Action[AnyContent] = ${endpointExpr} { ${isPublic ? 'req' : '(ctx, req)'} =>`;
  if (isPublic) return `  def ${actionName}(): Action[AnyContent] = ${endpointExpr} { (req, body) =>`;
  return `  def ${actionName}(): Action[AnyContent] = ${endpointExpr}.withRequest { (ctx, req, body) =>`;
}

function appendRouteAction(lines, { r, actionName, docId, forbiddenScalaExpr }) {
  const endpointExpr = buildAuthCoreEndpointCall(r);
  const isPublic = r.authz?.mode === 'public';
  const isRead = r.method === 'GET';
  const roles = r.authz?.allowedRoles ?? [];
  let rolesDoc = isPublic ? 'public' : 'authenticated';
  if (roles.length > 0) rolesDoc = `roles=[${roles.join(', ')}]`;
  const bindBindings = isPublic ? [] : (r.authz?.bindPrincipal ?? []);
  const stripKeysExpr = bindBindings.length > 0
    ? `(${forbiddenScalaExpr} ++ Set(${bindBindings.map(b => JSON.stringify(b.param)).join(', ')}))`
    : forbiddenScalaExpr;
  const qTypeEntries = Object.entries(r.queryParamTypes ?? {}).map(([k, v]) => `${JSON.stringify(k)} -> ${JSON.stringify(v)}`);
  const qTypesExpr = qTypeEntries.length > 0 ? `Map[String, String](${qTypeEntries.join(', ')})` : 'Map.empty[String, String]';
  const operationLit = JSON.stringify(r.operation);

  lines.push(`  // @knowledge source:${docId}#/ports/${r.portName}/${r.opName}`);
  lines.push(`  /** ${r.method} ${r.path} — authz: ${r.authz?.mode ?? 'rbac'} (${rolesDoc}, scope=${r.authz?.scope ?? 'global'}) */`);

  const payloadSource = isRead
    ? 'ApiJson.queryPayload(req.queryString, queryTypes)'
    : '(ApiJson.queryPayload(req.queryString, queryTypes) ++ ApiJson.toMap(body))';
  lines.push(formatRouteActionHeader(isRead, isPublic, actionName, endpointExpr));
  lines.push(`    val queryTypes: Map[String, String] = ${qTypesExpr}`);
  if (bindBindings.length > 0) {
    lines.push(`    val sanitized: Map[String, Any] = ${payloadSource} -- ${stripKeysExpr}`);
    emitPrincipalBinding(lines, bindBindings, operationLit);
  } else {
    lines.push(`    val rawPayload: Map[String, Any] = ${payloadSource} -- ${stripKeysExpr}`);
    lines.push(`    serve(${operationLit}, rawPayload, ${isPublic ? 'None' : 'Some(ctx)'})`);
  }
  lines.push('  }');
  lines.push('');
}

function renderStoryPlayController({ beh, storyStruct, storyRoutes, packageName, docId, postgres, routeLines }) {
  const storyName = beh.target;
  const pascal = toPascal(storyName);
  const coveredUcs = Array.isArray(storyStruct?.coversUseCases) ? storyStruct.coversUseCases : [];
  const usesPdp = storyRoutes.some(r => r.authz?.mode === 'external-pdp');
  const forbiddenScalaExpr = `Set(${[...collectForbiddenFields(beh, storyStruct)].map(f => JSON.stringify(f)).join(', ')})`;
  const ctrlName = `${pascal}PlayController`;

  const lines = [
    `// @knowledge source:${docId}#/stories/${storyName}`,
    ...coveredUcs.map(ucId => `// @knowledge source:${docId}#/useCases/${ucId}`),
    'package controllers',
    '',
    'import javax.inject.{Inject, Singleton}',
    `import ${packageName}.application.authz.{AuthContext, PrincipalBinding}`,
    `import ${packageName}.application.services.{${pascal}EffectsPort, ${pascal}ExternPorts, ${pascal}Handler}`,
    `import ${packageName}.infrastructure.api.{ApiError, Endpoint, ServerSnapshotProvider}`,
    ...(usesPdp ? [`import ${packageName}.interfaces.api.AuthorizationPort`] : []),
    `import ${packageName}.interfaces.http.${pascal}Controller`,
    'import play.api.libs.json.JsObject',
    'import play.api.mvc.{AbstractController, Action, AnyContent, ControllerComponents}',
    'import scala.concurrent.{ExecutionContext, Future}',
    '',
    '@Singleton',
    `final class ${ctrlName} @Inject()(`,
    '  cc: ControllerComponents,',
    '  api: Endpoint,',
    `  handler: ${pascal}Handler,`,
    `  externs: ${pascal}ExternPorts,`,
    `  effects: ${pascal}EffectsPort,`,
    '  snapshots: ServerSnapshotProvider,',
    ...(usesPdp ? ['  pdp: AuthorizationPort'] : []),
    ')(implicit ec: ExecutionContext) extends AbstractController(cc) {',
    '',
    '  // Framework-free HTTP core (interfaces layer): external PDP, ownership, entitlements, dispatch, rowScope and the response envelope.',
    `  private val core: ${pascal}Controller = new ${pascal}Controller(handler, externs, effects${usesPdp ? ', pdp' : ''})`,
    '',
    '  /** Load the server-trusted snapshot, then hand over to the framework-free HTTP core. */',
    '  private def serve(operation: String, rawPayload: Map[String, Any], ctx: Option[AuthContext]): Future[Either[ApiError, JsObject]] =',
    postgres
      ? '    snapshots.within[JsObject](operation, rawPayload, ctx.map(PrincipalBinding.toRequestPrincipal)) { snap => ApiJson.fromHttpResponse(core.handle(operation, rawPayload, snap, ctx)) }'
      : '    snapshots.load(operation, rawPayload, ctx.map(PrincipalBinding.toRequestPrincipal)).map { snap => ApiJson.fromHttpResponse(core.handle(operation, rawPayload, snap, ctx)) }',
    '',
  ];

  const seenActions = new Set();
  for (const r of storyRoutes) {
    const baseAction = toCamel(`${r.portName}${toPascal(r.opName)}`);
    const actionName = seenActions.has(baseAction) ? `${baseAction}_${seenActions.size}` : baseAction;
    seenActions.add(actionName);
    appendRouteAction(lines, { r, actionName, docId, forbiddenScalaExpr });
    routeLines.push(`${r.method.padEnd(7)} ${r.path.padEnd(59)} controllers.${ctrlName}.${actionName}()`);
  }

  lines.push('}', '');
  return { ctrlName, content: lines.join('\n') };
}

function emitStoryPlayControllers({ canonicalV2, appBehaviors, routes, packageName, docId, postgres, files, routeLines, familiesUsed }) {
  const routesByStory = new Map();
  for (const r of routes) {
    if (!routesByStory.has(r.storyName)) routesByStory.set(r.storyName, []);
    routesByStory.get(r.storyName).push(r);
  }
  const storyMap = new Map((canonicalV2.structures?.stories ?? []).map(s => [s.name, s]));
  for (const beh of appBehaviors) {
    const storyRoutes = routesByStory.get(beh.target) ?? [];
    if (storyRoutes.length === 0) continue;
    const { ctrlName, content } = renderStoryPlayController({
      beh,
      storyStruct: storyMap.get(beh.target) ?? null,
      storyRoutes,
      packageName,
      docId,
      postgres,
      routeLines,
    });
    files[`app/controllers/${ctrlName}.scala`] = content;
  }
  if (appBehaviors.length > 0) familiesUsed.push('http-controller');
}

/**
 * Emit #36 CommandDsl, #35 PlayController + HealthController + HttpContract, the opt-in #34 GetState API, and #37 conf/routes.
 */
export function emitV1ApiAuthSuite(canonicalV2, { packageName = 'example.v2', runtimeProfile = null } = {}) {
  const context = canonicalV2.context || canonicalV2.subdomain || 'core';
  const docId = `${canonicalV2.system || 'v2'}/${context}`;
  const rp = resolveRuntimeProfile({ runtimeProfile });
  const pkgDir = packageName.split('.').join('/');
  const appBehaviors = (canonicalV2.behaviors ?? []).filter(b => b.layer === 'application');
  const routes = deriveStoryHttpRoutes(canonicalV2);
  const stateRoutes = deriveStateApiRoutes(canonicalV2);
  const files = {};
  const handwrittenFiles = {};
  const familiesUsed = [];
  const postgres = canonicalV2.structures?.writeAuthority === 'postgres-outbox';

  emitPostgresAuthorityFiles(canonicalV2, packageName, pkgDir, files);

  // Conditional emission (H-28 first slice): no story/stateApi HTTP
  // declaration in truth => no api suite at all. conf/routes stays as
  // an explicit empty table so the Play scaffold shape is unchanged.
  if (!hasHttpApiDeclaration(canonicalV2)) {
    files['conf/routes'] = [
      `# Play HTTP routes for ${canonicalV2.system || 'app'}/${context}`,
      '# No HTTP surface declared in truth (no story routes, no stateApi opt-in):',
      '# api/controller/snapshot suite not emitted (conditional emission, H-28).',
      '',
    ].join('\n');
    familiesUsed.push('routes');
    return { files, handwrittenFiles, familiesUsed };
  }

  const snap = renderServerSnapshotFiles({ packageName, docId, postgres });
  files[`app/${pkgDir}/infrastructure/api/ServerSnapshotProvider.scala`] = snap.provider;
  handwrittenFiles[`handwritten/scala/${pkgDir}/infrastructure/api/ServerSnapshotProviderImpl.scala`] = snap.impl;
  // H-04: the always-false AuthorizationPort stub is conditional emission — only when
  // truth actually declares an external-pdp route (story or GetState; shared predicate
  // with the GeneratedBindingsModule binding). No declaration, no fake stub.
  if (hasExternalPdpRoute(canonicalV2)) {
    handwrittenFiles[`handwritten/scala/${pkgDir}/infrastructure/api/AuthorizationPortImpl.scala`] = snap.authzImpl;
  }

  Object.assign(files, renderSharedApiInfrastructure({
    packageName, docId, rp, canonicalV2, context, totalRouteCount: routes.length + stateRoutes.length,
  }));
  familiesUsed.push('command-endpoint-dsl');

  const stateApi = emitAggregateStateApi(canonicalV2, { packageName, docId, stateRoutes });
  if (stateApi) {
    Object.assign(files, stateApi.files);
    familiesUsed.push(...stateApi.familiesUsed);
  }

  const routeLines = [
    `# Play HTTP routes for ${canonicalV2.system || 'app'}/${context}`,
    '# Single HTTP adapter: business routes -> controllers.<Story>PlayController; liveness -> controllers.HealthController.',
    'GET     /health                                                     controllers.HealthController.health()',
  ];

  emitStoryPlayControllers({ canonicalV2, appBehaviors, routes, packageName, docId, postgres, files, routeLines, familiesUsed });

  if (stateApi) routeLines.push(...stateApi.routeLines);
  files['conf/routes'] = routeLines.join('\n');
  familiesUsed.push('routes');

  return { files, handwrittenFiles, familiesUsed };
}

/** Bind server-trusted principal fields into the payload before any snapshot is loaded (fail closed on a missing source). */
function emitPrincipalBinding(lines, bindBindings, operationLit) {
  const pairsExpr = bindBindings.map(b => `(${JSON.stringify(b.param)}, ${JSON.stringify(b.from)})`).join(', ');
  lines.push(`    PrincipalBinding.bind(ctx, Seq(${pairsExpr}), sanitized) match {`);
  lines.push('      case Left(denied)     => Future.successful(Left(ApiJson.toApiError(denied)))');
  lines.push(`      case Right(rawPayload) => serve(${operationLit}, rawPayload, Some(ctx))`);
  lines.push('    }');
}
