// Saga-segment mutation E-batch killers (part 7: S1 survivor-targeted).
// S1 after run (355 mutants): 296 killed, 8 timeout, 50 survived,
// 1 no-coverage. These tests target the killable survivors; the rest are
// registered equivalent/unreachable in the batch report (nullish defaults
// whose callers always supply the value, timeout defaults, delimiter
// branch on POSIX, init-v2 scala-target branch behind slow compile tests).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import { verifyEarsWithSmt } from '../lib/ears/clarification-card.mjs';
import { buildVerificationScripts } from '../lib/ears/smt-verification.mjs';
import { loadAndValidateRuntimeBindings } from '../lib/v2/runtime-binding.mjs';
import { emitExecutableScalaMonarchPersistenceTckSpecs }
  from '../lib/v2/test-emitter/monarch-persistence-tck.mjs';
import {
  candidateMavenRoots, findScalaTestJarsInRoot,
} from '../lib/v2/verify-gate/_internal/classpath.mjs';
import { collectReadModelConsumers }
  from '../lib/v2/lineage/_internal/readmodel-consumers.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mut-e7-'));
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const v = name => ({ kind: 'var', name });
const num = value => ({ kind: 'number', value, scale: 0 });
const cmp = (op, left, right) => ({ kind: 'compare', op, left, right });

