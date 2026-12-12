// Saga-segment mutation E-batch killers (part 4: structure-loader type
// parsing, lineage pure helpers, mutation-gate skipped paths, compiler and
// init error/scaffold paths).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { parseTypeExpr, resolveCanonicalEventFields } from '../lib/v2/structure-loader.mjs';
import {
  buildEventPropagations, collectExprPathRoots, isNumericOrExactType,
} from '../lib/v2/lineage.mjs';
import { prepareStandaloneKernelFiles, runDomainMutationGate } from '../lib/v2/mutation-gate.mjs';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { initV2Project } from '../lib/v2/init-v2.mjs';

const v = name => ({ kind: 'var', name });
const member = (object, field) => ({ kind: 'member', object, field });
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'mut-e4-')); }

// ---------- structure-loader ----------
describe('structure-loader killers', () => {
  test('parseTypeExpr builtin/parameterized/nominal exact', () => {
    const p = t => parseTypeExpr(t, new Map(), new Map(), { diagnostics: [] });
    assert.deepEqual(p('String'), { kind: 'string', typeName: 'String' });
    assert.deepEqual(p('Int'), { kind: 'int', typeName: 'Int' });
    assert.deepEqual(p('Long'), { kind: 'int', typeName: 'Long' });
    assert.deepEqual(p('Boolean'), { kind: 'bool', typeName: 'Boolean' });
    assert.deepEqual(p('Bool'), { kind: 'bool', typeName: 'Bool' });
    assert.deepEqual(p('Decimal'), { kind: 'decimal', scale: 2, typeName: 'Decimal' });
    assert.deepEqual(p('Decimal(4)'), { kind: 'decimal', scale: 4 });
    assert.deepEqual(p('Decimal(0)'), { kind: 'decimal', scale: 0 });
    assert.deepEqual(p('Money'), { kind: 'string', typeName: 'Money', nominal: true });
    assert.deepEqual(p('  String  '), { kind: 'string', typeName: 'String' });
    assert.deepEqual(p('Optional[String]'),
      { kind: 'optional', element: { kind: 'string', typeName: 'String' } });
    assert.deepEqual(p('Seq[Int]'), { kind: 'sequence', element: { kind: 'int', typeName: 'Int' } });
    assert.deepEqual(p('Map[String, Int]'), {
      kind: 'map', key: { kind: 'string', typeName: 'String' },
      value: { kind: 'int', typeName: 'Int' },
    });
    assert.deepEqual(p('Map[String, Seq[Decimal(2)]]'), {
      kind: 'map', key: { kind: 'string', typeName: 'String' },
      value: { kind: 'sequence', element: { kind: 'decimal', scale: 2 } },
    });
    assert.deepEqual(p('Optional[Map[String, Int]]'), {
      kind: 'optional',
      element: { kind: 'map', key: { kind: 'string', typeName: 'String' },
        value: { kind: 'int', typeName: 'Int' } },
    });
    assert.deepEqual(p('Seq[Optional[String]]'), {
      kind: 'sequence',
      element: { kind: 'optional', element: { kind: 'string', typeName: 'String' } },
    });
    const already = { kind: 'int' };
    assert.equal(p(already), already);
  });

  test('parseTypeExpr unknown types: exact diagnostics, no silent nominal fallback', () => {
    const cases = [
      ['', 'type expression cannot be empty'],
      [null, 'type expression cannot be empty'],
      ['string', 'use canonical v2 types: Int, Long, Bool, String, Decimal(N), Optional[T], Seq[T], Map[K, V]'],
      ['int', 'use canonical v2 types: Int, Long, Bool, String, Decimal(N), Optional[T], Seq[T], Map[K, V]'],
      ['List[String]', 'use Seq[T] instead of List[T]/Array[T]'],
      ['Array[Int]', 'use Seq[T] instead of List[T]/Array[T]'],
      ['Set[String]', 'expected Int, Long, Bool, String, Decimal(N), Optional[T], Seq[T], Map[K, V], or declared type'],
    ];
    for (const [input, hint] of cases) {
      const diagnostics = [];
      const result = parseTypeExpr(input, new Map(), new Map(), { diagnostics });
      assert.deepEqual(result, { kind: 'unknown' }, String(input));
      assert.deepEqual(diagnostics, [{
        severity: 'error', code: 'V2_UNKNOWN_TYPE',
        message: `invalid or undeclared type "${input ?? ''}" (${hint})`,
      }], String(input));
    }
  });

  test('resolveCanonicalEventFields precedence exact', () => {
    assert.deepEqual(resolveCanonicalEventFields({ commands: [] }, null), []);
    assert.deepEqual(
      resolveCanonicalEventFields({ commands: [] }, { name: 'E', fields: [{ name: 'a' }] }),
      [{ name: 'a' }]);
    // empty fields fall back to producing command parameters
    assert.deepEqual(
      resolveCanonicalEventFields(
        { commands: [{ produces: ['E'], parameters: [{ name: 'p' }] }] },
        { name: 'E', fields: [] }),
      [{ name: 'p' }]);
    assert.deepEqual(
      resolveCanonicalEventFields(
        { commands: [{ produces: ['X'], parameters: [{ name: 'p' }] }] },
        { name: 'E' }),
      []);
    assert.deepEqual(resolveCanonicalEventFields({}, { name: 'E' }), []);
    assert.deepEqual(
      resolveCanonicalEventFields(
        { commands: [{ produces: ['E'] }] }, { name: 'E' }),
      []);
    // declared fields win over producer parameters
    assert.deepEqual(
      resolveCanonicalEventFields(
        { commands: [{ produces: ['E'], parameters: [{ name: 'p' }] }] },
        { name: 'E', fields: [{ name: 'f' }] }),
      [{ name: 'f' }]);
  });
});

