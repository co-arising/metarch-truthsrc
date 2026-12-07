import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNominalIndex } from '../lib/v2/codegen/scala-type-system.mjs';
import {
  generateExternOutcomeScala,
  hasAnyTypedExternContract,
  renderScalaExternOutcomeLiteral,
  renderScalaTypedSampleValue,
  renderStrictExternParamSig,
  renderStrictExternReturnSig,
  v1ScalaTypeString,
} from '../lib/v2/targets/scala-play/scala-domain/_internal/extern-contracts.mjs';
import { syncMissingScalaMethods } from '../lib/v2/targets/scala-play/scala-domain/_internal/cloze-sync.mjs';

const CANONICAL = {
  structures: {
    exactTypes: [
      { name: 'Money', form: 'unit-decimal', amountField: 'amt', unitField: 'ccy', units: ['USD', 'CNY'] },
      { name: 'Rate', form: 'decimal', amountField: 'pct' },
      { name: 'DefaultMoney', form: 'unit-decimal' },
      { name: 'DefaultRate', form: 'decimal' },
    ],
    valueObjects: [
      {
        name: 'QuoteVo',
        subpackage: 'domain.values',
        fields: [
          { name: 'price', resolvedType: { kind: 'record', typeName: 'Money' } },
          { name: 'code', resolvedType: { kind: 'string', enumValues: ['A', 'B'] } },
        ],
      },
      { name: 'EmptyVo' },
    ],
    externContracts: [
      {
        name: 'checkBool',
        returnsResolvedType: { kind: 'bool' },
        params: [{ name: 'id', resolvedType: { kind: 'string' } }],
      },
      {
        name: 'fetchQuote',
        returnsResolvedType: { kind: 'record', typeName: 'QuoteVo' },
        params: [
          { name: 'reqId', resolvedType: { kind: 'string' } },
          { name: 'limit', resolvedType: { kind: 'int' } },
        ],
      },
      {
        name: 'fetchOptMoney',
        returnsResolvedType: { kind: 'optional', element: { kind: 'record', typeName: 'Money' } },
      },
      {
        name: 'fetchMapRates',
        returnsResolvedType: { kind: 'map', key: { kind: 'string' }, value: { kind: 'record', typeName: 'Rate' } },
      },
      {
        name: 'fetchSeqInt',
        returnsResolvedType: { kind: 'sequence', element: { kind: 'int' } },
      },
    ],
  },
};

