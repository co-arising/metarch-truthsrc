// domain-entity emitter (family #2): renders the per-aggregate State case class
// (`<pkg>.domain.<Name>State`) and Entity companion object
// (`<pkg>.domain.entities.<Name>Entity`) from the derived
// truthsrc.domain-entity-input/v1 contract.
//
// Golden provenance: handwritten-golden (rulings 2026-11-23,
// docs/emitter-unification-host-family-rulings.md §17, Q1–Q5). Against classic
// production the curated style makes exactly one deviation — no generated-file
// header (L1, face-family and value-object house style). Cross-package
// references retain fully qualified paths (strict N1, zero shadowing risk,
// 100% ABI-transparent); one-line case-class and `def empty` layouts (L2,
// preserving the exact single-line codeMappings anchor span on Entity.empty)
// and `java.lang.Long.parseLong(...)` integer literals are preserved.
//
// The module embeds zero business bytes: every aggregate name, field, type
// tree, typed default literal AST, event name and source pointer is contract
// data.
import { parseStrictJson } from '../../../../strict-json.mjs';
import { runtimeFromContract } from '../../../../runtime-profile.mjs';
import { scalaSubpackagePath } from '../../../../layout/layout-strategy.mjs';

const fail = (code, message) => { throw Object.assign(new Error(code + ': ' + message), { code }); };
const SCHEMA = 'truthsrc.domain-entity-input/v1';
const KEYWORDS = new Set(['abstract', 'case', 'catch', 'class', 'def', 'do', 'else', 'extends', 'false', 'final', 'finally', 'for', 'forSome', 'if', 'implicit', 'import', 'lazy', 'match', 'new', 'null', 'object', 'override', 'package', 'private', 'protected', 'return', 'sealed', 'super', 'this', 'throw', 'trait', 'try', 'true', 'type', 'val', 'var', 'while', 'with', 'yield', '_']);
const PRIMITIVES = new Map([['string', 'String'], ['integer', 'Long'], ['boolean', 'Boolean'], ['decimal', 'BigDecimal']]);

const text = (value, what) => {
  if (typeof value !== 'string' || value.length === 0) fail('DE_INPUT', what + ' must be nonempty text');
  return value;
};
const identifier = (value, what) => {
  text(value, what);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) fail('DE_INPUT', what + ' must be a safe Scala identifier');
  return value;
};
const symbol = name => KEYWORDS.has(name) ? '`' + name + '`' : name;
const knowledgeOf = source => 'source:' + source.document + '#' + source.pointer;

function checkSource(source, what) {
  if (!source || typeof source !== 'object' || typeof source.document !== 'string' || !source.document ||
    typeof source.pointer !== 'string' || !source.pointer.startsWith('/'))
    {fail('DE_INPUT', what + ' must carry a {document, pointer} knowledge source');}
}

function checkTypeTree(type, what, packages) {
  if (!type || typeof type !== 'object' || Array.isArray(type)) fail('DE_INPUT', what + ' must be a type tree');
  if (type.form === 'primitive') {
    if (!PRIMITIVES.has(type.name)) fail('DE_INPUT', what + ' has unsupported primitive name: ' + JSON.stringify(type.name));
    return;
  }
  if (type.form === 'nominal') {
    text(type.context, what + ' nominal context');
    identifier(type.name, what + ' nominal name');
    if (!packages.some(p => p.context === type.context)) fail('DE_INPUT', what + ' nominal context ' + type.context + ' has no package binding');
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
    // Saga participant event/state zone carries TxContext[Payload] whole.
    text(type.context, what + ' tx-context context');
    identifier(type.payload, what + ' tx-context payload');
    if (!packages.some(p => p.context === type.context)) fail('DE_INPUT', what + ' tx-context context ' + type.context + ' has no package binding');
    return;
  }
  if (type.form === 'sealed-enum') {
    identifier(type.name, what + ' sealed-enum name');
    if (!Array.isArray(type.values) || type.values.length === 0) {
      fail('DE_INPUT', what + ' sealed-enum values must be a nonempty array');
    }
    const seen = new Set();
    for (const [i, v] of type.values.entries()) {
      identifier(v?.name, what + ' sealed-enum values[' + i + '].name');
      text(v?.wire, what + ' sealed-enum values[' + i + '].wire');
      if (seen.has(v.wire)) fail('DE_INPUT', what + ' sealed-enum wire ' + JSON.stringify(v.wire) + ' is declared twice');
      seen.add(v.wire);
    }
    return;
  }
  fail('DE_INPUT', what + ' has unsupported form: ' + JSON.stringify(type.form));
}

