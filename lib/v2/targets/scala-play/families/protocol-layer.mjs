// protocol-layer emitter (family #7): aligned with playAkkaCQRS, renders the
// three protocol/service/helper artifacts per aggregate from the derived
// truthsrc.protocol-layer-input/v1 contract:
//   1. `<pkg>.domain.services.<Name>Computations` — pure domain computation port (kind: command-helpers)
//   2. `<pkg>.application.aggregates.<Name>Protocol` — Commands (with replyTo), Replies, ExternalAuthority, CommandHandler (kind: application-protocol)
//   3. `<pkg>.application.aggregates.behaviors.<Name>CommandHelpers` — Command ↔ RuleParams ↔ Reply glue trait (kind: command-helpers)
//
// Zero Command types are emitted under domain/**; zero business identifiers are
// embedded in this module.
import {
  renderValueWildcardImports,
  valueObjectPath,
  valueObjectTypeQualifier,
} from '../../../../derivation/value-object-package.mjs';
import { scalaSubpackagePath } from '../../../../layout/layout-strategy.mjs';
import { runtimeFromContract } from '../../../../runtime-profile.mjs';

const fail = (code, message) => { throw Object.assign(new Error(code + ': ' + message), { code }); };
const SCHEMA = 'truthsrc.protocol-layer-input/v1';
const KEYWORDS = new Set(['abstract', 'case', 'catch', 'class', 'def', 'do', 'else', 'extends', 'false', 'final', 'finally', 'for', 'forSome', 'if', 'implicit', 'import', 'lazy', 'match', 'new', 'null', 'object', 'override', 'package', 'private', 'protected', 'return', 'sealed', 'super', 'this', 'throw', 'trait', 'try', 'true', 'type', 'val', 'var', 'while', 'with', 'yield', '_']);
const PRIMITIVES = new Map([['string', 'String'], ['integer', 'Long'], ['boolean', 'Boolean'], ['decimal', 'BigDecimal']]);

const text = (value, what) => {
  if (typeof value !== 'string' || value.length === 0) fail('PL_INPUT', what + ' must be nonempty text');
  return value;
};
const identifier = (value, what) => {
  text(value, what);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) fail('PL_INPUT', what + ' must be a safe Scala identifier');
  return value;
};
const producerId = (value, what) => {
  text(value, what);
  if (!/^[a-z][a-z0-9_-]*$/u.test(value)) fail('PL_INPUT', what + ' must be a lowercase kebab/snake producer id');
  return value;
};
const symbol = name => KEYWORDS.has(name) ? '`' + name + '`' : name;
const toPascal = id => id.split(/[-_]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join('');
const ingressAlias = id => 'Ingest' + toPascal(id);

function checkSource(source, what) {
  if (!source || typeof source !== 'object' || typeof source.document !== 'string' || !source.document ||
    typeof source.pointer !== 'string' || !source.pointer.startsWith('/'))
    {fail('PL_INPUT', what + ' must carry a {document, pointer} knowledge source');}
}

function checkTypeTree(type, what, packages) {
  if (!type || typeof type !== 'object' || Array.isArray(type)) fail('PL_INPUT', what + ' must be a type tree');
  if (type.form === 'primitive') {
    if (!PRIMITIVES.has(type.name)) fail('PL_INPUT', what + ' has unsupported primitive name: ' + JSON.stringify(type.name));
    return;
  }
  if (type.form === 'nominal') {
    text(type.context, what + ' nominal context');
    identifier(type.name, what + ' nominal name');
    if (!packages.some(p => p.context === type.context)) fail('PL_INPUT', what + ' nominal context ' + type.context + ' has no package binding');
    return;
  }
  if (type.form === 'optional' || type.form === 'sequence') {
    checkTypeTree(type.element, what + ' element', packages);
    return;
  }
  if (type.form === 'map') {
    checkTypeTree(type.key, what + ' map key', packages);
    checkTypeTree(type.value, what + ' map value', packages);
    return;
  }
  if (type.form === 'tx-context') {
    // Saga participant command carries TxContext[Payload] whole.
    text(type.context, what + ' tx-context context');
    identifier(type.payload, what + ' tx-context payload');
    if (!packages.some(p => p.context === type.context)) fail('PL_INPUT', what + ' tx-context context ' + type.context + ' has no package binding');
    return;
  }
  fail('PL_INPUT', what + ' has unsupported form: ' + JSON.stringify(type.form));
}

function checkAggregateCommands(agg, at, packages) {
  if (!Array.isArray(agg.commands) || agg.commands.length === 0) fail('PL_INPUT', at('commands must be a nonempty array'));
  const seenCmds = new Set();
  for (const [j, cmd] of agg.commands.entries()) {
    const ct = what => at('commands[' + j + '] ' + what);
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) fail('PL_INPUT', ct('must be an object'));
    const cname = identifier(cmd.name, ct('name'));
    if (seenCmds.has(cname)) fail('PL_INPUT', ct('command ' + cname + ' is declared twice'));
    seenCmds.add(cname);
    checkSource(cmd.source, ct('source'));
    if (!Array.isArray(cmd.parameters)) fail('PL_INPUT', ct('parameters must be an array'));
    const seenParams = new Set();
    for (const [k, param] of cmd.parameters.entries()) {
      const pt = what => ct('parameters[' + k + '] ' + what);
      if (!param || typeof param !== 'object' || Array.isArray(param)) fail('PL_INPUT', pt('must be an object'));
      const pname = identifier(param.name, pt('name'));
      if (seenParams.has(pname)) fail('PL_INPUT', pt('parameter ' + pname + ' is declared twice'));
      seenParams.add(pname);
      checkTypeTree(param.valueType, pt('valueType'), packages);
    }
  }
  return seenCmds;
}