describe('S1 survivor killers', () => {
  test('runtime-binding nested-only sqlDialect is read', () => {
    const dir = tmpDir();
    const file = write(path.join(dir, 'a-runtime.yaml'),
      'runtime:\n  sqlDialect: mysql\n');
    assert.deepEqual(loadAndValidateRuntimeBindings(file),
      { runtime: { sqlDialect: 'mysql' }, diagnostics: [] });
    const file2 = write(path.join(dir, 'b-runtime.json'),
      '{"runtime":{"sqlDialect":"postgresql","sagaTimeoutSeconds":3}}');
    assert.deepEqual(loadAndValidateRuntimeBindings(file2),
      { runtime: { sqlDialect: 'postgresql', sagaTimeoutSeconds: 3 }, diagnostics: [] });
  });

  test('monarch TCK odd pipelines: unnamed/digit steps, Saga-only name, no steps, one step', () => {
    const specs = emitExecutableScalaMonarchPersistenceTckSpecs(
      { structures: { pipelines: [
        { name: 'Saga', steps: [{}, { name: '9lives' }] },
        { name: 'noSteps' },
        { name: 'oneStep', steps: [{ id: 'only' }] },
      ] } }, { packageName: 'com.acme' });
    assert.deepEqual(specs.map(s => [s.flowName, s.path]), [
      ['Saga', 'scala/com/acme/infrastructure/bootstrap/SagaMonarchPersistenceTckSpec.scala'],
      ['OneStep', 'scala/com/acme/infrastructure/bootstrap/OneStepMonarchPersistenceTckSpec.scala'],
    ]);
    const sagaLines = specs[0].content.split('\n').map(l => l.trim());
    for (const line of [
      'assert(boot.planSteps == Vector("stage_1", "9lives"))',
      'test("Monarch Saga: PersistentMonarch crash-resume skips confirmed prefix [0..0] and resumes at stepIndex=1") {',
      '// Simulate crash after durable checkpoint of prefix steps [0..0]',
      'Future.successful(SagaMonarchExecution.Stage1_Ok(Map("step" -> "0", "phase" -> "phase1")))',
      'for (step <- Vector("stage_1")) {',
      'for (step <- Vector("9lives")) {',
    ]) assert.ok(sagaLines.includes(line), line);
    const oneNames = specs[1].content.split('\n').map(l => l.trim())
      .filter(l => l.startsWith('test("'));
    assert.deepEqual(oneNames, [
      'test("Monarch oneStep: planSteps and persistenceId contract") {',
      'test("Monarch oneStep: StateCodec round-trip and PlanVersion guard") {',
      'test("Monarch oneStep: failure at only#0 triggers onStageFailed/onFailed and short-circuits downstream steps") {',
    ]);
  });

  test('classpath version compare unequal lengths and sources/javadoc-only dirs', () => {
    const dir = tmpDir();
    const jar = rel => write(path.join(dir, rel), 'jar');
    // 3.2.1 > 3.2 (missing segment counts as 0, extra segment decides)
    jar('org/scalatest/scalatest-funsuite_2.13/3.2/f.jar');
    const newer = jar('org/scalatest/scalatest-funsuite_2.13/3.2.1/f.jar');
    // highest version has only sources+javadoc: fall back to lower version
    jar('org/scalatest/scalatest-core_2.13/3.2.19/c-sources.jar');
    jar('org/scalatest/scalatest-core_2.13/3.2.19/c-javadoc.jar');
    const core = jar('org/scalatest/scalatest-core_2.13/3.2.9/c.jar');
    // ivy dir with only sources+javadoc contributes nothing
    jar('org.scalactic/scalactic_2.13/jars/s-sources.jar');
    jar('org.scalactic/scalactic_2.13/jars/s-javadoc.jar');
    assert.deepEqual(findScalaTestJarsInRoot(dir, '2.13'), [newer, core]);
    // duplicate/empty roots are deduped, order preserved
    assert.deepEqual(candidateMavenRoots(
      { COURSIER_CACHE: '/c', XDG_CACHE_HOME: '/c' }, '/c'), [
      '/c/https/repo1.maven.org/maven2', '/c',
      '/c/Library/Caches/Coursier/v1/https/repo1.maven.org/maven2',
      '/c/coursier/v1/https/repo1.maven.org/maven2',
      '/c/.m2/repository', '/c/.ivy2/cache',
    ]);
    assert.deepEqual(candidateMavenRoots({}, ''), []);
  });

  test('smt-verification SHALL vs SHALL NOT target/code fallback conflicts', () => {
    const guard = cmp('>', v('amount'), num('0'));
    const rule = (id, actions) => ({ id, command: 'Place', actions, expandedGuard: guard, post: [] });
    const spec = {
      target: 'Order.Place', kind: 'slice', layer: 'domain', axioms: [],
      theory: { logic: 'QF_AUFLIA' },
      rules: [
        rule('T1', [{ kind: 'dispatch', modality: 'SHALL', target: 'Billing' }]),
        rule('T2', [{ kind: 'dispatch', modality: 'SHALL NOT', target: 'Billing' }]),
        rule('T3', [{ kind: 'dispatch', modality: 'SHALL NOT', target: 'Shipping' }]),
        rule('C1', [{ kind: 'reject', modality: 'SHALL', code: 'NOPE' }]),
        rule('C2', [{ kind: 'reject', modality: 'SHALL NOT', code: 'NOPE' }]),
        rule('C3', [{ kind: 'reject', modality: 'SHALL NOT', code: 'OTHER' }]),
        rule('E1', [{ kind: 'emit', modality: 'SHALL', event: 'Placed', target: 'X', code: 'Y' }]),
        rule('E2', [{ kind: 'emit', modality: 'SHALL NOT', target: 'X' }]),
      ],
    };
    const { jobs } = buildVerificationScripts(spec);
    assert.deepEqual(jobs.filter(j => j.kind === 'conflict').map(j => j.ruleIds), [
      ['T1', 'T2'], ['T1', 'C1'], ['C1', 'C2'],
      // positive-vs-reject pairs (emit SHALL vs reject SHALL)
      ['C1', 'E1'],
    ]);
  });

  test('smt-verification single invariant conjunct is bare, two are and-joined', () => {
    const guard = cmp('>', v('amount'), num('0'));
    const mk = axioms => buildVerificationScripts({
      target: 'Order.Place', kind: 'slice', layer: 'domain', axioms,
      rules: [{ id: 'R1', command: 'Place',
        actions: [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }],
        expandedGuard: guard,
        post: [{ target: { segments: ['total'], index: null },
          expandedValue: num('1'), expandedIndex: null }] }],
    }).jobs.find(j => j.kind === 'invariant');
    const one = mk([{ id: 'AX-1', kind: 'invariant',
      expandedExpr: cmp('>=', v('total'), num('0')) }]);
    assert.deepEqual(one.axiomIds, ['AX-1']);
    assert.ok(one.smt2.split('\n').includes('  (assert (not (>= v__total 0)))'),
      one.smt2);
    const two = mk([
      { id: 'AX-1', kind: 'invariant', expandedExpr: cmp('>=', v('total'), num('0')) },
      { id: 'AX-2', kind: 'invariant', expandedExpr: cmp('<=', v('total'), num('9')) },
    ]);
    assert.deepEqual(two.axiomIds, ['AX-1', 'AX-2']);
    assert.ok(two.smt2.split('\n').includes(
      '  (assert (not (and (>= v__total 0) (<= v__total 9))))'), two.smt2);
  });

  test('clarification gap card suggests not-<false-bool> exact', () => {
    const spec = normalizeEars(parseEars(`slice Order.Place
rules:
  [R1] IF trusted THEN SHALL emit Placed
`));
    const res = verifyEarsWithSmt(spec, { bmcSteps: 0 });
    assert.deepEqual(res.clarificationCards, [{
      type: 'gap',
      title: '【需求缺口澄清】Order.Place.Place 存在未覆盖输入分支',
      command: 'Place',
      counterexample: { trusted: false },
      optionA: '显式拒绝，新增 [PLACE_PRECONDITION] IF not trusted WHEN Place THEN SHALL reject request with PLACE_PRECONDITION',
      optionB: '放宽现有规则前置守卫，允许在该状态下继续执行 Place',
      markdown: [
        '> **【需求缺口澄清】`Order.Place.Place` 存在未覆盖场景**',
        '>',
        '> - **Z3 反例**：`trusted = false`',
        '> - **请裁决**：',
        '>   - **选项 A**：显式拒绝，新增 `[PLACE_PRECONDITION] IF not trusted WHEN Place THEN SHALL reject request with PLACE_PRECONDITION`。',
        '>   - **选项 B**：放宽前置条件，允许该场景正常处理。',
      ].join('\n'),
    }]);
  });

  test('readmodel derived refs: known agg missing event, missing sourceAggregate', () => {
    const aggregates = [
      { name: 'Order', commands: [], events: [
        { name: 'Placed', fields: [{ name: 'total' }] }] },
      { name: 'Customer', commands: [], events: [
        { name: 'Placed', fields: [{ name: 'email' }] }] },
    ];
    const aggMap = new Map(aggregates.map(a => [a.name, a]));
    const state = { consumedEventFields: new Set(), readStateFields: new Set() };
    collectReadModelConsumers({ aggregates, readModels: [
      { name: 'A', sourceEvents: [], fields: [
        { name: 'd1', source: 'derived', examples: [
          { event: 'Order.Missing', eventFields: { total: 1 } },
          { event: 'Ghost.Placed', eventFields: { total: 1 } },
          { event: 'Placed', eventFields: { email: 'e' } },
        ] },
        { name: 'f1', source: 'eventField: Order.Placed.total' },
      ] },
      { name: 'B', sourceAggregate: 'Ghost', sourceEvents: [], fields: [
        { name: 'd2', source: 'derived', examples: [
          { event: 'Placed', eventFields: { total: 2 } }] },
      ] },
    ] }, aggMap, state);
    // unscoped Placed resolves to the first aggregate owning it (Order),
    // even for the Ghost-sourceAggregate read model; missing refs mark nothing
    assert.deepEqual([...state.consumedEventFields].sort(), [
      'Order.Placed.email', 'Order.Placed.total',
    ]);
  });
});