// ---------- lineage ----------
describe('lineage killers', () => {
  test('collectExprPathRoots paths, bound vars, quantifier scoping', () => {
    assert.deepEqual(collectExprPathRoots(v('amount')), [['amount']]);
    assert.deepEqual(collectExprPathRoots(member(member(v('order'), 'total'), 'amount')),
      [['order', 'total', 'amount']]);
    assert.deepEqual(collectExprPathRoots({
      kind: 'binary', op: 'and',
      left: { kind: 'compare', op: '>', left: member(v('order'), 'total'),
        right: { kind: 'number', value: '0', scale: 0 } },
      right: v('flag'),
    }), [['order', 'total'], ['flag']]);
    assert.deepEqual(collectExprPathRoots(v('i'), [], new Set(['i'])), []);
    assert.deepEqual(collectExprPathRoots({
      kind: 'quantifier', quantifier: 'forall', variable: 'i', collection: v('items'),
      body: { kind: 'compare', op: '>', left: member(v('i'), 'amount'), right: v('limit') },
    }), [['items'], ['limit']]);
    assert.deepEqual(collectExprPathRoots({
      kind: 'index', collection: member(v('order'), 'lines'), index: v('idx'),
    }), [['order', 'lines'], ['idx']]);
    assert.deepEqual(collectExprPathRoots(null), []);
    assert.deepEqual(collectExprPathRoots({ kind: 'number', value: '1', scale: 0 }), []);
    const out = [['pre']];
    assert.equal(collectExprPathRoots(v('x'), out), out);
    assert.deepEqual(out, [['pre'], ['x']]);
  });

  test('isNumericOrExactType matrix incl optional unwrap', () => {
    for (const t of [{ kind: 'int' }, { kind: 'decimal', scale: 2 },
      { kind: 'record', exactForm: 'unit-decimal' },
      { kind: 'optional', element: { kind: 'int' } },
      { kind: 'optional', element: { kind: 'optional', element: { kind: 'decimal' } } }]) {
      assert.equal(isNumericOrExactType(t), true, JSON.stringify(t));
    }
    for (const t of [null, undefined, 'int', { kind: 'string' }, { kind: 'bool' },
      { kind: 'record' }, { kind: 'record', exactForm: 'other' },
      { kind: 'optional', element: { kind: 'string' } }, { kind: 'sequence', element: { kind: 'int' } }]) {
      assert.equal(isNumericOrExactType(t), false, JSON.stringify(t));
    }
  });

  test('buildEventPropagations source classification exact', () => {
    const dec = { kind: 'decimal', scale: 2 };
    const aggregateStruct = {
      commands: [{ name: 'Place', parameters: [
        { name: 'amount', resolvedType: dec }, { name: 'buyer', resolvedType: { kind: 'string' } }] }],
      events: [{ name: 'Placed', fields: [
        { name: 'amount', type: 'Decimal', resolvedType: dec },
        { name: 'total', type: 'Decimal', resolvedType: dec },
        { name: 'currency', type: 'String', resolvedType: { kind: 'string' }, source: 'const: "CNY"' },
        { name: 'explicit', type: 'Decimal', resolvedType: dec, source: 'cmd.amount' },
        { name: 'fromState', type: 'Decimal', resolvedType: dec, source: 'state.total' },
        { name: 'ctx', type: 'String', resolvedType: { kind: 'string' }, source: 'context' },
        { name: 'calc', type: 'Decimal', resolvedType: dec, source: 'derived' },
        { name: 'bogus', type: 'String', resolvedType: { kind: 'string' }, source: 'nowhere.fast' },
        { name: 'mystery', type: 'String', resolvedType: { kind: 'string' } },
      ] }],
      stateFields: [{ name: 'total', resolvedType: dec }],
    };
    const spec = { rules: [
      { id: 'R1', command: 'Place', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }] },
      { id: 'R2', command: 'Place', actions: [{ kind: 'emit', modality: 'SHALL NOT', event: 'Placed' }] },
      { id: 'R3', command: 'Missing', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }] },
      { id: 'R4', command: 'Place', actions: [{ kind: 'reject', modality: 'SHALL', code: 'X' }] },
    ] };
    const props = buildEventPropagations(spec, aggregateStruct);
    assert.equal(props.length, 1);
    assert.deepEqual([props[0].ruleId, props[0].command, props[0].event], ['R1', 'Place', 'Placed']);
    assert.deepEqual(props[0].bindings.map(b => [b.eventField, b.source, b.paramName, b.stateField]), [
      ['amount', '@PROPAGATED', 'amount', null],
      ['total', '@FROM_STATE', null, 'total'],
      ['currency', '@CONSTANT', null, null],
      ['explicit', '@PROPAGATED', 'amount', null],
      ['fromState', '@FROM_STATE', null, 'total'],
      ['ctx', '@CONTEXT', null, null],
      ['calc', 'derived', null, null],
      ['bogus', '@INVALID_SOURCE', null, null],
      ['mystery', 'derived', null, null],
    ]);
    assert.equal(props[0].bindings[2].constValue, 'CNY');
    assert.deepEqual(props[0].bindings[0].sourceType, dec);
    assert.deepEqual(buildEventPropagations(spec, null), []);
  });
});