function checkPackageBindings(packages) {
  if (!Array.isArray(packages) || packages.length === 0) fail('PL_INPUT', 'packages must be a nonempty array');
  const boundContexts = new Set();
  for (const [i, binding] of packages.entries()) {
    const bt = what => 'packages[' + i + '] ' + what;
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) fail('PL_INPUT', bt('must be an object'));
    const context = text(binding.context, bt('context'));
    if (boundContexts.has(context)) fail('PL_INPUT', bt('context ' + context + ' is bound twice'));
    boundContexts.add(context);
    const pkg = text(binding.package, bt('package'));
    if (!pkg.split('.').every(p => /^[a-z][a-z0-9_]*$/u.test(p) && !KEYWORDS.has(p))) {
      fail('PL_INPUT', bt('package must be a dotted lowercase-root Scala package'));
    }
  }
  return boundContexts;
}

function checkAggregateHosts(agg, at, seenCmds, packages) {
  if (!Array.isArray(agg.hosts)) fail('PL_INPUT', at('hosts must be an array'));
  const seenHosts = new Set();
  for (const [j, host] of agg.hosts.entries()) {
    const ht = what => at('hosts[' + j + '] ' + what);
    if (!host || typeof host !== 'object' || Array.isArray(host)) fail('PL_INPUT', ht('must be an object'));
    const hname = identifier(host.name, ht('name'));
    if (seenHosts.has(hname)) fail('PL_INPUT', ht('host ' + hname + ' is declared twice'));
    seenHosts.add(hname);
    const hcmd = identifier(host.command, ht('command'));
    if (!seenCmds.has(hcmd)) fail('PL_INPUT', ht('command ' + hcmd + ' is not declared on aggregate ' + agg.name));
    checkTypeTree(host.outputType, ht('outputType'), packages);
    checkSource(host.source, ht('source'));
  }
}

function checkAggregateProducers(producers, at, packages) {
  if (!Array.isArray(producers)) fail('PL_INPUT', at('externalProducers must be an array'));
  const seenProducers = new Set();
  for (const [j, p] of producers.entries()) {
    const pt = what => at('externalProducers[' + j + '] ' + what);
    if (!p || typeof p !== 'object' || Array.isArray(p)) fail('PL_INPUT', pt('must be an object'));
    const id = producerId(p.id, pt('id'));
    if (seenProducers.has(id)) fail('PL_INPUT', pt('producer ' + id + ' is declared twice'));
    seenProducers.add(id);
    checkTypeTree(p.outputType, pt('outputType'), packages);
  }
}

