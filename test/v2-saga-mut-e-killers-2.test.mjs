// Saga-segment mutation E-batch killers (part 2: EARS parser/normalize,
// SMT verification jobs, clarification cards, causal ordering).
// Exact AST / exact job-list / exact card assertions; z3 counterexamples are
// pinned only where the guard forces a unique model.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseEars, parseExpression } from '../lib/ears/parser.mjs';
import { classifyTheory, normalizeEars } from '../lib/ears/normalize.mjs';
import { buildVerificationScripts } from '../lib/ears/smt-verification.mjs';
import { verifyEarsWithSmt } from '../lib/ears/clarification-card.mjs';
import { orderStoriesCausally } from '../lib/v2/feature-map/_internal/causal-order.mjs';

const v = name => ({ kind: 'var', name });
const num = (value, scale = 0) => ({ kind: 'number', value, scale });
const cmp = (op, left, right) => ({ kind: 'compare', op, left, right });

// ---------- parser ----------
describe('ears parser killers', () => {
  test('parseExpression precedence and node shapes exact', () => {
    assert.deepEqual(parseExpression('a + b * 2 > 3 and not c'), {
      kind: 'binary', op: 'and',
      left: cmp('>', { kind: 'arith', op: '+', left: v('a'),
        right: { kind: 'arith', op: '*', left: v('b'), right: num('2') } }, num('3')),
      right: { kind: 'not', argument: v('c') },
    });
    assert.deepEqual(parseExpression('a >= 1 and a <= 5 or b != c'), {
      kind: 'binary', op: 'or',
      left: { kind: 'binary', op: 'and', left: cmp('>=', v('a'), num('1')),
        right: cmp('<=', v('a'), num('5')) },
      right: cmp('!=', v('b'), v('c')),
    });
    assert.deepEqual(parseExpression('-x + 1'),
      { kind: 'arith', op: '+', left: { kind: 'neg', argument: v('x') }, right: num('1') });
    assert.deepEqual(parseExpression('x in {1, 2}'),
      { kind: 'in', element: v('x'), target: { kind: 'set', elements: [num('1'), num('2')] } });
    assert.deepEqual(parseExpression('a.b[0] == "s"'),
      cmp('==', { kind: 'index',
        collection: { kind: 'member', object: v('a'), field: 'b' }, index: num('0') },
      { kind: 'string', value: 's' }));
    assert.deepEqual(parseExpression('forall i in xs: i > 0'),
      { kind: 'quantifier', quantifier: 'forall', variable: 'i', collection: v('xs'),
        body: cmp('>', v('i'), num('0')) });
    assert.deepEqual(parseExpression('exists i in xs: i > 0'),
      { kind: 'quantifier', quantifier: 'exists', variable: 'i', collection: v('xs'),
        body: cmp('>', v('i'), num('0')) });
    assert.deepEqual(parseExpression('x is empty'),
      { kind: 'emptiness', target: v('x'), check: 'empty' });
    assert.deepEqual(parseExpression('x is non-empty'),
      { kind: 'emptiness', target: v('x'), check: 'non-empty' });
    assert.deepEqual(parseExpression('f(a, b)'), { kind: 'call', name: 'f', args: [v('a'), v('b')] });
    assert.deepEqual(parseExpression('1.50'), num('1.50', 2));
    assert.deepEqual(parseExpression('(a or b) and c'), {
      kind: 'binary', op: 'and',
      left: { kind: 'binary', op: 'or', left: v('a'), right: v('b') },
      right: v('c'),
    });
  });

  test('parseEars slice structure exact (where/extern/axiom/rules/post)', () => {
    const ast = parseEars(`slice Order.Place
where:
  bigAmount = amount > 10
  extern trusted
axioms:
  [AX-1] ALWAYS total >= 0
rules:
  [R1] IF not bigAmount THEN SHALL reject request with TOO_SMALL
  [R2] WHILE status == "new" WHEN Place AND trusted SHALL emit Placed
    post:
      total' = amount * qty
`);
    assert.equal(ast.schemaVersion, 'co-arising.ears-ast/v1');
    assert.deepEqual([ast.kind, ast.target, ast.layer, ast.style], ['slice', 'Order.Place', 'domain', 'A']);
    assert.deepEqual(ast.where.map(w => [w.name, w.expr, w.label]),
      [['bigAmount', cmp('>', v('amount'), num('10')), null]]);
    assert.deepEqual(ast.externs.map(e => [e.name, e.params, e.label]), [['trusted', [], null]]);
    assert.deepEqual(ast.axioms.map(a => [a.id, a.kind, a.expr]),
      [['AX-1', 'invariant', cmp('>=', v('total'), num('0'))]]);
    assert.deepEqual(ast.rules.map(r => [r.id, r.pattern, r.modality, r.actions.map(a => a.kind)]), [
      ['R1', 'unwanted', 'SHALL', ['reject']],
      ['R2', 'complex', 'SHALL', ['emit']],
    ]);
    assert.deepEqual(ast.rules[0].clauses, {
      always: false, whereOpt: null, whileExpr: null, whenTriggerKind: 'command',
      whenEvent: null, whenCond: null,
      ifExpr: { kind: 'not', argument: v('bigAmount') },
    });
    assert.equal(ast.rules[1].clauses.whenEvent, 'Place');
    assert.deepEqual(ast.rules[1].clauses.whenCond, v('trusted'));
    assert.deepEqual(ast.rules[1].post.map(p => [p.target.segments, p.target.index, p.value]),
      [[['total'], null, { kind: 'arith', op: '*', left: v('amount'), right: v('qty') }]]);
    assert.deepEqual(ast.rules[0].post, []);
  });

  test('parseEars rejects malformed input instead of returning partial AST', () => {
    for (const bad of ['', 'slice', 'rules:\n  [R1] WHEN', 'slice A.B\nrules:\n  nonsense here']) {
      assert.throws(() => parseEars(bad), undefined, JSON.stringify(bad));
    }
    assert.throws(() => parseExpression('a +'));
    assert.throws(() => parseExpression(''));
  });
});

