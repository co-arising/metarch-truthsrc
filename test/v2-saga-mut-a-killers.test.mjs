// Mutation killers for the state-functions group (saga segment, batch A):
// ears/state-functions, ears/smt-agg-sum, ears/call-checks,
// ears/sibling-axioms, structure-loader state-functions, and the
// scala-domain state-functions emitter. Exact-output assertions only:
// full ASTs, full diagnostic arrays, full generated text, and recorded
// dependency calls -- no substring checks.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseExpression } from '../lib/ears/parser.mjs';
import {
  AGGREGATE_CALLS, checkAggregateCall, checkStateFunctionBody,
  collectCallNames, expandStateFunctionCalls, parseSumShape, wherePredicates,
} from '../lib/ears/state-functions.mjs';
import {
  aggSumShape, encodeAggSumTransitions, encodeIndexedPostAssignment,
  expandSpecStateFunctions, postFieldExpr, registerAggSum, scanAggCallNode,
} from '../lib/ears/smt-agg-sum.mjs';
import { checkCallExprTypes, inferCallExprType } from '../lib/ears/call-checks.mjs';
import { mergeSiblingInvariantAxioms } from '../lib/ears/sibling-axioms.mjs';
import { normalizeStateFunctions } from '../lib/v2/structure-loader/_internal/state-functions.mjs';
import {
  generateAggregateStateFunctions, stateFunctionsEnv,
} from '../lib/v2/targets/scala-play/scala-domain/_internal/state-functions.mjs';

const p = s => parseExpression(s);
const INT = { kind: 'int' };
const DEC4 = { kind: 'decimal', scale: 4 };
const DEC2 = { kind: 'decimal', scale: 2 };
const STR = { kind: 'string' };
const BOOL = { kind: 'bool' };
const UNKNOWN = { kind: 'unknown' };
const REC = {
  kind: 'record',
  fields: {
    amount: INT,
    currency: STR,
    inner: { kind: 'record', fields: { fee: DEC4 } },
    opt: { kind: 'optional', element: { kind: 'record', fields: { x: INT } } },
  },
};
const varE = name => ({ kind: 'var', name });
const numE = (value, scale = 0) => ({ kind: 'number', value, scale });
const memberE = (object, field) => ({ kind: 'member', object, field });
const pathE = (...segs) => segs.reduce(
  (acc, seg) => (acc === null ? varE(seg) : memberE(acc, seg)), null,
);

describe('ears/state-functions: aggregate call set and sum shape', () => {
  test('AGGREGATE_CALLS is exactly sum/count/len', () => {
    assert.deepEqual([...AGGREGATE_CALLS], ['sum', 'count', 'len']);
    assert.equal(AGGREGATE_CALLS.size, 3);
    assert.equal(AGGREGATE_CALLS.has('totalEquity'), false);
    assert.equal(AGGREGATE_CALLS.has(''), false);
  });

  test('parseSumShape: plain, values, nested projection, where preserved', () => {
    assert.deepEqual(parseSumShape(p('sum(items)')), {
      collection: varE('items'), collectionSegs: ['items'],
      valuesForm: false, projection: null, where: null,
    });
    assert.deepEqual(
      parseSumShape(p('sum(account.transferOut.values.amount where currency == ccy)')),
      {
        collection: pathE('account', 'transferOut'),
        collectionSegs: ['account', 'transferOut'],
        valuesForm: true,
        projection: ['amount'],
        where: { kind: 'compare', op: '==', left: varE('currency'), right: varE('ccy') },
      },
    );
    // A head segment literally named "values" is the collection, not the
    // map-values marker (split starts at index 1).
    assert.deepEqual(parseSumShape(p('sum(values)')), {
      collection: varE('values'), collectionSegs: ['values'],
      valuesForm: false, projection: null, where: null,
    });
    assert.deepEqual(parseSumShape(p('sum(a.values)')), {
      collection: varE('a'), collectionSegs: ['a'],
      valuesForm: true, projection: [], where: null,
    });
    assert.deepEqual(parseSumShape(p('sum(a.b.values.c.d)')), {
      collection: pathE('a', 'b'), collectionSegs: ['a', 'b'],
      valuesForm: true, projection: ['c', 'd'], where: null,
    });
    // First "values" wins; a later one is part of the projection.
    assert.deepEqual(parseSumShape(p('sum(a.values.values.amount)')), {
      collection: varE('a'), collectionSegs: ['a'],
      valuesForm: true, projection: ['values', 'amount'], where: null,
    });
    const withWhere = { ...p('sum(items)'), where: p('currency == ccy') };
    assert.deepEqual(parseSumShape(withWhere), {
      collection: varE('items'), collectionSegs: ['items'],
      valuesForm: false, projection: null,
      where: { kind: 'compare', op: '==', left: varE('currency'), right: varE('ccy') },
    });
  });

  test('parseSumShape: non-path arguments are the exact error', () => {
    const err = {
      error: 'sum() argument must be a collection path '
        + '(e.g. sum(items) or sum(reservations.values.amount))',
    };
    assert.deepEqual(parseSumShape(p('sum(1)')), err);
    assert.deepEqual(parseSumShape(p('sum()')), err);
    assert.deepEqual(parseSumShape(p('sum(a + b)')), err);
    assert.deepEqual(parseSumShape(p('sum(a[0])')), err);
    assert.deepEqual(parseSumShape({ kind: 'call', name: 'sum' }), err);
    assert.deepEqual(parseSumShape({ kind: 'call', name: 'sum', args: [null] }), err);
    assert.deepEqual(parseSumShape({ kind: 'call', name: 'sum', args: [memberE(numE('1'), 'x')] }), err);
  });

  test('wherePredicates: equality predicates, and-chains, exact error', () => {
    assert.deepEqual(wherePredicates(null), { predicates: [] });
    assert.deepEqual(wherePredicates(undefined), { predicates: [] });
    assert.deepEqual(wherePredicates(p('currency == ccy')), {
      predicates: [{ field: 'currency', op: '==', rhs: varE('ccy') }],
    });
    assert.deepEqual(wherePredicates(p('a == 1 and b != x and c == y')), {
      predicates: [
        { field: 'a', op: '==', rhs: numE('1') },
        { field: 'b', op: '!=', rhs: varE('x') },
        { field: 'c', op: '==', rhs: varE('y') },
      ],
    });
    const err = {
      error: 'sum() where clause must be element-field equality predicates '
        + '(e.g. where currency == ccy), joined by "and"',
    };
    assert.deepEqual(wherePredicates(p('amount > 1')), err);
    assert.deepEqual(wherePredicates(p('a == 1 or b == 2')), err);
    assert.deepEqual(wherePredicates(p('a.b == 1')), err);
    assert.deepEqual(wherePredicates(p('a == 1 and b > 2')), err);
    assert.deepEqual(wherePredicates(p('a > 1 and b == 2')), err);
    assert.deepEqual(wherePredicates(p('a')), err);
    assert.deepEqual(wherePredicates({ kind: 'compare', op: '==', right: varE('x') }), err);
  });
});

// Chain lookup mirroring the binder/loader: walk record fields, unwrap
// one optional layer; anything else resolves to null (unresolved).
function chainLookup(types) {
  return segs => {
    let cur = types[segs[0]] ?? null;
    for (const seg of segs.slice(1)) {
      if (cur?.kind === 'record') cur = cur.fields[seg] ?? null;
      else if (cur?.kind === 'optional' && cur.element.kind === 'record') {
        cur = cur.element.fields[seg] ?? null;
      } else return null;
    }
    return cur;
  };
}

const AGG_TYPES = {
  items: { kind: 'sequence', element: INT },
  prices: { kind: 'sequence', element: DEC4 },
  names: { kind: 'sequence', element: STR },
  transferOut: { kind: 'map', key: STR, value: REC },
  balances: { kind: 'map', key: STR, value: INT },
  balance: INT,
  label: STR,
  unknownCol: UNKNOWN,
};

function aggCheck(expr, lookup = chainLookup(AGG_TYPES), withRhs = true) {
  const messages = [];
  const rhsCalls = [];
  const type = checkAggregateCall(
    typeof expr === 'string' ? p(expr) : expr,
    lookup,
    m => messages.push(m),
    withRhs ? (pred, fieldType) => rhsCalls.push([pred.field, pred.op, pred.rhs, fieldType]) : null,
  );
  return { type, messages, rhsCalls };
}

describe('ears/state-functions: checkAggregateCall sum', () => {
  test('valid sums return the summand type with no diagnostics', () => {
    const cases = [
      ['sum(items)', INT],
      ['sum(prices)', DEC4],
      ['sum(transferOut.values.amount)', INT],
      ['sum(transferOut.values.inner.fee)', DEC4],
      ['sum(transferOut.values.opt.x)', INT],
      ['sum(balances.values)', INT],
    ];
    for (const [expr, type] of cases) {
      assert.deepEqual(aggCheck(expr), { type, messages: [], rhsCalls: [] }, expr);
    }
  });

  test('sum where: rhs callback sees each predicate with its field type', () => {
    assert.deepEqual(
      aggCheck('sum(transferOut.values.amount where currency == ccy and amount != 1)'),
      {
        type: INT,
        messages: [],
        rhsCalls: [
          ['currency', '==', varE('ccy'), STR],
          ['amount', '!=', numE('1'), INT],
        ],
      },
    );
    // No callback registered: still valid, no crash.
    assert.deepEqual(
      aggCheck('sum(transferOut.values.amount where currency == ccy)', chainLookup(AGG_TYPES), false),
      { type: INT, messages: [], rhsCalls: [] },
    );
  });

  test('invalid sums fail closed with exact messages', () => {
    const cases = [
      ['sum(names)', ['sum() summand must be numeric, got String '
        + '(project a numeric field: sum(mapField.values.<numericField>))']],
      ['sum(balance)', ['sum() expects a Map or Seq collection, got Int']],
      ['sum(label)', ['sum() expects a Map or Seq collection, got String']],
      ['sum(transferOut)', ['sum() over a Map needs the values projection '
        + '(sum(mapField.values.<numericField>)); summing the whole map is not a number']],
      ['sum(transferOut.values)', ['sum() summand must be numeric, got Record '
        + '(project a numeric field: sum(mapField.values.<numericField>))']],
      ['sum(transferOut.values.currency)', ['sum() summand must be numeric, got String']],
      ['sum(transferOut.values.nope)', ['sum() projection ".nope" does not exist on element type Record']],
      ['sum(transferOut.values.inner.nope)',
        ['sum() projection ".inner.nope" does not exist on element type Record']],
      ['sum(items.values)', ['sum() over a Seq takes the sequence itself (sum(seqField)); '
        + 'the .values projection is for Maps']],
      ['sum(items.values.amount)', ['sum() over a Seq takes the sequence itself (sum(seqField)); '
        + 'the .values projection is for Maps']],
      ['sum(balances.values.amount)', ['sum() projection ".amount" does not exist on element type Int']],
      ['sum(items, items)', ['sum() expects exactly 1 argument, got 2']],
      ['sum()', ['sum() expects exactly 1 argument, got 0']],
      ['sum(1)', ['sum() argument must be a collection path '
        + '(e.g. sum(items) or sum(reservations.values.amount))']],
    ];
    for (const [expr, messages] of cases) {
      assert.deepEqual(aggCheck(expr), { type: UNKNOWN, messages, rhsCalls: [] }, expr);
    }
  });

  test('unresolved or unknown collections stay silent and unknown-typed', () => {
    for (const expr of ['sum(missing)', 'sum(unknownCol)', 'sum(missing.values.amount)']) {
      assert.deepEqual(aggCheck(expr), { type: UNKNOWN, messages: [], rhsCalls: [] }, expr);
    }
  });

  test('sum where errors: non-values form, bad predicate, missing field', () => {
    assert.deepEqual(aggCheck('sum(items where currency == ccy)'), {
      type: INT,
      messages: ['sum() where filtering needs the map values projection form '
        + '(sum(mapField.values.<numericField> where <field> == <expr>))'],
      rhsCalls: [],
    });
    assert.deepEqual(aggCheck('sum(transferOut.values.amount where currency > ccy)'), {
      type: INT,
      messages: ['sum() where clause must be element-field equality predicates '
        + '(e.g. where currency == ccy), joined by "and"'],
      rhsCalls: [],
    });
    assert.deepEqual(aggCheck('sum(transferOut.values.amount where nope == ccy)'), {
      type: INT,
      messages: ['sum() where field "nope" does not exist on element type Record'],
      rhsCalls: [],
    });
    // One good + one missing predicate: callback fires only for the good one.
    assert.deepEqual(
      aggCheck('sum(transferOut.values.amount where currency == ccy and nope == 1)'),
      {
        type: INT,
        messages: ['sum() where field "nope" does not exist on element type Record'],
        rhsCalls: [['currency', '==', varE('ccy'), STR]],
      },
    );
  });
});

