// Saga mutation batch D (1/2): scala-play non-saga templates, pure helpers.
// Exact-output / difference-matrix assertions only; no substring checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { toV1DefaultLiteral } from '../lib/v2/targets/scala-play/scala-domain/_internal/default-literal.mjs';
import {
  simplifyBoolExpr, renderPathScala, renderValScala, renderAssignValScala, renderCleanBoolScala,
} from '../lib/v2/targets/scala-play/ears-simplify.mjs';
import { resolveSqlDialect, sqlDialectByName } from '../lib/v2/targets/scala-play/sql-dialect.mjs';
import { buildEndpointAuthzSpec, buildAuthCoreEndpointCall } from '../lib/v2/targets/scala-play/endpoint-authz-spec.mjs';
import { DECISION_KERNEL_LINES, COMMON_TYPES_LINES } from '../lib/v2/targets/scala-play/common-kernel.mjs';
import {
  typedPortTypeLines, typedEffectsAndResponseLines, legacyPortTypeLines, legacyEffectsAndResponseLines,
} from '../lib/v2/targets/scala-play/scala-domain/_internal/application-port-lines.mjs';
import { repositoryTxDecls, repositoryTxImpl } from '../lib/v2/targets/scala-play/readside-tx.mjs';
import { renderProjectionSessionFiles } from '../lib/v2/targets/scala-play/projection-session.mjs';
import {
  storageBuildDeps, assertConfBuildConsistent, renderServiceConfigurationScala,
} from '../lib/v2/targets/scala-play/conf-build-reconcile.mjs';
import {
  pgContextIdentifiers, emitPostgresAuthority, emitPostgresAuthoritySql,
  emitPostgresDispatcherReferenceConf, emitRocketMqOutbox,
} from '../lib/v2/targets/scala-play/postgres-authority.mjs';
import {
  checkInput as srCheck, renderServiceRuntimeFiles, renderAll as srRenderAll,
  runNegatives as srNegatives, family as srFamily,
} from '../lib/v2/targets/scala-play/families/service-runtime.mjs';

const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function exactError(fn, message) {
  assert.throws(fn, e => e instanceof Error && e.message === message);
}

// ---------- default-literal ----------
const nominalIdx = {
  exactByName: new Map([
    ['Money', { name: 'Money', scale: 2, form: 'unit-decimal', units: ['USD'] }],
    ['Cash', { name: 'Cash', scale: 3, form: 'unit-decimal', units: [] }],
    ['Price', { name: 'Price', scale: 0 }],
    ['Rate', { name: 'Rate' }],
  ]),
  voByName: new Map([
    ['EmptyVo', { name: 'EmptyVo' }],
    ['Addr', { name: 'Addr', fields: [
      { resolvedType: { kind: 'string' }, defaultValue: 'x' },
      { resolvedType: { kind: 'int' } },
    ] }],
  ]),
};
const lit = (resolvedType, defaultValue) => toV1DefaultLiteral({ resolvedType, defaultValue }, 'ctx', nominalIdx);

test('default-literal: scalar matrix', () => {
  assert.deepEqual(toV1DefaultLiteral({}, 'ctx', nominalIdx), { kind: 'string', value: '' });
  assert.deepEqual(lit(null, 1), { kind: 'string', value: '' });
  assert.deepEqual(lit('int', 1), { kind: 'string', value: '' });
  assert.deepEqual(lit({ kind: 'wat' }, 1), { kind: 'string', value: '' });
  const ints = [[undefined, '0'], [3.9, '3'], [-3.9, '-3'], ['7', '7'], ['abc', '0'], [null, '0'], [Infinity, '0'], [0, '0']];
  for (const [d, v] of ints) assert.deepEqual(lit({ kind: 'int' }, d), { kind: 'integer', value: v });
  const bools = [[undefined, false], [0, false], [1, true], ['', false], ['false', true], [null, false], [true, true]];
  for (const [d, v] of bools) assert.deepEqual(lit({ kind: 'bool' }, d), { kind: 'boolean', value: v });
  const strs = [[undefined, ''], [42, '42'], [null, 'null'], ['', ''], [false, 'false']];
  for (const [d, v] of strs) assert.deepEqual(lit({ kind: 'string' }, d), { kind: 'string', value: v });
});

test('default-literal: decimal scale and fallback matrix', () => {
  const dec = (scale, d) => lit({ kind: 'decimal', scale }, d);
  assert.deepEqual(dec(2, undefined), { kind: 'decimal', value: '0.00' });
  assert.deepEqual(dec(0, undefined), { kind: 'decimal', value: '0' });
  assert.deepEqual(dec(undefined, undefined), { kind: 'decimal', value: '0.00' });
  assert.deepEqual(dec(3, '12.340'), { kind: 'decimal', value: '12.340' });
  assert.deepEqual(dec(2, '-5'), { kind: 'decimal', value: '-5' });
  assert.deepEqual(dec(2, 1.5), { kind: 'decimal', value: '1.5' });
  for (const bad of ['abc', '', '.5', '5.', '1e3', '+5', null]) {
    assert.deepEqual(dec(2, bad), { kind: 'decimal', value: '0.00' }, String(bad));
  }
  assert.deepEqual(dec(0, 'abc'), { kind: 'decimal', value: '0' });
});

test('default-literal: optional/sequence/map nesting matrix', () => {
  const optInt = { kind: 'optional', element: { kind: 'int' } };
  for (const d of [undefined, null, 'null', 'none']) {
    assert.deepEqual(lit(optInt, d), { kind: 'optional', present: false });
  }
  assert.deepEqual(lit(optInt, 0), { kind: 'optional', present: true, value: { kind: 'integer', value: '0' } });
  assert.deepEqual(lit(optInt, 5), { kind: 'optional', present: true, value: { kind: 'integer', value: '5' } });
  assert.deepEqual(
    lit({ kind: 'optional', element: { kind: 'string' } }, ''),
    { kind: 'optional', present: true, value: { kind: 'string', value: '' } });
  assert.deepEqual(
    lit({ kind: 'optional', element: { kind: 'bool' } }, false),
    { kind: 'optional', present: true, value: { kind: 'boolean', value: false } });
  const seqInt = { kind: 'sequence', element: { kind: 'int' } };
  assert.deepEqual(lit(seqInt, [1, 2.7]), { kind: 'sequence', elements: [
    { kind: 'integer', value: '1' }, { kind: 'integer', value: '2' }] });
  assert.deepEqual(lit(seqInt, []), { kind: 'sequence', elements: [] });
  assert.deepEqual(lit(seqInt, '12'), { kind: 'sequence', elements: [] });
  assert.deepEqual(lit(seqInt, undefined), { kind: 'sequence', elements: [] });
  const mapSI = { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } };
  assert.deepEqual(lit(mapSI, { a: 1, b: 2 }), { kind: 'map', entries: [
    { key: { kind: 'string', value: 'a' }, value: { kind: 'integer', value: '1' } },
    { key: { kind: 'string', value: 'b' }, value: { kind: 'integer', value: '2' } }] });
  assert.deepEqual(lit(mapSI, []), { kind: 'map', entries: [] });
  assert.deepEqual(lit(mapSI, null), { kind: 'map', entries: [] });
  assert.deepEqual(lit(mapSI, 'ab'), { kind: 'map', entries: [] });
  assert.deepEqual(lit(mapSI, undefined), { kind: 'map', entries: [] });
  assert.deepEqual(
    lit({ kind: 'map', value: { kind: 'bool' } }, { k: true }),
    { kind: 'map', entries: [{ key: { kind: 'string', value: 'k' }, value: { kind: 'boolean', value: true } }] });
  assert.deepEqual(
    lit({ kind: 'map', key: { kind: 'int' }, value: { kind: 'string' } }, { 3: 'v' }),
    { kind: 'map', entries: [{ key: { kind: 'integer', value: '3' }, value: { kind: 'string', value: 'v' } }] });
});

test('default-literal: nominal record matrix', () => {
  const rec = typeName => lit({ kind: 'record', typeName }, undefined);
  assert.deepEqual(rec('Money'), { kind: 'nominal-exact-unit-decimal', context: 'ctx', name: 'Money', amount: '0.00', unit: 'USD' });
  assert.deepEqual(rec('Cash'), { kind: 'nominal-exact-unit-decimal', context: 'ctx', name: 'Cash', amount: '0.000', unit: 'CNY' });
  assert.deepEqual(rec('Price'), { kind: 'nominal-exact-decimal', context: 'ctx', name: 'Price', amount: '0' });
  assert.deepEqual(rec('Rate'), { kind: 'nominal-exact-decimal', context: 'ctx', name: 'Rate', amount: '0.00' });
  assert.deepEqual(rec('Addr'), { kind: 'nominal-record', context: 'ctx', name: 'Addr', args: [
    { kind: 'string', value: 'x' }, { kind: 'integer', value: '0' }] });
  assert.deepEqual(rec('EmptyVo'), { kind: 'nominal-record', context: 'ctx', name: 'EmptyVo', args: [] });
  assert.deepEqual(rec('Unknown'), { kind: 'string', value: '' });
});

