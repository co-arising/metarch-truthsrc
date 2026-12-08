import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compileAssignValScala,
  compileBoolScala,
  compilePathScala,
  compileValScala,
  defaultScalaFallbackForType,
  findMapIndexVar,
  scalaDefaultOf,
  scalaTypeOf,
} from '../lib/v2/codegen/scala/_internal/expr.mjs';
import {
  renderNestedBoxConverterMethods,
  toConverterTypeInfo,
  toProtoFieldSpec,
  toProtoOneofSnake,
  toProtoScalaName,
  toSnake,
} from '../lib/v2/targets/scala-play/block-c-persistence/_internal/proto-types.mjs';
import {
  buildTestIrV2,
  checkPathLayerConstraint,
  extractRulePostAssignments,
  toSlug,
} from '../lib/v2/compiler/_internal/spec-checks.mjs';
import {
  findBlockEndFromAnchor,
  findEarsHeaderSpan,
  findEarsRuleSpan,
  findNestedYamlSpan,
  findYamlDeclSpan,
  parseKnowledgeAnchorToNodeId,
} from '../lib/v2/locate-v2/_internal/spans.mjs';

describe('OPT-C2 codegen, compiler, persistence & span helpers fast unit tests', () => {
  it('covers codegen/scala/_internal/expr across types, defaults, paths, numbers, assignments, and booleans', () => {
    assert.equal(scalaTypeOf({ kind: 'int' }), 'Long');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'optional', element: { kind: 'int' } }, defaultValue: null }), 'None');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'optional', element: { kind: 'int' } }, defaultValue: 'null' }), 'None');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'optional', element: { kind: 'int' } }, defaultValue: 'none' }), 'None');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'optional', element: { kind: 'int' } }, defaultValue: 5 }), 'Some(5L)');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'map', value: { kind: 'int' } }, defaultValue: [] }), 'Map.empty[String, Long]');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'decimal' }, defaultValue: '1.50' }), 'BigDecimal("1.50")');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'int' }, defaultValue: 7 }), '7L');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'string' }, defaultValue: 'ok' }), '"ok"');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'bool' } }), 'false');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'string' } }), '""');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'decimal' } }), 'BigDecimal("0.00")');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'map', value: { kind: 'string' } } }), 'Map.empty[String, String]');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'optional', element: { kind: 'string' } } }), 'None');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'sequence', element: { kind: 'int' } } }), 'Seq.empty');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'record', typeName: 'Pair', fields: { a: { kind: 'int' }, b: { kind: 'string' } } } }), 'Pair(0L, "")');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'record', typeName: 'Empty' } }), 'Empty()');
    assert.equal(scalaDefaultOf({ resolvedType: { kind: 'unknown' } }), '""');

    assert.equal(defaultScalaFallbackForType(null), '""');
    assert.equal(defaultScalaFallbackForType({ kind: 'int' }), '0L');
    assert.equal(defaultScalaFallbackForType({ kind: 'decimal' }), 'BigDecimal("0")');
    assert.equal(defaultScalaFallbackForType({ kind: 'bool' }), 'false');
    assert.equal(defaultScalaFallbackForType({ kind: 'string' }), '""');
    assert.equal(defaultScalaFallbackForType({ kind: 'optional' }), 'None');
    assert.equal(defaultScalaFallbackForType({ kind: 'sequence' }), 'Seq.empty');
    assert.equal(defaultScalaFallbackForType({ kind: 'map' }), 'Map.empty');
    assert.equal(defaultScalaFallbackForType({ kind: 'other' }), '""');

    const env = {
      aliases: new Set(['state', 'order']),
      stateTypes: new Map([
        ['count', { kind: 'int' }],
        ['optInt', { kind: 'optional', element: { kind: 'int' } }],
        ['optDec', { kind: 'optional', element: { kind: 'decimal' } }],
        ['optStr', { kind: 'optional', element: { kind: 'string' } }],
        ['decMap', { kind: 'map', value: { kind: 'decimal' } }],
        ['intMap', { kind: 'map', value: { kind: 'int' } }],
        ['strMap', { kind: 'map', value: { kind: 'string' } }],
        ['rec', { kind: 'record', fields: { amt: { kind: 'decimal' } } }],
        ['items', { kind: 'sequence', element: { kind: 'decimal' } }],
      ]),
      paramTypes: new Map([
        ['qty', { kind: 'int' }],
        ['price', { kind: 'decimal' }],
        ['tag', { kind: 'string' }],
        ['optTag', { kind: 'optional', element: { kind: 'string' } }],
        ['recParam', { kind: 'record', fields: { k: { kind: 'int' } } }],
      ]),
      paramPrefix: 'cmd',
    };

    const mem = (o, f) => ({ kind: 'member', object: o, field: f });
    const v = name => ({ kind: 'var', name });
    const num = (value, scale = 0) => ({ kind: 'number', value, scale });

    assert.equal(compilePathScala(mem(v('order'), 'count'), env), 'state.count');
    assert.equal(compilePathScala(mem(v('recParam'), 'k'), env), 'cmd.recParam.k');
    assert.equal(compilePathScala(mem(v('recParam'), 'k'), { ...env, paramPrefix: '' }), 'recParam.k');
    assert.equal(compilePathScala({ kind: 'string', value: 'x' }, env), '""');

    assert.equal(compileValScala(null, env), '""');
    assert.equal(compileValScala({ kind: 'boolean', value: true }, env), 'true');
    assert.equal(compileValScala({ kind: 'boolean', value: false }, env), 'false');
    assert.equal(compileValScala({ kind: 'none' }, env), 'None');
    assert.equal(compileValScala({ kind: 'string', value: 'hi' }, env), '"hi"');
    assert.equal(compileValScala(num(5, 0), env), '5L');
    assert.equal(compileValScala(num('1.25', 2), env), 'BigDecimal("1.25")');
    assert.equal(compileValScala(v('qty'), env), 'cmd.qty');
    assert.equal(compileValScala(v('freeVar'), env), 'freeVar');
    assert.equal(compileValScala({ kind: 'index', collection: mem(v('order'), 'decMap'), index: v('tag') }, env), 'state.decMap.getOrElse(cmd.tag, BigDecimal("0"))');
    assert.equal(compileValScala({ kind: 'index', collection: mem(v('order'), 'intMap'), index: v('tag') }, env), 'state.intMap.getOrElse(cmd.tag, 0L)');
    assert.equal(compileValScala({ kind: 'index', collection: mem(v('order'), 'strMap'), index: v('tag') }, env), 'state.strMap.getOrElse(cmd.tag, "")');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: v('qty'), right: num(1, 0) }, env), '(cmd.qty + 1L)');
    assert.equal(compileValScala({ kind: 'neg', argument: v('qty') }, env), '(-(cmd.qty))');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'index', collection: mem(v('order'), 'intMap'), index: v('tag') }, right: num(2, 0) }, env), '(state.intMap.getOrElse(cmd.tag, 0L) + 2L)');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: mem(v('order'), 'optInt'), right: num(1, 0) }, env), '(state.optInt.getOrElse(0L) + 1L)');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: v('price'), right: num('1.00', 2) }, env), '(cmd.price + BigDecimal("1.00"))');
    assert.equal(compileValScala({ kind: 'neg', argument: v('price') }, env), '(-(cmd.price))');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'index', collection: mem(v('order'), 'intMap'), index: v('tag') }, right: v('price') }, env), '(BigDecimal(state.intMap.getOrElse(cmd.tag, 0L)) + cmd.price)');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'index', collection: mem(v('order'), 'decMap'), index: v('tag') }, right: v('price') }, env), '(state.decMap.getOrElse(cmd.tag, BigDecimal("0")) + cmd.price)');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: mem(v('order'), 'optDec'), right: v('qty') }, env), '(state.optDec.getOrElse(BigDecimal("0")) + BigDecimal(cmd.qty))');
    assert.equal(compileValScala({ kind: 'call', name: 'count', args: [mem(v('order'), 'items')] }, env), 'state.items.size.toLong');
    assert.equal(compileValScala({ kind: 'call', name: 'len', args: [mem(v('order'), 'items')] }, env), 'state.items.size.toLong');
    assert.equal(compileValScala({ kind: 'call', name: 'sum', args: [mem(v('order'), 'items')] }, env), 'state.items.foldLeft(BigDecimal("0.00"))((a, b) => a + BigDecimal(b.toString))');
    assert.equal(compileValScala({ kind: 'call', name: 'helper', args: [v('tag')] }, env), 'helper(cmd.tag)');

    assert.equal(compileAssignValScala({ kind: 'none' }, { kind: 'int' }, env), 'None');
    assert.equal(compileAssignValScala(v('qty'), null, env), 'cmd.qty');
    assert.equal(compileAssignValScala(v('optTag'), { kind: 'optional', element: { kind: 'string' } }, env), 'cmd.optTag');
    assert.equal(compileAssignValScala(v('tag'), { kind: 'optional', element: { kind: 'string' } }, env), 'Some(cmd.tag)');
    assert.equal(compileAssignValScala(v('qty'), { kind: 'int' }, env), 'cmd.qty');
    assert.equal(compileAssignValScala(v('price'), { kind: 'int' }, env), '(cmd.price).toLong');
    assert.equal(compileAssignValScala({ kind: 'arith', op: '+', left: v('price'), right: num('1.5', 1) }, { kind: 'int' }, env), '((cmd.price + BigDecimal("1.5"))).toLong');
    assert.equal(compileAssignValScala({ kind: 'neg', argument: v('price') }, { kind: 'int' }, env), '((-(cmd.price))).toLong');
    assert.equal(compileAssignValScala(v('tag'), { kind: 'int' }, env), 'cmd.tag');
    assert.equal(compileAssignValScala(v('qty'), { kind: 'decimal' }, env), 'BigDecimal(cmd.qty)');
    assert.equal(compileAssignValScala(v('tag'), { kind: 'string' }, env), 'cmd.tag');

    // Kill isNumericExpr, isIntExprScala, compare optional-optional, and findMapIndexVar mutants
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'number', value: 3 }, right: { kind: 'number', value: 4, scale: 0 } }, env), '(3L + 4L)');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'number', value: '3.5', scale: 1 }, right: { kind: 'number', value: 1, scale: 0 } }, env), '(BigDecimal("3.5") + BigDecimal("1"))');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'call', name: 'count', args: [mem(v('order'), 'items')] }, right: num(1, 0) }, env), '(state.items.size.toLong + 1L)');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'call', name: 'len', args: [mem(v('order'), 'items')] }, right: num(1, 0) }, env), '(state.items.size.toLong + 1L)');
    assert.equal(compileValScala({ kind: 'arith', op: '+', left: { kind: 'call', name: 'helper', args: [v('tag')] }, right: num(1, 0) }, env), '(helper(cmd.tag) + BigDecimal("1"))');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: v('tag'), right: { kind: 'string', value: 'ok' } }, env), '(cmd.tag == "ok")');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: { kind: 'arith', op: '+', left: v('qty'), right: num(1, 0) }, right: v('qty') }, env), '((BigDecimal(cmd.qty) + BigDecimal("1")) == BigDecimal(cmd.qty))');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: { kind: 'neg', argument: v('qty') }, right: v('qty') }, env), '((-(BigDecimal(cmd.qty))) == BigDecimal(cmd.qty))');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: mem(v('order'), 'optStr'), right: v('optTag') }, env), '(state.optStr == cmd.optTag)');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: v('qty'), right: mem(v('order'), 'count') }, env), '(BigDecimal(cmd.qty) == BigDecimal(state.count))');
    assert.equal(findMapIndexVar({ kind: 'index', collection: mem(v('order'), 'intMap'), index: { kind: 'string', value: 'k' } }), null);

    assert.equal(compileBoolScala(null, env), 'true');
    assert.equal(compileBoolScala({ kind: 'boolean', value: false }, env), 'false');
    assert.equal(compileBoolScala({ kind: 'not', argument: { kind: 'boolean', value: true } }, env), '!(true)');
    assert.equal(compileBoolScala({ kind: 'binary', op: 'and', left: { kind: 'boolean', value: true }, right: { kind: 'boolean', value: false } }, env), '(true && false)');
    assert.equal(compileBoolScala({ kind: 'binary', op: 'or', left: { kind: 'boolean', value: true }, right: { kind: 'boolean', value: false } }, env), '(true || false)');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: v('optTag'), right: { kind: 'none' } }, env), '(cmd.optTag == None)');
    assert.equal(compileBoolScala({ kind: 'compare', op: '>=', left: mem(mem(v('order'), 'rec'), 'amt'), right: num(10, 0) }, env), '(state.rec.amt >= BigDecimal("10"))');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: mem(v('order'), 'optStr'), right: v('tag') }, env), '(state.optStr.getOrElse("") == cmd.tag)');
    assert.equal(compileBoolScala({ kind: 'compare', op: '==', left: v('tag'), right: v('optTag') }, env), '(cmd.tag == cmd.optTag.getOrElse(""))');
    assert.equal(compileBoolScala({
      kind: 'in',
      element: v('qty'),
      target: { kind: 'interval', min: num(1, 0), max: num(10, 0), leftInclusive: true, rightInclusive: false },
    }, env), '((BigDecimal(cmd.qty) >= BigDecimal("1")) && (BigDecimal(cmd.qty) < BigDecimal("10")))');
    assert.equal(compileBoolScala({
      kind: 'in',
      element: v('qty'),
      target: { kind: 'interval', min: num(1, 0), max: num(10, 0), leftInclusive: false, rightInclusive: true },
    }, env), '((BigDecimal(cmd.qty) > BigDecimal("1")) && (BigDecimal(cmd.qty) <= BigDecimal("10")))');
    assert.equal(compileBoolScala({
      kind: 'in',
      element: v('optTag'),
      target: { kind: 'set', elements: [{ kind: 'string', value: 'a' }] },
    }, env), 'Set("a").contains(cmd.optTag.getOrElse(""))');
    assert.equal(compileBoolScala({
      kind: 'in',
      element: v('tag'),
      target: mem(v('order'), 'strMap'),
    }, env), 'state.strMap.contains(cmd.tag)');
    assert.equal(compileBoolScala({ kind: 'emptiness', check: 'empty', target: mem(v('order'), 'items') }, env), 'state.items.isEmpty');
    assert.equal(compileBoolScala({ kind: 'emptiness', check: 'non-empty', target: mem(v('order'), 'items') }, env), 'state.items.nonEmpty');
    assert.equal(compileBoolScala({
      kind: 'quantifier',
      quantifier: 'forall',
      variable: 'qty',
      collection: mem(v('order'), 'items'),
      body: { kind: 'compare', op: '>', left: v('qty'), right: num(0, 0) },
    }, env), 'state.items.forall(qty => (qty > BigDecimal("0")))');
    assert.equal(compileBoolScala({
      kind: 'quantifier',
      quantifier: 'exists',
      variable: 'x',
      collection: mem(v('order'), 'items'),
      body: { kind: 'boolean', value: true },
    }, env), 'state.items.exists(x => true)');

    assert.equal(findMapIndexVar(null), null);
    assert.deepEqual(
      findMapIndexVar({ kind: 'compare', left: { kind: 'index', collection: mem(v('order'), 'intMap'), index: v('k') }, right: num(0, 0) }),
      { mapExpr: mem(v('order'), 'intMap'), indexVar: 'k' },
    );
  });

  it('covers block-c-persistence/_internal/proto-types nested container boxes and converters', () => {
    assert.equal(toSnake('P2bFlowConfirmed'), 'p2b_flow_confirmed');
    assert.equal(toProtoOneofSnake('UserQuotaReserved'), 'user_quota_reserved');
    assert.equal(toProtoScalaName('p2b_flow_id', false), 'p2BFlowId');
    assert.equal(toProtoScalaName('p2b_flow_id', true), 'P2BFlowId');
    assert.equal(toProtoScalaName('___', false), '___');

    const nominalIdx = { exactByName: new Map(), voByName: new Map([['Money', { name: 'Money' }]]) };
    const boxes = new Map();
    const moneyRt = { kind: 'record', typeName: 'Money' };
    const anonRecRt = { kind: 'record', typeName: 'Anon' };

    assert.deepEqual(toProtoFieldSpec('f', null, 1, nominalIdx), { modifier: '', type: 'string', name: 'f', number: 1 });
    assert.deepEqual(toProtoFieldSpec('n', { kind: 'int' }, 2, nominalIdx), { modifier: '', type: 'int64', name: 'n', number: 2 });
    assert.deepEqual(toProtoFieldSpec('b', { kind: 'bool' }, 3, nominalIdx), { modifier: '', type: 'bool', name: 'b', number: 3 });
    assert.deepEqual(toProtoFieldSpec('d', { kind: 'decimal' }, 4, nominalIdx), { modifier: '', type: 'string', name: 'd', number: 4 });
    assert.deepEqual(toProtoFieldSpec('m', moneyRt, 5, nominalIdx), { modifier: '', type: 'MoneyPO', name: 'm', number: 5 });
    assert.deepEqual(toProtoFieldSpec('a', anonRecRt, 6, nominalIdx), { modifier: '', type: 'string', name: 'a', number: 6 });
    assert.deepEqual(toProtoFieldSpec('x', { kind: 'other' }, 7, nominalIdx), { modifier: '', type: 'string', name: 'x', number: 7 });

    const nestedTypes = [
      { kind: 'sequence', element: { kind: 'optional', element: { kind: 'decimal' } } },
      { kind: 'optional', element: { kind: 'sequence', element: moneyRt } },
      { kind: 'map', value: { kind: 'map', value: { kind: 'int' } } },
      { kind: 'map', value: { kind: 'sequence', element: { kind: 'bool' } } },
      { kind: 'map', value: { kind: 'optional', element: { kind: 'string' } } },
      { kind: 'map', value: { kind: 'sequence', element: anonRecRt } },
      { kind: 'sequence', element: { kind: 'map', value: moneyRt } },
      { kind: 'sequence', element: { kind: 'map', value: { kind: 'decimal' } } },
      { kind: 'sequence', element: { kind: 'optional', element: moneyRt } },
      { kind: 'sequence', element: { kind: 'sequence', element: { kind: 'decimal' } } },
    ];
    for (let i = 0; i < nestedTypes.length; i += 1) {
      toProtoFieldSpec(`f${i}`, nestedTypes[i], i + 1, nominalIdx, boxes);
      toConverterTypeInfo(nestedTypes[i], nominalIdx, boxes);
    }
    assert.equal(boxes.size >= 8, true);
    assert.deepEqual(toConverterTypeInfo(null, nominalIdx), { kind: 'primitive', primitive: 'string' });
    assert.deepEqual(toConverterTypeInfo({ kind: 'other' }, nominalIdx), { kind: 'primitive', primitive: 'string' });
    assert.deepEqual(toConverterTypeInfo(moneyRt, nominalIdx), { kind: 'nominal', poName: 'MoneyPO', typeId: 'Money' });
    assert.deepEqual(toConverterTypeInfo(anonRecRt, nominalIdx), { kind: 'primitive', primitive: 'string' });

    const rendered = renderNestedBoxConverterMethods(boxes);
    assert.equal(rendered.includes('def encodeOptDecimalBoxPO(value: Option[BigDecimal]): pb.OptDecimalBoxPO = pb.OptDecimalBoxPO(value = value.map(_.bigDecimal.toPlainString))'), true);
    assert.equal(rendered.includes('def decodeOptDecimalBoxPO(value: pb.OptDecimalBoxPO): Option[BigDecimal] = value.value.map(BigDecimal(_))'), true);
    assert.equal(rendered.includes('def encodeOptStringBoxPO(value: Option[String]): pb.OptStringBoxPO = pb.OptStringBoxPO(value = value)'), true);
    assert.equal(rendered.includes('def decodeOptStringBoxPO(value: pb.OptStringBoxPO): Option[String] = value.value'), true);
    assert.equal(rendered.includes('def encodeSeqBoolBoxPO(value: Vector[Boolean]): pb.SeqBoolBoxPO = pb.SeqBoolBoxPO(items = value)'), true);
    assert.equal(rendered.includes('def decodeSeqBoolBoxPO(value: pb.SeqBoolBoxPO): Vector[Boolean] = value.items.toVector'), true);
    assert.equal(rendered.includes('def encodeSeqDecimalBoxPO(value: Vector[BigDecimal]): pb.SeqDecimalBoxPO = pb.SeqDecimalBoxPO(items = value.map(_.bigDecimal.toPlainString))'), true);
    assert.equal(rendered.includes('def decodeSeqDecimalBoxPO(value: pb.SeqDecimalBoxPO): Vector[BigDecimal] = value.items.map(BigDecimal(_)).toVector'), true);
    assert.equal(rendered.includes('def encodeSeqMoneyBoxPO(value: Vector[Money]): pb.SeqMoneyBoxPO = pb.SeqMoneyBoxPO(items = value.map(encodeMoneyPO))'), true);
    assert.equal(rendered.includes('def decodeSeqMoneyBoxPO(value: pb.SeqMoneyBoxPO): Vector[Money] = value.items.map(decodeMoneyPO).toVector'), true);
    assert.equal(rendered.includes('def encodeMapIntBoxPO(value: Map[String, Long]): pb.MapIntBoxPO = pb.MapIntBoxPO(entries = value)'), true);
    assert.equal(rendered.includes('def decodeMapIntBoxPO(value: pb.MapIntBoxPO): Map[String, Long] = value.entries'), true);
    assert.equal(rendered.includes('def encodeMapMoneyBoxPO(value: Map[String, Money]): pb.MapMoneyBoxPO = pb.MapMoneyBoxPO(entries = value.map { case (k, v) => k -> encodeMoneyPO(v) })'), true);
    assert.equal(rendered.includes('def decodeMapMoneyBoxPO(value: pb.MapMoneyBoxPO): Map[String, Money] = value.entries.map { case (k, v) => k -> decodeMoneyPO(v) }'), true);
    assert.equal(rendered.includes('def encodeMapDecimalBoxPO(value: Map[String, BigDecimal]): pb.MapDecimalBoxPO = pb.MapDecimalBoxPO(entries = value.map { case (k, v) => k -> v.bigDecimal.toPlainString })'), true);
    assert.equal(rendered.includes('def decodeMapDecimalBoxPO(value: pb.MapDecimalBoxPO): Map[String, BigDecimal] = value.entries.map { case (k, v) => k -> BigDecimal(v) }'), true);
  });

  it('covers compiler/_internal/spec-checks and locate-v2/_internal/spans', () => {
    assert.equal(toSlug('OrderItem.SubmitNow'), 'order-item-submit-now');
    const rule = {
      id: 'R1',
      pattern: 'event-driven',
      command: 'Submit',
      canonicalActions: [
        { kind: 'reject', modality: 'SHALL', code: 'BAD' },
        { kind: 'emit', modality: 'SHALL', event: 'Submitted' },
        { kind: 'transition', modality: 'SHALL', path: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'status' }, value: { kind: 'string', value: 'done' } },
        { kind: 'succeed-empty', modality: 'SHALL' },
        { kind: 'keep', modality: 'SHALL' },
        { kind: 'pin', modality: 'SHALL', artifact: 'PinA' },
        { kind: 'dispatch', modality: 'SHALL_NOT', target: 'Agg.Cmd' },
        { kind: 'respond', modality: 'SHALL', response: 'Ack' },
        { kind: 'expose', modality: 'SHALL', view: 'v1' },
        { kind: 'custom', modality: 'SHALL' },
      ],
      actions: [],
      post: [{ canonicalTarget: { segments: ['state', 'x'], index: null }, canonicalValue: { kind: 'number', value: 1 } }],
    };
    rule.actions = rule.canonicalActions;
    const posts = extractRulePostAssignments(rule);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0].target.segments, ['state', 'status']);
    assert.equal(posts[0].source, 'transition');
    assert.equal(posts[1].source, 'post');

    const testIr = buildTestIrV2(
      { target: 'Order.Submit', kind: 'slice', layer: 'domain', canonicalSha256: 'sha1', rules: [rule] },
      { solver: 'z3', logic: 'QF_NIA', bmc: { properties: [{ id: 'BMC-1', description: 'safe', setterRuleId: 'R1', consumerRuleId: 'R2', steps: 4, status: 'unsat', passed: true }] } },
      { byRuleId: new Map() },
      { sourceFile: 'order.ears', sourceText: 'slice Order.Submit' },
    );
    assert.equal(testIr.scenarios.length, 2);
    assert.equal(testIr.scenarios[0].tags.includes('@z3-witness:QF_NIA'), true);
    assert.match(testIr.scenarios[0].examples[0].outcome, /reject BAD and emit Submitted and transition -> done and succeed-empty and keep invariant and pin PinA and forbid dispatch Agg\.Cmd and respond Ack and expose v1 and custom/u);
    assert.equal(testIr.scenarios[1].kind, 'bmc');

    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-sc-'));
    try {
      mkdirSync(join(tmp, 'domain/application'), { recursive: true });
      mkdirSync(join(tmp, 'application'), { recursive: true });
      writeFileSync(join(tmp, 'domain/application/a.ears'), '', 'utf8');
      writeFileSync(join(tmp, 'domain/b.ears'), '', 'utf8');
      writeFileSync(join(tmp, 'application/c.ears'), '', 'utf8');

      const ambig = checkPathLayerConstraint(join(tmp, 'domain/application/a.ears'), tmp, { target: 'X', kind: 'slice', layer: 'domain', rules: [] });
      assert.equal(ambig[0].code, 'V2_PATH_LAYER_MISMATCH');

      const domWrong = checkPathLayerConstraint(join(tmp, 'domain/b.ears'), tmp, {
        target: 'X', kind: 'story', layer: 'domain',
        rules: [{ id: 'R1', actions: [{ kind: 'pin' }] }],
      });
      assert.equal(domWrong.some(d => d.code === 'V2_PATH_LAYER_MISMATCH'), true);
      assert.equal(domWrong.some(d => d.code === 'V2_LAYER_ACTION_VIOLATION'), true);

      const appWrong = checkPathLayerConstraint(join(tmp, 'application/c.ears'), tmp, {
        target: 'X', kind: 'slice', layer: 'application',
        rules: [{ id: 'R2', actions: [{ kind: 'emit' }] }],
      });
      assert.equal(appWrong.some(d => d.code === 'V2_PATH_LAYER_MISMATCH'), true);
      assert.equal(appWrong.some(d => d.code === 'V2_LAYER_ACTION_VIOLATION'), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const yamlLines = [
      'roles:',
      '  # comment',
      '  - Admin',
      '  - Customer',
      'aggregates:',
      '  - name: "Order"',
      '    commands:',
      '      - name: Create',
      '        params: []',
      '',
      '      - name: Cancel',
      '  - name: Account',
    ];
    assert.deepEqual(findYamlDeclSpan(yamlLines, 'roles', 'Admin'), { startLine: 3, endLine: 3 });
    assert.deepEqual(findYamlDeclSpan(yamlLines, 'aggregates', 'Order'), { startLine: 6, endLine: 11 });
    assert.equal(findYamlDeclSpan(yamlLines, 'roles', 'Order'), null);
    assert.deepEqual(findNestedYamlSpan(yamlLines, 'aggregates', 'Order', 'commands', 'Create'), { startLine: 8, endLine: 9 });
    assert.equal(findNestedYamlSpan(yamlLines, 'aggregates', 'Missing', 'commands', 'Create'), null);
    assert.equal(findNestedYamlSpan(yamlLines, 'aggregates', 'Order', 'commands', 'Missing'), null);

    const earsLines = [
      'slice Order.Create',
      'where:',
      '  ok = true',
      'rules:',
      '  [R1] IF ok',
      '       THEN SHALL emit Created',
      '  post:',
      '    x = 1',
      '  [R2] IF not ok',
      '       THEN SHALL reject BAD',
    ];
    assert.deepEqual(findEarsHeaderSpan(earsLines, 'Order.Create'), { startLine: 1, endLine: 10 });
    assert.equal(findEarsHeaderSpan(earsLines, 'Nope'), null);
    assert.deepEqual(findEarsRuleSpan(earsLines, 'R1'), { startLine: 5, endLine: 6 });
    assert.deepEqual(findEarsRuleSpan(earsLines, 'R2'), { startLine: 9, endLine: 10 });
    assert.equal(findEarsRuleSpan(earsLines, 'R9'), null);

    const nodeById = new Map([
      ['agg:Order', true],
      ['cmd:Order.Create', true],
      ['event:Order.Created', true],
      ['vo:Money', true],
      ['story:Checkout', true],
    ]);
    assert.equal(parseKnowledgeAnchorToNodeId('no-hash', nodeById), null);
    assert.equal(parseKnowledgeAnchorToNodeId('truth#/aggregates/Order/commands/Create', nodeById), 'cmd:Order.Create');
    assert.equal(parseKnowledgeAnchorToNodeId('truth#/aggregates/Order/events/Created', nodeById), 'event:Order.Created');
    assert.equal(parseKnowledgeAnchorToNodeId('truth#/aggregates/Order/unknown/Sub', nodeById), 'agg:Order');
    assert.equal(parseKnowledgeAnchorToNodeId('truth#/aggregates/Order/commands/UnknownCmd', nodeById), 'agg:Order');
    assert.equal(parseKnowledgeAnchorToNodeId('truth#/valueObjects/Money', nodeById), 'vo:Money');
    assert.equal(parseKnowledgeAnchorToNodeId('truth#/stories/Checkout', nodeById), 'story:Checkout');
    assert.equal(parseKnowledgeAnchorToNodeId('truth#/unknown/X', nodeById), null);

    const codeLines = [
      '// @knowledge agg:Order',
      'object Order {',
      '  val x = 1',
      '}',
      '// @ProvenanceId(next)',
      'val y = 2',
      '',
      '',
      'val z = 3',
    ];
    assert.equal(findBlockEndFromAnchor(codeLines, 0), 4);
    assert.equal(findBlockEndFromAnchor(codeLines, 4), 7);
    assert.equal(findBlockEndFromAnchor(['// @knowledge a', 'val x = 1', '// @ProvenanceId(b)'], 0), 2);
  });
});