// ---------- normalize ----------
describe('ears normalize killers', () => {
  const norm = src => normalizeEars(parseEars(src));

  test('predicate/extern expansion, canonical form, theory exact', () => {
    const n = norm(`slice Order.Place
where:
  bigAmount = amount > 10
  extern trusted
axioms:
  [AX-1] ALWAYS total >= 0
rules:
  [R1] IF not bigAmount THEN SHALL reject request with TOO_SMALL
  [R2] WHILE status == "new" WHEN Place AND trusted SHALL emit Placed
    post:
      total' = amount * qty
`);
    assert.deepEqual(n.diagnostics, []);
    assert.deepEqual(n.theory, {
      tier: 'L2', logic: 'QF_NIA', timeoutSec: 2, hasNonlinearMul: true,
      hasMultiStepBmc: false, commands: ['Place'], externCount: 1, hosts: [],
    });
    assert.deepEqual(n.canonicalForm, {
      kind: 'slice', target: 'Order.Place', layer: 'domain', externCount: 1,
      axioms: [{ id: 'AX-1', kind: 'invariant', expr: cmp('>=', v('total'), num('0')) }],
      rules: [
        { id: 'R1', command: 'Place',
          guard: { kind: 'not', argument: cmp('>', v('amount'), num('10')) },
          actions: [{ kind: 'reject', modality: 'SHALL', code: 'TOO_SMALL' }], post: [] },
        { id: 'R2', command: 'Place',
          guard: { kind: 'binary', op: 'and',
            left: cmp('==', v('status'), { kind: 'string', value: 'new' }),
            right: { kind: 'extern-ref', index: 0, args: [] } },
          actions: [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }],
          post: [{ target: { segments: ['total'], index: null },
            value: { kind: 'arith', op: '*', left: v('amount'), right: v('qty') } }] },
      ],
    });
    assert.equal(n.canonicalSha256,
      'e8973f1abe7d8c1a16e195e64a30d9f43729e391c8c81c4301dcacc73d999b7a');
    assert.deepEqual(n.rules.map(r => [r.id, r.command, r.triggerKind]),
      [['R1', 'Place', 'command'], ['R2', 'Place', 'command']]);
  });

  test('double negation collapses, and-terms sort canonically, linear mul stays L1', () => {
    const n = norm(`slice Order.Place
where:
  ready = amount > 0
rules:
  [R1] IF not not ready AND zeta > 1 AND alpha > 2 THEN SHALL emit Placed
    post:
      total' = amount * 2
`);
    // canonical guard: flattened and-terms sorted by JSON text
    const guardJson = JSON.stringify(n.rules[0].canonicalGuard);
    const terms = [];
    (function walk(e) {
      if (e.kind === 'binary' && e.op === 'and') { walk(e.left); walk(e.right); }
      else terms.push(JSON.stringify(e));
    })(n.rules[0].canonicalGuard);
    assert.deepEqual(terms, [...terms].sort((a, b) => a.localeCompare(b)), guardJson);
    assert.equal(terms.length, 3);
    assert.equal(n.theory.hasNonlinearMul, false);
    assert.equal(n.theory.logic, 'QF_AUFLIA');
    assert.equal(n.theory.tier, 'L1');
    assert.equal(n.theory.timeoutSec, 5);
  });

  test('duplicate predicate/extern/rule and negative naming diagnostics exact codes', () => {
    const n = norm(`slice Order.Place
where:
  ready = amount > 0
  ready = amount > 1
  notReady = amount <= 0
  extern trusted
  extern trusted
rules:
  [R1] IF ready THEN SHALL emit Placed
  [R1] IF ready THEN SHALL emit Again
`);
    assert.deepEqual(n.diagnostics.map(d => [d.severity, d.code, d.message]), [
      ['error', 'EARS_DUP_PRED', 'duplicate predicate "ready"'],
      ['error', 'EARS_NEG_PRED_NAME',
        'predicate "notReady" violates positive-affirmative naming (must not start with negative prefix)'],
      ['error', 'EARS_DUP_EXTERN', 'duplicate extern "trusted"'],
      ['error', 'EARS_DUP_RULE_ID', 'duplicate rule ID [R1]'],
    ]);
  });

  test('predicate cycle throws exact error; extern call expands with args', () => {
    assert.throws(() => norm(`slice Order.Place
where:
  alpha = beta
  beta = alpha
rules:
  [R1] IF alpha THEN SHALL emit Placed
`), { message: 'EARS_PRED_CYCLE: circular predicate reference involving "alpha"' });
    const n = norm(`slice Order.Place
where:
  extern matches(amount)
rules:
  [R1] IF matches(amount) THEN SHALL emit Placed
`);
    assert.deepEqual(n.rules[0].canonicalGuard,
      { kind: 'extern-ref', index: 0, args: [v('amount')] });
    assert.equal(n.theory.externCount, 1);
  });

  test('classifyTheory: multi-command BMC tier, host/extern collection, linear vs nonlinear', () => {
    const mkSpec = (rules, axioms = []) => ({ axioms, rules });
    const rule = (command, guard, post = []) => ({ command, expandedGuard: guard, post });
    const mul = (l, r) => ({ kind: 'arith', op: '*', left: l, right: r });
    // two commands + a post => L2 even without nonlinear mul
    assert.deepEqual(classifyTheory(mkSpec([
      rule('A', cmp('>', v('x'), num('0')), [{ expandedValue: v('y') }]),
      rule('B', cmp('>', v('x'), num('1'))),
    ])), {
      tier: 'L2', logic: 'QF_AUFLIA', timeoutSec: 5, hasNonlinearMul: false,
      hasMultiStepBmc: true, commands: ['A', 'B'], externCount: 0, hosts: [],
    });
    // two commands but no post => L1; one command with post => L1
    assert.equal(classifyTheory(mkSpec([rule('A', v('x')), rule('B', v('y'))])).tier, 'L1');
    assert.equal(classifyTheory(mkSpec([
      rule('A', v('x'), [{ expandedValue: v('y') }])])).hasMultiStepBmc, false);
    // constant on either side is linear; var*var nonlinear, also inside axiom
    assert.equal(classifyTheory(mkSpec([rule('A', cmp('>', mul(num('2'), v('x')), num('0')))]))
      .hasNonlinearMul, false);
    assert.equal(classifyTheory(mkSpec([rule('A', cmp('>', mul(v('x'), num('2')), num('0')))]))
      .hasNonlinearMul, false);
    const nia = classifyTheory(mkSpec([rule('A', v('x'))],
      [{ kind: 'invariant', expandedExpr: cmp('>', mul(v('x'), v('y')), num('0')) }]));
    assert.deepEqual([nia.tier, nia.logic, nia.timeoutSec, nia.hasNonlinearMul],
      ['L2', 'QF_NIA', 2, true]);
    // non-invariant axioms are not inspected
    assert.equal(classifyTheory(mkSpec([rule('A', v('x'))],
      [{ kind: 'other', expandedExpr: cmp('>', mul(v('x'), v('y')), num('0')) }]))
      .hasNonlinearMul, false);
    // extern/host collection through nested nodes, deduped
    const withRefs = classifyTheory(mkSpec([rule('A', {
      kind: 'binary', op: 'and',
      left: { kind: 'extern-ref', index: 0, name: 'trusted', args: [] },
      right: { kind: 'binary', op: 'and',
        left: { kind: 'extern-ref', index: 0, name: 'trusted', args: [] },
        right: { kind: 'host', name: 'clock', args: [{ kind: 'extern-ref', index: 1, args: [] }] } },
    })]));
    assert.equal(withRefs.externCount, 2);
    assert.deepEqual(withRefs.hosts, ['clock']);
    // command-less rules contribute no command
    assert.deepEqual(classifyTheory(mkSpec([rule(null, v('x')), rule(undefined, v('y'))])).commands, []);
  });
});

