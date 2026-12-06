// GetState API of scala-cqrs-play-service@2 (family #34): opt-in through truth `stateApi`, never emitted by default.
// One route per aggregate, GET /api/v1/<ctx>/aggregates/<agg>/:id — the identity parameter is always `id`.
// Same chain as every business route:
//   controllers.AggregateStatePlayController (Play shell: Endpoint DSL gate + the typed <Agg>Protocol.GetState ask)
//     -> interfaces.http.AggregateStateController (framework-free core: `id` validation, then the truth-declared rule
//        checked on the loaded state — external PDP, ownership, entitlements).
// The ask lives in the shell because the core may not import Akka.
import { toCamel } from '../../codegen/onion-routes.mjs';
import { buildAuthCoreEndpointCall } from './endpoint-authz-spec.mjs';

const SP = ' ';
const indent = (depth, text) => SP.repeat(depth) + text;

function buildStateApiFlags(stateRoutes) {
  const withPdp = stateRoutes.some(r => r.authz?.mode === 'external-pdp');
  const withOwner = stateRoutes.some(r => r.authz?.resource?.ownerField);
  const withEntitlements = stateRoutes.some(r => (r.authz?.requiresEntitlement ?? []).length > 0);
  // The PDP decision names the resource's owner, so the rule carries an owner field as soon as any route uses a PDP.
  const ruleNamesOwner = withOwner || withPdp;
  const hasRule = withPdp || ruleNamesOwner || withEntitlements;
  return { withPdp, withOwner, withEntitlements, ruleNamesOwner, hasRule };
}

function formatStateRouteDoc(r) {
  const roles = (r.authz.allowedRoles ?? []).length > 0 ? ` roles=[${r.authz.allowedRoles.join(', ')}]` : '';
  return `${r.authz.mode}${roles}, scope=${r.authz.scope ?? 'global'}, rule=${r.authzSource}`;
}

function buildStateRuleFields({ withPdp, ruleNamesOwner, withEntitlements }) {
  return [
    ...(withPdp ? ['usesPdp: Boolean', 'action: String', 'scope: Option[String]', 'policyRef: Option[String]'] : []),
    ...(ruleNamesOwner ? ['ownerField: Option[String]', 'ownerPrincipalKey: String'] : []),
    ...(withEntitlements ? ['requiresEntitlement: Seq[(String, Option[String])]'] : []),
  ];
}

function buildStateRuleArgs(r, { withPdp, ruleNamesOwner, withEntitlements }) {
  const args = [];
  if (withPdp) {
    args.push(
      `usesPdp = ${r.authz?.mode === 'external-pdp'}`,
      `action = ${JSON.stringify(r.authz.action)}`,
      `scope = ${r.authz.scope ? `Some(${JSON.stringify(r.authz.scope)})` : 'None'}`,
      `policyRef = ${r.authz.policyRef ? `Some(${JSON.stringify(r.authz.policyRef)})` : 'None'}`,
    );
  }
  if (ruleNamesOwner) {
    args.push(
      `ownerField = ${r.authz?.resource?.ownerField ? `Some(${JSON.stringify(r.authz.resource.ownerField)})` : 'None'}`,
      `ownerPrincipalKey = ${JSON.stringify(r.authz?.resource?.ownerPrincipalKey ?? 'id')}`,
    );
  }
  if (withEntitlements) {
    const ents = (r.authz?.requiresEntitlement ?? [])
      .map(e => `(${JSON.stringify(e.code)}, ${e.matchParam ? `Some(${JSON.stringify(e.matchParam)})` : 'None'})`)
      .join(', ');
    args.push(`requiresEntitlement = Seq(${ents})`);
  }
  return args;
}

function renderStateDenialBranch(stateDenials, okState) {
  if (stateDenials.length === 0) return [indent(10, okState)];
  return [
    indent(10, `if (${stateDenials[0][0]}) {`),
    indent(14, stateDenials[0][1]),
    ...stateDenials.slice(1).flatMap(([cond, err]) => [indent(10, `} else if (${cond}) {`), indent(14, err)]),
    indent(10, '} else {'),
    indent(12, okState),
    indent(10, '}'),
  ];
}