function checkReservations(agg, at, seenCmds) {
  if (agg.reservations === undefined) return;
  if (!Array.isArray(agg.reservations)) fail('PL_INPUT', at('reservations must be an array'));
  const seenReservations = new Set();
  for (const [j, entry] of agg.reservations.entries()) {
    const reservations = typeof entry === 'string' ? entry : entry?.reservations;
    identifier(reservations, at('reservations[' + j + '].reservations'));
    if (entry && typeof entry === 'object' && entry.payload !== undefined) {
      identifier(entry.payload, at('reservations[' + j + '].payload'));
    }
    if (seenReservations.has(reservations)) fail('PL_INPUT', at('reservations ' + reservations + ' is declared twice'));
    seenReservations.add(reservations);
    const qname = 'Query' + toPascal(reservations) + 'Reservation';
    if (seenCmds.has(qname)) fail('PL_INPUT', at('reservations query command ' + qname + ' collides with a declared command'));
  }
}

function checkInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('PL_INPUT', 'input must be an object');
  if (input.schemaVersion !== SCHEMA) fail('PL_INPUT', 'unsupported schemaVersion: ' + JSON.stringify(input.schemaVersion));
  const boundContexts = checkPackageBindings(input.packages);
  if (!Array.isArray(input.aggregates) || input.aggregates.length === 0) fail('PL_INPUT', 'aggregates must be a nonempty array');
  const seenAggs = new Set();
  for (const [i, agg] of input.aggregates.entries()) {
    const at = what => 'aggregates[' + i + '] ' + what;
    if (!agg || typeof agg !== 'object' || Array.isArray(agg)) fail('PL_INPUT', at('must be an object'));
    const context = text(agg.context, at('context'));
    if (!boundContexts.has(context)) fail('PL_INPUT', at('context ' + context + ' has no package binding'));
    const name = identifier(agg.name, at('name'));
    const aggKey = context + '/' + name;
    if (seenAggs.has(aggKey)) fail('PL_INPUT', at('aggregate ' + name + ' is declared twice in context ' + context));
    seenAggs.add(aggKey);
    checkSource(agg.source, at('source'));
    const seenCmds = checkAggregateCommands(agg, at, input.packages);
    checkAggregateHosts(agg, at, seenCmds, input.packages);
    checkReservations(agg, at, seenCmds);
    checkAggregateProducers(agg.externalProducers, at, input.packages);
  }
}

function renderType(type, pkgByContext, ownContext) {
  if (type.form === 'primitive') return PRIMITIVES.get(type.name);
  if (type.form === 'nominal') {
    if (ownContext && type.context === ownContext) return symbol(type.name);
    return valueObjectTypeQualifier(pkgByContext.get(type.context), symbol(type.name));
  }
  if (type.form === 'optional') return 'Option[' + renderType(type.element, pkgByContext, ownContext) + ']';
  if (type.form === 'sequence') return 'Vector[' + renderType(type.element, pkgByContext, ownContext) + ']';
  if (type.form === 'map') return 'Map[' + renderType(type.key, pkgByContext, ownContext) + ', ' + renderType(type.value, pkgByContext, ownContext) + ']';
  if (type.form === 'tx-context') {
    const payload = ownContext && type.context === ownContext
      ? symbol(type.payload)
      : valueObjectTypeQualifier(pkgByContext.get(type.context), symbol(type.payload));
    return 'TxContext[' + payload + ']';
  }
  fail('PL_INPUT', 'unsupported type form: ' + JSON.stringify(type.form));
}

