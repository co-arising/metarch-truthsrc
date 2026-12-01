import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateHandwrittenMutants } from '../lib/v2/mutation-gate.mjs';
import { parseScoverageXml } from '../lib/v2/verify-gate.mjs';
import { buildQualityScorecardV2, renderQualityScorecardMarkdown } from '../lib/v2/scorecard-v2.mjs';

test('generateHandwrittenMutants extracts deterministic mutants inside @cloze fences and connectors', () => {
  const clozeSrc = [
    'package com.example.app',
    'final class DemoImpl {',
    '  def handle(x: Long): Boolean = {',
    '    // @cloze:start demo-slot',
    '    if (x >= 10L) {',
    '      true',
    '    } else {',
    '      false',
    '    }',
    '    // @cloze:end demo-slot',
    '  }',
    '}',
  ].join('\n');
  const muts = generateHandwrittenMutants(clozeSrc, { maxMutants: 4 });
  assert.ok(muts.length >= 2, `expected >= 2 mutants, got ${muts.length}`);
  assert.equal(muts[0].kind, 'handwritten-cond-negation');
  assert.match(muts[0].mutatedLine, /if \(!\(x >= 10L\)\)/);
  assert.equal(muts[1].kind, 'handwritten-op-flip');
  assert.match(muts[1].mutatedLine, /if \(x > 10L\)/);
});

test('parseScoverageXml extracts both overall and handwritten/scala/ split metrics', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<scoverage statement-count="100" statements-invoked="85" statement-rate="85.00" branch-count="20" branches-invoked="16" branch-rate="80.00">
  <packages>
    <package name="com.example">
      <classes>
        <class name="GenAgg" filename="generated-scaffold/scala/com/example/GenAgg.scala" statement-count="80" statements-invoked="67" branch-count="16" branches-invoked="13"/>
        <class name="HwImpl" filename="handwritten/scala/com/example/HwImpl.scala" statement-count="20" statements-invoked="18" branch-count="4" branches-invoked="3"/>
      </classes>
    </package>
  </packages>
</scoverage>`;
  const parsed = parseScoverageXml(xml);
  assert.equal(parsed.statementPct, 85);
  assert.equal(parsed.branchPct, 80);
  assert.ok(parsed.handwritten);
  assert.equal(parsed.handwritten.fileCount, 1);
  assert.equal(parsed.handwritten.statementPct, 90);
  assert.equal(parsed.handwritten.branchPct, 75);
});

test('buildQualityScorecardV2 computes and gates all 4 executive KPIs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coarising-scorecard-'));
  try {
    mkdirSync(join(dir, 'truth/demo'), { recursive: true });
    mkdirSync(join(dir, 'generated-scaffold/scala/com/demo'), { recursive: true });
    mkdirSync(join(dir, 'handwritten/scala/com/demo'), { recursive: true });
    mkdirSync(join(dir, 'generated-tests/scala/com/demo'), { recursive: true });
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    mkdirSync(join(dir, '.truthsrc'), { recursive: true });
    mkdirSync(join(dir, 'generated-scaffold/target/scala-2.13/scoverage-report'), { recursive: true });
    mkdirSync(join(dir, 'generated-scaffold/target/test-reports'), { recursive: true });

    writeFileSync(join(dir, 'truth/demo/m.yaml'), 'system: demo\n');
    writeFileSync(join(dir, 'generated-scaffold/scala/com/demo/A.scala'), 'line\n'.repeat(100));
    writeFileSync(join(dir, 'generated-tests/scala/com/demo/ASpec.scala'), 'line\n'.repeat(80));
    writeFileSync(join(dir, 'handwritten/scala/com/demo/Hw.scala'), 'line\n'.repeat(10));
    writeFileSync(join(dir, '.github/workflows/ci.yml'), 'steps:\n  - run: sbt -batch coverage test coverageReport\n');
    writeFileSync(join(dir, '.truthsrc/canonical-v2.json'), JSON.stringify({
      canonicalSha256: 'abc123',
      structures: { aggregates: [{ name: 'Order', deadlines: [{ name: 'Timeout' }] }] },
      behaviors: [{ layer: 'domain', target: 'Order.Create', rules: [{ id: 'R1' }], axioms: [{ id: 'AX-1', kind: 'invariant', canonicalExpr: 'x >= 0' }] }],
    }));
    writeFileSync(join(dir, '.truthsrc/v2-provenance.json'), JSON.stringify({
      mutationCheck: {
        scala: { skipped: false, total: 12, killed: 12, killRate: 100 },
        handwritten: { skipped: false, filesSampled: 4, total: 10, killed: 9, killRate: 90, survived: [] },
      },
    }));
    writeFileSync(join(dir, 'generated-scaffold/target/scala-2.13/scoverage-report/scoverage.xml'),
      '<scoverage statement-rate="88.00" branch-rate="82.00"><classes><class filename="handwritten/scala/com/demo/Hw.scala" statement-count="10" statements-invoked="9" branch-count="4" branches-invoked="4"/></classes></scoverage>');
    writeFileSync(join(dir, 'generated-scaffold/target/test-reports/TEST-ASpec.xml'),
      '<testsuite name="ASpec" tests="15" failures="0" errors="0" skipped="0"></testsuite>');

    const sc = buildQualityScorecardV2({ rootDir: dir });
    assert.equal(sc.passed, true, JSON.stringify(sc, null, 2));
    assert.equal(sc.kpis.aggregateAxiomCoverage.coveragePct, 100);
    assert.equal(sc.kpis.aggregateAxiomCoverage.totalDeadlines, 1);
    assert.equal(sc.kpis.handwrittenQuality.handwrittenStatementPct, 90);
    const md = renderQualityScorecardMarkdown(sc);
    assert.match(md, /Executive Four-KPI Gate Summary/);
    assert.match(md, /\*\*PASS\*\*/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