describe('ears/state-functions: checkAggregateCall count/len', () => {
  test('count/len over collections return Int silently', () => {
    for (const expr of ['count(items)', 'len(transferOut)', 'count(balances)', 'len(prices)']) {
      assert.deepEqual(aggCheck(expr), { type: INT, messages: [], rhsCalls: [] }, expr);
    }
    for (const expr of ['len(missing)', 'count(unknownCol)']) {
      assert.deepEqual(aggCheck(expr), { type: INT, messages: [], rhsCalls: [] }, expr);
    }
  });

  test('count/len reject non-collections, where clauses, wrong arity', () => {
    const cases = [
      ['count(balance)', ['count() expects a Map or Seq collection, got Int']],
      ['len(label)', ['len() expects a Map or Seq collection, got String']],
      ['count(items where currency == ccy)',
        ['count() does not take a where clause; only sum() filters']],
      ['len(items where currency == ccy)',
        ['len() does not take a where clause; only sum() filters']],
      ['count()', ['count() expects exactly 1 argument, got 0']],
      ['len(items, items)', ['len() expects exactly 1 argument, got 2']],
    ];
    for (const [expr, messages] of cases.slice(0, 4)) {
      assert.deepEqual(aggCheck(expr), { type: INT, messages, rhsCalls: [] }, expr);
    }
    // Arity failure is unknown-typed even for count (checked before dispatch).
    for (const [expr, messages] of cases.slice(4)) {
      assert.deepEqual(aggCheck(expr), { type: UNKNOWN, messages, rhsCalls: [] }, expr);
    }
  });

  test('count/len values-form: resolved value type is not flagged when base is a map', () => {
    // Lookup resolves the full chain to a non-collection; the shape split
    // decides: map base -> silent, non-map base -> diagnostic.
    const byPath = table => segs => table[segs.join('.')] ?? null;
    const mapBase = byPath({
      'transferOut.values.amount': INT,
      transferOut: { kind: 'map', key: STR, value: REC },
    });
    assert.deepEqual(aggCheck('len(transferOut.values.amount)', mapBase),
      { type: INT, messages: [], rhsCalls: [] });
    const seqBase = byPath({
      'items.values.amount': INT,
      items: { kind: 'sequence', element: INT },
    });
    assert.deepEqual(aggCheck('len(items.values.amount)', seqBase),
      { type: INT, messages: [], rhsCalls: [] });
    const scalarBase = byPath({ 'balance.values': INT, balance: INT });
    assert.deepEqual(aggCheck('count(balance.values)', scalarBase), {
      type: INT,
      messages: ['count() expects a Map or Seq collection, got Int'],
      rhsCalls: [],
    });
    const unresolvedBase = byPath({ 'ghost.values': INT });
    assert.deepEqual(aggCheck('count(ghost.values)', unresolvedBase), {
      type: INT,
      messages: ['count() expects a Map or Seq collection, got Int'],
      rhsCalls: [],
    });
    // Non-path argument: no chain to look up, still Int, no diagnostic.
    assert.deepEqual(aggCheck('count(1)'), { type: INT, messages: [], rhsCalls: [] });
    assert.deepEqual(aggCheck({ kind: 'call', name: 'len', args: [p('a + b')] }),
      { type: INT, messages: [], rhsCalls: [] });
  });
});

describe('ears/state-functions: expandStateFunctionCalls', () => {
  const fns = new Map([
    ['a', { name: 'a', params: [{ name: 'x' }], expr: p('x + total') }],
    ['b', { name: 'b', params: [{ name: 'y' }], expr: p('a(y * 2) + a(1)') }],
    ['shadow', {
      name: 'shadow',
      params: [{ name: 'currency' }, { name: 'ccy' }],
      expr: p('sum(transferOut.values.amount where currency == ccy and amount != currency)'),
    }],
  ]);

  test('beta expansion: nested calls, missing arg is none, extra arg ignored', () => {
    assert.deepEqual(expandStateFunctionCalls(p('a(total)'), fns), p('total + total'));
    assert.deepEqual(expandStateFunctionCalls(p('b(price)'), fns), {
      kind: 'arith', op: '+',
      left: { kind: 'arith', op: '+', left: p('price * 2'), right: varE('total') },
      right: { kind: 'arith', op: '+', left: numE('1'), right: varE('total') },
    });
    assert.deepEqual(expandStateFunctionCalls(p('a()'), fns), {
      kind: 'arith', op: '+', left: { kind: 'none' }, right: varE('total'),
    });
    assert.deepEqual(expandStateFunctionCalls(p('a(total, price)'), fns), p('total + total'));
    assert.deepEqual(expandStateFunctionCalls(p('other(a(1))'), fns), {
      kind: 'call', name: 'other',
      args: [{ kind: 'arith', op: '+', left: numE('1'), right: varE('total') }],
    });
    assert.deepEqual(expandStateFunctionCalls(p('a(sum(items))'), fns), {
      kind: 'arith', op: '+', left: p('sum(items)'), right: varE('total'),
    });
  });

  test('where clause: only rhs substituted/expanded, left field never substituted', () => {
    assert.deepEqual(expandStateFunctionCalls(p('shadow(EUR, USD)'), fns), {
      kind: 'call', name: 'sum',
      args: [pathE('transferOut', 'values', 'amount')],
      where: {
        kind: 'binary', op: 'and',
        left: { kind: 'compare', op: '==', left: varE('currency'), right: varE('USD') },
        right: { kind: 'compare', op: '!=', left: varE('amount'), right: varE('EUR') },
      },
    });
    assert.deepEqual(
      expandStateFunctionCalls(p('sum(transferOut.values.amount where currency == a(ccy))'), fns),
      {
        kind: 'call', name: 'sum',
        args: [pathE('transferOut', 'values', 'amount')],
        where: {
          kind: 'compare', op: '==', left: varE('currency'),
          right: { kind: 'arith', op: '+', left: varE('ccy'), right: varE('total') },
        },
      },
    );
    // Invalid where shape falls back to generic expansion of the whole node.
    const badWhere = {
      kind: 'call', name: 'sum', args: [varE('items')],
      where: { kind: 'compare', op: '>', left: varE('amount'), right: p('a(total)') },
    };
    assert.deepEqual(expandStateFunctionCalls(badWhere, fns), {
      kind: 'call', name: 'sum', args: [varE('items')],
      where: {
        kind: 'compare', op: '>', left: varE('amount'),
        right: { kind: 'arith', op: '+', left: varE('total'), right: varE('total') },
      },
    });
  });

  test('generic child keys and element/arg lists are all expanded', () => {
    const expanded = { kind: 'arith', op: '+', left: varE('total'), right: varE('total') };
    const generic = { kind: 'weird', elements: [p('a(total)'), p('a(total)')], args: [p('a(total)')] };
    for (const key of ['left', 'right', 'argument', 'element', 'target', 'min',
      'max', 'object', 'collection', 'index', 'body']) {
      generic[key] = p('a(total)');
    }
    const expected = { kind: 'weird', elements: [expanded, expanded], args: [expanded] };
    for (const key of ['left', 'right', 'argument', 'element', 'target', 'min',
      'max', 'object', 'collection', 'index', 'body']) {
      expected[key] = expanded;
    }
    assert.deepEqual(expandStateFunctionCalls(generic, fns), expected);
  });

  test('identity cases and depth guard boundaries', () => {
    const expr = p('a(1)');
    assert.equal(expandStateFunctionCalls(expr, new Map()), expr);
    assert.equal(expandStateFunctionCalls(expr, null), expr);
    assert.equal(expandStateFunctionCalls(null, fns), null);
    assert.equal(expandStateFunctionCalls('x', fns), 'x');
    assert.deepEqual(expandStateFunctionCalls(p('total'), fns, 64), varE('total'));
    assert.throws(
      () => expandStateFunctionCalls(p('total'), fns, 65),
      { message: 'state function expansion exceeded depth 64 (call cycle in canonical?)' },
    );
    assert.throws(
      () => expandStateFunctionCalls(p('a(1)'), fns, 64),
      { message: 'state function expansion exceeded depth 64 (call cycle in canonical?)' },
    );
    const cyclic = new Map([['loop', { name: 'loop', params: [], expr: p('loop()') }]]);
    assert.throws(
      () => expandStateFunctionCalls(p('loop()'), cyclic),
      { message: 'state function expansion exceeded depth 64 (call cycle in canonical?)' },
    );
  });

  test('collectCallNames: order, dedup, where, out-set identity', () => {
    assert.deepEqual([...collectCallNames(p('f(g(1), sum(xs)) + h()'))], ['f', 'g', 'sum', 'h']);
    assert.deepEqual([...collectCallNames(p('f(f(1))'))], ['f']);
    assert.deepEqual(
      [...collectCallNames(p('sum(t.values.amount where currency == helper(ccy))'))],
      ['sum', 'helper'],
    );
    const generic = { kind: 'weird', where: p('w()'), elements: [p('e()')] };
    for (const key of ['left', 'right', 'argument', 'element', 'target', 'min',
      'max', 'object', 'collection', 'index', 'body']) {
      generic[key] = p(`${key}Fn()`);
    }
    assert.deepEqual([...collectCallNames(generic)], [
      'leftFn', 'rightFn', 'argumentFn', 'elementFn', 'targetFn', 'minFn',
      'maxFn', 'objectFn', 'collectionFn', 'indexFn', 'bodyFn', 'w', 'e',
    ]);
    const out = new Set(['pre']);
    assert.equal(collectCallNames(p('g(1)'), out), out);
    assert.deepEqual([...out], ['pre', 'g']);
    assert.deepEqual([...collectCallNames(null)], []);
    assert.deepEqual([...collectCallNames('x')], []);
  });
});

