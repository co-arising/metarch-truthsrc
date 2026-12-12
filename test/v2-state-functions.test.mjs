// State derived functions + per-currency account conservation
// (Barry 2026-12-12). The truth slot aggregates[].stateFunctions[]
// declares pure derived quantities over aggregate state; one
// expression, three consumers (Z3 inline expansion, runtime axiom
// check, generated Scala pure function) so they cannot drift.
// Acceptance case: totalEquity(ccy) = balance[ccy] +
// sum(transferOut.values.amount where currency == ccy), conserved
// against the stored totalBalance[ccy] on every slice.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { scalaStrictCodegenPlugin } from '../lib/v2/targets/scala-play/scala-domain.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sampleTruth = path.join(here, '..', 'saga-sample', 'truth');

// Copy the saga-sample truth into a temp dir, optionally mutating the
// model YAML text and/or one ears file, then compile it.
function compileSample({ model = null, ears = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-functions-'));
  try {
    fs.cpSync(sampleTruth, path.join(dir, 'truth'), { recursive: true });
    if (model) {
      const modelPath = path.join(dir, 'truth', 'structures', 'model.yaml');
      fs.writeFileSync(modelPath, model(fs.readFileSync(modelPath, 'utf8')));
    }
    for (const [name, mutate] of Object.entries(ears)) {
      const earsPath = path.join(dir, 'truth', 'behaviors', 'domain', name);
      fs.writeFileSync(earsPath, mutate(fs.readFileSync(earsPath, 'utf8')));
    }
    return compileCanonicalV2({
      structuresDir: path.join(dir, 'truth', 'structures'),
      specsPath: path.join(dir, 'truth', 'behaviors'),
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const errors = res => res.diagnostics.filter(d => d.severity === 'error');
const codes = res => errors(res).map(d => d.code);

describe('stateFunctions slot + conservation (sample truth)', () => {
  test('sample compiles: six slices pass the Z3 invariant gate with full per-currency conservation', () => {
    const res = compileSample();
    assert.equal(res.passed, true, JSON.stringify(errors(res), null, 2));
    const agg = res.canonical.structures.aggregates.find(a => a.name === 'Account');
    const fn = (agg.stateFunctions ?? []).find(f => f.name === 'totalEquity');
    assert.ok(fn, 'canonical carries aggregates[].stateFunctions');
    assert.deepEqual(fn.params.map(p => [p.name, p.resolvedType.kind]), [['ccy', 'string']]);
    assert.equal(fn.returnsResolvedType.kind, 'int');
    assert.equal(fn.expr.kind, 'arith');
    assert.equal(fn.ruleRef, 'IR-ACCOUNT-CONSERVATION-001');
    // balance/totalBalance are per-currency maps seeded with CNY 1000.
    const balance = agg.stateFields.find(f => f.name === 'balance');
    assert.equal(balance.resolvedType.kind, 'map');
    assert.deepEqual(balance.defaultValue, { CNY: 1000 });
    assert.ok(agg.stateFields.some(f => f.name === 'totalBalance'));
  });

  test('wrong conservation (totalEquity omits reservations) is caught by Z3 as a sat counterexample', () => {
    const res = compileSample({
      model: text => text.replace(
        'account.balance[ccy] + sum(account.transferOut.values.amount where currency == ccy)',
        'account.balance[ccy]'),
    });
    assert.equal(res.passed, false);
    assert.ok(codes(res).includes('V2_SMT_GATE_FAILED'), codes(res).join(','));
  });

  test('wrong fold (commit-out forgets totalBalance) is caught by Z3', () => {
    const res = compileSample({
      ears: {
        'commit-out.ears': text => text.replace(
          /.*totalBalance.*\n/u, ''),
      },
    });
    assert.equal(res.passed, false);
    assert.ok(codes(res).includes('V2_SMT_GATE_FAILED'), codes(res).join(','));
  });

  test('unknown call in an invariant axiom fails closed', () => {
    const res = compileSample({
      ears: {
        'reserve.ears': text => text.replace(
          'totalEquity(ccy)', 'totalEquitee(ccy)'),
      },
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).some(d => /totalEquitee/u.test(d.message)), JSON.stringify(errors(res)));
  });

  test('unknown call inside a stateFunction body fails closed', () => {
    const res = compileSample({
      model: text => text.replace(
        'sum(account.transferOut.values.amount where currency == ccy)',
        'sumReservations(ccy)'),
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).some(d => /sumReservations/u.test(d.message)), JSON.stringify(errors(res)));
  });

  test('sum over a whole record map (no projection) fails closed instead of silently typing decimal', () => {
    const res = compileSample({
      model: text => text.replace(
        'sum(account.transferOut.values.amount where currency == ccy)',
        'sum(account.transferOut)'),
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).some(d => /sum/u.test(d.message)), JSON.stringify(errors(res)));
  });

  test('sum over a non-numeric projection fails closed', () => {
    const res = compileSample({
      model: text => text.replace(
        'sum(account.transferOut.values.amount where currency == ccy)',
        'sum(account.transferOut.values.counterparty where currency == ccy)'),
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).length > 0, JSON.stringify(errors(res)));
  });

  test('stateFunction call cycle fails closed', () => {
    const res = compileSample({
      model: text => text.replace(
        'expr: "account.balance[ccy] + sum(account.transferOut.values.amount where currency == ccy)"',
        'expr: "totalEquity(ccy)"'),
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).some(d => /cycle|recursive|itself/iu.test(d.message)), JSON.stringify(errors(res)));
  });

  test('stateFunction name colliding with a state field fails closed', () => {
    const res = compileSample({
      model: text => text.replace('- name: totalEquity', '- name: balance'),
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).some(d => /balance/u.test(d.message)), JSON.stringify(errors(res)));
  });

  test('unregistered ruleRef fails closed', () => {
    const res = compileSample({
      model: text => text.replace(
        'ruleRef: IR-ACCOUNT-CONSERVATION-001', 'ruleRef: IR-NOPE-999'),
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).some(d => /IR-NOPE-999/u.test(d.message)), JSON.stringify(errors(res)));
  });

  test('host computation inside a stateFunction body fails closed (no black box in invariants)', () => {
    const res = compileSample({
      model: text => text.replace(
        'account.balance[ccy] + sum(account.transferOut.values.amount where currency == ccy)',
        '@host(totalEquity, ccy)'),
    });
    assert.equal(res.passed, false);
    assert.ok(errors(res).length > 0, JSON.stringify(errors(res)));
  });

  test('generated Scala: AccountStateFunctions pure function + axiom call site', () => {
    const res = compileSample();
    assert.equal(res.passed, true, JSON.stringify(errors(res), null, 2));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-functions-gen-'));
    try {
      scalaStrictCodegenPlugin.generate(res.canonical, {
        outDir, packageName: 'example.transfer',
      });
      const fnFile = path.join(outDir,
        'generated-scaffold/scala/example/transfer/domain/entities/AccountStateFunctions.scala');
      const fnScala = fs.readFileSync(fnFile, 'utf8');
      assert.match(fnScala, /object AccountStateFunctions/u);
      assert.match(fnScala, /def totalEquity\(state: State, ccy: String\): Long/u);
      assert.match(fnScala, /state\.transferOut\.values\.filter\(.*\.currency == ccy\)\.foldLeft\(0L\)/u);
      assert.doesNotMatch(fnScala, /TxContext/u);
      const axioms = fs.readFileSync(path.join(outDir,
        'generated-scaffold/scala/example/transfer/domain/entities/AccountAxioms.scala'), 'utf8');
      assert.match(axioms, /AccountStateFunctions\.totalEquity\(state, ccy\)/u);
      assert.match(axioms, /state\.totalBalance\.keys\.exists\(ccy =>/u);
      const entity = fs.readFileSync(path.join(outDir,
        'generated-scaffold/scala/example/transfer/domain/entities/AccountEntity.scala'), 'utf8');
      assert.match(entity, /balance: Map\[String, Long\]/u);
      assert.match(entity, /Map\("CNY" -> 1000L\)/u);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