function collectOwnValueNames(type, ownContext, out) {
  if (type.form === 'tx-context') {
    if (type.context === ownContext) out.add(type.payload);
    return;
  }
  if (type.form === 'nominal') {
    if (type.context === ownContext) out.add(type.name);
    return;
  }
  if (type.form === 'optional' || type.form === 'sequence') collectOwnValueNames(type.element, ownContext, out);
  else if (type.form === 'map') {
    collectOwnValueNames(type.key, ownContext, out);
    collectOwnValueNames(type.value, ownContext, out);
  }
}

function usesOwnValues(type, ownContext) {
  if (type.form === 'tx-context') return type.context === ownContext;
  if (type.form === 'nominal') return type.context === ownContext;
  if (type.form === 'optional' || type.form === 'sequence') return usesOwnValues(type.element, ownContext);
  if (type.form === 'map') return usesOwnValues(type.key, ownContext) || usesOwnValues(type.value, ownContext);
  return false;
}

function valuesPaths(type, pkgByContext) {
  if (type.form === 'tx-context') return [valueObjectPath(pkgByContext.get(type.context), type.payload)];
  if (type.form === 'nominal') return [valueObjectPath(pkgByContext.get(type.context), type.name)];
  if (type.form === 'optional' || type.form === 'sequence') return valuesPaths(type.element, pkgByContext);
  if (type.form === 'map') return [...valuesPaths(type.key, pkgByContext), ...valuesPaths(type.value, pkgByContext)];
  return [];
}

function renderCommandCaseClass(className, rows, pkgByContext, ownContext) {
  const fields = [
    ...rows.map(r => symbol(r.name) + ': ' + renderType(r.valueType, pkgByContext, ownContext)),
    'replyTo: ActorRef[Reply]',
    // H-03 CommandMeta envelope (new path): optional so existing
    // constructions stay source-compatible; dispatchers may stamp
    // commandId/tenantId. Event/state stamps remain truth-declared fields.
    'meta: Option[CommandMeta] = None',
  ];
  const oneLine = '  final case class ' + symbol(className) + '(' + fields.join(', ') + ') extends Command';
  if (fields.length > 4 || oneLine.length > 110) {
    return '  final case class ' + symbol(className) + '(\n    ' + fields.join(',\n    ') + '\n  ) extends Command';
  }
  return oneLine;
}

const lowerFirst = s => (s ? s[0].toLowerCase() + s.slice(1) : s);

function renderComputations(agg, pkg, pkgByContext, rp) {
  const name = symbol(agg.name);
  const hasHosts = agg.hosts.length > 0;
  const importValues = agg.hosts.some(h => usesOwnValues(h.outputType, agg.context));
  const lines = [
    'package ' + pkg + '.domain.services',
    '',
    ...(hasHosts ? [
      `import ${pkg}.domain.entities.${name}Entity.State`,
      `import ${pkg}.domain.invariants.params.${name}RuleParams._`,
    ] : []),
    ...(importValues ? ['import ' + pkg + '.domain.values._'] : []),
    hasHosts
      ? `import ${rp.commonPackage}.CommonTypes.{DomainService, iMadzError}`
      : `import ${rp.commonPackage}.CommonTypes.DomainService`,
    '',
    'trait ' + name + 'Computations extends DomainService {',
  ];
  for (const h of agg.hosts) {
    lines.push('  def ' + symbol(lowerFirst(h.name)) + '(state: State, p: ' + symbol(h.command) + 'Params): Either[iMadzError, ' + renderType(h.outputType, pkgByContext, agg.context) + ']');
  }
  lines.push('}');
  lines.push('object ' + name + 'Computations {');
  if (!hasHosts) {
    lines.push('  val none: ' + name + 'Computations = new ' + name + 'Computations {}');
  }
  lines.push('}');
  const deps = hasHosts
    ? [
        scalaSubpackagePath(pkg, 'domain.entities', agg.name + 'Entity.scala'),
        scalaSubpackagePath(pkg, 'domain.invariants.params', agg.name + 'RuleParams.scala'),
        ...new Set(agg.hosts.flatMap(h => valuesPaths(h.outputType, pkgByContext))),
      ]
    : [];
  return {
    path: scalaSubpackagePath(pkg, 'domain.services', agg.name + 'Computations.scala'),
    kind: 'command-helpers',
    content: lines.join('\n') + '\n',
    sources: [agg.source, ...agg.hosts.map(h => h.source)],
    deps,
  };
}