// ---------- ears-simplify: simplifyBoolExpr ----------
const V = name => ({ kind: 'var', name });
const B = value => ({ kind: 'boolean', value });
const CMP = (op, l = V('x'), r = { kind: 'number', value: '1', scale: 0 }) => ({ kind: 'compare', op, left: l, right: r });
const BIN = (op, left, right) => ({ kind: 'binary', op, left, right });

test('ears simplify: atoms, not, compare flips', () => {
  assert.equal(simplifyBoolExpr(null), null);
  assert.equal(simplifyBoolExpr('x'), 'x');
  assert.deepEqual(simplifyBoolExpr(B(true)), B(true));
  assert.deepEqual(simplifyBoolExpr(B(true), true), B(false));
  assert.deepEqual(simplifyBoolExpr(B(false), true), B(true));
  assert.deepEqual(simplifyBoolExpr({ kind: 'not', argument: CMP('>') }), CMP('<='));
  assert.deepEqual(simplifyBoolExpr({ kind: 'not', argument: { kind: 'not', argument: CMP('<') } }), CMP('<'));
  for (const [op, flipped] of [['>', '<='], ['>=', '<'], ['<', '>='], ['<=', '>'], ['==', '!='], ['!=', '==']]) {
    assert.deepEqual(simplifyBoolExpr(CMP(op), true), CMP(flipped), op);
    assert.deepEqual(simplifyBoolExpr(CMP(op)), CMP(op), op);
  }
  assert.deepEqual(simplifyBoolExpr(CMP('=~'), true), CMP('=~'));
  assert.deepEqual(simplifyBoolExpr({ kind: 'emptiness', check: 'empty', target: V('xs') }, true),
    { kind: 'emptiness', check: 'nonempty', target: V('xs') });
  assert.deepEqual(simplifyBoolExpr({ kind: 'emptiness', check: 'nonempty', target: V('xs') }, true),
    { kind: 'emptiness', check: 'empty', target: V('xs') });
  assert.deepEqual(simplifyBoolExpr({ kind: 'emptiness', check: 'empty', target: V('xs') }),
    { kind: 'emptiness', check: 'empty', target: V('xs') });
  const q = quantifier => ({ kind: 'quantifier', quantifier, variable: 'i', collection: V('xs'), body: CMP('>') });
  assert.deepEqual(simplifyBoolExpr(q('forall'), true), { ...q('exists'), body: CMP('<=') });
  assert.deepEqual(simplifyBoolExpr(q('exists'), true), { ...q('forall'), body: CMP('<=') });
  assert.deepEqual(simplifyBoolExpr(q('forall')), q('forall'));
  const other = { kind: 'call', name: 'f', args: [] };
  assert.deepEqual(simplifyBoolExpr(other), other);
  assert.deepEqual(simplifyBoolExpr(other, true), { kind: 'not', argument: other });
});

test('ears simplify: binary identity/absorbing/De Morgan matrix', () => {
  const a = CMP('>'); const b = CMP('<');
  assert.deepEqual(simplifyBoolExpr(BIN('and', B(true), b)), b);
  assert.deepEqual(simplifyBoolExpr(BIN('and', B(false), b)), B(false));
  assert.deepEqual(simplifyBoolExpr(BIN('and', a, B(true))), a);
  assert.deepEqual(simplifyBoolExpr(BIN('and', a, B(false))), B(false));
  assert.deepEqual(simplifyBoolExpr(BIN('or', B(true), b)), B(true));
  assert.deepEqual(simplifyBoolExpr(BIN('or', B(false), b)), b);
  assert.deepEqual(simplifyBoolExpr(BIN('or', a, B(true))), B(true));
  assert.deepEqual(simplifyBoolExpr(BIN('or', a, B(false))), a);
  assert.deepEqual(simplifyBoolExpr(BIN('and', a, b)), BIN('and', a, b));
  assert.deepEqual(simplifyBoolExpr(BIN('and', a, b), true), BIN('or', CMP('<='), CMP('>=')));
  assert.deepEqual(simplifyBoolExpr(BIN('or', a, b), true), BIN('and', CMP('<='), CMP('>=')));
  // Negated identity: not(true and b) = not b ; not(false or b) = not b
  assert.deepEqual(simplifyBoolExpr(BIN('and', B(true), b), true), CMP('>='));
  assert.deepEqual(simplifyBoolExpr(BIN('or', B(false), b), true), CMP('>='));
  assert.deepEqual(simplifyBoolExpr(BIN('and', B(false), b), true), B(true));
  assert.deepEqual(simplifyBoolExpr(BIN('or', B(true), b), true), B(false));
});

test('ears simplify: in-interval negation matrix', () => {
  const inE = (leftInclusive, rightInclusive) => ({
    kind: 'in', element: V('x'),
    target: { kind: 'interval', leftInclusive, rightInclusive,
      min: { kind: 'number', value: '1', scale: 0 }, max: { kind: 'number', value: '9', scale: 0 } },
  });
  const lo = op => ({ kind: 'compare', op, left: V('x'), right: { kind: 'number', value: '1', scale: 0 } });
  const hi = op => ({ kind: 'compare', op, left: V('x'), right: { kind: 'number', value: '9', scale: 0 } });
  assert.deepEqual(simplifyBoolExpr(inE(true, true), true), BIN('or', lo('<'), hi('>')));
  assert.deepEqual(simplifyBoolExpr(inE(false, false), true), BIN('or', lo('<='), hi('>=')));
  assert.deepEqual(simplifyBoolExpr(inE(true, false), true), BIN('or', lo('<'), hi('>=')));
  assert.deepEqual(simplifyBoolExpr(inE(false, true), true), BIN('or', lo('<='), hi('>')));
  assert.deepEqual(simplifyBoolExpr(inE(true, true)), inE(true, true));
  const inSet = { kind: 'in', element: V('x'), target: { kind: 'set', elements: [{ kind: 'string', value: 'A' }] } };
  assert.deepEqual(simplifyBoolExpr(inSet), inSet);
  assert.deepEqual(simplifyBoolExpr(inSet, true), { kind: 'not', argument: inSet });
});

// ---------- ears-simplify: rendering ----------
function mkEnv(over = {}) {
  return {
    paramTypes: new Map([
      ['x', { kind: 'int' }], ['amount', { kind: 'decimal', scale: 2 }],
      ['name', { kind: 'string' }], ['flag', { kind: 'bool' }],
      ['maybe', { kind: 'optional', element: { kind: 'string' } }],
      ['maybeN', { kind: 'optional', element: { kind: 'int' } }],
      ['items', { kind: 'sequence', element: { kind: 'int' } }],
      ['prices', { kind: 'map', key: { kind: 'string' }, value: { kind: 'decimal', scale: 2 } }],
      ['counts', { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } }],
      ['rows', { kind: 'map', key: { kind: 'string' }, value: { kind: 'record', fields: {
        amt: { kind: 'decimal', scale: 2 }, qty: { kind: 'int' }, ccy: { kind: 'string' },
        inner: { kind: 'optional', element: { kind: 'record', fields: { qty: { kind: 'int' } } } },
      } } }],
      ['cust', { kind: 'record', fields: {
        name: { kind: 'string' },
        addr: { kind: 'optional', element: { kind: 'record', fields: { city: { kind: 'string' } } } },
        zip: { kind: 'optional', element: { kind: 'string' } },
      } }],
      ['optCust', { kind: 'optional', element: { kind: 'record', fields: { name: { kind: 'string' } } } }],
    ]),
    stateTypes: new Map([
      ['balance', { kind: 'decimal', scale: 2 }],
      ['status', { kind: 'string', sealedEnum: true }],
      ['owner', { kind: 'record', fields: { name: { kind: 'string' } } }],
    ]),
    aliases: new Set(['a']),
    ...over,
  };
}
const M = (object, field) => ({ kind: 'member', object, field });
const NUM = (value, scale = 0) => ({ kind: 'number', value, scale });
const STR = value => ({ kind: 'string', value });

test('ears renderVal: literals and vars', () => {
  const env = mkEnv();
  assert.equal(renderValScala(null, env), '""');
  assert.equal(renderValScala(B(true), env), 'true');
  assert.equal(renderValScala(B(false), env), 'false');
  assert.equal(renderValScala({ kind: 'none' }, env), 'None');
  assert.equal(renderValScala(STR('a"b'), env), '"a\\"b"');
  assert.equal(renderValScala(NUM('7'), env), '7L');
  assert.equal(renderValScala(NUM('7.50', 2), env), 'BigDecimal("7.50")');
  assert.equal(renderValScala(V('x'), env), 'x');
  assert.equal(renderValScala(V('balance'), env), 'state.balance');
  assert.equal(renderValScala(V('unknown'), env), 'unknown');
  const prefixed = mkEnv({ paramPrefix: 'param', paramPaths: new Map([['x', 'reservation.x']]) });
  assert.equal(renderValScala(V('x'), prefixed), 'param.reservation.x');
  assert.equal(renderValScala(V('amount'), prefixed), 'param.amount');
  assert.equal(renderValScala(V('balance'), prefixed), 'state.balance');
  const bound = mkEnv({ boundVars: new Set(['balance']) });
  assert.equal(renderValScala(V('balance'), bound), 'balance');
  exactError(() => renderValScala({ kind: 'wat' }, env), 'Unsupported EARS expression kind in renderValScala: wat');
});