// ---- checkStateFunctionBody ----
const BODY_ENV = {
  aggName: 'Account',
  aliases: new Set(['account', 'state']),
  stateFields: new Map([
    ['balance', { kind: 'map', key: STR, value: INT }],
    ['total', INT],
    ['price', DEC4],
    ['label', STR],
    ['flag', BOOL],
    ['transferOut', { kind: 'map', key: STR, value: REC }],
    ['items', { kind: 'sequence', element: INT }],
    ['holder', REC],
    ['optHolder', { kind: 'optional', element: REC }],
    ['optAmount', { kind: 'optional', element: INT }],
  ]),
  functions: new Map([
    ['helper', {
      name: 'helper',
      params: [{ name: 'ccy', resolvedType: STR }, { name: 'n', resolvedType: INT }],
      returnsResolvedType: INT,
      expr: p('total + n'),
    }],
    ['noArgs', { name: 'noArgs', params: [], returnsResolvedType: BOOL, expr: p('flag') }],
    ['recFn', { name: 'recFn', params: [], returnsResolvedType: REC, expr: p('holder') }],
    ['noRet', { name: 'noRet', params: [], expr: p('total') }],
  ]),
};

function bodyMsgs(expr, {
  returns = INT,
  params = [{ name: 'ccy', resolvedType: STR }],
  env = BODY_ENV,
  name = 'f',
} = {}) {
  return checkStateFunctionBody({
    name, params, returnsResolvedType: returns,
    expr: typeof expr === 'string' ? p(expr) : expr,
  }, env);
}
const M = msg => `stateFunction "f": ${msg}`;

describe('ears/state-functions: checkStateFunctionBody valid bodies', () => {
  test('state fields, aliases, params, members, index, literals', () => {
    const valid = [
      ['total', INT], ['account.total', INT], ['state.total', INT],
      ['ccy', STR], ['holder.amount', INT], ['optHolder.amount', INT],
      ['optAmount', INT], ['balance[ccy]', INT], ['items[0]', INT],
      ['items[ccy]', INT], ['1', INT], ['1.25', DEC2], ['"x"', STR],
      ['true', BOOL], ['total + 1', INT], ['price + total', DEC4],
      ['-total', INT], ['-price', DEC4], ['total < price', BOOL],
      ['total == price', BOOL], ['label == "x"', BOOL],
      ['flag and true', BOOL], ['flag or false', BOOL], ['not flag', BOOL],
      ['helper(ccy, total)', INT], ['helper(ccy, price)', INT],
      ['noArgs()', BOOL], ['sum(items)', INT], ['count(items)', INT],
      ['len(transferOut)', INT],
      ['sum(transferOut.values.amount where currency == ccy)', INT],
      ['total', DEC2], ['price', INT], ['1.25', DEC4],
    ];
    for (const [expr, returns] of valid) {
      assert.deepEqual(bodyMsgs(expr, { returns }), [], expr);
    }
    assert.deepEqual(bodyMsgs({ kind: 'none' }, { returns: { kind: 'optional', element: INT } }), []);
    assert.deepEqual(bodyMsgs(null), []);
    assert.deepEqual(bodyMsgs('missing', { returns: null }).length, 1);
    // Declared return absent: no body-type diagnostic even on mismatch.
    assert.deepEqual(bodyMsgs('label', { returns: null }), []);
    assert.deepEqual(bodyMsgs('label', { returns: UNKNOWN }), []);
  });

  test('record param traversal and sibling record return member access', () => {
    const recParam = [{ name: 'ccy', resolvedType: { kind: 'record', fields: { code: STR } } }];
    assert.deepEqual(bodyMsgs('ccy.code', { returns: STR, params: recParam }), []);
    assert.deepEqual(bodyMsgs('ccy.nope', { returns: STR, params: recParam }),
      [M('unresolved path "ccy.nope"')]);
    assert.deepEqual(
      bodyMsgs({ kind: 'member', object: p('recFn()'), field: 'amount' }),
      [],
    );
    assert.deepEqual(
      bodyMsgs({ kind: 'member', object: p('recFn()'), field: 'nope' }),
      [M('no member "nope" on Record')],
    );
    assert.deepEqual(
      bodyMsgs({ kind: 'member', object: p('unknownFn()'), field: 'amount' }),
      [M('unknown call "unknownFn()" (only sum/count/len and sibling state functions may be called)')],
    );
  });
});

describe('ears/state-functions: checkStateFunctionBody diagnostics', () => {
  test('unknown symbols and unresolved paths', () => {
    const cases = [
      ['missing', [M('unknown symbol "missing" (only state fields of Account, '
        + 'parameters, and sibling state functions are in scope)')]],
      ['account', [M('unknown symbol "account" (only state fields of Account, '
        + 'parameters, and sibling state functions are in scope)')]],
      ['account.missing', [M('unresolved path "account.missing"')]],
      ['holder.nope', [M('unresolved path "holder.nope"')]],
      ['optHolder.nope', [M('unresolved path "optHolder.nope"')]],
      ['total.amount', [M('unresolved path "total.amount"')]],
      ['missing[0]', [M('unknown symbol "missing" (only state fields of Account, '
        + 'parameters, and sibling state functions are in scope)')]],
    ];
    for (const [expr, msgs] of cases) assert.deepEqual(bodyMsgs(expr), msgs, expr);
  });

  test('index, arithmetic, negation, comparison, logic type errors', () => {
    const cases = [
      ['balance[1]', INT, [M('map index type Int is incompatible with key type String')]],
      ['total[0]', INT, [M('indexing requires a Map or Seq, got Int')]],
      ['label[0]', INT, [M('indexing requires a Map or Seq, got String')]],
      ['optAmount[0]', INT, [M('indexing requires a Map or Seq, got Int')]],
      ['label + total', INT, [M('arithmetic "+" requires numeric operands, got String and Int')]],
      ['total + label', INT, [M('arithmetic "+" requires numeric operands, got Int and String')]],
      ['label * label', INT, [M('arithmetic "*" requires numeric operands, got String and String')]],
      ['-label', INT, [M('negation requires numeric operands, got String')]],
      ['label < total', BOOL, [M('ordering comparison "<" requires numeric operands, got String and Int')]],
      ['total >= label', BOOL, [M('ordering comparison ">=" requires numeric operands, got Int and String')]],
      ['total == label', BOOL, [M('incompatible comparison "==" between Int and String')]],
      ['label != total', BOOL, [M('incompatible comparison "!=" between String and Int')]],
      ['flag and total', BOOL, [M('"and" requires Bool operand(s), got Bool and Int')]],
      ['total or flag', BOOL, [M('"or" requires Bool operand(s), got Int and Bool')]],
      ['not total', BOOL, [M('"not" requires Bool operand(s), got Int')]],
      ['not missing', BOOL, [M('unknown symbol "missing" (only state fields of Account, '
        + 'parameters, and sibling state functions are in scope)')]],
    ];
    for (const [expr, returns, msgs] of cases) {
      assert.deepEqual(bodyMsgs(expr, { returns }), msgs, expr);
    }
  });

  test('body return type mismatch carries exact inferred type incl. decimal scale', () => {
    const cases = [
      ['label', INT, 'String', 'Int'],
      ['true', INT, 'Bool', 'Int'],
      ['price + 1.5', STR, 'Decimal(4)', 'String'],
      ['1.5 + 2.25', STR, 'Decimal(2)', 'String'],
      ['total + 1.5', STR, 'Decimal(2)', 'String'],
      ['1.5 + total', STR, 'Decimal(2)', 'String'],
      ['-price', STR, 'Decimal(4)', 'String'],
      ['-1.25', STR, 'Decimal(2)', 'String'],
      ['holder', STR, 'Record', 'String'],
      ['items', STR, 'Seq[Int]', 'String'],
      ['balance', STR, 'Map[String, Int]', 'String'],
    ];
    for (const [expr, returns, body, declared] of cases) {
      assert.deepEqual(bodyMsgs(expr, { returns }),
        [M(`body has type ${body} but returns declares ${declared}`)], expr);
    }
  });

  test('sibling call arity, argument types, where, unknown call', () => {
    const cases = [
      ['helper(ccy)', [M('"helper()" takes 2 argument(s), got 1')]],
      ['helper(ccy, total, total)', [M('"helper()" takes 2 argument(s), got 3')]],
      ['helper(total, ccy)', [
        M('"helper()" argument ccy expects String, got Int'),
        M('"helper()" argument n expects Int, got String'),
      ]],
      ['helper(ccy, label)', [M('"helper()" argument n expects Int, got String')]],
      ['helper(ccy, missing)', [M('unknown symbol "missing" (only state fields of Account, '
        + 'parameters, and sibling state functions are in scope)')]],
      ['noArgs(total)', [M('"noArgs()" takes 0 argument(s), got 1'),
        M('body has type Bool but returns declares Int')]],
      ['unknownFn(total)', [M('unknown call "unknownFn()" '
        + '(only sum/count/len and sibling state functions may be called)')]],
      ['unknownFn(missing)', [
        M('unknown call "unknownFn()" (only sum/count/len and sibling state functions may be called)'),
        M('unknown symbol "missing" (only state fields of Account, '
          + 'parameters, and sibling state functions are in scope)'),
      ]],
      ['noRet()', []],
    ];
    for (const [expr, msgs] of cases) assert.deepEqual(bodyMsgs(expr), msgs, expr);
    assert.deepEqual(
      bodyMsgs({ ...p('helper(ccy, total)'), where: p('currency == ccy') }),
      [M('state function call "helper()" does not take a where clause')],
    );
  });

  test('aggregate calls inside body and where rhs compatibility', () => {
    assert.deepEqual(
      bodyMsgs('sum(transferOut.values.amount where currency == total)'),
      [M('sum() where field "currency" (String) compared against incompatible Int')],
    );
    assert.deepEqual(
      bodyMsgs('sum(transferOut.values.amount where amount == label)'),
      [M('sum() where field "amount" (Int) compared against incompatible String')],
    );
    assert.deepEqual(
      bodyMsgs('sum(transferOut.values.amount where amount == price)'),
      [],
    );
    assert.deepEqual(
      bodyMsgs('sum(transferOut.values.amount where currency == missing)'),
      [M('unknown symbol "missing" (only state fields of Account, '
        + 'parameters, and sibling state functions are in scope)')],
    );
    assert.deepEqual(bodyMsgs('sum(total)'),
      [M('sum() expects a Map or Seq collection, got Int')]);
    assert.deepEqual(bodyMsgs('count(total)'),
      [M('count() expects a Map or Seq collection, got Int')]);
  });

  test('expression kinds outside the subset fail closed', () => {
    const subset = kind => [M(`expression kind "${kind}" is outside the state-function subset `
      + '(arithmetic, comparison, logic, literals, state fields, parameters, '
      + 'member/index access, sum/count/len, sibling state functions)')];
    assert.deepEqual(bodyMsgs({ kind: 'host', name: 'x', args: [] }), subset('host'));
    assert.deepEqual(bodyMsgs({ kind: 'weird' }), subset('weird'));
    assert.deepEqual(bodyMsgs({ kind: 'quantifier', body: p('total') }), subset('quantifier'));
  });
});

