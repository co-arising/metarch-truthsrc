import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HANDWRITTEN_SKIP_FILE_RE,
  generateDomainMutants,
  generateHandwrittenMutants,
} from '../lib/v2/mutation-gate/_internal/mutants.mjs';
import {
  checkBehavioralTestability,
  extractFailedTsSpecIds,
  extractNodeCoverageMetrics,
  findScoverageReport,
  parseScoverageXml,
  runSbtScoverage,
} from '../lib/v2/verify-gate/_internal/coverage-and-testability.mjs';

describe('OPT-C2 mutation-gate & verify-gate coverage fast unit tests', () => {
  it('covers mutation-gate/_internal/mutants domain & handwritten mutant generation thoroughly', () => {
    assert.equal(HANDWRITTEN_SKIP_FILE_RE.test('GeneratedBindingsModule.scala'), true);
    assert.equal(HANDWRITTEN_SKIP_FILE_RE.test('OrderImpl.scala'), false);

    const tsSrc = [
      '// @ProvenanceId(axiom:AX-1)',
      'if (a <= b) return 1;',
      '// @ProvenanceId(agg:Order)',
      'if (a >= b) return 2;',
      '// @ProvenanceId(layer:domain)',
      'if (a === b) return 3;',
      '// @ProvenanceId(Order.Pay#R1)',
      'if (x <= 10 && msg === "a\\")b" && flag !== false) { ok(); }',
      '// @knowledge Order.Pay#R2',
      'else if (y >= 5) { ok(); }',
      '// @ProvenanceId(Order.Pay#R3)',
      'if (z === 1) { ok(); }',
      '// @ProvenanceId(Order.Pay#R4)',
      'if (w !== 2) { ok(); }',
      '// @ProvenanceId(Order.Pay#R5)',
      'if (unclosed(x',
      '// @ProvenanceId(PlainId)',
      'if (onlyFlag) { ok(); }',
    ].join('\n');
    const tsMuts = generateDomainMutants(tsSrc, 'ts', { maxMutants: 20 });
    const r1Neg = tsMuts.find(m => m.ruleId === 'R1' && m.kind === 'guard-negation');
    assert.ok(r1Neg);
    assert.equal(r1Neg.line, 8);
    assert.equal(r1Neg.mutatedLine, 'if (!(x <= 10 && msg === "a\\")b" && flag !== false)) { ok(); }');
    const r1Op = tsMuts.find(m => m.ruleId === 'R1' && m.operator === '<= -> <');
    assert.ok(r1Op);
    assert.equal(r1Op.line, 8);
    assert.equal(generateDomainMutants(null).length, 0);
    assert.equal(generateDomainMutants('// @ProvenanceId(Single)\nif (a == \'x\') ok();', 'scala')[0].mutatedLine, 'if (!(a == \'x\')) ok();');
    assert.equal(tsMuts.some(m => m.ruleId === 'R2' && m.operator === '>= -> >'), true);
    assert.equal(tsMuts.some(m => m.ruleId === 'R3' && m.operator === '=== -> !=='), true);
    assert.equal(tsMuts.some(m => m.ruleId === 'R4' && m.operator === '!== -> ==='), true);
    assert.equal(tsMuts.some(m => m.ruleId === 'PlainId' && m.kind === 'guard-negation'), true);
    assert.equal(tsMuts.some(m => m.ruleId === 'R5'), false);
    assert.equal(tsMuts.some(m => m.provId.startsWith('axiom:') || m.provId.startsWith('agg:') || m.provId.startsWith('layer:')), false);
    assert.equal(generateDomainMutants(tsSrc, 'ts', { maxMutants: 3 }).length, 3);

    const scalaSrc = [
      '// @ProvenanceId(Order.Pay#S1)',
      'if (x == 1) Left(a)',
      '// @ProvenanceId(Order.Pay#S2)',
      'else if (x != 2) Right(b)',
    ].join('\n');
    const scalaMuts = generateDomainMutants(scalaSrc, 'scala', { maxMutants: 10 });
    assert.equal(scalaMuts.some(m => m.ruleId === 'S1' && m.operator === '== -> !='), true);
    assert.equal(scalaMuts.some(m => m.ruleId === 'S2' && m.operator === '!= -> =='), true);

    const hwCloze = [
      'package example',
      'import scala.util.Try',
      'final class Impl {',
      '  def run(): Unit = {',
      '    if (outsideFence == 1) ()',
      '    // @cloze:start(slot-1)',
      '    // if (commented == 1) ()',
      '    /* if (blockComment == 1) () */',
      '    * if (docComment == 1) ()',
      '    def helper(x: Int) = if (x == 1) 1 else 0',
      '    val stubA = "CLOZE_NOT_IMPLEMENTED"',
      '    throw new UnsupportedOperationException("nope")',
      '    if (   ) ()',
      '    if (!(alreadyNeg)) ()',
      '    if (x == 1) count + 1L',
      '    case "a" => true',
      '    case "b" => false',
      '    val c = count + 1L',
      '    val skipIdx = s.indexOf("x") + 1',
      '    val skipLen = s.length + 1',
      '    // @cloze:end(slot-1)',
      '    if (afterFence == 2) ()',
      '  }',
      '}',
    ].join('\n');
    const hwMuts = generateHandwrittenMutants(hwCloze, { maxMutants: 20 });
    const hwCond = hwMuts.find(m => m.kind === 'handwritten-cond-negation');
    assert.ok(hwCond);
    assert.equal(hwCond.line, 15);
    assert.equal(hwCond.mutatedLine.includes('!(x == 1)'), true);
    assert.equal(hwMuts.some(m => m.kind === 'handwritten-op-flip' && m.mutatedLine.includes('x != 1')), true);
    assert.equal(hwMuts.some(m => m.kind === 'handwritten-bool-flip' && m.operator === 'true -> false' && m.mutatedLine.endsWith('false')), true);
    assert.equal(hwMuts.some(m => m.kind === 'handwritten-bool-flip' && m.operator === 'false -> true' && m.mutatedLine.endsWith('true')), true);
    const hwArith = hwMuts.find(m => m.kind === 'handwritten-arith-flip');
    assert.ok(hwArith);
    assert.equal(hwArith.line, 18);
    assert.equal(hwArith.mutatedLine.includes('count - 1L'), true);
    assert.equal(hwMuts.filter(m => m.kind === 'handwritten-arith-flip').length, 1);
    assert.equal(hwMuts.some(m => m.originalLine.includes('commented') || m.originalLine.includes('blockComment') || m.originalLine.includes('docComment') || m.originalLine.includes('def helper') || m.originalLine.includes('stubA') || m.originalLine.includes('UnsupportedOperationException')), false);
    assert.equal(hwMuts.some(m => m.originalLine.includes('if (   )')), false);
    assert.equal(hwMuts.some(m => m.originalLine.includes('outsideFence') || m.originalLine.includes('afterFence')), false);
    assert.equal(hwMuts.some(m => m.originalLine.includes('alreadyNeg') && m.kind === 'handwritten-cond-negation'), false);
    assert.equal(hwMuts.some(m => m.originalLine.includes('indexOf') || m.originalLine.includes('length')), false);
    assert.equal(generateHandwrittenMutants(null).length, 0);
    assert.equal(generateHandwrittenMutants('if (plain == 1) ()', { maxMutants: 1 }).length, 1);
  });

  it('covers verify-gate/_internal/coverage-and-testability across all XML/Node/sbt/testability paths', () => {
    assert.deepEqual(extractFailedTsSpecIds('\u001b[31m✖ [SPEC-1] bad\u001b[0m\nnot ok 2 - [SPEC-2] fail\n✖ [SPEC-1] dup'), ['SPEC-1', 'SPEC-2']);
    assert.deepEqual(extractFailedTsSpecIds(null), []);
    assert.deepEqual(extractNodeCoverageMetrics(null).files, []);

    const covOut = [
      '# file | line % | branch % | funcs % |',
      '# all files | 80.00 | 70.00 | 90.00 |',
      'ℹ  order.behavior.ts | 90.00 | 80.00 | 100.00 |',
      '# handwritten/a.ts | 100.00 | 60.00 | 100.00 |',
      '# helper.ts | 10.00 | 10.00 | 10.00 |',
    ].join('\n');
    const cov = extractNodeCoverageMetrics(covOut);
    assert.equal(cov.files.length, 3);
    assert.equal(cov.behaviorFiles.length, 2);
    assert.equal(cov.avgLinePct, 95);
    assert.equal(cov.avgBranchPct, 70);

    const covFallback = extractNodeCoverageMetrics('# plain.ts | 50.00 | 40.00 | 60.00 |');
    assert.equal(covFallback.avgLinePct, 50);
    assert.equal(covFallback.avgBranchPct, 40);
    assert.equal(extractNodeCoverageMetrics('').avgLinePct, null);

    assert.equal(parseScoverageXml(null), null);
    assert.equal(parseScoverageXml('<empty/>'), null);
    assert.deepEqual(parseScoverageXml('statement-rate="91.5"'), { statementPct: 91.5, branchPct: null });
    assert.deepEqual(parseScoverageXml('branch-rate="61.5"'), { statementPct: null, branchPct: 61.5 });
    const stmtXml = `<scoverage statement-rate="85.5" branch-rate="72.0">
      <statement source="handwritten/scala/A.scala" invocation-count="2" branch="true"/>
      <statement source="handwritten/scala/A.scala" invocation-count="0" branch="true"/>
      <statement source="handwritten/scala/A.scala" invocation-count="0" branch="true"/>
      <statement source="handwritten/scala/A.scala" invocation-count="1" ignored="true"/>
      <statement source="generated-scaffold/scala/B.scala" invocation-count="0"/>
      <statement/>
    </scoverage>`;
    const parsedStmt = parseScoverageXml(stmtXml);
    assert.equal(parsedStmt.statementPct, 85.5);
    assert.equal(parsedStmt.branchPct, 72);
    assert.equal(parsedStmt.handwritten.fileCount, 1);
    assert.equal(parsedStmt.handwritten.statementPct, 33.33);
    assert.equal(parsedStmt.handwritten.branchPct, 33.33);

    const classXml = `<scoverage statement-rate="90.0" branch-rate="80.0">
      <class filename="handwritten\\scala\\B.scala" statements="4" statements-invoked="3" branches="2" branches-invoked="1"/>
      <class filename="generated-scaffold/scala/C.scala" statement-count="10" statements-invoked="1"/>
      <class/>
    </scoverage>`;
    const parsedClass = parseScoverageXml(classXml);
    assert.equal(parsedClass.handwritten.statementPct, 75);
    assert.equal(parsedClass.handwritten.branchPct, 50);
    assert.equal(parseScoverageXml('<scoverage statement-rate="90"><class filename="generated-scaffold/scala/C.scala"/></scoverage>').handwritten, undefined);

    const zeroStmtClassXml = '<scoverage statement-rate="100" branch-rate="100"><class filename="handwritten/scala/Z.scala" statement-count="0" statements-invoked="0" branch-count="0" branches-invoked="0"/></scoverage>';
    assert.equal(parseScoverageXml(zeroStmtClassXml).handwritten.statementPct, 100);
    assert.equal(parseScoverageXml(zeroStmtClassXml).handwritten.branchPct, 100);

    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-vg-int-'));
    try {
      assert.equal(findScoverageReport(tmp), null);
      const explicit = join(tmp, 'custom.xml');
      writeFileSync(explicit, '<scoverage/>', 'utf8');
      assert.equal(findScoverageReport(tmp, explicit), explicit);

      const nestedXml = join(tmp, 'generated-scaffold/target/scala-2.13/scoverage-report/scoverage.xml');
      mkdirSync(join(tmp, 'generated-scaffold/target/scala-2.13/scoverage-report'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/target/other'), { recursive: true });
      writeFileSync(nestedXml, '<scoverage/>', 'utf8');
      assert.equal(findScoverageReport(tmp), nestedXml);

      assert.equal(runSbtScoverage(tmp).passed, false);
      writeFileSync(join(tmp, 'generated-scaffold/build.sbt'), 'name := "x"\n', 'utf8');
      assert.equal(runSbtScoverage(tmp, { spawnFn: () => ({ status: 0 }) }).passed, true);
      assert.equal(runSbtScoverage(tmp, { spawnFn: () => ({ status: 1, stderr: 'boom' }) }).passed, false);

      mkdirSync(join(tmp, 'generated-scaffold/scala'), { recursive: true });
      mkdirSync(join(tmp, 'handwritten/scala'), { recursive: true });
      mkdirSync(join(tmp, 'generated-scaffold/ts'), { recursive: true });
      mkdirSync(join(tmp, 'handwritten/ts'), { recursive: true });
      writeFileSync(join(tmp, 'generated-scaffold/scala/OrderRules.scala'), '// System.currentTimeMillis()\n/* Instant.now() */\n* Instant.now()\nval t = System.currentTimeMillis()\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/scala/Other.scala'), 'val t = System.currentTimeMillis()\n', 'utf8');
      writeFileSync(join(tmp, 'handwritten/scala/Hw.scala'), 'val id = UUID.randomUUID()\nAwait.result(f, d)\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/ts/order.behavior.ts'), 'const t = Date.now();\n', 'utf8');
      writeFileSync(join(tmp, 'generated-scaffold/ts/other.ts'), 'const t = Date.now();\n', 'utf8');
      writeFileSync(join(tmp, 'handwritten/ts/hw.ts'), 'const r = Math.random();\n', 'utf8');

      const testab = checkBehavioralTestability(tmp);
      assert.equal(testab.passed, false);
      assert.equal(testab.checkedCount, 4);
      assert.equal(testab.violations.length, 5);
      const rulesViol = testab.violations.find(v => v.file.endsWith('OrderRules.scala'));
      assert.equal(rulesViol.line, 4);
      assert.equal(rulesViol.message.includes('OrderRules.scala:4'), true);
      assert.equal(testab.violations.some(v => v.file.endsWith('Other.scala') || v.file.endsWith('other.ts')), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