// ---------- smt-verification jobs ----------
describe('smt-verification killers', () => {
  const guard = cmp('>', v('amount'), num('0'));
  const rule = (id, actions, command = 'Place', post = []) =>
    ({ id, command, actions, expandedGuard: guard, post });

  test('conflict pair matrix, command grouping, gap/reachability job order exact', () => {
    const spec = {
      target: 'Order.Place', kind: 'slice', layer: 'domain', axioms: [],
      theory: { logic: 'QF_AUFLIA' },
      rules: [
        rule('A-REJECT', [{ kind: 'reject', modality: 'SHALL', code: 'X' }]),
        rule('B-EMPTY', [{ kind: 'succeed-empty', modality: 'SHALL' }]),
        rule('C-EMIT', [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }]),
        rule('D-NOT-EMIT', [{ kind: 'emit', modality: 'SHALL NOT', event: 'Placed' }]),
        rule('E-NOT-OTHER', [{ kind: 'emit', modality: 'SHALL NOT', event: 'Other' }]),
        rule('F-KEEP', [{ kind: 'keep', modality: 'SHALL' }]),
        rule('G-OTHER-CMD', [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }], 'Ship'),
        rule('H-NO-CMD', [{ kind: 'reject', modality: 'SHALL', code: 'Y' }], null),
      ],
    };
    const { logic, jobs, combinedSmt2 } = buildVerificationScripts(spec);
    assert.equal(logic, 'QF_AUFLIA');
    // reject-vs-empty is NOT a conflict; positive-vs-reject, positive-vs-empty,
    // SHALL emit X vs SHALL NOT emit X are; different event / keep are not.
    assert.deepEqual(jobs.map(j => [j.kind, j.command, j.ruleIds, j.expect]), [
      ['conflict', 'Place', ['A-REJECT', 'C-EMIT'], 'unsat'],
      ['conflict', 'Place', ['B-EMPTY', 'C-EMIT'], 'unsat'],
      ['conflict', 'Place', ['C-EMIT', 'D-NOT-EMIT'], 'unsat'],
      ['gap', 'Place', ['A-REJECT', 'B-EMPTY', 'C-EMIT', 'D-NOT-EMIT', 'E-NOT-OTHER', 'F-KEEP'], 'unsat'],
      ['reachability-and-witness', 'Place', ['A-REJECT'], 'sat'],
      ['reachability-and-witness', 'Place', ['B-EMPTY'], 'sat'],
      ['reachability-and-witness', 'Place', ['C-EMIT'], 'sat'],
      ['reachability-and-witness', 'Place', ['D-NOT-EMIT'], 'sat'],
      ['reachability-and-witness', 'Place', ['E-NOT-OTHER'], 'sat'],
      ['reachability-and-witness', 'Place', ['F-KEEP'], 'sat'],
      ['gap', 'Ship', ['G-OTHER-CMD'], 'unsat'],
      ['reachability-and-witness', 'Ship', ['G-OTHER-CMD'], 'sat'],
      ['gap', '*', ['H-NO-CMD'], 'unsat'],
      ['reachability-and-witness', '*', ['H-NO-CMD'], 'sat'],
    ]);
    assert.equal(combinedSmt2, [
      '; co-arising EARS 1.0 -> SMT-LIB 2 (Order.Place)',
      '(set-option :produce-models true)',
      '(set-option :produce-unsat-cores true)',
      '(set-logic QF_AUFLIA)',
      '(declare-const v__amount Int)',
      '; rule [A-REJECT] (Place): (> v__amount 0)',
      '; rule [B-EMPTY] (Place): (> v__amount 0)',
      '; rule [C-EMIT] (Place): (> v__amount 0)',
      '; rule [D-NOT-EMIT] (Place): (> v__amount 0)',
      '; rule [E-NOT-OTHER] (Place): (> v__amount 0)',
      '; rule [F-KEEP] (Place): (> v__amount 0)',
      '; rule [G-OTHER-CMD] (Ship): (> v__amount 0)',
      '; rule [H-NO-CMD] (*): (> v__amount 0)',
    ].join('\n'));
    assert.equal(jobs[0].smt2, [
      '; co-arising EARS 1.0 -> SMT-LIB 2 (Order.Place)',
      '(set-option :produce-models true)',
      '(set-option :produce-unsat-cores true)',
      '(set-logic QF_AUFLIA)',
      '(declare-const v__amount Int)',
      '(push 1)',
      '  (assert (! (> v__amount 0) :named A_REJECT))',
      '  (assert (! (> v__amount 0) :named C_EMIT))',
      '  (check-sat)',
      '  (get-model)',
      '(pop 1)',
    ].join('\n'));
    // single-rule gap asserts the bare guard negation, no (or ...)
    const shipGap = jobs.find(j => j.kind === 'gap' && j.command === 'Ship');
    assert.equal(shipGap.smt2.split('\n').at(-4), '  (assert (not (> v__amount 0)))');
    // reachability asks for unsat core, conflict/gap do not
    assert.equal(jobs.at(-1).smt2.split('\n').at(-2), '  (get-unsat-core)');
  });

  test('invariant jobs only for rules with post, logic fallback, empty spec', () => {
    const spec = {
      target: 'Order.Place', kind: 'slice', layer: 'domain',
      axioms: [{ id: 'AX-1', kind: 'invariant', expandedExpr: cmp('>=', v('total'), num('0')) }],
      rules: [
        rule('NO-POST', [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }]),
        { ...rule('WITH-POST', [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }]),
          post: [{ target: { segments: ['total'], index: null },
            expandedValue: num('1'), expandedIndex: null }] },
      ],
    };
    const { logic, jobs } = buildVerificationScripts(spec);
    assert.equal(logic, 'QF_AUFLIA');
    const inv = jobs.filter(j => j.kind === 'invariant');
    assert.deepEqual(inv.map(j => [j.command, j.ruleIds, j.axiomIds, j.expect]),
      [['Place', ['WITH-POST'], ['AX-1'], 'unsat']]);
    const empty = buildVerificationScripts(
      { target: 'T', axioms: [], rules: [], theory: { logic: 'QF_NIA' } });
    assert.equal(empty.logic, 'QF_NIA');
    assert.deepEqual(empty.jobs, []);
  });
});

