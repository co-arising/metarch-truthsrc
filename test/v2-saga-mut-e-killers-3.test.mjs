// Saga-segment mutation E-batch killers (part 3: SMT encoder pure helpers +
// context encoding, EARS binder symbol tables and diagnostics).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { parseEars, parseExpression } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import {
  alphaExprKey, createSmtContext, extractIndexedAccess,
  extractScalarLiteralBounds, nestedArraySort, nestedSelect,
  substituteBoundVar,
} from '../lib/ears/smt-encoder.mjs';
import {
  bindEarsSpec, buildSymbolTableFromCompiled, extractExternProjection,
  inferExprType, loadStandaloneSymbolTable, loadSymbolTableFromProject,
  resolveExternProjectionType, simplifyValueType,
} from '../lib/ears/binder.mjs';

const v = name => ({ kind: 'var', name });
const num = (value, scale = 0) => ({ kind: 'number', value, scale });
const cmp = (op, left, right) => ({ kind: 'compare', op, left, right });
const member = (object, field) => ({ kind: 'member', object, field });

// ---------- smt-encoder pure helpers ----------
describe('smt-encoder pure killers', () => {
  test('extractScalarLiteralBounds compare matrix incl flip and negation', () => {
    const b = (expr, negated = false) => extractScalarLiteralBounds(expr, 'x', 0, negated);
    assert.deepEqual(b(cmp('>=', v('x'), num('5'))), { lo: 5n, hi: null });
    assert.deepEqual(b(cmp('>', v('x'), num('5'))), { lo: 6n, hi: null });
    assert.deepEqual(b(cmp('<=', v('x'), num('5'))), { lo: null, hi: 5n });
    assert.deepEqual(b(cmp('<', v('x'), num('5'))), { lo: null, hi: 4n });
    assert.deepEqual(b(cmp('==', v('x'), num('5'))), { lo: 5n, hi: 5n });
    assert.deepEqual(b(cmp('!=', v('x'), num('5'))), { lo: null, hi: null });
    // literal on the left flips direction
    assert.deepEqual(b(cmp('<', num('5'), v('x'))), { lo: 6n, hi: null });
    assert.deepEqual(b(cmp('>=', num('5'), v('x'))), { lo: null, hi: 5n });
    assert.deepEqual(b(cmp('==', num('5'), v('x'))), { lo: 5n, hi: 5n });
    // negation inverts the operator
    assert.deepEqual(b(cmp('>', v('x'), num('5')), true), { lo: null, hi: 5n });
    assert.deepEqual(b(cmp('>=', v('x'), num('5')), true), { lo: null, hi: 4n });
    assert.deepEqual(b(cmp('<', v('x'), num('5')), true), { lo: 5n, hi: null });
    assert.deepEqual(b(cmp('==', v('x'), num('5')), true), { lo: null, hi: null });
    // other var / non-literal / negative literal
    assert.deepEqual(b(cmp('>', v('y'), num('5'))), { lo: null, hi: null });
    assert.deepEqual(b(cmp('>', v('x'), v('y'))), { lo: null, hi: null });
    assert.deepEqual(b(cmp('>=', v('x'), { kind: 'neg', argument: num('5') })), { lo: -5n, hi: null });
    assert.deepEqual(b(cmp('>=', v('x'), num('-5'))), { lo: -5n, hi: null });
    assert.deepEqual(b(null), { lo: null, hi: null });
    assert.deepEqual(b(v('x')), { lo: null, hi: null });
  });

  test('extractScalarLiteralBounds scale, and/or/not composition, interval', () => {
    const b2 = expr => extractScalarLiteralBounds(expr, 'x', 2);
    assert.deepEqual(b2(cmp('>=', v('x'), num('1.5', 1))), { lo: 150n, hi: null });
    assert.deepEqual(b2(cmp('>', v('x'), num('1.50', 2))), { lo: 151n, hi: null });
    // literal finer than target scale cannot bound
    assert.deepEqual(b2(cmp('>=', v('x'), num('1.505', 3))), { lo: null, hi: null });
    const and = (l, r) => ({ kind: 'binary', op: 'and', left: l, right: r });
    const or = (l, r) => ({ kind: 'binary', op: 'or', left: l, right: r });
    assert.deepEqual(extractScalarLiteralBounds(
      and(cmp('>=', v('x'), num('5')), cmp('<', v('x'), num('9'))), 'x', 0),
    { lo: 5n, hi: 8n });
    // tighter bound wins on each side
    assert.deepEqual(extractScalarLiteralBounds(
      and(cmp('>=', v('x'), num('5')), cmp('>=', v('x'), num('7'))), 'x', 0),
    { lo: 7n, hi: null });
    assert.deepEqual(extractScalarLiteralBounds(
      or(cmp('>=', v('x'), num('5')), cmp('<', v('x'), num('9'))), 'x', 0),
    { lo: null, hi: null });
    // not (x < 5 or x > 9)  ==  5 <= x <= 9
    assert.deepEqual(extractScalarLiteralBounds(
      { kind: 'not', argument: or(cmp('<', v('x'), num('5')), cmp('>', v('x'), num('9'))) }, 'x', 0),
    { lo: 5n, hi: 9n });
    // double negation restores
    assert.deepEqual(extractScalarLiteralBounds(
      { kind: 'not', argument: { kind: 'not', argument: cmp('>', v('x'), num('5')) } }, 'x', 0),
    { lo: 6n, hi: null });
    const interval = (leftInclusive, rightInclusive) => ({
      kind: 'in', element: v('x'),
      target: { kind: 'interval', min: num('5'), max: num('9'), leftInclusive, rightInclusive },
    });
    assert.deepEqual(extractScalarLiteralBounds(interval(true, true), 'x', 0), { lo: 5n, hi: 9n });
    assert.deepEqual(extractScalarLiteralBounds(interval(false, false), 'x', 0), { lo: 6n, hi: 8n });
    assert.deepEqual(extractScalarLiteralBounds(interval(true, false), 'x', 0), { lo: 5n, hi: 8n });
    // negated interval and set membership give no bounds
    assert.deepEqual(extractScalarLiteralBounds(
      { kind: 'not', argument: interval(true, true) }, 'x', 0), { lo: null, hi: null });
    assert.deepEqual(extractScalarLiteralBounds(
      { kind: 'in', element: v('x'), target: { kind: 'set', elements: [num('1')] } }, 'x', 0),
    { lo: null, hi: null });
    assert.deepEqual(extractScalarLiteralBounds(
      { kind: 'in', element: v('y'), target: interval(true, true).target }, 'x', 0),
    { lo: null, hi: null });
  });

  test('nestedArraySort / nestedSelect exact nesting', () => {
    assert.equal(nestedArraySort(0, 'Int'), 'Int');
    assert.equal(nestedArraySort(1, 'Int'), '(Array Int Int)');
    assert.equal(nestedArraySort(2, 'Bool'), '(Array Int (Array Int Bool))');
    assert.equal(nestedSelect('m', []), 'm');
    assert.equal(nestedSelect('m', ['k']), '(select m k)');
    assert.equal(nestedSelect('m', ['a', 'b']), '(select (select m a) b)');
  });

  test('extractIndexedAccess shapes and negatives', () => {
    const idx = (collection, index) => ({ kind: 'index', collection, index });
    assert.deepEqual(extractIndexedAccess(member(idx(v('items'), v('i')), 'amount')), {
      mapPath: 'items', indexExprs: [v('i')], depth: 1,
      fields: ['amount'], fieldPath: 'amount',
    });
    assert.deepEqual(
      extractIndexedAccess(member(member(idx(idx(member(v('order'), 'lines'), v('i')), v('j')), 'price'), 'amount')),
      {
        mapPath: 'order.lines', indexExprs: [v('i'), v('j')], depth: 2,
        fields: ['price', 'amount'], fieldPath: 'price.amount',
      });
    assert.deepEqual(extractIndexedAccess(idx(v('items'), num('0'))), {
      mapPath: 'items', indexExprs: [num('0')], depth: 1, fields: [], fieldPath: '',
    });
    assert.equal(extractIndexedAccess(member(v('order'), 'total')), null);
    assert.equal(extractIndexedAccess(v('x')), null);
    assert.equal(extractIndexedAccess(null), null);
    assert.equal(extractIndexedAccess(cmp('>', v('x'), num('0'))), null);
    // index into a call result is not a simple path
    assert.equal(extractIndexedAccess(idx({ kind: 'call', name: 'f', args: [] }, v('i'))), null);
  });

  test('alphaExprKey alpha-equivalence and exact keys', () => {
    const quant = (variable, body) => ({
      kind: 'quantifier', quantifier: 'forall', variable, collection: v('xs'), body,
    });
    const bodyI = cmp('>', v('i'), num('0'));
    const bodyJ = cmp('>', v('j'), num('0'));
    assert.equal(alphaExprKey(quant('i', bodyI)), alphaExprKey(quant('j', bodyJ)));
    assert.equal(alphaExprKey(quant('i', bodyI)),
      'q(forall,var(xs),cmp(>,var($0),num(0:0)))');
    // free variable name matters
    assert.notEqual(alphaExprKey(cmp('>', v('i'), num('0'))),
      alphaExprKey(cmp('>', v('j'), num('0'))));
    assert.equal(alphaExprKey(v('x'), 'x'), 'var($0)');
    assert.equal(alphaExprKey(v('y'), 'x'), 'var(y)');
    assert.equal(alphaExprKey(num('1.50', 2)), 'num(1.50:2)');
    assert.equal(alphaExprKey({ kind: 'string', value: 'a"b' }), 'str("a\\"b")');
    assert.equal(alphaExprKey({ kind: 'boolean', value: true }), 'bool(true)');
    assert.equal(alphaExprKey({ kind: 'none' }), 'none');
    assert.equal(alphaExprKey(member(v('o'), 'f')), 'mem(var(o),f)');
    assert.equal(alphaExprKey({ kind: 'set', elements: [num('1'), num('2')] }),
      'set(num(1:0),num(2:0))');
    assert.equal(alphaExprKey({ kind: 'interval', min: num('1'), max: num('5'),
      leftInclusive: true, rightInclusive: false }), 'iv([num(1:0),num(5:0)))');
    assert.equal(alphaExprKey({ kind: 'interval', min: num('1'), max: num('5'),
      leftInclusive: false, rightInclusive: true }), 'iv((num(1:0),num(5:0)])');
    assert.equal(alphaExprKey({ kind: 'emptiness', target: v('x'), check: 'empty' }),
      'emp(empty,var(x))');
    assert.equal(alphaExprKey({ kind: 'call', name: 'f', args: [v('a')] }), 'call(f,var(a))');
    assert.equal(alphaExprKey({ kind: 'host', name: 'clock', args: [] }), 'host(clock,)');
    assert.equal(alphaExprKey({ kind: 'extern-ref', index: 2, args: [v('a')] }), 'ext(2,var(a))');
    assert.equal(alphaExprKey(null), 'null');
    assert.equal(alphaExprKey({ kind: 'mystery', z: 1 }), '{"kind":"mystery","z":1}');
    // nested quantifiers get distinct de Bruijn indices
    assert.equal(alphaExprKey(quant('i', quant('j', cmp('>', v('i'), v('j'))))),
      'q(forall,var(xs),q(forall,var(xs),cmp(>,var($0),var($1))))');
  });

  test('substituteBoundVar respects shadowing and rebuilds every node kind', () => {
    const sub = expr => substituteBoundVar(expr, 'i', 'idx');
    assert.deepEqual(sub(v('i')), v('idx'));
    assert.deepEqual(sub(v('j')), v('j'));
    assert.deepEqual(sub(cmp('>', { kind: 'arith', op: '+', left: v('i'), right: num('1') }, v('i'))),
      cmp('>', { kind: 'arith', op: '+', left: v('idx'), right: num('1') }, v('idx')));
    assert.deepEqual(sub(member(v('i'), 'amount')), member(v('idx'), 'amount'));
    assert.deepEqual(sub({ kind: 'index', collection: v('items'), index: v('i') }),
      { kind: 'index', collection: v('items'), index: v('idx') });
    assert.deepEqual(sub({ kind: 'set', elements: [v('i'), num('1')] }),
      { kind: 'set', elements: [v('idx'), num('1')] });
    assert.deepEqual(sub({ kind: 'interval', min: v('i'), max: num('9'),
      leftInclusive: true, rightInclusive: true }),
    { kind: 'interval', min: v('idx'), max: num('9'), leftInclusive: true, rightInclusive: true });
    assert.deepEqual(sub({ kind: 'emptiness', target: v('i'), check: 'empty' }),
      { kind: 'emptiness', target: v('idx'), check: 'empty' });
    assert.deepEqual(sub({ kind: 'not', argument: v('i') }), { kind: 'not', argument: v('idx') });
    assert.deepEqual(sub({ kind: 'neg', argument: v('i') }), { kind: 'neg', argument: v('idx') });
    assert.deepEqual(sub({ kind: 'call', name: 'f', args: [v('i')] }),
      { kind: 'call', name: 'f', args: [v('idx')] });
    assert.deepEqual(sub({ kind: 'extern-ref', index: 0, args: [v('i')] }),
      { kind: 'extern-ref', index: 0, args: [v('idx')] });
    // inner quantifier binding the same name shadows: body untouched, collection substituted
    assert.deepEqual(sub({ kind: 'quantifier', quantifier: 'forall', variable: 'i',
      collection: v('i'), body: cmp('>', v('i'), num('0')) }),
    { kind: 'quantifier', quantifier: 'forall', variable: 'i',
      collection: v('idx'), body: cmp('>', v('i'), num('0')) });
    assert.deepEqual(sub({ kind: 'quantifier', quantifier: 'exists', variable: 'j',
      collection: v('xs'), body: cmp('>', v('i'), v('j')) }),
    { kind: 'quantifier', quantifier: 'exists', variable: 'j',
      collection: v('xs'), body: cmp('>', v('idx'), v('j')) });
    assert.equal(sub(null), null);
    assert.deepEqual(sub(num('3')), num('3'));
  });
});