test('ears renderPath: member chains, aliases, optionals, index', () => {
  const env = mkEnv();
  assert.equal(renderPathScala(M(V('cust'), 'name'), env), 'cust.name');
  assert.equal(renderPathScala(M(M(V('cust'), 'addr'), 'city'), env), 'cust.addr.map(_.city).getOrElse("")');
  assert.equal(renderPathScala(M(V('cust'), 'zip'), env), 'cust.zip');
  assert.equal(renderPathScala(M(V('optCust'), 'name'), env), 'optCust.map(_.name).getOrElse("")');
  assert.equal(renderPathScala(M(M(V('a'), 'owner'), 'name'), env), 'state.owner.name');
  assert.equal(renderPathScala(M(V('a'), 'status'), env), 'state.status.wire');
assert.equal(renderPathScala(M(V('a'), 'balance'), env), 'state.balance');
  assert.equal(renderPathScala(M(V('balance'), 'x'), env), 'state.balance.x');
  assert.equal(renderPathScala(M(NUM('1'), 'x'), env), '""');
  const bound = mkEnv({ boundVars: new Set(['cust']), boundVarTypes: new Map([['cust', { kind: 'record', fields: { name: { kind: 'string' } } }]]) });
  assert.equal(renderPathScala(M(V('cust'), 'name'), bound), 'cust.name');
  const prefixed = mkEnv({ paramPrefix: 'param', paramPaths: new Map([['cust', 'reservation.cust']]) });
  assert.equal(renderPathScala(M(V('cust'), 'name'), prefixed), 'param.reservation.cust.name');
  const prefixedNoPath = mkEnv({ paramPrefix: 'param' });
  assert.equal(renderPathScala(M(V('cust'), 'name'), prefixedNoPath), 'param.cust.name');
  // index forms
  const idx = (collection, index) => ({ kind: 'index', collection, index });
  assert.equal(renderValScala(idx(V('counts'), STR('a')), env), 'counts.get("a").getOrElse(0L)');
  assert.equal(renderValScala(idx(V('prices'), STR('a')), env), 'prices.get("a").getOrElse(BigDecimal("0"))');
  assert.equal(renderValScala(M(idx(V('rows'), STR('a')), 'ccy'), env), 'rows.get("a").map(_.ccy).getOrElse("")');
  assert.equal(renderValScala(M(M(idx(V('rows'), STR('a')), 'inner'), 'qty'), env),
    'rows.get("a").flatMap(_.inner).map(_.qty).getOrElse(0L)');
});

test('ears renderVal: arith/call/host matrix', () => {
  const env = mkEnv();
  const arith = (op, left, right) => ({ kind: 'arith', op, left, right });
  assert.equal(renderValScala(arith('+', V('x'), NUM('1')), env), '(x + 1L)');
  assert.equal(renderValScala(arith('+', V('amount'), NUM('1.5', 1)), env), '(amount + BigDecimal("1.5"))');
  assert.equal(renderValScala(arith('+', V('x'), V('amount')), env), '(BigDecimal(x) + amount)');
  assert.equal(renderValScala({ kind: 'neg', argument: V('x') }, env), '(-x)');
  assert.equal(renderValScala({ kind: 'neg', argument: NUM('2.5', 1) }, env), '(-BigDecimal("2.5"))');
  const call = (name, args, extra = {}) => ({ kind: 'call', name, args, ...extra });
  assert.equal(renderValScala(call('count', [V('items')]), env), 'items.size.toLong');
  assert.equal(renderValScala(call('len', [M(V('prices'), 'values')]), env), 'prices.values.size.toLong');
  assert.equal(renderValScala(call('sum', [V('items')]), env), 'items.foldLeft(0L)(_ + _)');
  assert.equal(renderValScala(call('sum', [M(V('prices'), 'values')]), env), 'prices.values.foldLeft(BigDecimal("0"))(_ + _)');
  assert.equal(renderValScala(call('sum', [M(M(V('rows'), 'values'), 'amt')]), env),
    'rows.values.foldLeft(BigDecimal("0"))((acc, v) => acc + v.amt)');
  assert.equal(renderValScala(call('sum', [M(M(V('rows'), 'values'), 'amt')],
    { where: CMP('==', V('ccy'), STR('USD')) }), env),
    'rows.values.filter(v => v.ccy == "USD").foldLeft(BigDecimal("0"))((acc, v) => acc + v.amt)');
  assert.equal(renderValScala(call('sum', [NUM('1')]), env), '1L.foldLeft(BigDecimal("0"))((a, b) => a + b)');
  assert.equal(renderValScala(call('other', [V('x'), STR('a')]), env), 'other(x, "a")');
  const fnEnv = mkEnv({ stateFunctions: new Map([['fee', { returnsResolvedType: { kind: 'decimal' } }]]),
    stateFunctionsObject: 'StateFns' });
  assert.equal(renderValScala(call('fee', [V('x')]), fnEnv), 'StateFns.fee(state, x)');
  assert.equal(renderValScala(call('fee', []), fnEnv), 'StateFns.fee(state)');
  const fnEnv2 = mkEnv({ stateFunctions: new Map([['fee', {}]]) });
  assert.equal(renderValScala(call('fee', [V('x')]), fnEnv2), 'fee(state, x)');
  assert.equal(renderValScala({ kind: 'host', name: 'rate', args: [V('x')] }, env), 'hosts.rate(x)');
  assert.equal(renderValScala({ kind: 'host', name: 'rate' }, env), 'hosts.rate()');
});

test('ears renderCleanBool: precedence/compare/in/quantifier matrix', () => {
  const env = mkEnv();
  const a = CMP('>', V('x'), NUM('0')); const b = CMP('<', V('x'), NUM('9'));
  const c = CMP('==', V('name'), STR('n'));
  assert.equal(renderCleanBoolScala(null, env), 'true');
  assert.equal(renderCleanBoolScala(BIN('and', a, b), env), 'x > 0L && x < 9L');
  assert.equal(renderCleanBoolScala(BIN('or', BIN('and', a, b), c), env), 'x > 0L && x < 9L || name == "n"');
  assert.equal(renderCleanBoolScala(BIN('and', BIN('or', a, b), c), env), '(x > 0L || x < 9L) && name == "n"');
  assert.equal(renderCleanBoolScala({ kind: 'not', argument: BIN('and', a, b) }, env), 'x <= 0L || x >= 9L');
  assert.equal(renderCleanBoolScala({ kind: 'not', argument: { kind: 'call', name: 'f', args: [] } }, env), '!f()');
  assert.equal(renderCleanBoolScala(CMP('>', V('amount'), NUM('1')), env), 'amount > BigDecimal("1")');
  assert.equal(renderCleanBoolScala(CMP('>', V('x'), V('amount')), env), 'BigDecimal(x) > amount');
  assert.equal(renderCleanBoolScala(CMP('==', V('maybe'), STR('s')), env), 'maybe.getOrElse("") == "s"');
  assert.equal(renderCleanBoolScala(CMP('==', V('maybe'), V('maybe')), env), 'maybe == maybe');
  assert.equal(renderCleanBoolScala(CMP('==', V('maybe'), { kind: 'none' }), env), 'maybe == None');
  assert.equal(renderCleanBoolScala({ kind: 'emptiness', check: 'empty', target: V('items') }, env), 'items.isEmpty');
  assert.equal(renderCleanBoolScala({ kind: 'emptiness', check: 'nonempty', target: V('items') }, env), 'items.nonEmpty');
  const inInterval = (li, ri) => ({ kind: 'in', element: V('amount'),
    target: { kind: 'interval', leftInclusive: li, rightInclusive: ri, min: NUM('1', 0), max: NUM('9.5', 1) } });
  assert.equal(renderCleanBoolScala(inInterval(true, true), env), 'amount >= BigDecimal("1") && amount <= BigDecimal("9.5")');
  assert.equal(renderCleanBoolScala(inInterval(false, false), env), 'amount > BigDecimal("1") && amount < BigDecimal("9.5")');
  assert.equal(renderCleanBoolScala(BIN('and', inInterval(true, true), a), env),
    'amount >= BigDecimal("1") && amount <= BigDecimal("9.5") && x > 0L');
  assert.equal(renderCleanBoolScala({ kind: 'in', element: V('name'),
    target: { kind: 'set', elements: [STR('A'), STR('B')] } }, env), 'Set("A", "B").contains(name)');
  assert.equal(renderCleanBoolScala({ kind: 'in', element: V('name'),
    target: { kind: 'set', elements: [] } }, env), 'false');
  assert.equal(renderCleanBoolScala({ kind: 'in', element: STR('a'), target: V('prices') }, env),
    'prices.contains("a")');
  const quant = quantifier => ({ kind: 'quantifier', quantifier, variable: 'i', collection: V('items'),
    body: CMP('>', V('i'), NUM('0')) });
  assert.equal(renderCleanBoolScala(quant('forall'), env), 'items.forall(i => i > 0L)');
  assert.equal(renderCleanBoolScala(quant('exists'), env), 'items.exists(i => i > 0L)');
  assert.equal(renderCleanBoolScala(V('flag'), env), 'flag');
});