// ---------- clarification cards via real z3 ----------
describe('clarification-card killers', () => {
  const norm = src => normalizeEars(parseEars(src));

  test('clean spec passes with exact witnesses and envelope', () => {
    const spec = norm(`slice Order.Place
rules:
  [R1] IF amount == 11 THEN SHALL reject request with BIG
  [R2] IF amount != 11 THEN SHALL emit Placed
`);
    const res = verifyEarsWithSmt(spec, { bmcSteps: 0 });
    assert.equal(res.schemaVersion, 'co-arising.check-spec/v1');
    assert.deepEqual([res.target, res.kind, res.layer, res.solver, res.logic, res.passed],
      ['Order.Place', 'slice', 'domain', 'z3', 'QF_AUFLIA', true]);
    assert.equal(res.canonicalSha256, spec.canonicalSha256);
    assert.deepEqual(res.bmc, { checked: false, steps: 0, properties: [], passed: true });
    assert.deepEqual(res.findings, []);
    assert.deepEqual(res.clarificationCards, []);
    assert.deepEqual(res.checks.conflicts.map(c => [c.ruleIds, c.status, c.passed, c.counterexample]),
      [[['R1', 'R2'], 'unsat', true, null]]);
    assert.deepEqual(res.checks.gaps.map(c => [c.ruleIds, c.status, c.passed]),
      [[['R1', 'R2'], 'unsat', true]]);
    assert.deepEqual(res.checks.witnesses[0],
      { command: 'Place', ruleId: 'R1', status: 'sat', model: { amount: 11 } });
    // R2 witness model is any amount != 11; pin the distinguishing property
    assert.equal(res.checks.witnesses.length, 2);
    assert.notEqual(res.checks.witnesses[1].model.amount, 11);
  });

  test('conflict card exact with unique counterexample', () => {
    const spec = norm(`slice Order.Place
rules:
  [R-REJ] IF amount == 11 THEN SHALL reject request with BIG
  [R-EMIT] IF amount == 11 THEN SHALL emit Placed
  [R-OTHER] IF amount != 11 THEN SHALL emit Placed
`);
    const res = verifyEarsWithSmt(spec, { bmcSteps: 0 });
    assert.equal(res.passed, false);
    assert.deepEqual(res.findings.map(f => [f.kind, f.ruleIds, f.status, f.counterexample]),
      [['conflict', ['R-REJ', 'R-EMIT'], 'sat', { amount: 11 }]]);
    assert.deepEqual(res.clarificationCards, [{
      type: 'conflict',
      title: '【规则冲突澄清】Order.Place.Place 中 [R-REJ] 与 [R-EMIT] 互斥冲突',
      command: 'Place', ruleIds: ['R-REJ', 'R-EMIT'], counterexample: { amount: 11 },
      optionA: '收紧 [R-EMIT] 的守卫条件，使其与 [R-REJ] 严格互斥',
      optionB: '收紧 [R-REJ] 的守卫条件，明确拒绝/放行优先级',
      markdown: [
        '> **【规则冲突澄清】`Order.Place.Place` 规则 `[R-REJ]` 与 `[R-EMIT]` 可同时触发**',
        '>',
        '> - **Z3 反例**：`amount = 11`',
        '> - **请裁决**：',
        '>   - **选项 A**：收紧 `[R-EMIT]` 的前置条件以排除该冲突样本。',
        '>   - **选项 B**：收紧 `[R-REJ]` 的前置条件以排除该冲突样本。',
      ].join('\n'),
    }]);
  });

  test('gap card exact; checkGaps=false suppresses gap finding only', () => {
    const spec = norm(`slice Order.PlaceOrder
rules:
  [R1] IF amount > 0 THEN SHALL emit Placed
  [R2] IF amount < 0 THEN SHALL emit Placed
`);
    const res = verifyEarsWithSmt(spec, { bmcSteps: 0 });
    assert.deepEqual(res.findings.map(f => [f.kind, f.ruleIds, f.counterexample]),
      [['gap', ['R1', 'R2'], { amount: 0 }]]);
    assert.equal(res.clarificationCards.length, 1);
    const card = res.clarificationCards[0];
    assert.equal(card.type, 'gap');
    assert.equal(card.title, '【需求缺口澄清】Order.PlaceOrder.PlaceOrder 存在未覆盖输入分支');
    assert.equal(card.optionA,
      '显式拒绝，新增 [PLACE_ORDER_PRECONDITION] IF <missing-condition> WHEN PlaceOrder THEN SHALL reject request with PLACE_ORDER_PRECONDITION');
    assert.equal(card.optionB, '放宽现有规则前置守卫，允许在该状态下继续执行 PlaceOrder');
    const noGap = verifyEarsWithSmt(spec, { bmcSteps: 0, checkGaps: false });
    assert.deepEqual(noGap.checks.gaps, []);
    assert.deepEqual(noGap.findings, []);
    assert.equal(noGap.passed, true);
  });

  test('dead-rule card exact with unsat core', () => {
    const spec = norm(`slice Order.Place
rules:
  [R-DEAD] IF amount > 10 AND amount < 5 THEN SHALL emit Never
  [R-OK] IF amount >= 0 THEN SHALL emit Placed
  [R-NEG] IF amount < 0 THEN SHALL reject request with NEG
`);
    const res = verifyEarsWithSmt(spec, { bmcSteps: 0 });
    assert.deepEqual(res.checks.deadRules.map(d => [d.ruleIds, d.status, d.passed, d.unsatCore]),
      [[['R-DEAD'], 'unsat', false, ['R_DEAD']]]);
    const card = res.clarificationCards.find(c => c.type === 'dead-rule');
    assert.deepEqual(card, {
      type: 'dead-rule',
      title: '【死规则告警】Order.Place 规则 [R-DEAD] 永不可达',
      command: 'Place', ruleIds: ['R-DEAD'], unsatCore: ['R_DEAD'],
      optionA: '删除或合并不可达规则 [R-DEAD]',
      optionB: '检查阻塞它的公理/条件：R_DEAD',
      markdown: [
        '> **【死规则告警】`Order.Place` 规则 `[R-DEAD]` 在当前公理下不可满足**',
        '>',
        '> - **Unsat Core**：`R_DEAD`',
      ].join('\n'),
    });
  });

  test('invariant violation finding and card fields exact', () => {
    const spec = norm(`slice QuotaPool.BrokenReserve
axioms:
  [AX-1] ALWAYS pool.totalUsed <= pool.totalCap
rules:
  [R_REJECT] IF amount <= 0 THEN SHALL reject request with BAD_AMT
  [R_EMIT]   WHILE amount >= 0 WHEN BrokenReserve SHALL emit Reserved
             post:
               pool.totalUsed' = pool.totalUsed + amount
`);
    const res = verifyEarsWithSmt(spec, { bmcSteps: 0, checkGaps: false });
    assert.equal(res.passed, false);
    assert.deepEqual(res.findings.map(f => [f.kind, f.ruleIds, f.axiomIds ?? null]),
      [['conflict', ['R_REJECT', 'R_EMIT'], null], ['invariant', ['R_EMIT'], ['AX-1']]]);
    assert.deepEqual(res.checks.invariants.map(c => [c.command, c.ruleIds, c.axiomIds, c.status, c.passed]),
      [['BrokenReserve', ['R_EMIT'], ['AX-1'], 'sat', false]]);
    const card = res.clarificationCards.find(c => c.type === 'invariant');
    assert.equal(card.title, '【不变式违约】QuotaPool.BrokenReserve 规则 [R_EMIT] 的 post 变更可能破坏全局公理');
    assert.equal(card.optionA, "在 [R_EMIT] 的守卫中补充边界检查以保证 Inv(s') 成立");
    assert.equal(card.optionB, '修正 [R_EMIT] 的 post: 状态折叠表达式或重新审定公理 [AX-1]');
    // counterexample must actually break the invariant after the post
    const ce = card.counterexample;
    assert.ok(ce['pool.totalUsed'] + ce.amount > ce['pool.totalCap'],
      JSON.stringify(ce));
  });
});