function renderStateCheckLines({ withPdp, withOwner }) {
  const lines = [];
  if (withPdp) {
    lines.push(
      '          val pdpAllowed: Boolean = !rule.usesPdp || pdp.decide(',
      '            AuthzDecisionQuery(',
      '              principal = Principal(id = c.userId, roles = c.roles.toSet, tenantId = c.tenantId, attributes = c.attributes, entitlements = c.entitlements),',
      '              callerKind = "human",',
      '              action = rule.action,',
      '              scope = rule.scope,',
      '              policyRef = rule.policyRef,',
      '              context = body,',
      '              resource = Some(AuthzResource(resourceType = aggregate, ownerField = rule.ownerField, ownerId = rule.ownerField.flatMap(body.get).map(_.toString))),',
      '              entitlements = Seq.empty[AuthzEntitlement]',
      '            )',
      '          )',
    );
  }
  if (withOwner) {
    lines.push(
      '          val ownerAllowed: Boolean = rule.ownerField.isEmpty || {',
      '            val expectedOwner = PrincipalBinding.resolve(c, rule.ownerPrincipalKey).map(_.toString)',
      '            val actualOwner = rule.ownerField.flatMap(body.get).map(_.toString)',
      '            expectedOwner.nonEmpty && actualOwner.nonEmpty && actualOwner == expectedOwner',
      '          }',
    );
  }
  return lines;
}