function checkNominalRef(lit, what, packages) {
  text(lit.context, what + ' nominal context');
  identifier(lit.name, what + ' nominal name');
  if (!packages.some(p => p.context === lit.context)) fail('DE_INPUT', what + ' nominal context ' + lit.context + ' has no package binding');
}

const LITERAL_VALIDATORS = {
  string: (lit, what) => { if (typeof lit.value !== 'string') fail('DE_INPUT', what + ' string literal must carry a string value'); },
  'sealed-enum': (lit, what) => { if (typeof lit.value !== 'string' || !lit.value) fail('DE_INPUT', what + ' sealed-enum literal must carry a wire string value'); },
  boolean: (lit, what) => { if (typeof lit.value !== 'boolean') fail('DE_INPUT', what + ' boolean literal must carry a boolean value'); },
  integer: (lit, what) => { if (typeof lit.value !== 'string' || !/^-?\d+$/u.test(lit.value)) fail('DE_INPUT', what + ' integer literal must carry a digit string'); },
  decimal: (lit, what) => { if (typeof lit.value !== 'string' || !/^-?\d+(?:\.\d+)?$/u.test(lit.value)) fail('DE_INPUT', what + ' decimal literal must carry a numeric string'); },
  'nominal-wrapper': (lit, what, packages) => { checkNominalRef(lit, what, packages); checkLiteral(lit.inner, what + '.inner', packages); },
  'nominal-exact-decimal': (lit, what, packages) => {
    checkNominalRef(lit, what, packages);
    if (typeof lit.amount !== 'string' || !/^-?\d+(?:\.\d+)?$/u.test(lit.amount)) fail('DE_INPUT', what + ' exact decimal amount must be numeric string');
  },
  'nominal-exact-unit-decimal': (lit, what, packages) => {
    checkNominalRef(lit, what, packages);
    if (typeof lit.amount !== 'string' || !/^-?\d+(?:\.\d+)?$/u.test(lit.amount)) fail('DE_INPUT', what + ' exact unit-decimal amount must be numeric string');
    text(lit.unit, what + ' exact unit-decimal unit');
  },
  'nominal-record': (lit, what, packages) => {
    checkNominalRef(lit, what, packages);
    if (!Array.isArray(lit.args) || lit.args.length === 0) fail('DE_INPUT', what + ' nominal record args must be nonempty array');
    for (const [i, arg] of lit.args.entries()) checkLiteral(arg, what + '.args[' + i + ']', packages);
  },
  optional: (lit, what, packages) => {
    if (typeof lit.present !== 'boolean') fail('DE_INPUT', what + ' optional literal must carry boolean present');
    if (lit.present) checkLiteral(lit.value, what + '.value', packages);
  },
  sequence: (lit, what, packages) => {
    if (!Array.isArray(lit.elements)) fail('DE_INPUT', what + ' sequence literal must carry elements array');
    for (const [i, el] of lit.elements.entries()) checkLiteral(el, what + '.elements[' + i + ']', packages);
  },
  map: (lit, what, packages) => {
    if (!Array.isArray(lit.entries)) fail('DE_INPUT', what + ' map literal must carry entries array');
    for (const [i, entry] of lit.entries.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('DE_INPUT', what + '.entries[' + i + '] must be an object');
      checkLiteral(entry.key, what + '.entries[' + i + '].key', packages);
      checkLiteral(entry.value, what + '.entries[' + i + '].value', packages);
    }
  },
};

function checkLiteral(lit, what, packages) {
  if (!lit || typeof lit !== 'object' || Array.isArray(lit)) fail('DE_INPUT', what + ' must be a literal AST object');
  const validator = LITERAL_VALIDATORS[lit.kind];
  if (!validator) fail('DE_INPUT', what + ' has unsupported literal kind: ' + JSON.stringify(lit.kind));
  validator(lit, what, packages);
}