// ---------- causal-order ----------
describe('causal-order killers', () => {
  const slice = (name, extra = {}) => ({ name, ...extra });
  const coord = (sequence, step) => ({ sequence, step });
  const names = arr => arr.map(s => s.name);

  test('base order: coord, then stage rank, then name; missing coord last; trivial sizes', () => {
    assert.deepEqual(orderStoriesCausally([], [], []), []);
    const one = [slice('Only')];
    assert.deepEqual(names(orderStoriesCausally(one, [], [])), ['Only']);
    const slices = [
      slice('NoCoord'),
      slice('Late', { firstEventCoord: coord(2, 0) }),
      slice('EarlyB', { firstEventCoord: coord(1, 5) }),
      slice('EarlyA', { firstEventCoord: coord(1, 5) }),
      slice('Earliest', { firstEventCoord: coord(1, 2) }),
    ];
    assert.deepEqual(names(orderStoriesCausally(slices,
      ['EarlyB', 'EarlyA'], [])), ['Earliest', 'EarlyB', 'EarlyA', 'Late', 'NoCoord']);
    assert.deepEqual(names(orderStoriesCausally(slices, [], [])),
      ['Earliest', 'EarlyA', 'EarlyB', 'Late', 'NoCoord']);
  });

  test('edge direction wins over base order; self/unknown/duplicate edges ignored', () => {
    const slices = [slice('B'), slice('A'), slice('C')];
    const edges = [
      { fromStory: 'A', toStory: 'A' },
      { fromStory: 'A', toStory: 'Ghost' },
      { fromStory: 'Ghost', toStory: 'B' },
      { fromStory: 'C', toStory: 'A' },
      { fromStory: 'C', toStory: 'A' },
    ];
    assert.deepEqual(names(orderStoriesCausally(slices, ['A', 'B', 'C'], edges)),
      ['B', 'C', 'A']);
  });

  test('feedback pair: score weights 100/10/1 and stage-rank tiebreak decide survivor', () => {
    const pair = (fwd, rev, stage = ['X', 'Y']) => names(orderStoriesCausally(
      [slice('X'), slice('Y')], stage,
      [{ fromStory: 'X', toStory: 'Y', ...fwd }, { fromStory: 'Y', toStory: 'X', ...rev }]));
    // explicit-relay (100) beats queueChange+confirmed (11)
    assert.deepEqual(pair({ source: 'explicit-relay' }, { queueChange: true, confirmed: true }),
      ['X', 'Y']);
    assert.deepEqual(pair({ queueChange: true, confirmed: true }, { kind: 'notification' }),
      ['Y', 'X']);
    // automated-policy also 100; filter 10 beats confirmed 1
    assert.deepEqual(pair({ kind: 'automated-policy' }, { filter: 'f', confirmed: true }), ['X', 'Y']);
    assert.deepEqual(pair({ filter: 'f' }, { confirmed: true }), ['X', 'Y']);
    assert.deepEqual(pair({ confirmed: true }, { filter: 'f' }), ['Y', 'X']);
    // equal scores: earlier stage rank wins, both ways
    assert.deepEqual(pair({}, {}, ['X', 'Y']), ['X', 'Y']);
    assert.deepEqual(pair({}, {}, ['Y', 'X']), ['Y', 'X']);
    // multiple edges accumulate: 10+10+1 > 20? no, 21 > 10+10
    assert.deepEqual(names(orderStoriesCausally([slice('X'), slice('Y')], ['Y', 'X'], [
      { fromStory: 'X', toStory: 'Y', queueChange: true },
      { fromStory: 'X', toStory: 'Y', filter: 'f', confirmed: true },
      { fromStory: 'Y', toStory: 'X', queueChange: true },
      { fromStory: 'Y', toStory: 'X', filter: 'f' },
    ])), ['X', 'Y']);
  });

  test('event coord vetoes backward edge and dominates feedback scoring', () => {
    const slices = [
      slice('Later', { firstEventCoord: coord(5, 0) }),
      slice('Earlier', { firstEventCoord: coord(1, 0) }),
    ];
    // single backward edge Later->Earlier is dropped entirely
    assert.deepEqual(names(orderStoriesCausally(slices, ['Later', 'Earlier'],
      [{ fromStory: 'Later', toStory: 'Earlier', source: 'explicit-relay' }])),
      ['Earlier', 'Later']);
    // forward edge kept
    assert.deepEqual(names(orderStoriesCausally(slices, ['Later', 'Earlier'],
      [{ fromStory: 'Earlier', toStory: 'Later' }])), ['Earlier', 'Later']);
    // equal coords: no veto, score decides
    const equal = [
      slice('X', { firstEventCoord: coord(1, 1) }),
      slice('Y', { firstEventCoord: coord(1, 1) }),
    ];
    assert.deepEqual(names(orderStoriesCausally(equal, ['X', 'Y'], [
      { fromStory: 'X', toStory: 'Y' },
      { fromStory: 'Y', toStory: 'X', confirmed: true },
    ])), ['Y', 'X']);
  });

  test('writer->viewer links: only non-dispatching viewers, coord and reverse-edge guards', () => {
    const writer = slice('Writer', { updatedReadModels: [{ name: 'OrderView' }] });
    const viewer = slice('Viewer', { views: [{ name: 'OrderView' }] });
    const dispatcher = slice('Dispatcher',
      { views: [{ name: 'OrderView' }], dispatchedCommands: ['Place'] });
    assert.deepEqual(names(orderStoriesCausally([viewer, writer], ['Viewer', 'Writer'], [])),
      ['Writer', 'Viewer']);
    // dispatcher is not a pure viewer: no link, stage order stands
    assert.deepEqual(names(orderStoriesCausally([dispatcher, writer], ['Dispatcher', 'Writer'], [])),
      ['Dispatcher', 'Writer']);
    // writer coord after viewer coord: no link
    const lateWriter = slice('Writer',
      { updatedReadModels: [{ name: 'OrderView' }], firstEventCoord: coord(9, 0) });
    const earlyViewer = slice('Viewer', { views: [{ name: 'OrderView' }], firstEventCoord: coord(1, 0) });
    assert.deepEqual(names(orderStoriesCausally([earlyViewer, lateWriter], [], [])),
      ['Viewer', 'Writer']);
    // explicit Viewer->Writer edge blocks the writer->viewer link (no cycle)
    assert.deepEqual(names(orderStoriesCausally([viewer, writer], ['Writer', 'Viewer'],
      [{ fromStory: 'Viewer', toStory: 'Writer' }])), ['Viewer', 'Writer']);
    // self view/update does not self-link
    const self = slice('Self', { views: [{ name: 'V' }], updatedReadModels: [{ name: 'V' }] });
    assert.deepEqual(names(orderStoriesCausally([self, slice('Other')], ['Other', 'Self'], [])),
      ['Other', 'Self']);
  });

  test('cycle remainder appended in base order after acyclic prefix', () => {
    const slices = [slice('C'), slice('A'), slice('B'), slice('Free')];
    // A->B, B->C, C->A cannot all survive feedback scoring: weakest dropped.
    // Give every direction equal score so stage rank breaks each pair:
    // pairs are one-directional here, so the 3-cycle reaches Kahn remainder.
    const edges = [
      { fromStory: 'A', toStory: 'B' },
      { fromStory: 'B', toStory: 'C' },
      { fromStory: 'C', toStory: 'A' },
    ];
    assert.deepEqual(names(orderStoriesCausally(slices, ['Free', 'C', 'B', 'A'], edges)),
      ['Free', 'C', 'B', 'A']);
  });
});