test('ears renderAssign: target-type matrix', () => {
  const env = mkEnv();
  assert.equal(renderAssignValScala(STR('open'), { kind: 'string', sealedEnum: true }, env, 'status'),
    'Status.fromWire("open").getOrElse(state.status)');
  assert.equal(renderAssignValScala({ kind: 'none' }, { kind: 'optional', element: { kind: 'int' } }, env), 'None');
  assert.equal(renderAssignValScala(V('x'), null, env), 'x');
  assert.equal(renderAssignValScala(V('maybeN'), { kind: 'optional', element: { kind: 'int' } }, env), 'maybeN');
  assert.equal(renderAssignValScala(V('x'), { kind: 'optional', element: { kind: 'int' } }, env), 'Some(x)');
  assert.equal(renderAssignValScala(NUM('1.5', 1), { kind: 'optional', element: { kind: 'decimal' } }, env),
    'Some(BigDecimal("1.5"))');
  assert.equal(renderAssignValScala(V('x'), { kind: 'int' }, env), 'x');
  assert.equal(renderAssignValScala({ kind: 'arith', op: '+', left: V('amount'), right: NUM('1', 0) },
    { kind: 'int' }, env), '((amount + BigDecimal("1"))).toLong');
  assert.equal(renderAssignValScala(V('amount'), { kind: 'int' }, env), '(amount).toLong');
  assert.equal(renderAssignValScala(V('name'), { kind: 'int' }, env), 'name');
  assert.equal(renderAssignValScala(V('x'), { kind: 'decimal' }, env), 'BigDecimal(x)');
  assert.equal(renderAssignValScala(V('name'), { kind: 'string' }, env), 'name');
});

// ---------- sql-dialect ----------
test('sql-dialect: descriptors and clauses exact', () => {
  const pg = sqlDialectByName('postgresql');
  const my = sqlDialectByName('mysql');
  assert.deepEqual(
    [pg.name, pg.jdbcDriver, pg.akkaProjectionDialect, pg.envPrefix, pg.buildDep, pg.buildDepMarker, pg.autoIncrementPk],
    ['postgresql', 'org.postgresql.Driver', 'postgres-dialect', 'POSTGRES',
     '"org.postgresql" % "postgresql" % "42.7.4",', 'postgresql', 'BIGSERIAL PRIMARY KEY']);
  assert.deepEqual(
    [my.name, my.jdbcDriver, my.akkaProjectionDialect, my.envPrefix, my.buildDep, my.buildDepMarker, my.autoIncrementPk],
    ['mysql', 'com.mysql.cj.jdbc.Driver', 'mysql-dialect', 'MYSQL',
     '"mysql" % "mysql-connector-java" % "8.0.33",', 'mysql-connector-java', 'BIGINT AUTO_INCREMENT PRIMARY KEY']);
  assert.equal(pg.upsertUpdateClause(['id'], ['a', 'b']), 'ON CONFLICT (id) DO UPDATE SET a = EXCLUDED.a, b = EXCLUDED.b');
  assert.equal(pg.upsertUpdateClause(['id', 'k'], ['a']), 'ON CONFLICT (id, k) DO UPDATE SET a = EXCLUDED.a');
  assert.equal(pg.upsertIgnoreClause(['id', 'k']), 'ON CONFLICT (id, k) DO NOTHING');
  assert.equal(pg.insertIgnoreClause('id'), 'ON CONFLICT DO NOTHING');
  assert.equal(my.upsertUpdateClause(['id'], ['a', 'b']), 'ON DUPLICATE KEY UPDATE a = VALUES(a), b = VALUES(b)');
  assert.equal(my.upsertIgnoreClause(['id', 'k']), 'ON DUPLICATE KEY UPDATE id = id');
  assert.equal(my.insertIgnoreClause('id'), 'ON DUPLICATE KEY UPDATE id = id');
  assert.equal(resolveSqlDialect(null), pg);
  assert.equal(resolveSqlDialect({}), pg);
  assert.equal(resolveSqlDialect({ runtime: {} }), pg);
  assert.equal(resolveSqlDialect({ runtime: { sqlDialect: 'mysql' } }), my);
  assert.equal(sqlDialectByName(undefined), pg);
  assert.equal(sqlDialectByName(null), pg);
  exactError(() => sqlDialectByName('oracle'),
    'INVALID_SQL_DIALECT: sqlDialect must be one of postgresql | mysql, got "oracle"');
  exactError(() => resolveSqlDialect({ runtime: { sqlDialect: 'oracle' } }),
    'INVALID_SQL_DIALECT: runtime.sqlDialect must be one of postgresql | mysql, got "oracle" '
    + '(declare it in bindings/*runtime*.yaml; absent declaration defaults to postgresql)');
});

// ---------- endpoint-authz-spec ----------
test('endpoint-authz: spec and call matrix', () => {
  const cases = [
    [{ method: 'GET', authz: { mode: 'public' } },
     { internalOnly: false, requireAuth: false, requireTenant: false, allowedRoles: [], requireCsrf: false },
     'api.anonymous.read'],
    [{ method: 'POST', authz: { mode: 'public', allowedRoles: ['a'] } },
     { internalOnly: false, requireAuth: false, requireTenant: false, allowedRoles: [], requireCsrf: false },
     'api.anonymous.write[JsObject]'],
    [{ method: 'DELETE', callerKind: 'anonymous', authz: { mode: 'rbac', scope: 'tenant', allowedRoles: ['a'] } },
     { internalOnly: false, requireAuth: false, requireTenant: false, allowedRoles: [], requireCsrf: false },
     'api.anonymous.write[JsObject]'],
    [{ method: 'POST', authz: { mode: 'internal-only', scope: 'tenant', allowedRoles: ['svc'] } },
     { internalOnly: true, requireAuth: true, requireTenant: true, allowedRoles: ['svc'], requireCsrf: true },
     'api.tenant.write[JsObject]("svc")'],
    [{ method: 'GET', authz: { mode: 'rbac', scope: 'tenant', allowedRoles: ['a', 'b'] } },
     { internalOnly: false, requireAuth: true, requireTenant: true, allowedRoles: ['a', 'b'], requireCsrf: false },
     'api.tenant.read("a", "b")'],
    [{ method: 'GET', authz: { scope: 'global' } },
     { internalOnly: false, requireAuth: true, requireTenant: false, allowedRoles: [], requireCsrf: false },
     'api.global.read()'],
    [{ method: 'PUT' },
     { internalOnly: false, requireAuth: true, requireTenant: false, allowedRoles: [], requireCsrf: true },
     'api.global.write[JsObject]()'],
    [{ method: 'GET', callerKind: 'user', authz: { mode: 'rbac', scope: 'tenant' } },
     { internalOnly: false, requireAuth: true, requireTenant: true, allowedRoles: [], requireCsrf: false },
     'api.tenant.read()'],
  ];
  for (const [route, spec, call] of cases) {
    assert.deepEqual(buildEndpointAuthzSpec(route), spec, JSON.stringify(route));
    assert.equal(buildAuthCoreEndpointCall(route), call, JSON.stringify(route));
  }
});