// ---------- mutation-gate ----------
describe('mutation-gate killers', () => {
  test('prepareStandaloneKernelFiles: existing CommonTypes short-circuits, stub otherwise', () => {
    const dir = tmpDir();
    assert.deepEqual(prepareStandaloneKernelFiles(dir, ['/x/CommonTypes.scala']), []);
    assert.deepEqual(prepareStandaloneKernelFiles(dir, ['C:\\x\\CommonTypes.scala']), []);
    assert.equal(fs.existsSync(path.join(dir, '.truthsrc-standalone-kernel')), false);
    const stubs = prepareStandaloneKernelFiles(dir, ['/x/Order.scala']);
    assert.equal(stubs.length, 1);
    assert.equal(path.basename(stubs[0]), '_CommonKernelStub.scala');
    const text = fs.readFileSync(stubs[0], 'utf8');
    assert.equal(text.split('\n')[0], 'package net.imadz.common');
    assert.equal(text.split('\n')[2], 'trait CborSerializable');
    const custom = prepareStandaloneKernelFiles(dir, [],
      { organization: 'com.acme', packagePrefix: 'com.acme' });
    assert.equal(fs.readFileSync(custom[0], 'utf8').split('\n')[0], 'package com.acme.common');
  });

  test('runDomainMutationGate empty root: all suites skipped, exact envelope', () => {
    const dir = tmpDir();
    const res = runDomainMutationGate({ rootDir: dir, targets: [] });
    assert.deepEqual(res, {
      enabled: true, passed: true, minKillRate: 100,
      ts: { skipped: true, passed: true, total: 0, killed: 0, survived: [], killRate: 100 },
      scala: { skipped: true, passed: true, total: 0, killed: 0, survived: [], killRate: 100 },
      handwritten: { skipped: true, passed: true, total: 0, killed: 0, survived: [], killRate: 100 },
      errors: [],
    });
    const withHw = runDomainMutationGate({
      rootDir: dir, targets: ['scala'], includeHandwritten: true,
      minKillRate: 90, minHandwrittenKillRate: 80,
    });
    assert.equal(withHw.passed, true);
    assert.equal(withHw.minKillRate, 90);
    assert.equal(withHw.minHandwrittenKillRate, 80);
    assert.equal(withHw.ts.skipped, true);
    assert.equal(withHw.scala.skipped, true);
    assert.equal(withHw.handwritten.skipped, true);
    assert.deepEqual(withHw.errors, []);
  });
});