describe('scala-domain _internal deep modules (#19 Stage 3B)', () => {
  it('extern-contracts.mjs renders v1 Scala types, ExternOutcome, signatures, and typed sample values across all branches', () => {
    const nominalIdx = buildNominalIndex(CANONICAL);
    assert.equal(v1ScalaTypeString(null, 'demo', nominalIdx), 'String');
    assert.equal(v1ScalaTypeString({ kind: 'int' }, 'demo', nominalIdx), 'Long');
    assert.equal(v1ScalaTypeString({ kind: 'bool' }, 'demo', nominalIdx), 'Boolean');
    assert.equal(v1ScalaTypeString({ kind: 'string' }, 'demo', nominalIdx), 'String');
    assert.equal(v1ScalaTypeString({ kind: 'decimal' }, 'demo', nominalIdx), 'BigDecimal');
    assert.equal(v1ScalaTypeString({ kind: 'optional', element: { kind: 'int' } }, 'demo', nominalIdx), 'Option[Long]');
    assert.equal(v1ScalaTypeString({ kind: 'sequence', element: { kind: 'string' } }, 'demo', nominalIdx), 'Vector[String]');
    assert.equal(v1ScalaTypeString({ kind: 'map', value: { kind: 'decimal' } }, 'demo', nominalIdx), 'Map[String, BigDecimal]');
    assert.equal(v1ScalaTypeString({ kind: 'record', typeName: 'Money' }, 'demo', nominalIdx), 'demo.domain.values.Money');
    assert.equal(v1ScalaTypeString({ kind: 'record', typeName: 'QuoteVo' }, 'demo', nominalIdx), 'demo.domain.values.QuoteVo');
    assert.equal(v1ScalaTypeString({ kind: 'record', typeName: 'UnknownRec' }, 'demo', nominalIdx), 'String');
    assert.equal(v1ScalaTypeString({ kind: 'unknown-kind' }, 'demo', nominalIdx), 'String');

    assert.equal(hasAnyTypedExternContract({}), false);
    assert.equal(hasAnyTypedExternContract({ structures: { externContracts: [{ name: 'b', returnsResolvedType: { kind: 'bool' } }] } }), false);
    assert.equal(hasAnyTypedExternContract(CANONICAL), true);

    const outcomeSrc = generateExternOutcomeScala('demo.pkg');
    assert.match(outcomeSrc, /package demo\.pkg\.application\.toolgates/u);
    assert.match(outcomeSrc, /sealed trait ExternOutcome\[\+T\]/u);

    const boolRet = renderStrictExternReturnSig({ name: 'checkBool' }, CANONICAL, 'demo');
    assert.equal(boolRet.isTyped, false);
    assert.equal(boolRet.returnScalaType, 'Boolean');
    assert.equal(boolRet.usesNominalValue, false);
    assert.equal(boolRet.contract.name, 'checkBool');

    const missRet = renderStrictExternReturnSig({ name: 'missing' }, CANONICAL, 'demo');
    assert.equal(missRet.isTyped, false);
    assert.equal(missRet.contract, null);

    const fallbackExtRet = renderStrictExternReturnSig({ name: 'inline', returnsResolvedType: { kind: 'int' } }, {}, 'demo');
    assert.equal(fallbackExtRet.isTyped, true);
    assert.equal(fallbackExtRet.returnScalaType, 'ExternOutcome[Long]');
    assert.equal(fallbackExtRet.usesNominalValue, false);

    const voRet = renderStrictExternReturnSig({ name: 'fetchQuote' }, CANONICAL, 'demo');
    assert.equal(voRet.isTyped, true);
    assert.equal(voRet.returnScalaType, 'ExternOutcome[demo.domain.values.QuoteVo]');
    assert.equal(voRet.usesNominalValue, true);

    const optRet = renderStrictExternReturnSig({ name: 'fetchOptMoney' }, CANONICAL, 'demo');
    assert.equal(optRet.usesNominalValue, true);
    const mapRet = renderStrictExternReturnSig({ name: 'fetchMapRates' }, CANONICAL, 'demo');
    assert.equal(mapRet.usesNominalValue, true);
    const seqRet = renderStrictExternReturnSig({ name: 'fetchSeqInt' }, CANONICAL, 'demo');
    assert.equal(seqRet.usesNominalValue, false);

    // Typed sample rendering across scalar, exact, record, optional, sequence, map, unknown
    assert.equal(renderScalaTypedSampleValue(undefined, null, nominalIdx, 'demo', 'x'), '"sample-x"');
    assert.equal(renderScalaTypedSampleValue('hi', null, nominalIdx, 'demo', { fieldHint: 'y' }), '"hi"');
    assert.equal(renderScalaTypedSampleValue('42.9', { kind: 'int' }, nominalIdx, 'demo'), '42L');
    assert.equal(renderScalaTypedSampleValue('nan', { kind: 'int' }, nominalIdx, 'demo'), '100L');
    assert.equal(renderScalaTypedSampleValue(null, { kind: 'int' }, nominalIdx, 'demo'), '100L');
    assert.equal(renderScalaTypedSampleValue(undefined, { kind: 'bool' }, nominalIdx, 'demo'), 'true');
    assert.equal(renderScalaTypedSampleValue(false, { kind: 'bool' }, nominalIdx, 'demo'), 'false');
    assert.equal(renderScalaTypedSampleValue(true, { kind: 'bool' }, nominalIdx, 'demo'), 'true');
    assert.equal(renderScalaTypedSampleValue('abc', { kind: 'string' }, nominalIdx, 'demo'), '"abc"');
    assert.equal(renderScalaTypedSampleValue('', { kind: 'string', enumValues: ['E1'] }, nominalIdx, 'demo'), '"E1"');
    assert.equal(renderScalaTypedSampleValue(null, { kind: 'string' }, nominalIdx, 'demo', 'fld'), '"sample-fld"');
    assert.equal(renderScalaTypedSampleValue('12.34', { kind: 'decimal' }, nominalIdx, 'demo'), 'BigDecimal("12.34")');
    assert.equal(renderScalaTypedSampleValue(null, { kind: 'decimal' }, nominalIdx, 'demo'), 'BigDecimal("100.00")');

    assert.equal(renderScalaTypedSampleValue(null, { kind: 'optional', element: { kind: 'int' } }, nominalIdx, 'demo'), 'None');
    assert.equal(renderScalaTypedSampleValue(5, { kind: 'optional', element: { kind: 'int' } }, nominalIdx, 'demo'), 'Some(5L)');
    assert.equal(renderScalaTypedSampleValue([], { kind: 'sequence', element: { kind: 'int' } }, nominalIdx, 'demo'), 'Vector.empty[Long]');
    assert.equal(renderScalaTypedSampleValue([1, 2], { kind: 'sequence', element: { kind: 'int' } }, nominalIdx, 'demo'), 'Vector(1L, 2L)');
    assert.equal(renderScalaTypedSampleValue({}, { kind: 'map', value: { kind: 'int' } }, nominalIdx, 'demo'), 'Map.empty[String, Long]');
    assert.equal(renderScalaTypedSampleValue({ a: 3 }, { kind: 'map', value: { kind: 'int' } }, nominalIdx, 'demo'), 'Map("a" -> 3L)');

    assert.equal(
      renderScalaTypedSampleValue({ amt: '9.50', ccy: 'EUR' }, { kind: 'record', typeName: 'Money' }, nominalIdx, 'demo'),
      'demo.domain.values.Money.create(BigDecimal("9.50"), "EUR").toOption.get',
    );
    assert.equal(
      renderScalaTypedSampleValue('7.00', { kind: 'record', typeName: 'Money' }, nominalIdx, 'demo'),
      'demo.domain.values.Money.create(BigDecimal("7.00"), "USD").toOption.get',
    );
    assert.equal(
      renderScalaTypedSampleValue(undefined, { kind: 'record', typeName: 'DefaultMoney' }, nominalIdx, 'demo'),
      'demo.domain.values.DefaultMoney.create(BigDecimal("100.00"), "CNY").toOption.get',
    );
    assert.equal(
      renderScalaTypedSampleValue({ pct: '0.05' }, { kind: 'record', typeName: 'Rate' }, nominalIdx, 'demo'),
      'demo.domain.values.Rate.create(BigDecimal("0.05")).toOption.get',
    );
    assert.equal(
      renderScalaTypedSampleValue(undefined, { kind: 'record', typeName: 'DefaultRate' }, nominalIdx, 'demo'),
      'demo.domain.values.DefaultRate.create(BigDecimal("100.00")).toOption.get',
    );
    assert.equal(
      renderScalaTypedSampleValue({ price: { amt: '5.00', ccy: 'USD' }, code: 'B' }, { kind: 'record', typeName: 'QuoteVo' }, nominalIdx, 'demo'),
      'demo.domain.values.QuoteVo(demo.domain.values.Money.create(BigDecimal("5.00"), "USD").toOption.get, "B")',
    );
    assert.equal(
      renderScalaTypedSampleValue(null, { kind: 'record', typeName: 'EmptyVo' }, nominalIdx, 'demo'),
      'demo.domain.values.EmptyVo()',
    );
    assert.equal(
      renderScalaTypedSampleValue({}, { kind: 'record', typeName: 'UnknownVo' }, nominalIdx, 'demo'),
      'Map.empty[String, Any]',
    );
    assert.equal(renderScalaTypedSampleValue('z', { kind: 'weird' }, nominalIdx, 'demo', 'w'), '"z"');

    // Extern outcome witness literals
    assert.equal(
      renderScalaExternOutcomeLiteral({ __externOutcome: true, outcome: 'rejected', code: 'DENY' }, { kind: 'int' }, CANONICAL, 'demo'),
      'ExternOutcome.Rejected("DENY", "witness")',
    );
    assert.equal(
      renderScalaExternOutcomeLiteral({ __externOutcome: true, outcome: 'rejected' }, { kind: 'int' }, CANONICAL, 'demo'),
      'ExternOutcome.Rejected("EXTERN_REJECTED", "witness")',
    );
    assert.equal(
      renderScalaExternOutcomeLiteral({ __externOutcome: true, outcome: 'unknown' }, { kind: 'int' }, CANONICAL, 'demo'),
      'ExternOutcome.Unknown("witness_unknown")',
    );
    assert.equal(
      renderScalaExternOutcomeLiteral({ __externOutcome: true, value: 9 }, { kind: 'int' }, CANONICAL, 'demo'),
      'ExternOutcome.Ok(9L)',
    );
    assert.equal(
      renderScalaExternOutcomeLiteral({ __externOutcome: true, fields: { code: 'A' } }, { kind: 'record', typeName: 'QuoteVo' }, CANONICAL, 'demo'),
      'ExternOutcome.Ok(demo.domain.values.QuoteVo(demo.domain.values.Money.create(BigDecimal("100.00"), "USD").toOption.get, "A"))',
    );
    assert.equal(
      renderScalaExternOutcomeLiteral(null, { kind: 'int' }, CANONICAL, 'demo'),
      'ExternOutcome.Ok(100L)',
    );

    // Param signature resolution (by name, by index, and fallback Any)
    const sig = renderStrictExternParamSig({ name: 'fetchQuote', params: ['reqId', 'positionalLimit', 'extra'] }, CANONICAL, 'demo');
    assert.equal(sig.signature, 'reqId: String, positionalLimit: Long, extra: Any');
    assert.deepEqual(sig.fallbackParams, ['extra']);
    assert.equal(sig.hasFallback, true);
    assert.equal(sig.contract.name, 'fetchQuote');

    const sigMatched = renderStrictExternParamSig({ name: 'checkBool', params: ['id'] }, CANONICAL, 'demo');
    assert.equal(sigMatched.signature, 'id: String');
    assert.equal(sigMatched.hasFallback, false);
  });

  it('cloze-sync.mjs appends only missing methods, ignores commented defs, and rejects invalid/missing files', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-cloze-sync-'));
    try {
      const missingPath = join(tmp, 'Nope.scala');
      assert.deepEqual(syncMissingScalaMethods(missingPath, [{ name: 'a', snippet: '  def a = 1' }]), { synced: false, addedMethods: [] });

      const f = join(tmp, 'Svc.scala');
      writeFileSync(f, 'object Svc {\n  // def ghost(): Int = 0\n  def keep(): Int = 1\n}\n', 'utf8');
      assert.deepEqual(syncMissingScalaMethods(f, []), { synced: false, addedMethods: [] });
      assert.deepEqual(syncMissingScalaMethods(f, null), { synced: false, addedMethods: [] });
      assert.deepEqual(syncMissingScalaMethods(f, [{ name: 'keep', snippet: '  def keep(): Int = 2' }]), { synced: false, addedMethods: [] });

      const res = syncMissingScalaMethods(f, [
        { name: 'keep', snippet: '  def keep(): Int = 2' },
        { name: 'ghost', snippet: '  def ghost(): Int = 3' },
      ]);
      assert.deepEqual(res, { synced: true, addedMethods: ['ghost'] });
      const updated = readFileSync(f, 'utf8');
      assert.match(updated, /def keep\(\): Int = 1/u);
      assert.match(updated, /def ghost\(\): Int = 3/u);

      const noBrace = join(tmp, 'Broken.scala');
      writeFileSync(noBrace, 'object Broken\n', 'utf8');
      assert.deepEqual(syncMissingScalaMethods(noBrace, [{ name: 'x', snippet: '  def x = 1' }]), { synced: false, addedMethods: [] });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