function renderAggregateStateCore({ packageName, stateRoutes, aggs, flags }) {
  const { withPdp, withOwner, withEntitlements, hasRule } = flags;
  const stateFieldsOf = r => (aggs.get(r.aggregate)?.stateFields ?? aggs.get(r.aggregate)?.state?.fields ?? []).map(f => f.name);
  const ruleFields = buildStateRuleFields(flags);
  // A denial that needs nothing but the caller comes before the aggregate is asked; the ones that judge the loaded
  // state come after it. Each entry is [condition, response], evaluated in order.
  const callerDenials = withEntitlements
    ? [['entitlementMissing', 'HttpResponse.error(403, "ENTITLEMENT_REQUIRED", "missing required entitlement")']]
    : [];
  const stateDenials = [
    ...(withPdp ? [['!pdpAllowed', 'HttpResponse.error(403, "FORBIDDEN_PDP", "external PDP policy denied access")']] : []),
    ...(withOwner ? [['!ownerAllowed', 'HttpResponse.error(403, "FORBIDDEN_RESOURCE", "resource ownership check failed")']] : []),
  ];
  const okState = 'HttpResponse(200, body)';

  return [
    '// @ProvenanceId(interfaces:http:AggregateState)',
    `package ${packageName}.interfaces.http`,
    '',
    'import scala.concurrent.{ExecutionContext, Future}',
    'import scala.util.control.NonFatal',
    `import ${packageName}.application.authz.AuthContext`,
    ...(withOwner ? [`import ${packageName}.application.authz.PrincipalBinding`] : []),
    ...stateRoutes.map(r => `import ${packageName}.domain.entities.${r.aggregate}Entity`),
    `import ${packageName}.interfaces.api.{${[...(withPdp ? ['AuthorizationPort', 'AuthzDecisionQuery', 'AuthzEntitlement', 'AuthzResource', 'Principal'] : []), 'HttpResponse'].join(', ')}}`,
    '',
    '/** The parts of an aggregate\'s authz rule evaluated by the GetState core (declared in truth, or the legacy rule',
    '  * when truth only switched the API on). */',
    ...(hasRule
      ? [
          'final case class AggregateStateRule(',
          ...ruleFields.map((f, i) => `  ${f}${i < ruleFields.length - 1 ? ',' : ''}`),
          ')',
          '',
        ]
      : []),
    '/** Framework-free core of the GetState API, one route per aggregate; the identity parameter is always `id`.',
    '  * The Play shell owns the authn/authz gate and the typed <Agg>Protocol.GetState ask; the core validates the id and',
    '  * applies the aggregate\'s rule — a caller-only check before the aggregate is asked, then the checks (external PDP,',
    '  * resource ownership) that judge the loaded state. */',
    'final class AggregateStateController(',
    ...stateRoutes.map((r, i) => `    ${r.methodName}Loader: String => Future[${r.aggregate}Entity.State]${i < stateRoutes.length - 1 ? ',' : ''}`),
    withPdp ? ')(pdp: AuthorizationPort)(implicit ec: ExecutionContext) {' : ')(implicit ec: ExecutionContext) {',
    '',
    ...(hasRule
      ? stateRoutes.flatMap(r => [
          `  private val ${r.methodName}Rule: AggregateStateRule = AggregateStateRule(${buildStateRuleArgs(r, flags).join(', ')})`,
          '',
        ])
      : []),
    '  private def getState[A](',
    '    id: String,',
    '    aggregate: String,',
    '    load: String => Future[A],',
    ...(hasRule ? ['    rule: AggregateStateRule,'] : []),
    '    fields: A => Seq[(String, Any)],',
    '    ctx: Option[AuthContext]',
    '  ): Future[HttpResponse] = {',
    '    val trimmed = Option(id).map(_.trim).getOrElse("")',
    ...(hasRule ? ['    val c: AuthContext = ctx.getOrElse(AuthContext("anonymous", Seq.empty, None))'] : []),
    ...(withEntitlements
      ? [
          '    val entitlementMissing: Boolean = rule.requiresEntitlement.exists { case (code, matchParam) =>',
          '      // The only input of the GetState API is the id, so a match parameter can only be the id.',
          '      val matchValue = if (matchParam.contains("id")) Some(trimmed) else None',
          '      !(c.entitlements.contains(code) || matchValue.exists(v => c.entitlements.contains(s"$code:$v") || c.entitlements.contains(s"$code:*")))',
          '    }',
        ]
      : []),
    '    if (trimmed.isEmpty) {',
    '      Future.successful(HttpResponse.error(400, "BAD_REQUEST", "id must not be blank"))',
    ...(callerDenials.length > 0
      ? [
          '    } else if (entitlementMissing) {',
          `      Future.successful(${callerDenials[0][1]})`,
        ]
      : []),
    '    } else {',
    '      load(trimmed)',
    '        .map { st =>',
    '          val body = scala.collection.immutable.ListMap.from(fields(st))',
    ...renderStateCheckLines(flags),
    ...renderStateDenialBranch(stateDenials, okState),
    '        }',
    '        .recover { case NonFatal(ex) =>',
    '          HttpResponse.error(503, "STATE_UNAVAILABLE", s"$aggregate state could not be loaded: ${ex.getMessage}")',
    '        }',
    '    }',
    '  }',
    '',
    ...stateRoutes.flatMap(r => {
      const pairs = stateFieldsOf(r).map(f => `${JSON.stringify(f)} -> st.${f}`).join(', ');
      // The lambda parameter is typed: Scala 2 cannot infer A from a function-typed argument ahead of an untyped lambda.
      return [
        `  /** Consistent state of one ${r.aggregate}; authz: ${formatStateRouteDoc(r)}. */`,
        `  def ${r.methodName}(id: String, ctx: Option[AuthContext]): Future[HttpResponse] =`,
        `    getState(id, ${JSON.stringify(r.aggregate)}, ${r.methodName}Loader, ${hasRule ? `${r.methodName}Rule, ` : ''}(st: ${r.aggregate}Entity.State) => Seq(${pairs}), ctx)`,
        '',
      ];
    }),
    '}',
    '',
  ];
}