function checkPackageBindings(packages) {
  if (!Array.isArray(packages) || packages.length === 0) fail('DE_INPUT', 'packages must be a nonempty array');
  const boundContexts = new Set();
  for (const [i, binding] of packages.entries()) {
    const bt = what => 'packages[' + i + '] ' + what;
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) fail('DE_INPUT', bt('must be an object'));
    const context = text(binding.context, bt('context'));
    if (boundContexts.has(context)) fail('DE_INPUT', bt('context ' + context + ' is bound twice'));
    boundContexts.add(context);
    const pkg = text(binding.package, bt('package'));
    if (!pkg.split('.').every(p => /^[a-z][a-z0-9_]*$/u.test(p) && !KEYWORDS.has(p))) {
      fail('DE_INPUT', bt('package must be a dotted lowercase-root Scala package'));
    }
  }
  return boundContexts;
}

function checkAggregateFields(fields, at, packages) {
  if (!Array.isArray(fields) || fields.length === 0) fail('DE_INPUT', at('fields must be a nonempty array'));
  const seenFields = new Set();
  for (const [j, field] of fields.entries()) {
    const ft = what => at('fields[' + j + '] ' + what);
    if (!field || typeof field !== 'object' || Array.isArray(field)) fail('DE_INPUT', ft('must be an object'));
    const fname = identifier(field.name, ft('name'));
    if (seenFields.has(fname)) fail('DE_INPUT', ft('field ' + fname + ' is declared twice'));
    seenFields.add(fname);
    checkTypeTree(field.type, ft('type'), packages);
    checkLiteral(field.default, ft('default'), packages);
    if (field.type.form === 'sealed-enum'
      && (field.default.kind !== 'sealed-enum' || !field.type.values.some(v => v.wire === field.default.value))) {
      fail('DE_INPUT', ft('sealed-enum default ' + JSON.stringify(field.default.value) + ' is outside declared values'));
    }
    checkSource(field.source, ft('source'));
  }
}

function checkEventSlots(slots, et, packages) {
  if (!Array.isArray(slots)) fail('DE_INPUT', et('slots must be an array'));
  const seenSlots = new Set();
  for (const [k, slot] of slots.entries()) {
    const st = what => et('slots[' + k + '] ' + what);
    if (!slot || typeof slot !== 'object' || Array.isArray(slot)) fail('DE_INPUT', st('must be an object'));
    const sname = identifier(slot.name, st('name'));
    if (seenSlots.has(sname)) fail('DE_INPUT', st('slot ' + sname + ' is declared twice'));
    seenSlots.add(sname);
    checkTypeTree(slot.valueType, st('valueType'), packages);
  }
}

function checkAggregateEvents(events, at, packages) {
  if (!Array.isArray(events)) fail('DE_INPUT', at('events must be an array'));
  const seenEvents = new Set();
  for (const [j, event] of events.entries()) {
    const et = what => at('events[' + j + '] ' + what);
    if (!event || typeof event !== 'object' || Array.isArray(event)) fail('DE_INPUT', et('must be an object'));
    const ename = identifier(event.name, et('name'));
    if (seenEvents.has(ename)) fail('DE_INPUT', et('event ' + ename + ' is declared twice'));
    seenEvents.add(ename);
    checkSource(event.source, et('source'));
    checkEventSlots(event.slots, et, packages);
  }
}

function checkInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('DE_INPUT', 'input must be an object');
  if (input.schemaVersion !== SCHEMA) fail('DE_INPUT', 'unsupported schemaVersion: ' + JSON.stringify(input.schemaVersion));
  const boundContexts = checkPackageBindings(input.packages);
  if (!Array.isArray(input.aggregates) || input.aggregates.length === 0) fail('DE_INPUT', 'aggregates must be a nonempty array');
  const seenAggs = new Set();
  for (const [i, agg] of input.aggregates.entries()) {
    const at = what => 'aggregates[' + i + '] ' + what;
    if (!agg || typeof agg !== 'object' || Array.isArray(agg)) fail('DE_INPUT', at('must be an object'));
    const context = text(agg.context, at('context'));
    if (!boundContexts.has(context)) fail('DE_INPUT', at('context ' + context + ' has no package binding'));
    const name = identifier(agg.name, at('name'));
    const aggKey = context + '/' + name;
    if (seenAggs.has(aggKey)) fail('DE_INPUT', at('aggregate ' + name + ' is declared twice in context ' + context));
    seenAggs.add(aggKey);
    checkSource(agg.source, at('source'));
    if (agg.typedId !== undefined && typeof agg.typedId !== 'boolean') fail('DE_INPUT', at('typedId must be a boolean'));
    if (agg.entityIdFields !== undefined) {
      if (!Array.isArray(agg.entityIdFields) || agg.entityIdFields.length < 2) {
        fail('DE_INPUT', at('entityIdFields must declare at least two fields (composite entityId)'));
      }
      agg.entityIdFields.forEach((f, j) => identifier(f, at('entityIdFields[' + j + ']')));
    }
    checkAggregateFields(agg.fields, at, input.packages);
    checkAggregateEvents(agg.events, at, input.packages);
  }
}