function renderCommandHelpersTrait(agg, pkg, rp) {
  const name = symbol(agg.name);
  const lines = [
    `package ${pkg}.application.aggregates.behaviors`,
    '',
    `import ${pkg}.application.aggregates.${name}Protocol._`,
    `import ${pkg}.domain.entities.${name}Entity.State`,
    `import ${pkg}.domain.invariants.params.${name}RuleParams._`,
    `import ${rp.commonPackage}.CommonTypes.iMadzError`,
    `import ${rp.commonPackage}.Disposition`,
    `import ${rp.commonPackage}.application.CommandHandlerReplyingBehavior.CommandHelper`,
    '',
    `trait ${name}CommandHelpers {`,
  ];
  for (const c of agg.commands) {
    const cname = symbol(c.name);
    // Participant command carries TxContext[Payload] whole; toParam is
    // the single boundary conversion into domain params
    // (transactionId + reservation), domain never sees TxContext.
    const args = c.parameters.flatMap(p => p.valueType.form === 'tx-context'
      ? [`command.${symbol(p.name)}.transactionId`, `command.${symbol(p.name)}.payload`]
      : ['command.' + symbol(p.name)]).join(', ');
    lines.push(
      '',
      `  implicit object ${c.name}Helper extends CommandHelper[${cname}, State, ${c.name}Params, Reply] {`,
      `    override def toParam(state: State, command: ${cname}): ${c.name}Params =`,
      `      ${c.name}Params(${args})`,
      '',
      `    override def createFailureReply(param: ${c.name}Params)(error: iMadzError): Reply =`,
      '      Refused(error)',
      '',
      `    override def createSuccessReply(param: ${c.name}Params)(state: State): Reply =`,
      // H-03: common CommandHelper.createSuccessReply receives no events, so
      // it cannot construct a truthful Accepted(events). Refuse rather
      // than lie with an empty event list (no throw in application layer); generated Behaviors replies with
      // the real persisted events. A truthful helper needs the common
      // contract upgrade (events/Confirmation/disposition) pending Barry.
      '      Refused(iMadzError("SUCCESS_REPLY_EVENTS_UNAVAILABLE", "createSuccessReply has no events (common CommandHelper contract); use generated Behaviors reply path"))',
      '',
      `    override def createDispositionReply(param: ${c.name}Params)(disposition: Disposition, state: State): Reply =`,
      '      disposition match {',
      '        case Disposition.AlreadyApplied => Accepted(Vector.empty, Disposition.AlreadyApplied)',
      '        case Disposition.Rejected(error) => Refused(error)',
      '        case Disposition.Applied => createSuccessReply(param)(state)',
      '      }',
      '  }',
    );
  }
  lines.push('}');
  return {
    path: scalaSubpackagePath(pkg, 'application.aggregates.behaviors', agg.name + 'CommandHelpers.scala'),
    kind: 'command-helpers',
    content: lines.join('\n') + '\n',
    sources: [agg.source, ...agg.commands.map(c => c.source)],
    deps: [
      scalaSubpackagePath(pkg, 'application.aggregates', agg.name + 'Protocol.scala'),
      scalaSubpackagePath(pkg, 'domain.entities', agg.name + 'Entity.scala'),
      scalaSubpackagePath(pkg, 'domain.invariants.params', agg.name + 'RuleParams.scala'),
    ],
  };
}