// ---------- compiler / init ----------
describe('compiler and init killers', () => {
  test('compileCanonicalV2 requires structures/specs source exact errors', () => {
    assert.throws(() => compileCanonicalV2({}),
      { message: 'compileCanonicalV2 requires structuresDir or truthRoot' });
    assert.throws(() => compileCanonicalV2({ structuresDir: '/tmp' }),
      { message: 'compileCanonicalV2 requires specsPath or truthRoot' });
    assert.throws(() => compileCanonicalV2({ specsPath: '/tmp' }),
      { message: 'compileCanonicalV2 requires structuresDir or truthRoot' });
  });

  test('initV2Project skipCompile scaffold exact summary and project config', () => {
    const dir = path.join(tmpDir(), 'My Shop!');
    const summary = initV2Project({
      targetDir: dir, context: 'Order Core', targets: ['typescript'],
      packageName: 'com.acme.shop', skipCompile: true, initHooks: false,
    });
    assert.deepEqual(summary, {
      schemaVersion: 'co-arising.init-v2/v1',
      rootDir: dir,
      system: 'my-shop',
      context: 'order-core',
      targets: ['typescript'],
      packageName: 'com.acme.shop',
      projectFile: path.join(dir, 'truthsrc.v2.json'),
      compiled: null,
      emittedTests: 0,
      hooks: [],
      nextCommand: `truthsrc check-v2 --root ${dir} --format human`,
    });
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'truthsrc.v2.json'), 'utf8'));
    assert.deepEqual(config, {
      schemaVersion: 'co-arising.project/v2',
      system: 'my-shop',
      context: 'order-core',
      structures: 'truth/order-core/structures',
      behaviors: 'truth/order-core/behaviors',
      bindings: 'truth/order-core/bindings',
      effectBinding: 'truth/order-core/bindings/order-core-effects.yaml',
      coverageManifest: 'governance/coverage-manifest.json',
      canonicalOut: '.truthsrc/canonical-v2.json',
      dbOut: '.truthsrc/knowledge.sqlite',
      targets: ['typescript'],
      packageName: 'com.acme.shop',
    });
    for (const rel of [
      'truth/order-core/structures/order-core.yaml',
      'truth/order-core/behaviors/domain/quota-bucket-reserve.ears',
      'truth/order-core/behaviors/application/quota-intake.story.ears',
      'truth/order-core/bindings/order-core-effects.yaml',
      'governance/coverage-manifest.json',
    ]) {
      assert.equal(fs.existsSync(path.join(dir, rel)), true, rel);
    }
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'governance/coverage-manifest.json'), 'utf8'));
    assert.equal(manifest.schemaVersion, 'co-arising.coverage-manifest/v2');
    assert.deepEqual(manifest.governedRoots, [
      { root: 'generated-scaffold/ts', extensions: ['.ts'] },
      { root: 'handwritten', extensions: ['.ts'] },
    ]);
    // non-empty dir without force refuses, with force overwrites
    assert.throws(() => initV2Project({ targetDir: dir, skipCompile: true, initHooks: false }), {
      message: `V2_INIT_DIR_NOT_EMPTY: directory "${dir}" already exists and is not empty (pass --force to overwrite)`,
    });
    const forced = initV2Project({
      targetDir: dir, context: 'Order Core', targets: ['typescript'],
      skipCompile: true, initHooks: false, force: true,
    });
    assert.equal(forced.context, 'order-core');
  });

  test('initV2Project slug fallbacks and scala governed roots', () => {
    const dir = path.join(tmpDir(), '!!!');
    const summary = initV2Project({
      targetDir: dir, system: '!!!', context: '!!!', targets: ['scala'],
      skipCompile: true, initHooks: false,
    });
    assert.equal(summary.system, 'starter-lab');
    assert.equal(summary.context, 'core');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'governance/coverage-manifest.json'), 'utf8'));
    assert.deepEqual(manifest.governedRoots, [
      { root: 'generated-scaffold/scala', extensions: ['.scala'] },
      { root: 'handwritten/scala', extensions: ['.scala'] },
    ]);
    // hidden-only existing dir is writable without force
    const hidden = path.join(tmpDir(), 'hidden-only');
    fs.mkdirSync(path.join(hidden, '.git'), { recursive: true });
    const ok = initV2Project({ targetDir: hidden, skipCompile: true, initHooks: false });
    assert.equal(ok.rootDir, hidden);
  });
});