const packageOf = (context, packages) => packages.find(p => p.context === context).package;
const pathOf = (pkg, rel) => {
  const slash = rel.lastIndexOf('/');
  return scalaSubpackagePath(pkg, rel.slice(0, slash).replaceAll('/', '.'), rel.slice(slash + 1));
};

const scalaType = (type, ownContext, packages) => {
  if (type.form === 'sealed-enum') return symbol(type.name);
  if (type.form === 'primitive') return PRIMITIVES.get(type.name);
  if (type.form === 'nominal') {
    if (type.context === ownContext) return symbol(type.name);
    return packageOf(type.context, packages) + '.domain.values.' + symbol(type.name);
  }
  if (type.form === 'optional') return 'Option[' + scalaType(type.element, ownContext, packages) + ']';
  if (type.form === 'sequence') return 'Vector[' + scalaType(type.element, ownContext, packages) + ']';
  if (type.form === 'tx-context') {
    const payload = type.context === ownContext
      ? symbol(type.payload)
      : packageOf(type.context, packages) + '.domain.values.' + symbol(type.payload);
    return 'TxContext[' + payload + ']';
  }
  return 'Map[' + scalaType(type.key, ownContext, packages) + ', ' + scalaType(type.value, ownContext, packages) + ']';
};

const usesOwnValues = (type, ownContext) => {
  if (type.form === 'tx-context') return type.context === ownContext;
  if (type.form === 'nominal') return type.context === ownContext;
  if (type.form === 'optional' || type.form === 'sequence') return usesOwnValues(type.element, ownContext);
  if (type.form === 'map') return usesOwnValues(type.key, ownContext) || usesOwnValues(type.value, ownContext);
  return false;
};

const literalUsesOwnValues = (lit, ownContext) => {
  if (lit.kind === 'nominal-wrapper') return lit.context === ownContext || literalUsesOwnValues(lit.inner, ownContext);
  if (lit.kind === 'nominal-exact-decimal' || lit.kind === 'nominal-exact-unit-decimal') return lit.context === ownContext;
  if (lit.kind === 'nominal-record') return lit.context === ownContext || lit.args.some(a => literalUsesOwnValues(a, ownContext));
  if (lit.kind === 'optional') return lit.present && literalUsesOwnValues(lit.value, ownContext);
  if (lit.kind === 'sequence') return lit.elements.some(e => literalUsesOwnValues(e, ownContext));
  if (lit.kind === 'map') return lit.entries.some(e => literalUsesOwnValues(e.key, ownContext) || literalUsesOwnValues(e.value, ownContext));
  return false;
};

const valueDeps = (type, packages) => {
  if (type.form === 'tx-context') return [pathOf(packageOf(type.context, packages), 'domain/values/' + type.payload + '.scala')];
  if (type.form === 'nominal') return [pathOf(packageOf(type.context, packages), 'domain/values/' + type.name + '.scala')];
  if (type.form === 'optional' || type.form === 'sequence') return valueDeps(type.element, packages);
  if (type.form === 'map') return [...valueDeps(type.key, packages), ...valueDeps(type.value, packages)];
  return [];
};

const renderNominalRef = (context, name, ownContext, packages) =>
  context === ownContext ? symbol(name) : packageOf(context, packages) + '.domain.values.' + symbol(name);