function renderApplicationProtocol(agg, pkg, pkgByContext, rp) {
  const name = symbol(agg.name);
  const hasAuthority = agg.externalProducers.length > 0;
  const ownNames = new Set();
  for (const c of agg.commands) {
    for (const p of c.parameters) collectOwnValueNames(p.valueType, agg.context, ownNames);
  }
  for (const p of agg.externalProducers) collectOwnValueNames(p.outputType, agg.context, ownNames);

  const lines = [
    `package ${pkg}.application.aggregates`,
    '',
    'import akka.actor.typed.ActorRef',
    'import akka.persistence.typed.scaladsl.Effect',
    `import ${pkg}.domain.entities.${name}Entity.{Event, State}`,
    ...renderValueWildcardImports(pkg, [...ownNames], 'application.aggregates'),
    ...(agg.commands.some(c => c.parameters.some(p => p.valueType.form === 'tx-context'))
      ? [`import ${rp.commonPackage}.TxContext`] : []),
    `import ${rp.commonPackage}.{CborSerializable, CommandMeta, Disposition}`,
    `import ${rp.commonPackage}.CommonTypes.iMadzError`,
    '',
    `object ${name}Protocol {`,
    '',
    '  sealed trait Command extends CborSerializable',
  ];
  for (const c of agg.commands) {
    lines.push(renderCommandCaseClass(c.name, c.parameters, pkgByContext, agg.context));
  }
  lines.push('  final case class GetState(replyTo: ActorRef[State]) extends Command');
  // Saga participant verification: one dedicated read-only command per
  // declared reservations, answering the reservation for the
  // transaction (Option[Payload], for after-the-fact receipt
  // building) — coordinator query never pulls the whole State.
  for (const entry of agg.reservations ?? []) {
    const reservations = typeof entry === 'string' ? entry : entry.reservations;
    const reply = entry && typeof entry === 'object' && entry.payload
      ? `Option[${symbol(entry.payload)}]` : 'Boolean';
    lines.push(`  final case class Query${toPascal(reservations)}Reservation(transactionId: String, replyTo: ActorRef[${reply}]) extends Command`);
  }
  for (const p of agg.externalProducers) {
    const outType = renderType(p.outputType, pkgByContext, agg.context);
    lines.push(`  final case class ${ingressAlias(p.id)}(output: ${outType}, authorization: String, replyTo: ActorRef[Reply]) extends Command`);
  }
  lines.push(
    '',
    '  sealed trait Reply extends CborSerializable',
    '  final case class Accepted(events: Vector[Event], disposition: Disposition = Disposition.Applied) extends Reply',
    '  final case class Refused(error: iMadzError) extends Reply {',
    '    def code: String = error.code',
    '  }',
  );
  if (hasAuthority) {
    lines.push(
      '',
      '  trait ExternalAuthority {',
      '    def authorize(producer: String, authorization: String, identity: Vector[String]): Boolean',
      '  }',
    );
  }
  lines.push(
    '',
    '  type CommandHandler = (State, Command) => Effect[Event, State]',
    '}',
  );
  const valueDeps = [
    ...agg.commands.flatMap(c => c.parameters.flatMap(p => valuesPaths(p.valueType, pkgByContext))),
    ...agg.externalProducers.flatMap(p => valuesPaths(p.outputType, pkgByContext)),
  ];
  return {
    path: scalaSubpackagePath(pkg, 'application.aggregates', agg.name + 'Protocol.scala'),
    kind: 'application-protocol',
    content: lines.join('\n') + '\n',
    sources: [agg.source, ...agg.commands.map(c => c.source)],
    deps: [
      scalaSubpackagePath(pkg, 'domain.entities', agg.name + 'Entity.scala'),
      ...new Set(valueDeps),
    ],
  };
}

export function renderProtocolLayerFiles(input) {
  checkInput(input);
  const rp = runtimeFromContract(input);
  const pkgByContext = new Map(input.packages.map(p => [p.context, p.package]));
  const files = [];
  for (const agg of input.aggregates) {
    const pkg = pkgByContext.get(agg.context);
    files.push(renderComputations(agg, pkg, pkgByContext, rp));
    files.push(renderCommandHelpersTrait(agg, pkg, rp));
    files.push(renderApplicationProtocol(agg, pkg, pkgByContext, rp));
  }
  return files;
}

function renderAll(input) {
  return Object.fromEntries(renderProtocolLayerFiles(input).map(f => [f.path, f.content]));
}