describe('ears/state-functions: malformed canonical shapes fail closed', () => {
  test('aggregate and sibling calls without an args array', () => {
    assert.deepEqual(aggCheck({ kind: 'call', name: 'sum' }), {
      type: UNKNOWN,
      messages: ['sum() expects exactly 1 argument, got 0'],
      rhsCalls: [],
    });
    assert.deepEqual(aggCheck({ kind: 'call', name: 'count' }), {
      type: UNKNOWN,
      messages: ['count() expects exactly 1 argument, got 0'],
      rhsCalls: [],
    });
    assert.deepEqual(bodyMsgs({ kind: 'call', name: 'helper' }),
      [M('"helper()" takes 2 argument(s), got 0')]);
    assert.deepEqual(bodyMsgs({ kind: 'call', name: 'unknownFn' }),
      [M('unknown call "unknownFn()" (only sum/count/len and sibling state functions may be called)')]);
  });

  test('functions without params, null body, body call without args', () => {
    const noParams = new Map([['f', { name: 'f', expr: p('total') }]]);
    assert.deepEqual(expandStateFunctionCalls(p('f()'), noParams), varE('total'));
    const nullBody = new Map([['f', { name: 'f', params: [], expr: null }]]);
    assert.equal(expandStateFunctionCalls(p('f()'), nullBody), null);
    const callBody = new Map([['f', {
      name: 'f', params: [{ name: 'x' }],
      expr: { kind: 'call', name: 'sum', where: p('currency == x') },
    }]]);
    assert.deepEqual(expandStateFunctionCalls(p('f(ccy)'), callBody), {
      kind: 'call', name: 'sum', args: [],
      where: { kind: 'compare', op: '==', left: varE('currency'), right: varE('ccy') },
    });
    // Body check with no params array on the function or the callee.
    assert.deepEqual(checkStateFunctionBody(
      { name: 'f', returnsResolvedType: INT, expr: p('total') }, BODY_ENV,
    ), []);
    const envNoCalleeParams = {
      ...BODY_ENV,
      functions: new Map([['bare', { name: 'bare', returnsResolvedType: INT, expr: p('total') }]]),
    };
    assert.deepEqual(bodyMsgs('bare()', { env: envNoCalleeParams }), []);
    assert.deepEqual(bodyMsgs('bare(total)', { env: envNoCalleeParams }),
      [M('"bare()" takes 0 argument(s), got 1')]);
  });

  test('nested call in argument position counts toward the depth guard', () => {
    const fns = new Map([['a', { name: 'a', params: [{ name: 'x' }], expr: p('x + total') }]]);
    assert.deepEqual(expandStateFunctionCalls(p('a(a(1))'), fns, 62), {
      kind: 'arith', op: '+',
      left: { kind: 'arith', op: '+', left: numE('1'), right: varE('total') },
      right: varE('total'),
    });
    assert.throws(
      () => expandStateFunctionCalls(p('a(a(1))'), fns, 63),
      { message: 'state function expansion exceeded depth 64 (call cycle in canonical?)' },
    );
  });

  test('alias that is also a state field name resolves to the field when bare', () => {
    const env = {
      ...BODY_ENV,
      aliases: new Set(['total', 'account']),
    };
    assert.deepEqual(bodyMsgs('total', { env }), []);
    assert.deepEqual(bodyMsgs('account.total', { env }), []);
  });

  test('malformed type shapes do not resolve members', () => {
    const env = {
      ...BODY_ENV,
      stateFields: new Map([
        ['weird', { kind: 'int', fields: { x: INT } }],
        ['weirdOpt', { kind: 'int', element: { kind: 'record', fields: { x: INT } } }],
        ['total', INT],
      ]),
    };
    assert.deepEqual(bodyMsgs('weird.x', { env }), [M('unresolved path "weird.x"')]);
    assert.deepEqual(bodyMsgs('weirdOpt.x', { env }), [M('unresolved path "weirdOpt.x"')]);
  });
});

// ---- ears/sibling-axioms ----
describe('ears/sibling-axioms: mergeSiblingInvariantAxioms', () => {
  const inv = (id, canonicalExpr, expr) => ({
    kind: 'invariant', ...(id ? { id } : {}),
    ...(canonicalExpr ? { canonicalExpr } : {}), expandedExpr: p(expr),
  });

  test('merges new invariants, dedups by canonical and by expanded expr, renames ids', () => {
    const spec = {
      id: 's',
      axioms: [inv('a1', 'x>0', 'x > 0'), { kind: 'rule', id: 'r' },
        { kind: 'invariant', id: 'a0', expandedExpr: p('v > 0') }],
    };
    const merged = mergeSiblingInvariantAxioms(spec, [
      inv('a1', 'x>0', 'x > 0'), // dup by canonicalExpr
      inv('dupExpanded', null, 'v > 0'), // dup by JSON expandedExpr
      inv('a2', 'y>0', 'y > 0'),
      inv(null, 'z>0', 'z > 0'),
      inv(null, null, 'w > 0'),
      inv(null, null, 'w > 0'), // dup within the sibling list itself
      { kind: 'guard', id: 'g', expandedExpr: p('q > 0') },
      null,
      { kind: 'invariant', id: 'noexpr' },
      { kind: 'invariant', id: 'nullexpr', expandedExpr: null },
    ]);
    assert.deepEqual(merged, {
      id: 's',
      axioms: [
        inv('a1', 'x>0', 'x > 0'),
        { kind: 'rule', id: 'r' },
        { kind: 'invariant', id: 'a0', expandedExpr: p('v > 0') },
        { ...inv('a2', 'y>0', 'y > 0'), id: 'agg_a2' },
        { ...inv(null, 'z>0', 'z > 0'), id: 'agg_axiom_2' },
        { ...inv(null, null, 'w > 0'), id: 'agg_axiom_3' },
      ],
    });
    assert.notEqual(merged, spec);
    assert.equal(spec.axioms.length, 3);
  });

  test('no merge returns the identical spec; bare spec gains axioms', () => {
    const spec = { id: 's', axioms: [inv('a1', 'x>0', 'x > 0')] };
    assert.equal(mergeSiblingInvariantAxioms(spec, []), spec);
    assert.equal(mergeSiblingInvariantAxioms(spec, null), spec);
    assert.equal(mergeSiblingInvariantAxioms(spec, undefined), spec);
    assert.equal(mergeSiblingInvariantAxioms(spec, [inv('a1', 'x>0', 'x > 0')]), spec);
    assert.equal(mergeSiblingInvariantAxioms(spec, [{ kind: 'guard', expandedExpr: p('x > 0') }]), spec);
    const bare = { id: 'bare' };
    assert.deepEqual(mergeSiblingInvariantAxioms(bare, [inv(null, null, 'x > 0')]), {
      id: 'bare',
      axioms: [{ kind: 'invariant', expandedExpr: p('x > 0'), id: 'agg_axiom_1' }],
    });
    assert.equal(mergeSiblingInvariantAxioms(bare, []), bare);
    // Empty-string id is falsy: generated id, not "agg_".
    assert.deepEqual(
      mergeSiblingInvariantAxioms(bare, [{ kind: 'invariant', id: '', expandedExpr: p('x > 0') }]).axioms[0].id,
      'agg_axiom_1',
    );
  });
});

// ---- ears/call-checks ----
describe('ears/call-checks', () => {
  const lookup = chainLookup(AGG_TYPES);
  const span = { line: 3, col: 5 };
  const inferStub = e => {
    if (e.kind === 'var' && e.name === 'ccy') return STR;
    if (e.kind === 'var' && e.name === 'total') return INT;
    if (e.kind === 'var' && e.name === 'price') return DEC4;
    return UNKNOWN;
  };
  const ctx = {
    stateFunctions: new Map([
      ['helper', { params: [{ name: 'ccy', resolvedType: STR }], returnsResolvedType: INT }],
      ['noRet', { params: [] }],
      ['noParams', { returnsResolvedType: BOOL }],
    ]),
    externDefs: { marker: true },
    invariant: true,
    inferExprType: inferStub,
  };

  test('inferCallExprType: aggregate, sibling, unknown, missing ctx', () => {
    assert.deepEqual(inferCallExprType(p('sum(items)'), lookup, null, ctx), INT);
    assert.deepEqual(inferCallExprType(p('sum(balance)'), lookup, null, ctx), UNKNOWN);
    assert.deepEqual(inferCallExprType(p('count(items)'), lookup, null, ctx), INT);
    assert.deepEqual(inferCallExprType(p('helper(ccy)'), lookup, null, ctx), INT);
    assert.deepEqual(inferCallExprType(p('noRet()'), lookup, null, ctx), UNKNOWN);
    assert.deepEqual(inferCallExprType(p('noParams()'), lookup, null, ctx), BOOL);
    assert.deepEqual(inferCallExprType(p('unknownFn()'), lookup, null, ctx), UNKNOWN);
    assert.deepEqual(inferCallExprType(p('helper(ccy)'), lookup, null, null), UNKNOWN);
    assert.deepEqual(inferCallExprType(p('helper(ccy)'), lookup, null), UNKNOWN);
    assert.deepEqual(inferCallExprType(p('sum(items)'), lookup, null, null), INT);
  });

  function callDiags(expr, c = ctx) {
    const diagnostics = [];
    const seenInfer = [];
    const wrapped = {
      ...c,
      inferExprType: (e, lk, externs, innerCtx) => {
        seenInfer.push([e, lk === lookup, externs, innerCtx === wrapped]);
        return inferStub(e);
      },
    };
    checkCallExprTypes(typeof expr === 'string' ? p(expr) : expr, lookup, diagnostics, span, wrapped);
    return { diagnostics, seenInfer };
  }
  const diag = (code, message) => ({ severity: 'error', code, span, message });

  test('checkCallExprTypes: aggregate where rhs compatibility both directions', () => {
    assert.deepEqual(callDiags('sum(transferOut.values.amount where currency == ccy)').diagnostics, []);
    assert.deepEqual(
      callDiags('sum(transferOut.values.amount where currency == total)').diagnostics,
      [diag('EARS_TYPE_MISMATCH',
        'sum() where field "currency" (String) compared against incompatible Int')],
    );
    // Numeric promotion: Decimal rhs against Int field and vice versa pass.
    assert.deepEqual(callDiags('sum(transferOut.values.amount where amount == price)').diagnostics, []);
    assert.deepEqual(callDiags('sum(transferOut.values.amount where currency == missing)').diagnostics, []);
    assert.deepEqual(callDiags('sum(balance)').diagnostics,
      [diag('EARS_TYPE_MISMATCH', 'sum() expects a Map or Seq collection, got Int')]);
    assert.deepEqual(callDiags('count(items)').diagnostics, []);
    // inferExprType receives lookup, externDefs, and the ctx itself.
    const { seenInfer } = callDiags('sum(transferOut.values.amount where currency == ccy)');
    assert.deepEqual(seenInfer, [[varE('ccy'), true, { marker: true }, true]]);
    // externDefs absent -> null is passed through.
    const noExtern = { ...ctx, externDefs: undefined };
    assert.deepEqual(
      callDiags('sum(transferOut.values.amount where currency == ccy)', noExtern).seenInfer,
      [[varE('ccy'), true, null, true]],
    );
  });

  test('checkCallExprTypes: sibling arity, arg types, where clause', () => {
    assert.deepEqual(callDiags('helper(ccy)').diagnostics, []);
    assert.deepEqual(callDiags('helper(total)').diagnostics,
      [diag('EARS_TYPE_MISMATCH',
        'state function "helper()" argument ccy expects String, got Int')]);
    assert.deepEqual(callDiags('helper()').diagnostics,
      [diag('EARS_TYPE_MISMATCH', 'state function "helper()" takes 1 argument(s), got 0')]);
    assert.deepEqual(callDiags('helper(ccy, total)').diagnostics,
      [diag('EARS_TYPE_MISMATCH', 'state function "helper()" takes 1 argument(s), got 2')]);
    assert.deepEqual(callDiags('helper(missing)').diagnostics, []);
    assert.deepEqual(callDiags('noParams()').diagnostics, []);
    assert.deepEqual(callDiags('noParams(total)').diagnostics,
      [diag('EARS_TYPE_MISMATCH', 'state function "noParams()" takes 0 argument(s), got 1')]);
    assert.deepEqual(
      callDiags({ ...p('helper(ccy)'), where: p('currency == ccy') }).diagnostics,
      [diag('EARS_TYPE_MISMATCH', 'state function call "helper()" does not take a where clause')],
    );
  });

  test('checkCallExprTypes: unknown call fails closed only in invariants', () => {
    assert.deepEqual(callDiags('unknownFn(total)').diagnostics,
      [diag('EARS_UNKNOWN_CALL', 'unknown call "unknownFn()" in invariant axiom '
        + '(only sum/count/len and declared stateFunctions may be called)')]);
    assert.deepEqual(callDiags('unknownFn(total)', { ...ctx, invariant: false }).diagnostics, []);
    assert.deepEqual(
      callDiags('unknownFn(total)', { ...ctx, invariant: undefined }).diagnostics, [],
    );
    assert.deepEqual(
      callDiags('unknownFn(total)', { invariant: true, inferExprType: inferStub }).diagnostics,
      [diag('EARS_UNKNOWN_CALL', 'unknown call "unknownFn()" in invariant axiom '
        + '(only sum/count/len and declared stateFunctions may be called)')],
    );
  });
});