// ---------- smt context encoding ----------
describe('smt-encoder context killers', () => {
  const spec = () => normalizeEars(parseEars(`slice Order.Place
where:
  extern trusted
axioms:
  [AX-1] ALWAYS total >= 0
rules:
  [R1] IF amount > 10 AND status == "new" AND trusted THEN SHALL emit Placed
    post:
      total' = total + amount
`));

  test('declarations, string pool, post transition, decode exact', () => {
    const ctx = createSmtContext(spec());
    assert.deepEqual(ctx.emitDeclarations({ suffixes: [''] }), [
      '(declare-const v__status Int)',
      '(declare-const v__total Int)',
      '(declare-const v__amount Int)',
      '(declare-const ext__0 Bool)',
    ]);
    assert.deepEqual([...ctx.stringPool.entries()], [['', 0], ['new', 1], ['__OTHER__', 2]]);
    assert.deepEqual(ctx.encodePostTransition(spec().rules[0].post, '', '__next'),
      ['(= v__total__next (+ v__total v__amount))']);
    assert.deepEqual(ctx.decodeModel({ v__amount: '11', v__status: '1' }),
      { amount: 11, status: 'new' });
    assert.deepEqual(ctx.decodeModel({ v__status: '2' }), { status: '__OTHER__' });
    assert.deepEqual(ctx.decodeModel({}), {});
  });

  test('encodeExpr exact SMT for operators, scale, sets, emptiness, paths', () => {
    const ctx = createSmtContext(spec());
    const enc = e => ctx.encodeExpr(parseExpression(e));
    assert.equal(enc('amount > 10'), '(> v__amount 10)');
    assert.equal(enc('amount + 2 * qty'), '(+ v__amount (* 2 v__qty))');
    assert.equal(enc('amount - qty'), '(- v__amount v__qty)');
    assert.equal(enc('-amount'), '(- v__amount)');
    assert.equal(enc('status == "new"'), '(= v__status 1)');
    assert.equal(enc('status != "new"'), '(not (= v__status 1))');
    assert.equal(enc('amount >= 1.50'), '(>= (* v__amount 100) 150)');
    assert.equal(enc('not flag'), '(not v__flag)');
    assert.equal(enc('flag and other'), '(and v__flag v__other)');
    assert.equal(enc('flag or other'), '(or v__flag v__other)');
    assert.equal(enc('x in {1, 2, 3}'), '(or (= v__x 1) (= v__x 2) (= v__x 3))');
    assert.equal(enc('order.total > 0'), '(> v__order_total 0)');
    assert.equal(enc('items[0] > 0'), '(> (select m__items__val 0) 0)');
    assert.equal(enc('x is empty'), '(= v__x 0)');
    assert.equal(enc('x is non-empty'), '(not (= v__x 0))');
    assert.equal(enc('true'), 'true');
    assert.equal(enc('false'), 'false');
    // suffix applies to state paths, paramSuffix to command params
    const stateCtx = createSmtContext(normalizeEars(parseEars(`slice Order.Place
axioms:
  [AX-1] ALWAYS state.total >= 0
rules:
  [R1] IF amount > 10 THEN SHALL emit Placed
    post:
      state.total' = state.total + amount
`)));
    assert.deepEqual(stateCtx.emitDeclarations({ suffixes: ['', '__next'] }), [
      '(declare-const v__state_total Int)',
      '(declare-const v__state_total__next Int)',
      '(declare-const v__amount Int)',
    ]);
    assert.equal(stateCtx.encodeExpr(parseExpression('state.total >= 0')),
      '(>= v__state_total 0)');
    assert.equal(stateCtx.encodeExpr(parseExpression('state.total >= 0'), { suffix: '__next' }),
      '(>= v__state_total__next 0)');
    assert.equal(stateCtx.encodeExpr(parseExpression('amount > 10'), { suffix: '__next' }),
      '(> v__amount 10)');
    assert.equal(stateCtx.encodeExpr(parseExpression('amount > 10'),
      { suffix: '__next', paramSuffix: '__p' }), '(> v__amount__p 10)');
  });
});

