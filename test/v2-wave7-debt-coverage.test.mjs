import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateHandwrittenMutants } from '../lib/v2/mutation-gate.mjs';
import { parseScoverageXml } from '../lib/v2/verify-gate.mjs';
import { evaluatePrdCoverage } from '../lib/v2/prd-coverage.mjs';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';

test('Wave7 coverage: generateHandwrittenMutants covers bool-flip and arith-flip in collectHandwrittenExprMutant', () => {
  const src = [
    'package example',
    'object Foo {',
    '  // @cloze:start(slot-1)',
    '  val matched = status match {',
    '    case "ok" => true',
    '    case _ => false',
    '  }',
    '  val next = count + 1L',
    '  // @cloze:end(slot-1)',
    '}',
  ].join('\n');
  const mutants = generateHandwrittenMutants(src, { maxMutants: 6 });
  assert.ok(mutants.some(m => m.kind === 'handwritten-bool-flip' && m.operator === 'true -> false'));
  assert.ok(mutants.some(m => m.kind === 'handwritten-bool-flip' && m.operator === 'false -> true'));
  assert.ok(mutants.some(m => m.kind === 'handwritten-arith-flip' && m.operator === '+ 1 -> - 1'));
});

test('Wave7 coverage: parseScoverageXml parses statement-level handwritten Scala metrics', () => {
  const xml = [
    '<scoverage statement-rate="85.5" branch-rate="75.0">',
    '  <statement source="handwritten/scala/example/ClozeImpl.scala" invocation-count="3" branch="true" />',
    '  <statement source="handwritten/scala/example/ClozeImpl.scala" invocation-count="0" branch="true" />',
    '  <statement source="handwritten/scala/example/ClozeImpl.scala" invocation-count="1" branch="false" />',
    '  <statement source="handwritten/scala/example/ClozeImpl.scala" invocation-count="0" ignored="true" />',
    '  <statement source="generated-scaffold/scala/example/Gen.scala" invocation-count="1" branch="false" />',
    '</scoverage>',
  ].join('\n');
  const parsed = parseScoverageXml(xml);
  assert.equal(parsed.statementPct, 85.5);
  assert.equal(parsed.branchPct, 75);
  assert.ok(parsed.handwritten);
  assert.equal(parsed.handwritten.fileCount, 1);
  assert.equal(parsed.handwritten.statementCount, 3);
  assert.equal(parsed.handwritten.statementsInvoked, 2);
  assert.equal(parsed.handwritten.branchCount, 2);
  assert.equal(parsed.handwritten.branchesInvoked, 1);
});

test('Wave7 coverage: evaluatePrdCoverage exercises isReadModelExecutable and hotspots in collectTruthUnitsAndExecMap', () => {
  const res = evaluatePrdCoverage({
    structures: {
      prdRequirements: {
        items: [
          { id: 'REQ-1', title: 'Order view', disposition: 'covered' },
          { id: 'REQ-2', title: 'Pending hotspot', disposition: 'covered' },
        ],
      },
      useCases: [{ id: 'UC-1', name: 'PlaceOrder', prdRefs: ['REQ-1'], steps: [{ aggregate: 'Order', command: 'Place' }] }],
      stories: [{ name: 'PlaceStory', dispatches: ['Order.Place'], prdRefs: ['REQ-1'] }],
      readModels: [
        { name: 'ActiveOrderView', sourceAggregate: 'Order', sourceEvents: ['OrderPlaced'], prdRefs: ['REQ-1'] },
        { name: 'StaleView', sourceAggregate: 'Order', sourceEvents: ['NeverEmitted'], prdRefs: ['REQ-2'] },
      ],
      eventFlow: {
        hotspots: [
          { id: 'HS-1', question: 'Confirm SLA', status: 'open', prdRefs: ['REQ-2'] },
        ],
      },
    },
    behaviors: [
      {
        kind: 'slice',
        target: 'Order.Place',
        rules: [{ id: 'R1', actions: [{ kind: 'emit', event: 'OrderPlaced' }] }],
      },
    ],
  });
  assert.ok(res.report);
  assert.equal(res.report.truthUnits.some(u => u.kind === 'readModel' && u.name === 'ActiveOrderView'), true);
  assert.equal(res.report.truthUnits.some(u => u.kind === 'hotspot' && u.name === 'HS-1'), true);
});

test('Wave7 coverage: compileCanonicalV2 flags cross-layer actions via checkRuleActionLayerConstraints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-w7-layer-'));
  try {
    mkdirSync(join(dir, 'structures'), { recursive: true });
    mkdirSync(join(dir, 'behaviors/domain'), { recursive: true });
    mkdirSync(join(dir, 'behaviors/application'), { recursive: true });
    writeFileSync(join(dir, 'structures/domain.yaml'), [
      'schemaVersion: co-arising.structures/v2',
      'system: demo',
      'context: orders',
      'aggregates:',
      '  - name: Order',
      '    identity: { name: id, type: String }',
      '    stateFields:',
      '      - { name: status, type: String }',
      '    commands:',
      '      - name: Place',
      '        parameters: [{ name: id, type: String }]',
      '        produces: [OrderPlaced]',
      '    events:',
      '      - name: OrderPlaced',
      '        fields: [{ name: id, type: String }]',
      'ports:',
      '  - name: OrderPort',
      '    operations:',
      '      - name: submit',
      '        parameters: [{ name: id, type: String }]',
      'stories:',
      '  - name: PlaceStory',
      '    entryPort: OrderPort',
      '    entryOperation: submit',
      '    dispatches: [Order.Place]',
    ].join('\n'), 'utf8');
    writeFileSync(join(dir, 'behaviors/domain/order-place.ears'), [
      'slice Order.Place layer domain',
      '',
      'rules:',
      '  [R1] WHEN Place SHALL dispatch Order.Place',
    ].join('\n'), 'utf8');
    writeFileSync(join(dir, 'behaviors/application/place.story.ears'), [
      'story PlaceStory layer application',
      '',
      'rules:',
      '  [S1] WHEN OrderPort.submit SHALL emit OrderPlaced',
    ].join('\n'), 'utf8');

    const res = compileCanonicalV2({ truthRoot: dir });
    assert.equal(res.passed, false);
    const layerCodes = res.diagnostics.filter(d => d.code === 'V2_LAYER_ACTION_VIOLATION');
    assert.equal(layerCodes.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