// ---- ears/smt-agg-sum ----
function aggDeps(overrides = {}) {
  const calls = [];
  const deps = {
    calls,
    aggCallKey: node => { calls.push(['aggCallKey', node.name]); return `key:${node.name}`; },
    registerMap: (path, state, opts) => calls.push(['registerMap', path, opts]),
    registerMapSubfield: (path, fields) => calls.push(['registerMapSubfield', path, fields]),
    lookupMapSubfieldType: (path, fields, depth) => {
      calls.push(['lookupMapSubfieldType', path, fields, depth]);
      return { kind: 'decimal', scale: 3 };
    },
    lookupMapValueTypeAtDepth: (path, depth) => {
      calls.push(['lookupMapValueTypeAtDepth', path, depth]);
      return INT;
    },
    registerScalar: (key, state, opts) => calls.push(['registerScalar', key, opts]),
    isStatePath: path => { calls.push(['isStatePath', path]); return path.startsWith('account'); },
    isSimplePath: e => e?.kind === 'var' || (e?.kind === 'member' && deps.isSimplePath(e.object)),
    pathToString: e => (e.kind === 'var' ? e.name : `${deps.pathToString(e.object)}.${e.field}`),
    encodeExprWithState: (e, state, opts) => {
      calls.push(['enc', e, opts]);
      if (e.kind === 'var') return `${e.name}${opts.suffix}`;
      if (e.kind === 'member') return `${deps.pathToString(e).replaceAll('.', '__')}${opts.suffix}`;
      if (e.kind === 'number') return e.value;
      return e.kind;
    },
    sanitizeId: s => s.replaceAll('.', '_'),
    lookupBoundType: path => {
      calls.push(['lookupBoundType', path]);
      return { kind: 'sequence', element: { kind: 'decimal', scale: 5 } };
    },
    ...overrides,
  };
  return deps;
}

describe('ears/smt-agg-sum: shape and registration', () => {
  test('aggSumShape only accepts map-values sums', () => {
    assert.deepEqual(aggSumShape(p('sum(transferOut.values.amount where currency == ccy)')), {
      collection: varE('transferOut'), collectionSegs: ['transferOut'],
      valuesForm: true, projection: ['amount'],
      where: { kind: 'compare', op: '==', left: varE('currency'), right: varE('ccy') },
    });
    assert.equal(aggSumShape(p('sum(items)')), null);
    assert.equal(aggSumShape(p('count(transferOut.values)')), null);
    assert.equal(aggSumShape(p('len(transferOut.values)')), null);
    assert.equal(aggSumShape(p('sum(1)')), null);
    assert.deepEqual(aggSumShape(p('sum(balances.values)')).projection, []);
  });

  test('registerAggSum: projection, predicates, decimal scale, state path', () => {
    const state = { aggSums: new Map() };
    const deps = aggDeps();
    const node = p('sum(account.transferOut.values.amount where currency == ccy and amount != 1)');
    const info = registerAggSum(node, aggSumShape(node), state, deps);
    assert.deepEqual(info, {
      key: 'key:sum',
      mapPath: 'account.transferOut',
      projection: ['amount'],
      predicates: [
        { field: 'currency', op: '==', rhs: varE('ccy') },
        { field: 'amount', op: '!=', rhs: numE('1') },
      ],
      scale: 3,
    });
    assert.deepEqual(deps.calls, [
      ['aggCallKey', 'sum'],
      ['registerMap', 'account.transferOut', { hasPresence: true }],
      ['registerMapSubfield', 'account.transferOut', ['amount']],
      ['registerMapSubfield', 'account.transferOut', ['currency']],
      ['registerMapSubfield', 'account.transferOut', ['amount']],
      ['lookupMapSubfieldType', 'account.transferOut', ['amount'], 1],
      ['isStatePath', 'account.transferOut'],
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 3, isState: true }],
    ]);
    assert.equal(state.aggSums.get('key:sum'), info);
    // Second registration of the same key returns the cached info and
    // re-registers nothing (only the key lookup runs again).
    const again = registerAggSum(node, aggSumShape(node), state, deps);
    assert.equal(again, info);
    assert.equal(deps.calls.length, 9);
    assert.deepEqual(deps.calls[8], ['aggCallKey', 'sum']);
  });

  test('registerAggSum: no projection, scale defaults, non-state path', () => {
    const state = { aggSums: new Map() };
    const deps = aggDeps();
    const node = p('sum(balances.values)');
    assert.deepEqual(registerAggSum(node, aggSumShape(node), state, deps), {
      key: 'key:sum', mapPath: 'balances', projection: null, predicates: [], scale: 0,
    });
    assert.deepEqual(deps.calls, [
      ['aggCallKey', 'sum'],
      ['registerMap', 'balances', { hasPresence: true }],
      ['lookupMapValueTypeAtDepth', 'balances', 1],
      ['isStatePath', 'balances'],
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 0, isState: false }],
    ]);
    // Decimal without explicit scale defaults to 2; unknown type scale 0.
    const decNoScale = aggDeps({
      lookupMapValueTypeAtDepth: () => ({ kind: 'decimal' }),
    });
    const s2 = { aggSums: new Map() };
    assert.equal(registerAggSum(node, aggSumShape(node), s2, decNoScale).scale, 2);
    const unknownType = aggDeps({ lookupMapSubfieldType: () => null });
    const projNode = p('sum(m.values.amount)');
    const s3 = { aggSums: new Map() };
    assert.equal(registerAggSum(projNode, aggSumShape(projNode), s3, unknownType).scale, 0);
    const intProj = aggDeps({ lookupMapSubfieldType: () => INT });
    const s4 = { aggSums: new Map() };
    assert.equal(registerAggSum(projNode, aggSumShape(projNode), s4, intProj).scale, 0);
  });

  test('postFieldExpr: command param wins, else path append, non-path null', () => {
    const state = {
      spec: {
        aggregate: {
          commands: new Map([
            ['reserve', { params: { amount: {}, currency: {} } }],
            ['other', {}],
            ['third', { params: null }],
          ]),
        },
      },
    };
    assert.deepEqual(
      postFieldExpr({ expandedValue: p('reservation') }, 'amount', state, aggDeps()),
      varE('amount'),
    );
    assert.deepEqual(
      postFieldExpr({ expandedValue: p('cmd.reservation') }, 'fee', state, aggDeps()),
      pathE('cmd', 'reservation', 'fee'),
    );
    assert.equal(postFieldExpr({ expandedValue: p('a + b') }, 'amount', state, aggDeps()), null);
    assert.deepEqual(
      postFieldExpr({ expandedValue: p('reservation') }, 'amount', { spec: {} }, aggDeps()),
      pathE('reservation', 'amount'),
    );
    assert.deepEqual(
      postFieldExpr({ expandedValue: p('reservation') }, 'amount', { spec: { aggregate: {} } }, aggDeps()),
      pathE('reservation', 'amount'),
    );
  });
});

describe('ears/smt-agg-sum: indexed post encoding', () => {
  function encodePost(value) {
    const assertions = [];
    const transCtx = {
      fromSuffix: '_pre', toSuffix: '_post', paramSuffix: '_p',
      modifiedMaps: new Set(), assertions,
    };
    const state = {
      maps: new Map([['transferOut', {
        smtBase: 'm_transferOut',
        subfields: new Map([['amount', {}], ['currency', {}]]),
      }]]),
      spec: { aggregate: { commands: new Map() } },
    };
    encodeIndexedPostAssignment(
      { expandedIndex: p('tx'), expandedValue: typeof value === 'string' ? p(value) : value },
      'transferOut', state, transCtx, aggDeps(),
    );
    return { assertions, modified: [...transCtx.modifiedMaps] };
  }

  test('removal flips presence and carries value/subfields unchanged', () => {
    assert.deepEqual(encodePost({ kind: 'none' }), {
      modified: ['transferOut'],
      assertions: [
        '(= m_transferOut_post__present (store m_transferOut_pre__present tx_pre false))',
        '(= m_transferOut_post__val m_transferOut_pre__val)',
        '(= m_transferOut_post__f_amount m_transferOut_pre__f_amount)',
        '(= m_transferOut_post__f_currency m_transferOut_pre__f_currency)',
      ],
    });
  });

  test('put stores presence, value, and each subfield', () => {
    assert.deepEqual(encodePost('reservation'), {
      modified: ['transferOut'],
      assertions: [
        '(= m_transferOut_post__present (store m_transferOut_pre__present tx_pre true))',
        '(= m_transferOut_post__val (store m_transferOut_pre__val tx_pre reservation_pre))',
        '(= m_transferOut_post__f_amount (store m_transferOut_pre__f_amount tx_pre reservation__amount_pre))',
        '(= m_transferOut_post__f_currency (store m_transferOut_pre__f_currency tx_pre reservation__currency_pre))',
      ],
    });
  });

  test('non-decomposable put value stores presence/value only', () => {
    assert.deepEqual(encodePost('a + b'), {
      modified: ['transferOut'],
      assertions: [
        '(= m_transferOut_post__present (store m_transferOut_pre__present tx_pre true))',
        '(= m_transferOut_post__val (store m_transferOut_pre__val tx_pre arith))',
      ],
    });
  });
});