const renderLiteral = (lit, ownContext, packages) => {
  if (lit.kind === 'sealed-enum') return JSON.stringify(lit.value);
  if (lit.kind === 'string') return JSON.stringify(lit.value);
  if (lit.kind === 'boolean') return String(lit.value);
  if (lit.kind === 'integer') return lit.value + 'L';
  if (lit.kind === 'decimal') return 'BigDecimal(' + JSON.stringify(lit.value) + ')';
  if (lit.kind === 'nominal-wrapper')
    {return renderNominalRef(lit.context, lit.name, ownContext, packages) + '(' + renderLiteral(lit.inner, ownContext, packages) + ')';}
  if (lit.kind === 'nominal-exact-decimal') {
    const ref = renderNominalRef(lit.context, lit.name, ownContext, packages);
    return ref + '.create(BigDecimal(' + JSON.stringify(lit.amount) + ')).getOrElse(' + ref + '.Zero)';
  }
  if (lit.kind === 'nominal-exact-unit-decimal') {
    const ref = renderNominalRef(lit.context, lit.name, ownContext, packages);
    return ref + '.create(BigDecimal(' + JSON.stringify(lit.amount) + '), ' + JSON.stringify(lit.unit) + ').getOrElse(' + ref + '.Zero)';
  }
  if (lit.kind === 'nominal-record')
    {return renderNominalRef(lit.context, lit.name, ownContext, packages) + '(' + lit.args.map(a => renderLiteral(a, ownContext, packages)).join(', ') + ')';}
  if (lit.kind === 'optional') return lit.present ? 'Some(' + renderLiteral(lit.value, ownContext, packages) + ')' : 'None';
  if (lit.kind === 'sequence') return 'Vector(' + lit.elements.map(e => renderLiteral(e, ownContext, packages)).join(', ') + ')';
  return 'Map(' + lit.entries.map(e => renderLiteral(e.key, ownContext, packages) + ' -> ' + renderLiteral(e.value, ownContext, packages)).join(', ') + ')';
};

function renderEventDecl(ev, ownContext, packages) {
  const fields = ev.slots.map(s => symbol(s.name) + ': ' + scalaType(s.valueType, ownContext, packages));
  const oneLine = '  final case class ' + symbol(ev.name) + '(' + fields.join(', ') + ') extends Event';
  if (fields.length > 4 || oneLine.length > 110) {
    return '  final case class ' + symbol(ev.name) + '(\n    ' + fields.join(',\n    ') + '\n  ) extends Event';
  }
  return oneLine;
}