// ---------- binder ----------
describe('binder killers', () => {
  test('simplifyValueType primitive/optional/map/sequence/nominal matrix', () => {
    const exactMap = new Map([
      ['Money', { form: 'unit-decimal', scale: 2, units: ['CNY', 'USD'],
        amountMember: { id: 'amount' }, unitMember: { id: 'currency' } }],
      ['Rate', { form: 'scaled', scale: 4 }],
    ]);
    const typeDecls = new Map([
      ['Address', { valueType: { form: 'record', members: [{ id: 'city' }, { id: 'zip' }] } }],
      ['Address.city', { valueType: { form: 'primitive', name: 'string' } }],
      ['Address.zip', { valueType: { form: 'primitive', name: 'integer' } }],
      ['OrderId', { valueType: { form: 'primitive', name: 'string' } }],
    ]);
    const s = vt => simplifyValueType(vt, exactMap, typeDecls);
    assert.deepEqual(s(null), { kind: 'unknown' });
    assert.deepEqual(s('x'), { kind: 'unknown' });
    assert.deepEqual(s({ form: 'primitive', name: 'integer' }), { kind: 'int' });
    assert.deepEqual(s({ form: 'primitive', name: 'decimal' }), { kind: 'decimal', scale: 2 });
    assert.deepEqual(s({ form: 'primitive', name: 'boolean' }), { kind: 'bool' });
    assert.deepEqual(s({ form: 'primitive', name: 'string' }), { kind: 'string' });
    assert.deepEqual(s({ form: 'primitive', name: 'date' }), { kind: 'unknown' });
    assert.deepEqual(s({ form: 'optional', element: { form: 'primitive', name: 'integer' } }),
      { kind: 'optional', element: { kind: 'int' } });
    assert.deepEqual(s({ form: 'map',
      key: { form: 'primitive', name: 'string' },
      value: { form: 'sequence', element: { form: 'primitive', name: 'boolean' } } }),
    { kind: 'map', key: { kind: 'string' },
      value: { kind: 'sequence', element: { kind: 'bool' } } });
    assert.deepEqual(s({ form: 'nominal', ref: { id: 'Money' } }), {
      kind: 'record', typeName: 'Money', exactForm: 'unit-decimal',
      fields: { amount: { kind: 'decimal', scale: 2 },
        currency: { kind: 'string', units: ['CNY', 'USD'] } },
    });
    assert.deepEqual(s({ form: 'nominal', ref: { id: 'Rate' } }),
      { kind: 'decimal', typeName: 'Rate', scale: 4 });
    assert.deepEqual(s({ form: 'nominal', ref: { id: 'Address' } }), {
      kind: 'record', typeName: 'Address',
      fields: { city: { kind: 'string' }, zip: { kind: 'int' } },
    });
    assert.deepEqual(s({ form: 'nominal', ref: { id: 'OrderId' } }),
      { kind: 'string', typeName: 'OrderId' });
    assert.deepEqual(s({ form: 'nominal', ref: { id: 'Undeclared' } }),
      { kind: 'string', typeName: 'Undeclared', nominal: true });
    assert.deepEqual(s({ form: 'mystery' }), { kind: 'unknown' });
  });

  test('buildSymbolTableFromCompiled wires state fields, params, events, stories', () => {
    const table = buildSymbolTableFromCompiled({
      canonical: {
        aggregates: [{
          name: 'OrderBook',
          events: [{ name: 'Placed' }, {}],
          commands: [{ name: 'Place', produces: ['Placed'] }, {}],
          aggregateRuleRefs: [
            { ruleId: 'R1', desc: 'first', errCode: 'E1' },
            { errCode: 'E2', desc: 'second' },
            { ruleId: 'R2', errCode: 'E3' },
          ],
        }],
        stories: [{ name: 'PlaceStory' }, {}],
        readModels: [{ name: 'OrderView' }, { id: 'FallbackView' }, {}],
      },
      layout: { declarations: [
        { ref: { kind: 'state-field', owner: ['OrderBook'], id: 'total' },
          valueType: { form: 'primitive', name: 'decimal' } },
        { ref: { kind: 'parameter', owner: ['OrderBook', 'Place'], id: 'amount' },
          valueType: { form: 'primitive', name: 'integer' } },
        { ref: { kind: 'parameter', owner: ['OrderBook', 'Missing'], id: 'x' },
          valueType: { form: 'primitive', name: 'integer' } },
        { ref: { kind: 'event', owner: ['OrderBook'], id: 'Shipped' } },
        { ref: { kind: 'state-field', owner: ['Ghost'], id: 'total' },
          valueType: { form: 'primitive', name: 'decimal' } },
      ] },
      exactTypes: [{ domain: { id: 'Money' }, form: 'scaled', scale: 2 }, {}],
    });
    const agg = table.aggregates.get('OrderBook');
    assert.deepEqual(agg.aliases, ['state', 'orderbook', 'book']);
    assert.deepEqual(agg.stateFields, { total: { kind: 'decimal', scale: 2 } });
    assert.deepEqual(agg.commands.get('Place'),
      { name: 'Place', params: { amount: { kind: 'int' } }, produces: ['Placed'] });
    assert.deepEqual([...agg.events].sort(), ['Placed', 'Shipped']);
    assert.deepEqual([...agg.ruleRefs.entries()],
      [['R1', 'first'], ['E1', 'first'], ['E2', 'second'], ['R2', 'E3'], ['E3', '']]);
    assert.deepEqual([...table.stories.keys()], ['PlaceStory']);
    assert.deepEqual([...table.readModels].sort(), ['FallbackView', 'OrderView']);
    assert.deepEqual([...table.exactMap.keys()], ['Money']);
  });

  test('loadStandaloneSymbolTable defaults and alias handling; v1 project retired', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-e-bind-'));
    const file = path.join(dir, 'symbols.json');
    fs.writeFileSync(file, JSON.stringify({
      aggregates: {
        Order: {
          stateFields: { total: { kind: 'int' } },
          commands: { Place: { params: { amount: { kind: 'int' } }, produces: ['Placed'] },
            Bare: {} },
          events: ['Placed'], ruleRefs: { E1: 'desc' },
        },
        CustomerAccount: { aliases: ['customer', '', 'customer'] },
        Empty: {},
      },
      stories: { S1: { name: 'S1' } },
      readModels: ['OrderView'],
    }));
    const table = loadStandaloneSymbolTable(file);
    assert.deepEqual(table.aggregates.get('Order').aliases, ['state', 'order']);
    assert.deepEqual(table.aggregates.get('CustomerAccount').aliases, ['customer', 'state']);
    assert.deepEqual(table.aggregates.get('Empty').aliases, ['state', 'empty']);
    assert.deepEqual(table.aggregates.get('Order').commands.get('Bare'),
      { name: 'Bare', params: {}, produces: [] });
    assert.deepEqual([...table.aggregates.get('Order').ruleRefs.entries()], [['E1', 'desc']]);
    assert.deepEqual([...table.stories.keys()], ['S1']);
    assert.deepEqual([...table.readModels], ['OrderView']);
    assert.throws(() => loadSymbolTableFromProject('proj.json'), {
      message: 'EARS_V1_PROJECT_RETIRED: legacy v1 project manifest "proj.json" is archived on branch/tag "v1-legacy-lts". Use v2 compile-v2 or --types <symbols.json> instead.',
    });
  });

  test('extractExternProjection / resolveExternProjectionType matrix', () => {
    const ext = { kind: 'extern-ref', index: 0, name: 'trusted', args: [] };
    assert.equal(extractExternProjection(v('x')), null);
    assert.equal(extractExternProjection(null), null);
    assert.equal(extractExternProjection(member(v('order'), 'total')), null);
    const outcome = extractExternProjection(member(ext, 'outcome'));
    assert.deepEqual([outcome.projKind, outcome.fieldPath, outcome.fields],
      ['outcome', 'outcome', []]);
    const code = extractExternProjection(member(ext, 'code'));
    assert.equal(code.projKind, 'code');
    const nested = extractExternProjection(member(member(ext, 'result'), 'amount'));
    assert.deepEqual([nested.fieldPath, nested.fields], ['result.amount', ['result', 'amount']]);
    assert.deepEqual(resolveExternProjectionType(null, null),
      { resolved: false, type: { kind: 'unknown' } });
    assert.deepEqual(resolveExternProjectionType(outcome, null),
      { resolved: true, type: { kind: 'string', enumValues: ['ok', 'rejected', 'unknown'] } });
    assert.deepEqual(resolveExternProjectionType(code, null),
      { resolved: true, type: { kind: 'string' } });
    const boolDefs = new Map([['trusted', { returnsResolvedType: { kind: 'bool' } }]]);
    assert.deepEqual(resolveExternProjectionType(nested, boolDefs), {
      resolved: false, type: { kind: 'unknown' },
      reason: 'extern "trusted" returns Bool and does not expose member "result.amount"',
    });
    const recordDefs = new Map([['trusted', { returnsResolvedType: {
      kind: 'record', fields: { result: { kind: 'record',
        fields: { amount: { kind: 'decimal', scale: 2 } } } } } }]]);
    assert.deepEqual(resolveExternProjectionType(nested, recordDefs),
      { resolved: true, type: { kind: 'decimal', scale: 2 } });
  });

  test('inferExprType literal/bool/var/unknown matrix', () => {
    const lookup = chain => (chain[0] === 'amount'
      ? { resolved: true, type: { kind: 'decimal', scale: 2 } }
      : { resolved: false, type: { kind: 'unknown' } });
    assert.deepEqual(inferExprType(null, lookup), { kind: 'unknown' });
    assert.deepEqual(inferExprType(num('1.50', 2), lookup), { kind: 'decimal', scale: 2 });
    assert.deepEqual(inferExprType(num('3', 0), lookup), { kind: 'int' });
    assert.deepEqual(inferExprType({ kind: 'string', value: 'x' }, lookup), { kind: 'string' });
    assert.deepEqual(inferExprType({ kind: 'boolean', value: true }, lookup), { kind: 'bool' });
    assert.deepEqual(inferExprType(cmp('>', v('a'), num('1')), lookup), { kind: 'bool' });
    assert.deepEqual(inferExprType({ kind: 'not', argument: v('a') }, lookup), { kind: 'bool' });
    assert.deepEqual(inferExprType(v('amount'), lookup),
      { resolved: true, type: { kind: 'decimal', scale: 2 } });
    assert.deepEqual(inferExprType({ kind: 'mystery' }, lookup), { kind: 'unknown' });
  });

  test('bindEarsSpec diagnostics exact: unknown symbol/event/command/aggregate, strict refs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-e-bind-'));
    const file = path.join(dir, 'symbols.json');
    fs.writeFileSync(file, JSON.stringify({ aggregates: { Order: {
      stateFields: { total: { kind: 'decimal', scale: 2 },
        status: { kind: 'string', enumValues: ['new', 'placed'] } },
      commands: { Place: { params: { amount: { kind: 'decimal', scale: 2 } },
        produces: ['Placed'] } },
      events: ['Placed'], ruleRefs: { TOO_BIG: 'amount too big' },
    } } }));
    const table = loadStandaloneSymbolTable(file);
    const run = (src, opts) => bindEarsSpec(normalizeEars(parseEars(src)), table, opts);
    const codes = r => r.diagnostics.map(d => [d.code, d.message]);

    const good = run(`slice Order.Place
rules:
  [R1] IF amount > 0 AND order.status == "new" THEN SHALL emit Placed
    post:
      state.total' = state.total + amount
`);
    assert.equal(good.bound, true);
    assert.deepEqual(good.diagnostics, []);
    assert.equal(good.aggregate.name, 'Order');

    const noTable = bindEarsSpec(normalizeEars(parseEars(`slice Order.Place
rules:
  [R1] IF amount > 0 THEN SHALL emit Placed
`)), null);
    assert.deepEqual([noTable.bound, noTable.aggregate, noTable.diagnostics], [false, null, []]);

    const wrongAgg = run(`slice Customer.Place
rules:
  [R1] IF amount > 0 THEN SHALL emit Placed
`);
    assert.equal(wrongAgg.bound, false);
    assert.deepEqual(codes(wrongAgg),
      [['EARS_UNKNOWN_AGGREGATE', 'aggregate "Customer" not found in symbol table']]);

    assert.deepEqual(codes(run(`slice Order.Place
rules:
  [R1] IF nosuch > 0 THEN SHALL emit Missing
`)), [
      ['EARS_UNKNOWN_SYMBOL', 'unresolved symbol "nosuch"'],
      ['EARS_UNKNOWN_EVENT', 'event "Missing" not declared on aggregate "Order"'],
    ]);
    assert.deepEqual(codes(run(`slice Order.Place
rules:
  [R1] IF order.nosuch > 0 THEN SHALL emit Placed
`)), [['EARS_UNKNOWN_SYMBOL', 'unknown state field "nosuch" on Order']]);
    assert.deepEqual(codes(run(`slice Order.Ship
rules:
  [R1] IF amount > 0 THEN SHALL emit Placed
`)), [
      ['EARS_UNKNOWN_COMMAND',
        'slice header target "Order.Ship" references undeclared command "Ship" on aggregate "Order"'],
      ['EARS_UNKNOWN_COMMAND', 'command "Ship" not declared on aggregate "Order"'],
      ['EARS_UNKNOWN_SYMBOL', 'unresolved symbol "amount"'],
    ]);
    assert.deepEqual(codes(run(`slice Order.Place
rules:
  [R1] IF amount > 0 THEN SHALL reject request with UNKNOWN_CODE
`, { strictRuleRefs: true })),
    [['EARS_UNANCHORED_RULE_ID',
      'reject code "UNKNOWN_CODE" is not registered in Order.aggregateRuleRefs']]);
    assert.deepEqual(run(`slice Order.Place
rules:
  [R1] IF amount > 0 THEN SHALL reject request with TOO_BIG
`, { strictRuleRefs: true }).diagnostics, []);
    // without strictRuleRefs the same unregistered code is a warning, not an error
    const lax = run(`slice Order.Place
rules:
  [R1] IF amount > 0 THEN SHALL reject request with UNKNOWN_CODE
`);
    assert.deepEqual(lax.diagnostics.map(d => [d.severity, d.code]),
      [['warning', 'EARS_UNANCHORED_RULE_ID']]);
    const strict = run(`slice Order.Place
rules:
  [R1] IF amount > 0 THEN SHALL reject request with UNKNOWN_CODE
`, { strictRuleRefs: true });
    assert.deepEqual(strict.diagnostics.map(d => [d.severity, d.code]),
      [['error', 'EARS_UNANCHORED_RULE_ID']]);
  });
});