describe('ears/smt-agg-sum: sum transition relation', () => {
  const INFO = {
    key: 'sum1', mapPath: 'transferOut', projection: ['amount'],
    predicates: [{ field: 'currency', op: '==', rhs: p('ccy') }], scale: 0,
  };
  const assign = (idx, val, path = 'transferOut') => ({
    expandedIndex: idx ? p(idx) : null,
    expandedValue: typeof val === 'string' ? p(val) : val,
    target: { segments: path.split('.') },
  });
  function transitions(info, assigns, {
    modified = ['transferOut'],
    varInfo = { isState: true, smtName: 'v__sum' },
  } = {}) {
    const assertions = [];
    const state = {
      aggSums: new Map([[info.key, info]]),
      vars: new Map(varInfo ? [['v__sum1', varInfo]] : []),
      maps: new Map([['transferOut', { smtBase: 'm_transferOut', subfields: new Map() }]]),
      spec: {
        aggregate: {
          commands: new Map([['reserve', { params: { amount: {}, currency: {} } }]]),
        },
      },
    };
    encodeAggSumTransitions(assigns, state, {
      fromSuffix: '_pre', toSuffix: '_post', paramSuffix: '_p',
      modifiedMaps: new Set(modified), assertions,
    }, aggDeps());
    return assertions;
  }
  const OLD = '(ite (and (select m_transferOut_pre__present tx_pre) '
    + '(= (select m_transferOut_pre__f_currency tx_pre) ccy_pre)) '
    + '(select m_transferOut_pre__f_amount tx_pre) 0)';

  test('unmodified map: sum carried unchanged', () => {
    assert.deepEqual(transitions(INFO, [assign('tx', 'reservation')], { modified: [] }),
      ['(= v__sum_post v__sum_pre)']);
  });

  test('put and remove adjust by old/new contribution', () => {
    assert.deepEqual(transitions(INFO, [assign('tx', 'reservation')]),
      [`(= v__sum_post (+ (- v__sum_pre ${OLD}) (ite (= currency_pre ccy_pre) amount_pre 0)))`]);
    assert.deepEqual(transitions(INFO, [assign('tx', { kind: 'none' })]),
      [`(= v__sum_post (+ (- v__sum_pre ${OLD}) 0))`]);
  });

  test('whole-map write, no indexed write, non-state and missing vars assert nothing', () => {
    assert.deepEqual(transitions(INFO, [assign(null, 'otherMap')]), []);
    assert.deepEqual(transitions(INFO, [assign('tx', 'reservation', 'other')]), []);
    assert.deepEqual(transitions(INFO, []), []);
    assert.deepEqual(
      transitions(INFO, [assign('tx', 'reservation')], { varInfo: { isState: false, smtName: 'v__sum' } }),
      [],
    );
    assert.deepEqual(transitions(INFO, [assign('tx', 'reservation')], { varInfo: null }), []);
    // Indecomposable new contribution: no relation invented.
    assert.deepEqual(transitions(INFO, [assign('tx', 'a + b')]), []);
  });

  test('no predicates/no projection and != multi-predicate contributions', () => {
    assert.deepEqual(
      transitions({ ...INFO, projection: null, predicates: [] }, [assign('tx', 'amount')]),
      ['(= v__sum_post (+ (- v__sum_pre (ite (select m_transferOut_pre__present tx_pre) '
        + '(select m_transferOut_pre__val tx_pre) 0)) amount_pre))'],
    );
    const twoPred = {
      ...INFO,
      predicates: [
        { field: 'currency', op: '!=', rhs: p('ccy') },
        { field: 'amount', op: '==', rhs: p('1') },
      ],
    };
    assert.deepEqual(transitions(twoPred, [assign('tx', 'reservation')]), [
      '(= v__sum_post (+ (- v__sum_pre (ite (and (select m_transferOut_pre__present tx_pre) '
      + '(not (= (select m_transferOut_pre__f_currency tx_pre) ccy_pre)) '
      + '(= (select m_transferOut_pre__f_amount tx_pre) 1)) '
      + '(select m_transferOut_pre__f_amount tx_pre) 0)) '
      + '(ite (and (not (= currency_pre ccy_pre)) (= amount_pre 1)) amount_pre 0)))',
    ]);
  });

  test('two indexed writes compose left to right', () => {
    const oldTx = tx => OLD.replaceAll('tx_pre', `${tx}_pre`);
    assert.deepEqual(
      transitions(INFO, [assign('tx1', 'reservation'), assign('tx2', { kind: 'none' })]),
      [`(= v__sum_post (+ (- (+ (- v__sum_pre ${oldTx('tx1')}) `
        + `(ite (= currency_pre ccy_pre) amount_pre 0)) ${oldTx('tx2')}) 0))`],
    );
  });
});

describe('ears/smt-agg-sum: expandSpecStateFunctions and scanAggCallNode', () => {
  test('expandSpecStateFunctions expands invariants, guards, post index/value only', () => {
    const fns = new Map([['totalEquity', {
      name: 'totalEquity', params: [{ name: 'ccy' }], expr: p('balance[ccy] + 1'),
    }]]);
    const expanded = {
      kind: 'arith', op: '+',
      left: { kind: 'index', collection: varE('balance'), index: varE('ccy') },
      right: numE('1'),
    };
    const spec = {
      axioms: [
        { kind: 'invariant', id: 'i', expandedExpr: p('totalEquity(ccy) > 0') },
        { kind: 'guard', id: 'g', expandedExpr: p('totalEquity(ccy) > 0') },
      ],
      rules: [{
        id: 'r',
        expandedGuard: p('totalEquity(ccy) > 0'),
        post: [
          { expandedIndex: p('totalEquity(ccy)'), expandedValue: p('totalEquity(ccy) + 1') },
          { expandedIndex: null, expandedValue: p('1') },
        ],
      }],
    };
    assert.deepEqual(expandSpecStateFunctions(spec, fns), {
      axioms: [
        { kind: 'invariant', id: 'i', expandedExpr: { kind: 'compare', op: '>', left: expanded, right: numE('0') } },
        { kind: 'guard', id: 'g', expandedExpr: p('totalEquity(ccy) > 0') },
      ],
      rules: [{
        id: 'r',
        expandedGuard: { kind: 'compare', op: '>', left: expanded, right: numE('0') },
        post: [
          {
            expandedIndex: expanded,
            expandedValue: { kind: 'arith', op: '+', left: expanded, right: numE('1') },
          },
          { expandedIndex: null, expandedValue: numE('1') },
        ],
      }],
    });
    assert.equal(expandSpecStateFunctions(spec, null), spec);
    assert.equal(expandSpecStateFunctions(spec, new Map()), spec);
    assert.deepEqual(expandSpecStateFunctions({ id: 'x' }, fns), { id: 'x', axioms: [], rules: [] });
  });

  test('scanAggCallNode: map sum registers agg sum; seq/count/len register scalars', () => {
    const scan = (expr, overrides) => {
      const state = { aggSums: new Map(), aggCollections: new Set() };
      const deps = aggDeps(overrides);
      scanAggCallNode(p(expr), state, deps);
      return { state, calls: deps.calls };
    };
    const mapSum = scan('sum(transferOut.values.amount where currency == ccy)');
    assert.deepEqual([...mapSum.state.aggCollections], []);
    assert.deepEqual([...mapSum.state.aggSums.values()], [{
      key: 'key:sum', mapPath: 'transferOut', projection: ['amount'],
      predicates: [{ field: 'currency', op: '==', rhs: varE('ccy') }], scale: 3,
    }]);
    const seqSum = scan('sum(items)');
    assert.deepEqual([...seqSum.state.aggCollections], ['items']);
    assert.deepEqual(seqSum.calls, [
      ['aggCallKey', 'sum'],
      ['registerScalar', 'items', {}],
      ['lookupBoundType', 'items'],
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 5, nonNegative: false }],
    ]);
    assert.deepEqual(scan('count(items)').calls.at(-1),
      ['registerScalar', 'key:count', { sort: 'Int', scale: 0, nonNegative: true }]);
    assert.deepEqual(scan('len(items)').calls.at(-1),
      ['registerScalar', 'key:len', { sort: 'Int', scale: 0, nonNegative: true }]);
    const nonPath = scan('sum(a + b)');
    assert.deepEqual([...nonPath.state.aggCollections], []);
    assert.deepEqual(nonPath.calls, [
      ['aggCallKey', 'sum'],
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 0, nonNegative: false }],
    ]);
    const nested = scan('count(a.b)');
    assert.deepEqual([...nested.state.aggCollections], ['a.b']);
    // Decimal element without scale -> 2; int element -> 0; no type -> 0.
    assert.deepEqual(
      scan('sum(items)', { lookupBoundType: () => ({ kind: 'sequence', element: { kind: 'decimal' } }) }).calls.at(-1),
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 2, nonNegative: false }],
    );
    assert.deepEqual(
      scan('sum(items)', { lookupBoundType: () => ({ kind: 'sequence', element: INT }) }).calls.at(-1),
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 0, nonNegative: false }],
    );
    assert.deepEqual(
      scan('sum(items)', { lookupBoundType: () => null }).calls.at(-1),
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 0, nonNegative: false }],
    );
  });
});