function renderAggregatePair(agg, packages, rp) {
  const pkg = packageOf(agg.context, packages);
  const name = symbol(agg.name);
  const entityPath = pathOf(pkg, 'domain/entities/' + agg.name + 'Entity.scala');

  const paramList = agg.fields.map(f => symbol(f.name) + ': ' + scalaType(f.type, agg.context, packages));
  const namedInitials = agg.fields.map(f => {
    if (f.type.form === 'sealed-enum') {
      const v = f.type.values.find(x => x.wire === f.default.value);
      return symbol(f.name) + ' = ' + symbol(f.type.name) + '.' + symbol(v.name);
    }
    return symbol(f.name) + ' = ' + renderLiteral(f.default, agg.context, packages);
  });
  const eventSlots = agg.events.flatMap(e => e.slots);
  const deps = [...new Set([
    ...agg.fields.flatMap(f => valueDeps(f.type, packages)),
    ...eventSlots.flatMap(s => valueDeps(s.valueType, packages)),
  ])];
  const stateSources = [agg.source, ...agg.fields.map(f => f.source)];

  const importValues =
    agg.fields.some(f => usesOwnValues(f.type, agg.context)) ||
    agg.fields.some(f => literalUsesOwnValues(f.default, agg.context)) ||
    eventSlots.some(s => usesOwnValues(s.valueType, agg.context));
  const oneLineState = '  final case class State(' + paramList.join(', ') + ')';
  const stateDecl = paramList.length > 4 || oneLineState.length > 100
    ? '  final case class State(\n    ' + paramList.join(',\n    ') + '\n  )'
    : oneLineState;
  const eventDecls = agg.events.map(ev => renderEventDecl(ev, agg.context, packages)).join('\n');

  const idField = agg.fields.find(f => f.name === agg.idField) ?? agg.fields[0];
  const idFieldName = symbol(idField.name);
  const idFieldType = scalaType(idField.type, agg.context, packages);

  // H-12 candidate naming (pending Barry decision): sealed phase/status
  // trait named after the field, typed id <Agg>Id, composite <Agg>EntityId.
  const sealedDecls = agg.fields.filter(f => f.type.form === 'sealed-enum').map(f => {
    const t = symbol(f.type.name);
    const cases = f.type.values.map(v =>
      '    case object ' + symbol(v.name) + ' extends ' + t + ' { val wire: String = ' + JSON.stringify(v.wire) + ' }').join('\n');
    const all = f.type.values.map(v => symbol(v.name)).join(', ');
    return '  sealed trait ' + t + ' extends CborSerializable { def wire: String }\n' +
      '  object ' + t + ' {\n' + cases + '\n' +
      '    val all: Vector[' + t + '] = Vector(' + all + ')\n' +
      '    def fromWire(wire: String): Option[' + t + '] = all.find(_.wire == wire)\n  }\n\n';
  }).join('');
  const typedIdDecl = agg.typedId
    ? '  final case class ' + agg.name + 'Id(value: String) extends CborSerializable\n\n' : '';
  const entityIdDecl = Array.isArray(agg.entityIdFields) && agg.entityIdFields.length >= 2
    ? (() => {
        const fields = agg.entityIdFields;
        const params = fields.map(f => symbol(f) + ': String').join(', ');
        const pattern = fields.map(symbol).join(', ');
        const guard = fields.map(f => symbol(f) + '.nonEmpty').join(' && ');
        return '  final case class ' + agg.name + 'EntityId(' + params + ') extends CborSerializable {\n' +
          '    def wire: String = Seq(' + pattern + ').mkString("|")\n  }\n' +
          '  object ' + agg.name + 'EntityId {\n' +
          '    def fromWire(wire: String): Either[String, ' + agg.name + 'EntityId] =\n' +
          '      wire.split("\\\\|", -1).toVector match {\n' +
          '        case Vector(' + pattern + ') if ' + guard + ' => Right(' + agg.name + 'EntityId(' + pattern + '))\n' +
          '        case _ => Left(s"invalid ' + agg.name + 'EntityId wire: $wire")\n      }\n  }\n\n';
      })()
    : '';

  const usesTxContext = JSON.stringify([agg.fields.map(f => f.type), eventSlots.map(s2 => s2.valueType)]).includes('"tx-context"');
  let entityContent = 'package ' + pkg + '.domain.entities\n\n' +
    (importValues ? 'import ' + pkg + '.domain.values._\n' : '') +
    (usesTxContext ? `import ${rp.commonPackage}.TxContext\n` : '') +
    `import ${rp.commonPackage}.CborSerializable\n\n` +
    'object ' + name + 'Entity {\n' +
    sealedDecls + typedIdDecl + entityIdDecl +
    stateDecl + '\n\n';
  const startChar = entityContent.length;
  entityContent += '  def empty: State = State(\n    ' + namedInitials.join(',\n    ') + '\n  )\n';
  const endChar = entityContent.length;
  entityContent += '\n  def empty(' + idFieldName + ': ' + idFieldType + '): State = empty.copy(' + idFieldName + ' = ' + idFieldName + ')\n' +
    (agg.typedId && idFieldType === 'String'
      ? '\n  def empty(id: ' + agg.name + 'Id): State = empty.copy(' + idFieldName + ' = id.value)\n' : '') +
    '\n  sealed trait Event extends CborSerializable\n' +
    (eventDecls ? eventDecls + '\n' : '') +
    '\n  type EventHandler = (State, Event) => State\n' +
    '}\n';

  const startBytes = Buffer.byteLength(entityContent.slice(0, startChar));
  const endBytes = Buffer.byteLength(entityContent.slice(0, endChar));
  const span = { start: startBytes, end: endBytes, text: entityContent.slice(startChar, endChar) };

  const entityFile = {
    path: entityPath,
    content: entityContent,
    kind: 'entity',
    sources: [...stateSources, ...agg.events.map(e => e.source)],
    deps,
    codeMappings: [{ knowledgeKey: knowledgeOf(agg.source), span, scope: { ...span } }],
  };
  return [entityFile];
}

/** Full provenance surface of the contract: [State, Entity] per aggregate, in order. */
export function renderDomainEntityFiles(inputJson) {
  const input = parseStrictJson(Buffer.from(JSON.stringify(inputJson), 'utf8'));
  checkInput(input);
  const rp = runtimeFromContract(input);
  return input.aggregates.flatMap(agg => renderAggregatePair(agg, input.packages, rp));
}

const renderAll = input => Object.fromEntries(renderDomainEntityFiles(input).map(f => [f.path, f.content]));

export const family = {
  id: 'domain-entity',
  familyNumber: 2,
  inputSchema: SCHEMA,
  checkInput,
  renderAll,
};