// ---------- common-kernel / application-port-lines / readside-tx / projection-session ----------
test('common-kernel and port lines exact', () => {
  assert.equal(DECISION_KERNEL_LINES.length, 10);
  assert.equal(COMMON_TYPES_LINES.length, 12);
  assert.equal(digest([DECISION_KERNEL_LINES, COMMON_TYPES_LINES]), '5794b76149de9d70f31fa6847d32228ba480a320bed492fafb73449229b07ee9');
  const pilot = {
    parameters: [
      { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
      { name: 'count', resolvedType: { kind: 'int' } },
    ],
    command: { name: 'PlaceOrder', parameters: [{ name: 'id', resolvedType: { kind: 'string' } }] },
  };
  assert.deepEqual(typedPortTypeLines(pilot, 'PlaceOrder', null), [
    '// H-10 typedPipeline pilot (candidate naming, pending Barry decision): fully typed port.',
    'final case class PlaceOrderRequest(',
    '  amount: BigDecimal,\n  count: Long',
    ')', '',
    'final case class PlaceOrderCommand(',
    '  id: String',
    ')', '',
  ]);
  assert.deepEqual(typedPortTypeLines({ parameters: [], command: { name: 'Ping' } }, 'Ping', null), [
    '// H-10 typedPipeline pilot (candidate naming, pending Barry decision): fully typed port.',
    'final case class PingRequest(', '', ')', '',
    'final case class PingCommand(', '', ')', '',
  ]);
  assert.deepEqual(typedEffectsAndResponseLines(pilot, 'PlaceOrder'), [
    'trait PlaceOrderEffectsPort {',
    '  def dispatch(command: PlaceOrderCommand): Unit',
    '}', '',
    'final case class PlaceOrderSuccessResponse(',
    '  ruleId: String,',
    '  responseType: Option[String] = None,',
    '  viewName: Option[String] = None',
    ')', '',
  ]);
  assert.deepEqual(legacyPortTypeLines('PlaceOrder'), [
    'final case class PlaceOrderRequest(',
    '  operation: String,',
    '  payload: Map[String, Any],',
    '  stateSnapshot: Map[String, Any] = Map.empty,',
    '  principal: Option[Map[String, Any]] = None',
    ')', '',
  ]);
  assert.deepEqual(legacyEffectsAndResponseLines('PlaceOrder'), [
    'trait PlaceOrderEffectsPort {',
    '  def pin(artifact: String, inputs: Map[String, Any]): Unit',
    '  def dispatch(target: String, payload: Map[String, Any]): Unit',
    '}', '',
    'final case class PlaceOrderSuccessResponse(',
    '  ruleId: String,',
    '  responseType: Option[String] = None,',
    '  response: Map[String, Any] = Map.empty,',
    '  viewName: Option[String] = None,',
    '  view: Map[String, Any] = Map.empty',
    ')', '',
  ]);
});

test('readside-tx and projection-session exact', () => {
  assert.deepEqual(repositoryTxDecls('OrderView', 'orderId'), [
    '  // H-09: writes only through the projection TxSession (exactly-once:',
    '  // offset + row commit in one transaction). No async/self-tx write port.',
    '  def findByIdTx(tx: TxSession, orderId: String): Option[OrderView] =',
    '    throw new UnsupportedOperationException("findByIdTx must be implemented through the projection TxSession")',
    '  def upsertTx(tx: TxSession, row: OrderView): Unit =',
    '    throw new UnsupportedOperationException("upsertTx must be implemented through the projection TxSession")',
    '  def deleteByIdTx(tx: TxSession, orderId: String): Unit =',
    '    throw new UnsupportedOperationException("deleteByIdTx must be implemented through the projection TxSession")',
    '  /** Default incremental-fold idempotency: record (projection,',
    '    * persistenceId, sequenceNr) in projection_applied in the same tx;',
    '    * false means this event was already applied (replay is a no-op). */',
    '  def markAppliedTx(tx: TxSession, projectionName: String, persistenceId: String, sequenceNr: Long): Boolean =',
    '    throw new UnsupportedOperationException("markAppliedTx must be implemented through the projection TxSession")',
  ]);
  const base = { viewName: 'OrderView', keyField: 'orderId', tableName: 'order_view',
    colNames: ['order_id', 'total'], colPlaceholders: ['${row.orderId}', '${row.total}'],
    quotedKeyCol: '"order_id"' };
  const pgImpl = repositoryTxImpl({ ...base, updateCols: ['total'], dialect: sqlDialectByName('postgresql') });
  assert.equal(digest(pgImpl), '700398768912abb760d1dc709b15b215eb557abf7dbfa0e0b489a1614cc76ce9');
  const myImpl = repositoryTxImpl({ ...base, updateCols: [], dialect: sqlDialectByName('mysql') });
  assert.equal(digest(myImpl), 'ffe50a5c817c1d775d0784bcc1da858b753ba1fb4a9feb17aa079b7b8b2f8a03');
  assert.notEqual(digest(pgImpl), digest(myImpl));
  const files = renderProjectionSessionFiles('example.shop', 'example/shop', 'doc-1');
  assert.deepEqual(Object.keys(files), [
    'app/example/shop/application/projection/TxSession.scala',
    'app/example/shop/application/projection/ScalikeJdbcProjectionSession.scala',
  ]);
  assert.equal(digest(files), 'b5c73a05717784f779fa62cf77402dce32f915dc0adc5cf7af36b46eabe6bfb3');
});

// ---------- conf-build-reconcile ----------
test('conf-build: deps and consistency matrix', () => {
  assert.deepEqual(storageBuildDeps(sqlDialectByName('postgresql')), [
    '"com.github.scullxbones" %% "akka-persistence-mongo-scala" % "3.0.8",',
    '"org.scalikejdbc" %% "scalikejdbc-config" % "3.5.0",',
    '"org.scalikejdbc" %% "scalikejdbc-play-initializer" % "2.8.0-scalikejdbc-3.5",',
    '"org.postgresql" % "postgresql" % "42.7.4",',
  ]);
  assert.equal(storageBuildDeps(sqlDialectByName('mysql'))[3],
    '"mysql" % "mysql-connector-java" % "8.0.33",');
  assertConfBuildConsistent(null);
  assertConfBuildConsistent(undefined);
  assertConfBuildConsistent({});
  assertConfBuildConsistent({ 'conf/a.conf': 'nothing', 'build.sbt': '' });
  assertConfBuildConsistent({ 'other/a.conf': 'scalikejdbc.PlayModule', 'build.sbt': '' });
  const full = {
    'conf/persistence.conf': 'akka-contrib-mongodb-persistence-journal',
    'conf/application.conf': 'scalikejdbc.PlayModule',
    'conf/service.conf': 'org.postgresql.Driver postgres-dialect',
    'build.sbt': 'akka-persistence-mongo-scala scalikejdbc-play-initializer scalikejdbc-config postgresql',
  };
  assertConfBuildConsistent(full);
  exactError(() => assertConfBuildConsistent({ 'conf/dev.conf': 'x', 'build.sbt': '' }),
    'CONF_BUILD_MISMATCH: conf/dev.conf ships in the production conf path (move to handwritten/local/dev.conf)');
  exactError(() => assertConfBuildConsistent({ 'conf/a.conf': 'key = "dev-local-123secret"', 'build.sbt': '' }),
    'CONF_BUILD_MISMATCH: hardcoded dev secret present in production conf');
  const markerCases = [
    ['akka-contrib-mongodb-persistence-snapshot', 'akka-contrib-mongodb-persistence journal/snapshot/readjournal plugin', 'akka-persistence-mongo-scala'],
    ['scalikejdbc.PlayModule', 'scalikejdbc.PlayModule', 'scalikejdbc-play-initializer'],
    ['scalikejdbc.global.x = 1', 'scalikejdbc PlayModule/global config', 'scalikejdbc-config'],
    ['com.mysql.cj.jdbc.Driver', 'com.mysql.cj.jdbc.Driver / mysql-dialect', 'mysql-connector-java'],
    ['mysql-dialect', 'com.mysql.cj.jdbc.Driver / mysql-dialect', 'mysql-connector-java'],
    ['org.postgresql.Driver', 'org.postgresql.Driver / postgres-dialect', 'postgresql'],
    ['postgres-dialect', 'org.postgresql.Driver / postgres-dialect', 'postgresql'],
  ];
  for (const [conf, ref, dep] of markerCases) {
    // scalikejdbc.PlayModule also triggers the config marker; give it that dep.
    const build = conf === 'scalikejdbc.PlayModule' ? 'scalikejdbc-config' : '';
    exactError(() => assertConfBuildConsistent({ 'conf/a.conf': conf, 'build.sbt': build }),
      `CONF_BUILD_MISMATCH: conf references ${ref} but build.sbt has no ${dep} dependency`);
  }
  exactError(() => assertConfBuildConsistent({
    'conf/dev.conf': 'dev-local-secret', 'conf/a.conf': 'mysql-dialect', 'build.sbt': '',
  }), 'CONF_BUILD_MISMATCH: conf/dev.conf ships in the production conf path (move to handwritten/local/dev.conf); '
    + 'hardcoded dev secret present in production conf; '
    + 'conf references com.mysql.cj.jdbc.Driver / mysql-dialect but build.sbt has no mysql-connector-java dependency');
});

test('conf-build: service configuration rendering', () => {
  const pg = renderServiceConfigurationScala({ packageName: 'example.shop', serviceName: 'Shop',
    system: 'shop-sys', context: 'shop', dialect: sqlDialectByName('postgresql') });
  assert.equal(digest(pg), 'b6ee663820c71c7aae970ad03bef8d4bd59e7fb59f3d44952a114c359e635a74');
  const my = renderServiceConfigurationScala({ packageName: 'example.shop', serviceName: 'Shop',
    system: '', context: 'shop', dialect: sqlDialectByName('mysql') });
  assert.equal(digest(my), 'ca9c176dd997947b52dbe09ceaeada924b436572c8195f1a0b5840fdea46b0d7');
  const noSystem = renderServiceConfigurationScala({ packageName: 'example.shop', serviceName: 'Shop',
    context: 'shop', dialect: sqlDialectByName('mysql') });
  assert.equal(noSystem, my);
});

// ---------- postgres-authority ----------
test('postgres-authority: identifiers matrix', () => {
  assert.deepEqual(pgContextIdentifiers({ context: 'OrderManagement' }),
    { slug: 'order_management', configKey: 'order-management', envPrefix: 'ORDER_MANAGEMENT' });
  assert.deepEqual(pgContextIdentifiers({ subdomain: 'billing' }),
    { slug: 'billing', configKey: 'billing', envPrefix: 'BILLING' });
  assert.deepEqual(pgContextIdentifiers({ context: '', subdomain: 'billing' }),
    { slug: 'billing', configKey: 'billing', envPrefix: 'BILLING' });
  assert.deepEqual(pgContextIdentifiers(null), { slug: 'core', configKey: 'core', envPrefix: 'CORE' });
  assert.deepEqual(pgContextIdentifiers({}), { slug: 'core', configKey: 'core', envPrefix: 'CORE' });
  assert.deepEqual(pgContextIdentifiers({ context: '9lives' }),
    { slug: 'ctx_9lives', configKey: 'ctx-9lives', envPrefix: 'CTX_9LIVES' });
  assert.deepEqual(pgContextIdentifiers({ context: '---' }),
    { slug: 'ctx_core', configKey: 'ctx-core', envPrefix: 'CTX_CORE' });
  assert.deepEqual(pgContextIdentifiers({ context: '  Sales EU  ' }),
    { slug: 'sales_eu', configKey: 'sales-eu', envPrefix: 'SALES_EU' });
});

test('postgres-authority: sql/conf/authority/outbox exact', () => {
  const canonical = {
    context: 'OrderManagement',
    structures: { aggregates: [
      { name: 'Order', idField: 'orderId', commands: [
        { name: 'Place', parameters: [{ name: 'orderId' }, { name: 'amount' }] },
        { name: 'Cancel', parameters: [] },
      ] },
      { name: 'Stock', commands: [{ name: 'Reserve' }] },
    ] },
    behaviors: [{ target: 'Order.Place' }, { target: 'Stock.Reserve' }],
  };
  assert.equal(digest(emitPostgresAuthoritySql(canonical)), 'ca053c2d692418efd01bd860fb3372d09cbf725e434c935f683b906dea7a2d46');
  assert.equal(emitPostgresDispatcherReferenceConf(canonical), [
    '# Blocking JDBC dispatcher for PostgreSQL single-writer transactions (isolated from Play HTTP threads)',
    'order-management.postgres-dispatcher {',
    '  executor = "thread-pool-executor"',
    '  throughput = 1',
    '  thread-pool-executor {',
    '    fixed-pool-size = 16',
    '  }',
    '}',
    '',
  ].join('\n'));
  assert.equal(digest(emitPostgresAuthority(canonical, 'example.shop')), 'bf3202d76928001cecbc8817aa43251a223745460ad162364673c97507c3cbaa');
  assert.equal(digest(emitRocketMqOutbox(canonical, 'example.shop', 'order-events')), '08ca6b2ea4f1d06ab3098b230157d70c78161f1b5ab193b3d6fc8324e38b0383');
  exactError(() => emitPostgresAuthority({ context: 'x', structures: { aggregates: [] }, behaviors: [] }, 'p'),
    'PostgreSQL writeAuthority requires at least one domain command behavior');
  exactError(() => emitPostgresAuthority(null, 'p'),
    'PostgreSQL writeAuthority requires at least one domain command behavior');
  exactError(() => emitPostgresAuthority({
    structures: { aggregates: [{ name: 'Order', commands: [{ name: 'Place' }] }] },
    behaviors: [{ target: 'Order.Other' }],
  }, 'p'), 'PostgreSQL writeAuthority requires at least one domain command behavior');
});

// ---------- service-runtime family ----------
function srInput() {
  return {
    schemaVersion: 'truthsrc.service-runtime-input/v1',
    package: 'example.shop',
    serviceName: 'Shop',
    bootstrap: { id: 'example.shop.Bootstrap', version: '1' },
    journalConnection: 'journal',
    readSideConnection: 'readside',
    endpoints: [
      { id: 'get-item', name: 'getItem', method: 'GET', path: '/items/:id', audience: 'user',
        csrf: false, inputType: 'GetItemIn', outputType: 'ItemOut', implId: 'get-item-impl', implVersion: '2' },
      { id: 'make-item', name: 'makeItem', method: 'POST', path: '/items', audience: 'admin',
        csrf: true, inputType: 'MakeItemIn', outputType: 'ItemOut', implId: 'make-item-impl', implVersion: '3' },
    ],
    pages: { rendererId: 'pages-impl', rendererVersion: '1', shellPath: '/ui', scriptPath: '/ui/app.js',
      aliases: [{ endpointId: 'get-item', path: '/ui/items/:id' }] },
    artifactSource: { document: 'truth.yaml', pointer: '/service' },
    configurationScala: 'object ShopConfiguration {}',
    aggregates: [{ name: 'Order', authority: true }, { name: 'Stock', authority: false }],
    readsideProjections: [
      { name: 'OrderView', subpackage: 'application.projection', sourceAggregates: ['Order'] },
      { name: 'StockView', subpackage: 'application.projection' },
      { name: 'EmptyView', subpackage: 'application.projection', sourceAggregates: [] },
    ],
    policyProjections: [{ name: 'Reorder', sourceAggregate: 'Stock' }],
    readsideFiles: [{ path: 'app/example/shop/Extra.scala', kind: 'service-port', content: 'object Extra {}',
      deps: ['a.scala'], sources: [{ document: 'truth.yaml', pointer: '/extra' }],
      codeMappings: [{ from: 'a', to: 'b' }] }],
    sqlDialect: 'mysql',
  };
}

test('service-runtime: rich and minimal renders exact', () => {
  const rich = renderServiceRuntimeFiles(srInput());
  assert.deepEqual(rich.map(f => [f.path, f.kind]), [
    ['app/example/shop/infrastructure/bootstrap/ShopContract.scala', 'service-port'],
    ['app/example/shop/infrastructure/bootstrap/ShopLoader.scala', 'service-runtime'],
    ['app/example/shop/infrastructure/bootstrap/ApplicationBootstrap.scala', 'service-runtime'],
    ['app/example/shop/modules/BootstrapModule.scala', 'service-runtime'],
    ['app/example/shop/infrastructure/bootstrap/ShopConfiguration.scala', 'service-runtime'],
    ['conf/cluster.conf', 'service-config'],
    ['conf/persistence.conf', 'service-config'],
    ['conf/projection.conf', 'service-config'],
    ['conf/service.conf', 'service-config'],
    ['conf/application.conf', 'service-config'],
    ['app/example/shop/Extra.scala', 'service-port'],
  ]);
  assert.equal(digest(rich), 'b028baa4a180a52c94c1f6e08439ef5b3b4d8c85a509d933154e4ccdd29a5960');
  assert.deepEqual(Object.keys(srRenderAll(srInput())), rich.map(f => f.path));
  const minimal = srInput();
  minimal.endpoints = []; minimal.pages = null; minimal.readsideFiles = [];
  delete minimal.aggregates; delete minimal.readsideProjections;
  delete minimal.policyProjections; delete minimal.sqlDialect;
  const minFiles = renderServiceRuntimeFiles(minimal);
  assert.deepEqual(minFiles.map(f => f.path), [
    'app/example/shop/infrastructure/bootstrap/ApplicationBootstrap.scala',
    'app/example/shop/modules/BootstrapModule.scala',
    'app/example/shop/infrastructure/bootstrap/ShopConfiguration.scala',
    'conf/cluster.conf', 'conf/persistence.conf', 'conf/projection.conf',
    'conf/service.conf', 'conf/application.conf',
  ]);
  assert.equal(digest(minFiles), '9a3a1f85450c6e2440f123b1874009ffc828463ec92e73083d2f0c388e76f9d9');
  // No aggregates but projections present: tags fall back to empty vector.
  const projOnly = srInput();
  projOnly.aggregates = [];
  assert.equal(digest(renderServiceRuntimeFiles(projOnly)), '2fcd37274985c5dbb5ee92b85b3e7f1f7bd4d1345cdc6bf32f8cba9b549d88a6');
  assert.deepEqual(srNegatives(srInput()), { expected: 18, rejected: 18, failures: [] });
  assert.deepEqual(
    [srFamily.id, srFamily.familyNumber, srFamily.inputSchema, srFamily.provenance,
     srFamily.toolsRef, srFamily.goldenRoot, srFamily.fixtureDir],
    ['service-runtime', 38, 'truthsrc.service-runtime-input/v1', 'handwritten-golden',
     null, 'test/reference/curated/service-runtime/v1', 'test/fixtures/service-runtime-v1']);
});

test('service-runtime: validation matrix', () => {
  const cases = [
    [x => { x.extra = 1; }, 'SR_INPUT: input has unexpected key: extra'],
    [x => { x.schemaVersion = 'v2'; }, 'SR_INPUT: schemaVersion must be truthsrc.service-runtime-input/v1'],
    [x => { x.package = 'Bad.Pkg'; }, 'SR_INPUT: package invalid'],
    [x => { x.package = 7; }, 'SR_INPUT: package invalid'],
    [x => { x.serviceName = 'shop'; }, 'SR_INPUT: serviceName invalid'],
    [x => { x.bootstrap = null; }, 'SR_INPUT: bootstrap must be an object'],
    [x => { x.bootstrap.extra = 1; }, 'SR_INPUT: bootstrap has unexpected key: extra'],
    [x => { x.bootstrap.id = ''; }, 'SR_INPUT: bootstrap.id invalid'],
    [x => { x.bootstrap.version = 1; }, 'SR_INPUT: bootstrap.version invalid'],
    [x => { x.journalConnection = ''; }, 'SR_INPUT: journalConnection invalid'],
    [x => { x.readSideConnection = null; }, 'SR_INPUT: readSideConnection invalid'],
    [x => { x.artifactSource = { document: '', pointer: '/x' }; }, 'SR_INPUT: artifactSource.document invalid'],
    [x => { x.artifactSource = { document: 'd', pointer: 'x' }; }, 'SR_INPUT: artifactSource.pointer invalid'],
    [x => { x.artifactSource = { document: 'd', pointer: '/x', extra: 1 }; }, 'SR_INPUT: artifactSource has unexpected key: extra'],
    [x => { x.configurationScala = 'class X {}'; }, 'SR_INPUT: configurationScala must be non-empty Scala'],
    [x => { x.configurationScala = 7; }, 'SR_INPUT: configurationScala must be non-empty Scala'],
    [x => { x.endpoints = null; }, 'SR_INPUT: endpoints must be an array'],
    [x => { x.endpoints[0].extra = 1; }, 'SR_INPUT: endpoints[0] has unexpected key: extra'],
    [x => { x.endpoints[0].id = ''; }, 'SR_INPUT: endpoints[0].id invalid'],
    [x => { x.endpoints[1].id = 'get-item'; }, 'SR_INPUT: duplicate endpoint id: get-item'],
    [x => { x.endpoints[0].name = ''; }, 'SR_INPUT: endpoints[0].name invalid'],
    [x => { x.endpoints[0].method = ''; }, 'SR_INPUT: endpoints[0].method invalid'],
    [x => { x.endpoints[0].audience = ''; }, 'SR_INPUT: endpoints[0].audience invalid'],
    [x => { x.endpoints[0].inputType = ''; }, 'SR_INPUT: endpoints[0].inputType invalid'],
    [x => { x.endpoints[0].outputType = ''; }, 'SR_INPUT: endpoints[0].outputType invalid'],
    [x => { x.endpoints[0].implId = ''; }, 'SR_INPUT: endpoints[0].implId invalid'],
    [x => { x.endpoints[0].implVersion = ''; }, 'SR_INPUT: endpoints[0].implVersion invalid'],
    [x => { x.endpoints[0].path = 'items'; }, 'SR_INPUT: endpoints[0].path invalid'],
    [x => { x.endpoints[0].path = 7; }, 'SR_INPUT: endpoints[0].path invalid'],
    [x => { x.endpoints[0].csrf = 'no'; }, 'SR_INPUT: endpoints[0].csrf must be boolean'],
    [x => { x.pages = undefined; }, 'SR_INPUT: pages must be an object'],
    [x => { x.pages.extra = 1; }, 'SR_INPUT: pages has unexpected key: extra'],
    [x => { x.pages.rendererId = ''; }, 'SR_INPUT: pages.rendererId invalid'],
    [x => { x.pages.rendererVersion = ''; }, 'SR_INPUT: pages.rendererVersion invalid'],
    [x => { x.pages.shellPath = 'ui'; }, 'SR_INPUT: pages.shellPath invalid'],
    [x => { x.pages.scriptPath = 'ui.js'; }, 'SR_INPUT: pages.scriptPath invalid'],
    [x => { x.pages.scriptPath = '/ui'; }, 'SR_INPUT: pages.shellPath and pages.scriptPath must be distinct'],
    [x => { x.pages.aliases = null; }, 'SR_INPUT: pages.aliases must be array'],
    [x => { x.pages.aliases[0].extra = 1; }, 'SR_INPUT: pages.aliases[0] has unexpected key: extra'],
    [x => { x.pages.aliases[0].endpointId = 'nope'; }, 'SR_INPUT: pages.aliases[0] unknown endpointId: nope'],
    [x => { x.pages.aliases[0].path = 'ui'; }, 'SR_INPUT: pages.aliases[0].path invalid'],
    [x => { x.aggregates = null; }, 'SR_INPUT: aggregates must be an array'],
    [x => { x.aggregates[0].extra = 1; }, 'SR_INPUT: aggregates[0] has unexpected key: extra'],
    [x => { x.aggregates[0].name = 'order'; }, 'SR_INPUT: aggregates[0].name invalid'],
    [x => { x.aggregates[0].authority = 'yes'; }, 'SR_INPUT: aggregates[0].authority must be boolean'],
    [x => { x.readsideProjections = null; }, 'SR_INPUT: readsideProjections must be an array'],
    [x => { x.readsideProjections[0].extra = 1; }, 'SR_INPUT: readsideProjections[0] has unexpected key: extra'],
    [x => { x.readsideProjections[0].name = 'view'; }, 'SR_INPUT: readsideProjections[0].name invalid'],
    [x => { x.readsideProjections[0].subpackage = 'Bad'; }, 'SR_INPUT: readsideProjections[0].subpackage invalid'],
    [x => { x.readsideProjections[0].sourceAggregates = 'Order'; }, 'SR_INPUT: readsideProjections[0].sourceAggregates must be an array'],
    [x => { x.readsideProjections[0].sourceAggregates = ['order']; }, 'SR_INPUT: readsideProjections[0].sourceAggregates[0] invalid'],
    [x => { x.policyProjections = null; }, 'SR_INPUT: policyProjections must be an array'],
    [x => { x.policyProjections[0].extra = 1; }, 'SR_INPUT: policyProjections[0] has unexpected key: extra'],
    [x => { x.policyProjections[0].name = 'reorder'; }, 'SR_INPUT: policyProjections[0].name invalid'],
    [x => { x.policyProjections[0].sourceAggregate = 'stock'; }, 'SR_INPUT: policyProjections[0].sourceAggregate invalid'],
    [x => { x.readsideFiles = null; }, 'SR_INPUT: readsideFiles must be an array'],
    [x => { x.readsideFiles[0].extra = 1; }, 'SR_INPUT: readsideFiles[0] has unexpected key: extra'],
    [x => { x.readsideFiles[0].path = ''; }, 'SR_INPUT: readsideFiles[0].path invalid'],
    [x => { x.readsideFiles.push({ ...x.readsideFiles[0] }); }, 'SR_INPUT: duplicate readside path: app/example/shop/Extra.scala'],
    [x => { x.readsideFiles[0].kind = 'wat'; }, 'SR_INPUT: readsideFiles[0].kind invalid'],
    [x => { x.readsideFiles[0].content = ''; }, 'SR_INPUT: readsideFiles[0].content invalid'],
    [x => { x.readsideFiles[0].deps = null; }, 'SR_INPUT: readsideFiles[0].deps must be array'],
    [x => { x.readsideFiles[0].sources = []; }, 'SR_INPUT: readsideFiles[0].sources must be non-empty'],
    [x => { x.readsideFiles[0].sources = [{ document: 'd', pointer: 'x' }]; }, 'SR_INPUT: readsideFiles[0].sources[0].pointer invalid'],
    [x => { x.readsideFiles[0].codeMappings = null; }, 'SR_INPUT: readsideFiles[0].codeMappings must be array'],
    [x => { x.sqlDialect = 'oracle'; },
      'INVALID_SQL_DIALECT: sqlDialect must be one of postgresql | mysql, got "oracle"'],
  ];
  srCheck(srInput());
  exactError(() => srCheck(null), 'SR_INPUT: input must be an object');
  exactError(() => srCheck([]), 'SR_INPUT: input must be an object');
  for (const [mutate, message] of cases) {
    const x = srInput(); mutate(x);
    exactError(() => srCheck(x), message);
  }
});

test('ears render: type-resolution and boundary matrix', () => {
  const env = mkEnv();
  const idx = (collection, index) => ({ kind: 'index', collection, index });
  const call = (name, args, extra = {}) => ({ kind: 'call', name, args, ...extra });
  // Member type resolution drives numeric rendering.
  assert.equal(renderCleanBoolScala(CMP('>', M(idx(V('rows'), STR('a')), 'amt'), NUM('1')), env),
    'rows.get("a").map(_.amt).getOrElse(BigDecimal("0")) > BigDecimal("1")');
  assert.equal(renderCleanBoolScala(CMP('==', M(M(V('a'), 'owner'), 'name'), STR('n')), env),
    'state.owner.name == "n"');
  assert.equal(renderCleanBoolScala(CMP('==', M(V('cust'), 'name'), STR('n')), env), 'cust.name == "n"');
  assert.equal(renderCleanBoolScala(CMP('==', M(V('cust'), 'zip'), STR('z')), env),
    'cust.zip.getOrElse("") == "z"');
  assert.equal(renderCleanBoolScala(CMP('==', STR('z'), M(V('cust'), 'zip')), env),
    '"z" == cust.zip.getOrElse("")');
  assert.equal(renderPathScala(V('a'), env), 'a');
  const bothEnv = mkEnv();
  bothEnv.paramTypes.set('balance', { kind: 'decimal', scale: 2 });
  assert.equal(renderPathScala(M(V('balance'), 'x'), bothEnv), 'balance.x');
  assert.equal(renderPathScala(M(M(V('cust'), 'unknown'), 'x'), env), 'cust.unknown.x');
  // Call result types drive int vs decimal rendering.
  assert.equal(renderCleanBoolScala(CMP('>', call('count', [V('items')]), NUM('1')), env),
    'items.size.toLong > 1L');
  assert.equal(renderCleanBoolScala(CMP('>', call('len', [M(M(V('rows'), 'values'), 'amt')]), NUM('1')), env),
    'rows.values.size.toLong > 1L');
  assert.equal(renderCleanBoolScala(CMP('>', call('sum', [V('items')]), NUM('1')), env),
    'items.foldLeft(0L)(_ + _) > 1L');
  assert.equal(renderCleanBoolScala(CMP('>', call('sum', [M(V('prices'), 'values')]), NUM('1')), env),
    'prices.values.foldLeft(BigDecimal("0"))(_ + _) > BigDecimal("1")');
  assert.equal(renderCleanBoolScala(CMP('>', call('sum', [M(M(V('items'), 'values'), 'amt')]), NUM('1')), env),
    'items.values.foldLeft(BigDecimal("0"))((acc, v) => acc + v.amt) > BigDecimal("1")');
  const fnEnv = mkEnv({ stateFunctions: new Map([['fee', { returnsResolvedType: { kind: 'decimal' } }],
    ['quota', { returnsResolvedType: { kind: 'int' } }], ['mystery', {}]]) });
  assert.equal(renderCleanBoolScala(CMP('>', call('fee', [V('x')]), NUM('1')), fnEnv),
    'fee(state, x) > BigDecimal("1")');
  assert.equal(renderCleanBoolScala(CMP('>', call('quota', []), NUM('1')), fnEnv),
    'quota(state) > 1L');
  assert.equal(renderCleanBoolScala(CMP('>', { kind: 'call', name: 'fee' }, NUM('1')), fnEnv),
    'fee(state) > BigDecimal("1")');
  // Numeric index / optional operands in decimal arithmetic.
  const arith = (left, right) => ({ kind: 'arith', op: '+', left, right });
  assert.equal(renderValScala(arith(V('amount'), idx(V('counts'), STR('a'))), env),
    '(amount + BigDecimal(counts.get("a").getOrElse(0L)))');
  assert.equal(renderValScala(arith(V('amount'), idx(V('prices'), STR('a'))), env),
    '(amount + prices.get("a").getOrElse(BigDecimal("0")))');
  assert.equal(renderValScala(arith(V('amount'), V('maybeN')), env),
    '(amount + BigDecimal(maybeN.getOrElse(0L)))');
  assert.equal(renderValScala(arith(V('amount'), V('x')), env), '(amount + BigDecimal(x))');
  // Compare numeric on either side.
  assert.equal(renderCleanBoolScala(CMP('>', V('name'), NUM('1.5', 1)), env),
    'name > BigDecimal("1.5")');
  assert.equal(renderCleanBoolScala(CMP('>', NUM('1.5', 1), V('name')), env),
    'BigDecimal("1.5") > name');
  // Boolean atoms and same-precedence nesting.
  assert.equal(renderCleanBoolScala(B(true), env), 'true');
  assert.equal(renderCleanBoolScala(B(false), env), 'false');
  const a = CMP('>', V('x'), NUM('0')); const b = CMP('<', V('x'), NUM('9'));
  const c = CMP('==', V('name'), STR('n'));
  assert.equal(renderCleanBoolScala(BIN('and', BIN('and', a, b), c), env),
    'x > 0L && x < 9L && name == "n"');
  assert.equal(renderCleanBoolScala(BIN('or', BIN('or', a, b), c), env),
    'x > 0L || x < 9L || name == "n"');
  assert.equal(renderCleanBoolScala({ kind: 'in', element: V('name'), target: { kind: 'set' } }, env), 'false');
  // Sealed-enum assign requires both sealed type and field name.
  assert.equal(renderAssignValScala(STR('open'), { kind: 'string', sealedEnum: true }, env), '"open"');
  assert.equal(renderAssignValScala(STR('open'), { kind: 'string' }, env, 'status'), '"open"');
  // Number without scale is an int literal in comparisons.
  assert.equal(renderCleanBoolScala(CMP('>', V('x'), { kind: 'number', value: '2' }), env), 'x > 2L');
});

test('service-runtime: branch variants exact', () => {
  const noPages = srInput(); noPages.pages = null;
  assert.equal(digest(renderServiceRuntimeFiles(noPages)), '0224a3829c6a1daf5187598800ad55db1e25c338c87edd0040ed888404fec2bc');
  const readsideOnly = srInput(); delete readsideOnly.policyProjections;
  assert.equal(digest(renderServiceRuntimeFiles(readsideOnly)), 'ee3a9f5137a66222b3f4ff3478e14ed9264b0f6d27671b8c762317694ca0eb4c');
  const policyOnly = srInput(); delete policyOnly.readsideProjections;
  assert.equal(digest(renderServiceRuntimeFiles(policyOnly)), '08dc1bbb2f4fbe4aab8be7cdb97d942a44b9ee8d561ec99716215ccf225497e2');
  const tagged = srInput();
  tagged.readsideProjections = [{ name: 'OrderView', subpackage: 'application.projection', sourceAggregates: ['Order'] }];
  delete tagged.policyProjections;
  assert.equal(digest(renderServiceRuntimeFiles(tagged)), 'c2d656b42507089c134366ceefa52305cd8ba805cb59728cf716a50a95353507');
  const negBase = srInput(); negBase.pages = null; negBase.readsideFiles = [];
  assert.deepEqual(srNegatives(negBase), { expected: 18, rejected: 18, failures: [] });
  assert.deepEqual(buildEndpointAuthzSpec({ method: 'GET', authz: {} }),
    { internalOnly: false, requireAuth: true, requireTenant: false, allowedRoles: [], requireCsrf: false });
  assert.deepEqual(buildEndpointAuthzSpec({ method: 'POST', authz: { mode: 'rbac' } }),
    { internalOnly: false, requireAuth: true, requireTenant: false, allowedRoles: [], requireCsrf: true });
});

test('ears/postgres/conf: remaining branch matrix', () => {
  const env = mkEnv();
  env.paramTypes.set('owner', { kind: 'string' });
  const idx = (collection, index) => ({ kind: 'index', collection, index });
  assert.equal(renderCleanBoolScala(CMP('>', M(idx(V('rows'), STR('a')), 'qty'), NUM('1')), env),
    'rows.get("a").map(_.qty).getOrElse(0L) > 1L');
  assert.equal(renderCleanBoolScala(CMP('==', M(V('owner'), 'zip'), STR('z')), env), 'owner.zip == "z"');
  assert.equal(renderCleanBoolScala(CMP('>', { kind: 'call', name: 'sum', args: [M(V('items'), 'values')] }, NUM('1')), env),
    'items.values.foldLeft(BigDecimal("0"))(_ + _) > BigDecimal("1")');
  assert.equal(renderCleanBoolScala(CMP('>', { kind: 'call', name: 'sum', args: [M(M(V('rows'), 'values'), 'amt')] }, NUM('1')), env),
    'rows.values.foldLeft(BigDecimal("0"))((acc, v) => acc + v.amt) > BigDecimal("1")');
  assert.equal(renderCleanBoolScala(CMP('>', V('ghost'), NUM('1')), env), 'ghost > BigDecimal("1")');
  const arith = { kind: 'arith', op: '+', left: V('x'), right: NUM('1') };
  assert.equal(renderCleanBoolScala(CMP('>', arith, STR('s')), env), '(BigDecimal(x) + BigDecimal("1")) > "s"');
  assert.equal(renderCleanBoolScala(CMP('>', { kind: 'neg', argument: V('x') }, STR('s')), env), '(-BigDecimal(x)) > "s"');
  assert.equal(renderAssignValScala(arith, { kind: 'int' }, env), '(x + 1L)');
  assert.equal(renderAssignValScala({ kind: 'neg', argument: V('x') }, { kind: 'int' }, env), '(-x)');
  assert.equal(renderAssignValScala({ kind: 'number', value: '2' }, { kind: 'int' }, env), '2L');
  assert.equal(renderCleanBoolScala(CMP('==', V('maybeN'), { kind: 'none' }), env), 'maybeN == None');
  const fnEnv = mkEnv({ stateFunctions: new Map([['maybeFn', { returnsResolvedType: { kind: 'optional', inner: { kind: 'int' } } }]]) });
  assert.equal(renderCleanBoolScala(CMP('>', { kind: 'call', name: 'maybeFn', args: [] }, NUM('1')), fnEnv),
    'maybeFn(state).getOrElse("") > BigDecimal("1")');
  assert.equal(renderAssignValScala(M(V('cust'), 'zip'), { kind: 'optional', inner: { kind: 'string' } }, env),
    'cust.zip');
  assert.equal(renderPathScala(M(M(M(V('cust'), 'unknown'), 'x'), 'y'), env), 'cust.unknown.x.y');
  assert.equal(renderCleanBoolScala(CMP('>', { kind: 'call', name: 'sum', args: [V('prices')] }, NUM('1')), env),
    'prices.foldLeft(BigDecimal("0"))(_ + _) > BigDecimal("1")');
  // Postgres authority: behaviors / commands absent.
  exactError(() => emitPostgresAuthority({
    structures: { aggregates: [{ name: 'Order', commands: [{ name: 'Place' }] }] },
  }, 'p'), 'PostgreSQL writeAuthority requires at least one domain command behavior');
  exactError(() => emitPostgresAuthority({
    structures: { aggregates: [{ name: 'Order' }] },
    behaviors: [{ target: 'Order.Place' }],
  }, 'p'), 'PostgreSQL writeAuthority requires at least one domain command behavior');
  // Conf reconcile: build.sbt absent.
  exactError(() => assertConfBuildConsistent({ 'conf/application.conf': 'scalikejdbc.PlayModule' }),
    'CONF_BUILD_MISMATCH: conf references scalikejdbc.PlayModule but build.sbt has no scalikejdbc-play-initializer dependency; conf references scalikejdbc PlayModule/global config but build.sbt has no scalikejdbc-config dependency');
});