// ---- structure-loader state-functions ----
describe('structure-loader state-functions: normalizeStateFunctions', () => {
  const TYPE_MAP = { Int: INT, String: STR, Bool: BOOL, Decimal: DEC2 };
  function harness(agg) {
    const diagnostics = [];
    const calls = [];
    const exactMap = new Map([['E', 1]]);
    const voMap = new Map([['V', 2]]);
    const nominalTypes = new Set(['N']);
    const deps = {
      parseTypedFieldWithChecks: (raw, opts, typeCtx) => {
        calls.push(['param', raw, opts, typeCtx.diagnostics === diagnostics]);
        const type = raw?.type ?? 'String';
        return { name: raw?.name ?? '', type, resolvedType: TYPE_MAP[type] ?? UNKNOWN };
      },
      parseTypeExpr: (raw, exact, vo, opts) => {
        calls.push(['returns', raw, exact === exactMap, vo === voMap, {
          file: opts.file,
          contextLabel: opts.contextLabel,
          diagnosticsSame: opts.diagnostics === diagnostics,
          nominalSame: opts.nominalTypes === nominalTypes,
        }]);
        return TYPE_MAP[raw] ?? UNKNOWN;
      },
      checkDuplicates: (items, getName, label, file) => {
        calls.push(['dup', items.map(getName), label, file]);
        const seen = new Set();
        for (const item of items) {
          const n = getName(item);
          if (seen.has(n)) diagnostics.push({ severity: 'error', code: 'DUP', message: `${label} ${n}`, file });
          seen.add(n);
        }
      },
      pushLoaderError: (diag, code, message, file) => {
        diag.push({ severity: 'error', code, message, file });
      },
    };
    const ctx = {
      stateFields: [
        { name: 'total', resolvedType: INT },
        { name: 'balance', resolvedType: { kind: 'map', key: STR, value: INT } },
      ],
      commands: [{ name: 'reserve' }],
      aliases: ['account', 'state'],
      file: 'model.yaml',
      typeCtx: { diagnostics, exactMap, voMap, nominalTypes },
    };
    const out = normalizeStateFunctions(agg, ctx, deps);
    return { out, diagnostics, calls };
  }
  const err = (code, message) => ({ severity: 'error', code, message, file: 'model.yaml' });

  test('valid functions: trimming, dataType param, returnType, desc/ruleRef', () => {
    const { out, diagnostics, calls } = harness({
      name: 'Account',
      ruleRefs: { 'IR-1': {} },
      aggregateRuleRefs: [{ ruleId: 'IR-2' }, { errCode: 'IR-3' }, {}, null],
      stateFunctions: [
        {
          name: ' totalEquity ',
          params: [{ name: 'ccy', dataType: 'String' }],
          returns: 'Int',
          expr: 'balance[ccy] + total',
          desc: ' equity ',
          ruleRef: 'IR-3',
        },
        { name: 'helper', returnType: 'Bool', expr: 'total > 0' },
        { name: 'viaRuleId', returns: 'Int', expr: 'total', ruleRef: 'IR-2' },
        { name: 'viaRegistry', returns: 'Int', expr: 'total', ruleRef: 'IR-1' },
      ],
    });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(out.map(f => f.name), ['totalEquity', 'helper', 'viaRuleId', 'viaRegistry']);
    assert.deepEqual(out[0], {
      name: 'totalEquity',
      params: [{ name: 'ccy', type: 'String', resolvedType: STR }],
      returns: 'Int',
      returnsResolvedType: INT,
      expr: p('balance[ccy] + total'),
      desc: ' equity ',
      ruleRef: 'IR-3',
    });
    assert.deepEqual(out[1], {
      name: 'helper', params: [], returns: 'Bool', returnsResolvedType: BOOL,
      expr: p('total > 0'),
    });
    assert.deepEqual(calls[0], ['param', { name: 'ccy', type: 'String' }, {
      file: 'model.yaml',
      typePrefix: 'aggregate Account.stateFunctions.totalEquity',
      diagOwner: 'aggregate "Account" stateFunction "totalEquity" parameter',
    }, true]);
    assert.deepEqual(calls[1], ['returns', 'Int', true, true, {
      file: 'model.yaml',
      contextLabel: 'aggregate Account.stateFunctions.totalEquity.returns',
      diagnosticsSame: true,
      nominalSame: true,
    }]);
    assert.deepEqual(calls.at(-1),
      ['dup', ['totalEquity', 'helper', 'viaRuleId', 'viaRegistry'],
        'aggregate "Account" stateFunction', 'model.yaml']);
  });

  test('param raw shapes: type kept, dataType only when type absent, non-object passthrough', () => {
    const { calls, diagnostics } = harness({
      name: 'Account',
      stateFunctions: [{
        name: 'f',
        params: [
          { name: 'a', type: 'Int', dataType: 'String' },
          { name: 'b', dataType: 'Bool' },
          'rawString',
          { name: 'c' },
        ],
        returns: 'Int',
        expr: 'total',
      }],
    });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(calls.filter(c => c[0] === 'param').map(c => c[1]), [
      { name: 'a', type: 'Int', dataType: 'String' },
      { name: 'b', type: 'Bool' },
      'rawString',
      { name: 'c' },
    ]);
  });

  test('non-list stateFunctions and absent slot', () => {
    const bad = harness({ name: 'Account', stateFunctions: { name: 'x' } });
    assert.deepEqual(bad.out, []);
    assert.deepEqual(bad.diagnostics,
      [err('V2_STATE_FUNCTION_INVALID', 'aggregate "Account" stateFunctions must be a list')]);
    assert.deepEqual(bad.calls, []);
    const absent = harness({ name: 'Account' });
    assert.deepEqual(absent.out, []);
    assert.deepEqual(absent.diagnostics, []);
    assert.deepEqual(absent.calls,
      [['dup', [], 'aggregate "Account" stateFunction', 'model.yaml']]);
  });

  test('missing expr/returns and unparseable expr diagnostics, expr null retained', () => {
    const { out, diagnostics } = harness({
      name: 'Account',
      stateFunctions: [
        { name: 'a' },
        { name: 'b', returns: 'Int', expr: '  ' },
        { name: 'c', returns: 'Int', expr: 'total +' },
        { name: 'd', returns: 'Int', expr: 42 },
      ],
    });
    assert.deepEqual(out.map(f => [f.name, f.returns, f.returnsResolvedType, f.expr]), [
      ['a', '', UNKNOWN, null],
      ['b', 'Int', INT, null],
      ['c', 'Int', INT, null],
      ['d', 'Int', INT, null],
    ]);
    assert.deepEqual(diagnostics, [
      err('V2_STATE_FUNCTION_INVALID',
        'aggregate "Account" stateFunction "a" must declare expr: "<expression>"'),
      err('V2_STATE_FUNCTION_INVALID',
        'aggregate "Account" stateFunction "a" must declare returns: <type>'),
      err('V2_STATE_FUNCTION_INVALID',
        'aggregate "Account" stateFunction "b" must declare expr: "<expression>"'),
      err('V2_STATE_FUNCTION_INVALID',
        'aggregate "Account" stateFunction "c" expr does not parse: '
        + 'model.yaml:1:8: expected identifier, got EOF("")'),
      err('V2_STATE_FUNCTION_INVALID',
        'aggregate "Account" stateFunction "d" must declare expr: "<expression>"'),
    ]);
  });

  test('invalid and colliding names matrix; valid identifier passes', () => {
    const names = ['', '9x', 'sum', 'count', 'len', 'account', 'state', 'total', 'reserve', 'ok_name1', '_x'];
    const { diagnostics } = harness({
      name: 'Account',
      stateFunctions: names.map(name => ({ name, returns: 'Int', expr: 'total' })),
    });
    assert.deepEqual(diagnostics, names.slice(0, 9).map(name => err(
      'V2_STATE_FUNCTION_INVALID',
      `aggregate "Account" stateFunction "${name}" has an invalid or colliding name `
      + '(must be an identifier distinct from state fields, commands, aliases, and sum/count/len)',
    )));
  });

  test('parameter duplication and shadowing', () => {
    const { diagnostics } = harness({
      name: 'Account',
      stateFunctions: [{
        name: 'f',
        params: [
          { name: 'x', type: 'Int' }, { name: 'x', type: 'Int' },
          { name: 'total', type: 'Int' }, { name: 'f', type: 'Int' },
          { name: 'y', type: 'Int' },
        ],
        returns: 'Int',
        expr: 'total',
      }],
    });
    assert.deepEqual(diagnostics, ['x', 'total', 'f'].map(param => err(
      'V2_STATE_FUNCTION_INVALID',
      `aggregate "Account" stateFunction "f" parameter "${param}" `
      + 'is duplicated or shadows a state field',
    )));
  });

  test('unknown ruleRef and duplicate function names', () => {
    const { diagnostics } = harness({
      name: 'Account',
      stateFunctions: [
        { name: 'f', returns: 'Int', expr: 'total', ruleRef: 'IR-NOPE' },
        { name: 'f', returns: 'Int', expr: 'total' },
      ],
    });
    assert.deepEqual(diagnostics, [
      err('DUP', 'aggregate "Account" stateFunction f'),
      err('V2_STATE_FUNCTION_UNKNOWN_RULE_REF',
        'aggregate "Account" stateFunction "f" ruleRef "IR-NOPE" '
        + 'is not registered in the aggregate ruleRefs registry'),
    ]);
  });

  test('call cycles are diagnosed and cyclic functions dropped, callers kept', () => {
    const { out, diagnostics } = harness({
      name: 'Account',
      stateFunctions: [
        { name: 'a', returns: 'Int', expr: 'b() + total' },
        { name: 'b', returns: 'Int', expr: 'a()' },
        { name: 'selfFn', returns: 'Int', expr: 'selfFn()' },
        { name: 'caller', returns: 'Int', expr: 'a() + total' },
        { name: 'leaf', returns: 'Int', expr: 'total' },
      ],
    });
    assert.deepEqual(out.map(f => f.name), ['caller', 'leaf']);
    assert.deepEqual(diagnostics, [
      err('V2_STATE_FUNCTION_CYCLE',
        'aggregate "Account" stateFunctions form a call cycle: a -> b -> a '
        + '(derived functions must be a DAG; recursion is not a derived quantity)'),
      err('V2_STATE_FUNCTION_CYCLE',
        'aggregate "Account" stateFunctions form a call cycle: selfFn -> selfFn '
        + '(derived functions must be a DAG; recursion is not a derived quantity)'),
    ]);
  });

  test('body diagnostics wrapped with aggregate prefix; numeric desc/ruleRef stringified', () => {
    const { out, diagnostics } = harness({
      name: 'Account',
      ruleRefs: { 42: {} },
      stateFunctions: [{
        name: 'f', returns: 'Int', expr: 'missing + total', desc: 7, ruleRef: 42,
      }],
    });
    assert.deepEqual(diagnostics, [
      err('V2_STATE_FUNCTION_INVALID',
        'aggregate "Account" stateFunction "f": unknown symbol "missing" '
        + '(only state fields of Account, parameters, and sibling state functions are in scope)'),
    ]);
    assert.equal(out[0].desc, '7');
    assert.equal(out[0].ruleRef, '42');
  });
});