function runNegatives(baseInput) {
  const clone = () => JSON.parse(JSON.stringify(baseInput));
  const cases = [
    ['wrong-schema-version', () => { const c = clone(); c.schemaVersion = 'truthsrc.protocol-layer-input/v99'; return c; }],
    ['empty-packages', () => { const c = clone(); c.packages = []; return c; }],
    ['duplicate-package-context', () => { const c = clone(); c.packages.push({ ...c.packages[0] }); return c; }],
    ['invalid-scala-package-segment', () => { const c = clone(); c.packages[0].package = 'example.Object'; return c; }],
    ['keyword-scala-package-segment', () => { const c = clone(); c.packages[0].package = 'example.sealed'; return c; }],
    ['empty-aggregates', () => { const c = clone(); c.aggregates = []; return c; }],
    ['unbound-aggregate-context', () => { const c = clone(); c.aggregates[0].context = 'ghost'; return c; }],
    ['duplicate-aggregate-name', () => { const c = clone(); c.aggregates.push(clone().aggregates[0]); return c; }],
    ['invalid-aggregate-identifier', () => { const c = clone(); c.aggregates[0].name = 'Bad-Agg'; return c; }],
    ['missing-aggregate-source-pointer', () => { const c = clone(); c.aggregates[0].source.pointer = 'no-slash'; return c; }],
    ['empty-commands', () => { const c = clone(); c.aggregates[0].commands = []; return c; }],
    ['duplicate-command-name', () => { const c = clone(); c.aggregates[0].commands.push(clone().aggregates[0].commands[0]); return c; }],
    ['duplicate-command-parameter', () => { const c = clone(); c.aggregates[0].commands[0].parameters.push(clone().aggregates[0].commands[0].parameters[0]); return c; }],
    ['unsupported-primitive-type', () => { const c = clone(); c.aggregates[0].commands[0].parameters[0].valueType = { form: 'primitive', name: 'float' }; return c; }],
    ['unbound-nominal-type-context', () => { const c = clone(); c.aggregates[0].commands[0].parameters[0].valueType = { form: 'nominal', context: 'missing', name: 'Foo' }; return c; }],
    ['duplicate-host-name', () => { const c = clone(); c.aggregates[0].hosts.push(clone().aggregates[0].hosts[0]); return c; }],
    ['host-referencing-undeclared-command', () => { const c = clone(); c.aggregates[0].hosts[0].command = 'NoSuchCommand'; return c; }],
    ['duplicate-external-producer-id', () => { const c = clone(); const fo = c.aggregates.find(a => a.externalProducers.length > 0); fo.externalProducers.push({ ...fo.externalProducers[0] }); return c; }],
    ['invalid-external-producer-id', () => { const c = clone(); const fo = c.aggregates.find(a => a.externalProducers.length > 0); fo.externalProducers[0].id = 'Bad_Producer'; return c; }],
    ['invalid-external-producer-output-type', () => { const c = clone(); const fo = c.aggregates.find(a => a.externalProducers.length > 0); fo.externalProducers[0].outputType = { form: 'tuple' }; return c; }],
  ];
  const failures = [];
  let rejected = 0;
  for (const [name, build] of cases) {
    try {
      checkInput(build());
      failures.push({ name, reason: 'unexpectedly accepted' });
    } catch (err) {
      if (err?.code === 'PL_INPUT') rejected++;
      else failures.push({ name, reason: 'wrong error code: ' + (err?.code ?? err?.message) });
    }
  }
  return { expected: cases.length, rejected, failures };
}

export const family = Object.freeze({
  id: 'protocol-layer',
  familyNumber: 7,
  inputSchema: SCHEMA,
  provenance: 'handwritten-golden',
  toolsRef: null,
  goldenRoot: 'test/reference/curated/protocol-layer/v1',
  fixtureDir: 'test/fixtures/protocol-layer-v1',
  checkInput,
  renderAll,
  runNegatives,
});

export { checkInput, renderAll, runNegatives };