function renderAggregateStateShell({ packageName, docId, stateRoutes, withPdp }) {
  const shell = [
    `// @knowledge source:${docId}#/service/aggregate-state-api`,
    'package controllers',
    '',
    'import akka.util.Timeout',
    'import javax.inject.{Inject, Singleton}',
    'import scala.concurrent.{ExecutionContext, Future}',
    'import scala.concurrent.duration._',
    ...stateRoutes.flatMap(r => [
      `import ${packageName}.application.aggregates.${r.aggregate}Protocol`,
      `import ${packageName}.application.aggregates.repository.${r.aggregate}Repository`,
      `import ${packageName}.domain.entities.${r.aggregate}Entity`,
    ]),
    `import ${packageName}.infrastructure.api.{ApiError, Endpoint}`,
    `import ${packageName}.interfaces.api.HttpResponse`,
    ...(withPdp ? [`import ${packageName}.interfaces.api.AuthorizationPort`] : []),
    `import ${packageName}.interfaces.http.AggregateStateController`,
    'import play.api.libs.json.JsObject',
    'import play.api.mvc.{AbstractController, Action, AnyContent, ControllerComponents}',
    '',
    '/** Play shell of the GetState API: the authn/authz gate of the Endpoint DSL and the typed <Agg>Protocol.GetState',
    '  * ask. Everything after the gate is the framework-free interfaces.http core. */',
    '@Singleton',
    'final class AggregateStatePlayController @Inject()(',
    '  cc: ControllerComponents,',
    '  api: Endpoint,',
    ...stateRoutes.map((r, i) => `  ${toCamel(r.aggregate)}Repository: ${r.aggregate}Repository${withPdp || i < stateRoutes.length - 1 ? ',' : ''}`),
    ...(withPdp ? ['  pdp: AuthorizationPort'] : []),
    ')(implicit ec: ExecutionContext) extends AbstractController(cc) {',
    '',
    '  private implicit val timeout: Timeout = Timeout(5.seconds)',
    '',
    '  // One typed GetState ask per aggregate; the core never sees Akka.',
    '  private val core: AggregateStateController = new AggregateStateController(',
    ...stateRoutes.map((r, i) => `    id => ${toCamel(r.aggregate)}Repository.entityRefFor(id).ask[${r.aggregate}Entity.State](replyTo => ${r.aggregate}Protocol.GetState(replyTo))${i < stateRoutes.length - 1 ? ',' : ''}`),
    withPdp ? '  )(pdp)' : '  )',
    '',
    '  /** A 200 answer carries the state; every other status becomes an ApiError. */',
    '  private def serve(res: Future[HttpResponse]): Future[Either[ApiError, JsObject]] = res.map(ApiJson.fromHttpResponse)',
    '',
  ];
  for (const r of stateRoutes) {
    shell.push(`  /** GET ${r.path} — authz: ${formatStateRouteDoc(r)}. */`);
    shell.push(`  def ${r.methodName}(id: String): Action[AnyContent] = ${buildAuthCoreEndpointCall(r)} { (ctx, _) =>`);
    shell.push(`    serve(core.${r.methodName}(id, Some(ctx)))`);
    shell.push('  }');
    shell.push('');
  }
  shell.push('}', '');
  return shell;
}

/**
 * Emits the GetState API for the routes lib/v2/codegen/onion-routes.mjs#deriveStateApiRoutes derived from truth.
 * Returns null when truth did not opt in, else `{ files, routeLines, familiesUsed }`.
 */
export function emitAggregateStateApi(canonicalV2, { packageName = 'example.v2', docId = 'v2/core', stateRoutes = [] } = {}) {
  if (stateRoutes.length === 0) return null;
  const aggs = new Map((canonicalV2.structures?.aggregates ?? []).map(a => [a.name, a]));
  const flags = buildStateApiFlags(stateRoutes);
  const core = renderAggregateStateCore({ packageName, stateRoutes, aggs, flags });
  const shell = renderAggregateStateShell({ packageName, docId, stateRoutes, withPdp: flags.withPdp });

  const pkgDir = packageName.split('.').join('/');
  return {
    files: {
      [`app/${pkgDir}/interfaces/http/AggregateStateController.scala`]: core.join('\n'),
      'app/controllers/AggregateStatePlayController.scala': shell.join('\n'),
    },
    routeLines: [
      '',
      '# Aggregate GetState API (truth stateApi): the consistent state of one aggregate, addressed by its id.',
      ...stateRoutes.map(r => `${r.method.padEnd(7)} ${r.path.padEnd(59)} controllers.AggregateStatePlayController.${r.methodName}(id: String)`),
    ],
    familiesUsed: ['aggregate-state-controller'],
  };
}