// ---- scala-domain state-functions emitter ----
describe('scala-domain state-functions emitter', () => {
  const nominalIdx = { exactByName: new Map(), voByName: new Map() };
  const AGG = {
    name: 'Account',
    aliases: ['account', 'acct'],
    stateFields: [
      { name: 'total', resolvedType: INT },
      { name: 'balance', resolvedType: { kind: 'map', key: STR, value: INT } },
      {
        name: 'transferOut',
        resolvedType: {
          kind: 'map', key: STR,
          value: { kind: 'record', fields: { amount: INT, currency: STR } },
        },
      },
    ],
    stateFunctions: [
      {
        name: 'helper',
        params: [{ name: 'n', resolvedType: INT }],
        returnsResolvedType: INT,
        expr: p('account.total + n'),
      },
      {
        name: 'totalEquity',
        params: [{ name: 'ccy', resolvedType: STR }],
        returnsResolvedType: INT,
        expr: p('balance[ccy] + sum(transferOut.values.amount where currency == ccy) + helper(total)'),
        desc: '  spaced\n\tdesc  here ',
        ruleRef: 'IR-9',
      },
      {
        name: 'types',
        params: [
          { name: 'a', resolvedType: BOOL },
          { name: 'b', resolvedType: DEC2 },
          { name: 'c', resolvedType: { kind: 'optional', element: INT } },
          { name: 'd', resolvedType: { kind: 'sequence', element: STR } },
          { name: 'e', resolvedType: { kind: 'map', key: STR, value: INT } },
        ],
        returnsResolvedType: DEC2,
        expr: p('b'),
      },
    ],
  };

  test('stateFunctionsEnv: map plus object name, empty when no functions', () => {
    const env = stateFunctionsEnv(AGG);
    assert.deepEqual(Object.keys(env).sort(), ['stateFunctions', 'stateFunctionsObject']);
    assert.equal(env.stateFunctionsObject, 'AccountStateFunctions');
    assert.deepEqual([...env.stateFunctions.keys()], ['helper', 'totalEquity', 'types']);
    assert.equal(env.stateFunctions.get('helper'), AGG.stateFunctions[0]);
    assert.deepEqual(stateFunctionsEnv({ name: 'X' }), {});
    assert.deepEqual(stateFunctionsEnv({ name: 'X', stateFunctions: [] }), {});
  });

  test('generateAggregateStateFunctions: exact Scala text', () => {
    assert.equal(generateAggregateStateFunctions(AGG, 'example.transfer', nominalIdx), [
      'package example.transfer.domain.entities',
      '',
      'import example.transfer.domain.entities.AccountEntity._',
      '',
      'object AccountStateFunctions {',
      '  def helper(state: State, n: Long): Long =',
      '    (state.total + n)',
      '',
      '  //  spaced desc here ',
      '  // @RuleRef(IR-9)',
      '  def totalEquity(state: State, ccy: String): Long =',
      '    ((state.balance.get(ccy).getOrElse(0L) + state.transferOut.values'
        + '.filter(v => v.currency == ccy).foldLeft(0L)((acc, v) => acc + v.amount))'
        + ' + AccountStateFunctions.helper(state, state.total))',
      '',
      '  def types(state: State, a: Boolean, b: BigDecimal, c: Option[Long], '
        + 'd: Vector[String], e: Map[String, Long]): BigDecimal =',
      '    b',
      '',
      '}',
      '',
    ].join('\n'));
  });

  test('generateAggregateStateFunctions: empty aggregate and no-param function', () => {
    assert.equal(generateAggregateStateFunctions({ name: 'Empty' }, 'pkg', nominalIdx), [
      'package pkg.domain.entities',
      '',
      'import pkg.domain.entities.EmptyEntity._',
      '',
      'object EmptyStateFunctions {',
      '}',
      '',
    ].join('\n'));
    const solo = {
      name: 'Solo',
      stateFields: [{ name: 'total', resolvedType: INT }],
      stateFunctions: [{
        name: 'isBig', params: [], returnsResolvedType: BOOL, expr: p('total > 10'),
      }],
    };
    assert.equal(generateAggregateStateFunctions(solo, 'pkg', nominalIdx), [
      'package pkg.domain.entities',
      '',
      'import pkg.domain.entities.SoloEntity._',
      '',
      'object SoloStateFunctions {',
      '  def isBig(state: State): Boolean =',
      '    state.total > 10L',
      '',
      '}',
      '',
    ].join('\n'));
  });
});

describe('edge shapes: invalid where, enum asymmetry, omitted arrays', () => {
  test('registerAggSum with an invalid where clause registers no predicates', () => {
    const state = { aggSums: new Map() };
    const deps = aggDeps();
    const node = p('sum(transferOut.values.amount where amount > 1)');
    assert.deepEqual(registerAggSum(node, aggSumShape(node), state, deps), {
      key: 'key:sum', mapPath: 'transferOut', projection: ['amount'],
      predicates: [], scale: 3,
    });
    assert.deepEqual(deps.calls, [
      ['aggCallKey', 'sum'],
      ['registerMap', 'transferOut', { hasPresence: true }],
      ['registerMapSubfield', 'transferOut', ['amount']],
      ['lookupMapSubfieldType', 'transferOut', ['amount'], 1],
      ['isStatePath', 'transferOut'],
      ['registerScalar', 'key:sum', { sort: 'Int', scale: 3, isState: false }],
    ]);
  });

  test('whole-map write to another map does not suppress the transition relation', () => {
    const info = {
      key: 'sum1', mapPath: 'transferOut', projection: ['amount'],
      predicates: [{ field: 'currency', op: '==', rhs: p('ccy') }], scale: 0,
    };
    const assertions = [];
    const state = {
      aggSums: new Map([[info.key, info]]),
      vars: new Map([['v__sum1', { isState: true, smtName: 'v__sum' }]]),
      maps: new Map([['transferOut', { smtBase: 'm_transferOut', subfields: new Map() }]]),
      spec: {
        aggregate: {
          commands: new Map([['reserve', { params: { amount: {}, currency: {} } }]]),
        },
      },
    };
    const assigns = [
      { expandedIndex: null, expandedValue: p('otherMap'), target: { segments: ['other'] } },
      { expandedIndex: p('tx'), expandedValue: p('reservation'), target: { segments: ['transferOut'] } },
    ];
    encodeAggSumTransitions(assigns, state, {
      fromSuffix: '_pre', toSuffix: '_post', paramSuffix: '_p',
      modifiedMaps: new Set(['transferOut']), assertions,
    }, aggDeps());
    assert.deepEqual(assertions, [
      '(= v__sum_post (+ (- v__sum_pre (ite (and (select m_transferOut_pre__present tx_pre) '
      + '(= (select m_transferOut_pre__f_currency tx_pre) ccy_pre)) '
      + '(select m_transferOut_pre__f_amount tx_pre) 0)) '
      + '(ite (= currency_pre ccy_pre) amount_pre 0)))',
    ]);
    // Whole-map write to the same map alongside an indexed write: no relation.
    const assertions2 = [];
    encodeAggSumTransitions([
      { expandedIndex: null, expandedValue: p('otherMap'), target: { segments: ['transferOut'] } },
      assigns[1],
    ], state, {
      fromSuffix: '_pre', toSuffix: '_post', paramSuffix: '_p',
      modifiedMaps: new Set(['transferOut']), assertions: assertions2,
    }, aggDeps());
    assert.deepEqual(assertions2, []);
  });

  test('expandSpecStateFunctions: rule without post gains an empty post list', () => {
    const fns = new Map([['f', { name: 'f', params: [], expr: p('total') }]]);
    assert.deepEqual(
      expandSpecStateFunctions({ rules: [{ id: 'r', expandedGuard: p('f() > 0') }] }, fns),
      {
        axioms: [],
        rules: [{
          id: 'r',
          expandedGuard: { kind: 'compare', op: '>', left: varE('total'), right: numE('0') },
          post: [],
        }],
      },
    );
  });

  test('call-checks: enum subset rhs is compatible one way only, still no diagnostic', () => {
    const enumRec = {
      kind: 'record',
      fields: { amount: INT, currency: { kind: 'string', enumValues: ['CNY', 'USD'] } },
    };
    const lookup = chainLookup({
      transferOut: { kind: 'map', key: STR, value: enumRec },
    });
    const diagnostics = [];
    checkCallExprTypes(
      p('sum(transferOut.values.amount where currency == ccy)'),
      lookup, diagnostics, { line: 1, col: 1 },
      {
        invariant: true,
        inferExprType: () => ({ kind: 'string', enumValues: ['CNY'] }),
      },
    );
    assert.deepEqual(diagnostics, []);
  });

  test('call-checks: numeric promotion and decimal scale in sibling arguments', () => {
    const lookup = chainLookup(AGG_TYPES);
    const span = { line: 2, col: 2 };
    const mkCtx = fn => ({
      stateFunctions: new Map([['g', fn]]),
      invariant: true,
      inferExprType: e => (e.name === 'price' ? DEC4 : INT),
    });
    const diags = (expr, fn) => {
      const diagnostics = [];
      checkCallExprTypes(p(expr), lookup, diagnostics, span, mkCtx(fn));
      return diagnostics;
    };
    // Int argument into a Decimal parameter: promotion makes it compatible.
    assert.deepEqual(diags('g(total)', {
      params: [{ name: 'n', resolvedType: DEC2 }], returnsResolvedType: INT,
    }), []);
    // Decimal(4) argument into a Decimal(2) parameter: scale is not exact.
    assert.deepEqual(diags('g(price)', {
      params: [{ name: 'n', resolvedType: DEC2 }], returnsResolvedType: INT,
    }), []);
    // Sibling call without an args array.
    const diagnostics = [];
    checkCallExprTypes({ kind: 'call', name: 'g' }, lookup, diagnostics, span, mkCtx({
      params: [{ name: 'n', resolvedType: INT }], returnsResolvedType: INT,
    }));
    assert.deepEqual(diagnostics, [{
      severity: 'error', code: 'EARS_TYPE_MISMATCH', span,
      message: 'state function "g()" takes 1 argument(s), got 0',
    }]);
  });

  test('loader: null stateFunction entry is diagnosed with an empty name', () => {
    const diagnostics = [];
    const deps = {
      parseTypedFieldWithChecks: raw => ({ name: raw?.name ?? '', type: 'Int', resolvedType: INT }),
      parseTypeExpr: () => INT,
      checkDuplicates: () => {},
      pushLoaderError: (diag, code, message, file) => diag.push({ severity: 'error', code, message, file }),
    };
    const out = normalizeStateFunctions(
      { name: 'Account', stateFunctions: [null] },
      {
        stateFields: [{ name: 'total', resolvedType: INT }],
        commands: [],
        aliases: ['account'],
        file: 'model.yaml',
        typeCtx: { diagnostics, exactMap: new Map(), voMap: new Map(), nominalTypes: new Set() },
      },
      deps,
    );
    assert.deepEqual(out, [{
      name: '', params: [], returns: '', returnsResolvedType: UNKNOWN, expr: null,
    }]);
    assert.deepEqual(diagnostics, [
      {
        severity: 'error', code: 'V2_STATE_FUNCTION_INVALID', file: 'model.yaml',
        message: 'aggregate "Account" stateFunction "" must declare expr: "<expression>"',
      },
      {
        severity: 'error', code: 'V2_STATE_FUNCTION_INVALID', file: 'model.yaml',
        message: 'aggregate "Account" stateFunction "" must declare returns: <type>',
      },
      {
        severity: 'error', code: 'V2_STATE_FUNCTION_INVALID', file: 'model.yaml',
        message: 'aggregate "Account" stateFunction "" has an invalid or colliding name '
          + '(must be an identifier distinct from state fields, commands, aliases, and sum/count/len)',
      },
    ]);
  });

  test('scala emitter: function without a params array', () => {
    const agg = {
      name: 'Solo',
      stateFields: [{ name: 'total', resolvedType: INT }],
      stateFunctions: [{ name: 'twice', returnsResolvedType: INT, expr: p('total + total') }],
    };
    assert.equal(generateAggregateStateFunctions(agg, 'pkg', {
      exactByName: new Map(), voByName: new Map(),
    }), [
      'package pkg.domain.entities',
      '',
      'import pkg.domain.entities.SoloEntity._',
      '',
      'object SoloStateFunctions {',
      '  def twice(state: State): Long =',
      '    (state.total + state.total)',
      '',
      '}',
      '',
    ].join('\n'));
  });
});
