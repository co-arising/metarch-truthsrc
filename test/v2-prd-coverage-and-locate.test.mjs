import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { locateCodeLineV2, renderLocateV2Human } from '../lib/v2/locate-v2.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_PATH = join(REPO_ROOT, 'bin', 'truthsrc.js');

function buildPrdFixture({ prdText, prdRequirementsYaml, storyPrdRefs = '    prdRefs: [REQ-001]', useCasePrdRefs = '    prdRefs: [REQ-001]' }) {
  const root = mkdtempSync(join(tmpdir(), 'truthsrc-prd-cov-'));
  const docsDir = join(root, 'docs');
  const structsDir = join(root, 'truth', 'core', 'structures');
  const behsDir = join(root, 'truth', 'core', 'behaviors', 'domain');
  const signoffDir = join(root, 'signoff');
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(structsDir, { recursive: true });
  mkdirSync(behsDir, { recursive: true });

  const prdPath = join(docsDir, 'prd.md');
  writeFileSync(prdPath, prdText, 'utf8');
  const sha = createHash('sha256').update(Buffer.from(prdText, 'utf8')).digest('hex');

  const yaml = `system: demo
context: core
roles:
  - Customer
${prdRequirementsYaml.replaceAll('__SHA__', sha)}
aggregates:
  - name: Wallet
    aliases: [wallet]
    stateFields:
      - name: walletId
        type: String
      - name: balance
        type: Int
    commands:
      - name: Deposit
        parameters:
          - name: walletId
            type: String
          - name: amount
            type: Int
        produces: [Deposited]
    events:
      - name: Deposited
        fields:
          - name: walletId
            type: String
          - name: amount
            type: Int
ports:
  - name: WalletApi
    operations:
      - name: deposit
        callerKind: human
        authz:
          mode: static-roles
          allowedRoles: [Customer]
        parameters:
          - name: walletId
            type: String
          - name: amount
            type: Int
useCases:
  - id: UC-01
    name: DepositCash
    actor: Customer
${useCasePrdRefs}
    steps:
      - id: s1
        port: WalletApi
        aggregate: Wallet
        command: Deposit
        emissions: [Deposited]
stories:
  - name: DepositStory
    role: Customer
    goal: Deposit cash into wallet
    coversUseCases: [UC-01]
${storyPrdRefs}
    entryPort: WalletApi
    entryOperation: deposit
    dispatches: [Wallet.Deposit]
`;
  writeFileSync(join(structsDir, 'core.yaml'), yaml, 'utf8');

  const ears = `slice Wallet.Deposit

rules:
  [W_01] IF amount <= 0
         WHEN Deposit
         THEN SHALL reject Deposit with INVALID_AMOUNT

  [W_02] WHILE amount > 0
         WHEN Deposit
         SHALL emit Deposited
         post:
           wallet.walletId' = walletId
           wallet.balance' = wallet.balance + amount
`;
  writeFileSync(join(behsDir, 'wallet-deposit.ears'), ears, 'utf8');
  return { root, prdPath, structsDir, behsDir: join(root, 'truth', 'core', 'behaviors'), signoffDir };
}

test('PRD <-> Truth bidirectional coverage passes 100%, emits signoff/prd-coverage.md, and flags unmapped PRD lines', () => {
  const prdText = [
    '# Wallet PRD',
    '',
    'Customers can deposit positive integer amounts into their wallet.',
    'Email receipts are deferred to phase 2.',
    'Bonus loyalty points are mentioned casually here without an item.',
  ].join('\n') + '\n';

  const fixture = buildPrdFixture({
    prdText,
    prdRequirementsYaml: `prdRequirements:
  sourceFile: docs/prd.md
  sourceSha256: "__SHA__"
  items:
    - id: REQ-001
      section: "Deposit"
      summary: "Deposit positive integer amount into wallet"
      priority: must
      disposition: covered
      lineRange: [3, 3]
    - id: REQ-002
      section: "Receipts"
      summary: "Email receipt notification"
      priority: should
      disposition: deferred
      reason: "Deferred to phase 2"
      lineRange: [4, 4]`,
  });

  try {
    const res = compileCanonicalV2({
      structuresDir: fixture.structsDir,
      specsPath: fixture.behsDir,
      outSignoffDir: fixture.signoffDir,
      projectRoot: fixture.root,
      strictPrdCoverage: true,
      checkBilingual: false,
    });
    assert.equal(res.passed, true, `expected pass, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.canonical.prdCoverage.forwardCoveragePct, 100);
    assert.equal(res.canonical.prdCoverage.reverseCoveragePct, 100);
    assert.equal(res.canonical.prdCoverage.sourceStatus, 'current');
    assert.equal(res.canonical.prdCoverage.unmappedLines.length, 1);
    assert.equal(res.canonical.prdCoverage.unmappedLines[0].line, 5);

    const covMdPath = join(fixture.signoffDir, 'prd-coverage.md');
    assert.ok(existsSync(covMdPath), 'signoff/prd-coverage.md must be emitted');
    const md = readFileSync(covMdPath, 'utf8');
    assert.match(md, /1\/1 \(100%\)/u);
    assert.match(md, /Unmapped Substantive PRD Lines/u);
    assert.match(md, /L5 \| Bonus loyalty points/u);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('strictPrdCoverage catches source drift, uncovered requirements, unknown refs, orphan truth, and out-of-bounds lines', () => {
  const prdText = '# PRD\nLine 2 requirement.\nLine 3 second requirement.\n';
  const fixture = buildPrdFixture({
    prdText,
    prdRequirementsYaml: `prdRequirements:
  sourceFile: docs/prd.md
  sourceSha256: "deadbeef0000"
  items:
    - id: REQ-001
      summary: "Covered req"
      disposition: covered
      lineRange: [2, 2]
    - id: REQ-002
      summary: "Uncovered req"
      disposition: covered
      lineRange: [3, 99]`,
    storyPrdRefs: '',
    useCasePrdRefs: '    prdRefs: [REQ-001, REQ-999]',
  });

  try {
    const res = compileCanonicalV2({
      structuresDir: fixture.structsDir,
      specsPath: fixture.behsDir,
      projectRoot: fixture.root,
      strictPrdCoverage: true,
      checkBilingual: false,
    });
    assert.equal(res.passed, false);
    const codes = new Set(res.diagnostics.map(d => d.code));
    assert.ok(codes.has('V2_PRD_SOURCE_DRIFT'), `expected V2_PRD_SOURCE_DRIFT in ${[...codes]}`);
    assert.ok(codes.has('V2_PRD_UNCOVERED_REQUIREMENT'), `expected V2_PRD_UNCOVERED_REQUIREMENT in ${[...codes]}`);
    assert.ok(codes.has('V2_PRD_UNKNOWN_REF'), `expected V2_PRD_UNKNOWN_REF in ${[...codes]}`);
    assert.ok(codes.has('V2_PRD_ORPHAN_TRUTH'), `expected V2_PRD_ORPHAN_TRUTH in ${[...codes]}`);
    assert.ok(codes.has('V2_PRD_LINE_RANGE_OUT_OF_BOUNDS'), `expected V2_PRD_LINE_RANGE_OUT_OF_BOUNDS in ${[...codes]}`);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('locate-v2 persists SQLite truth_spans/code_spans and traces arbitrary code lines (line-exact, file-level, and truth->code)', () => {
  const root = mkdtempSync(join(tmpdir(), 'truthsrc-locate-'));
  try {
    const projDir = join(root, 'demo');
    execFileSync(process.execPath, [CLI_PATH, 'init-v2', projDir, '--target', 'scala-cqrs-play-service-v2', '--package', 'example.demo'], {
      encoding: 'utf8',
    });

    // 1. Line-exact lookup on a generated Rules file (@knowledge anchor)
    const rulesFile = 'generated-scaffold/scala/example/demo/domain/invariants/QuotaBucketRules.scala';
    const rulesLines = readFileSync(join(projDir, rulesFile), 'utf8').split('\n');
    const knowledgeIdx = rulesLines.findIndex(l => l.includes('@knowledge'));
    const targetLine = knowledgeIdx >= 0 ? knowledgeIdx + 2 : 10;

    const r1 = locateCodeLineV2({ rootDir: projDir, file: rulesFile, line: targetLine, refreshIndex: true });
    assert.equal(r1.direction, 'code-to-truth');
    assert.ok(r1.matches.length >= 1, 'should resolve at least one knowledge node');
    assert.ok(r1.matches[0].truthLocations.length >= 1, 'should resolve truth file & line span');
    assert.ok(r1.matches[0].truthLocations[0].file.startsWith('truth/'));
    assert.ok(r1.matches[0].truthLocations[0].startLine >= 1);

    // Verify SQLite persistence of truth_spans and code_spans
    const db = new DatabaseSync(join(projDir, '.truthsrc', 'knowledge.sqlite'));
    try {
      const tCount = db.prepare('SELECT COUNT(*) AS n FROM truth_spans').get().n;
      const cCount = db.prepare('SELECT COUNT(*) AS n FROM code_spans').get().n;
      assert.ok(tCount > 0, `truth_spans should be populated, got ${tCount}`);
      assert.ok(cCount > 0, `code_spans should be populated, got ${cCount}`);
    } finally {
      db.close();
    }

    // 2. File-level fallback on a glue file with zero @knowledge annotations (Aggregate.scala)
    const aggFile = 'generated-scaffold/scala/example/demo/application/aggregates/QuotaBucketAggregate.scala';
    const r2 = locateCodeLineV2({ rootDir: projDir, file: aggFile, line: 8 });
    assert.equal(r2.direction, 'code-to-truth');
    assert.ok(r2.matches.length >= 1, 'glue file must fall back to aggregate knowledge node');
    assert.ok(r2.matches.some(m => m.node.id === 'agg:QuotaBucket'));
    assert.ok(r2.matches.find(m => m.node.id === 'agg:QuotaBucket').truthLocations.length >= 1);

    // 3. Forward lookup from truth/ YAML line -> downstream code
    const truthLoc = r2.matches.find(m => m.node.id === 'agg:QuotaBucket').truthLocations[0];
    const r3 = locateCodeLineV2({ rootDir: projDir, file: truthLoc.file, line: truthLoc.startLine });
    assert.equal(r3.direction, 'truth-to-code');
    assert.ok(r3.matches.length >= 1);
    assert.ok(r3.matches[0].downstreamCode.length >= 1);

    // 4. CLI smoke with --format human and path:line shorthand
    const cliOut = execFileSync(process.execPath, [CLI_PATH, 'locate-v2', '--root', projDir, '--file', `${aggFile}:8`, '--format', 'human'], {
      encoding: 'utf8',
    });
    assert.match(cliOut, /\[LOCATE-V2\]/u);
    assert.match(cliOut, /agg:QuotaBucket/u);
    assert.match(cliOut, /truth -> truth\//u);
    assert.match(renderLocateV2Human(r1), /Matched Knowledge Nodes/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('coarising_distill and coarising_cloze_worker skills include PRD coverage, progressive A/B/C interview UX, and 5-item demo showcase', () => {
  const distillMd = readFileSync(join(REPO_ROOT, 'skills', 'coarising_distill', 'SKILL.md'), 'utf8');
  const discoveryMd = readFileSync(join(REPO_ROOT, 'skills', 'coarising_distill', 'references', 'discovery_and_uncertainty.md'), 'utf8');
  const clozeMd = readFileSync(join(REPO_ROOT, 'skills', 'coarising_cloze_worker', 'SKILL.md'), 'utf8');
  assert.ok(distillMd.split('\n').length <= 140, `coarising_distill SKILL.md must stay <= 140 lines (got ${distillMd.split('\n').length})`);
  assert.ok(clozeMd.split('\n').length <= 140, `coarising_cloze_worker SKILL.md must stay <= 140 lines (got ${clozeMd.split('\n').length})`);
  assert.match(distillMd, /signoff\/prd-coverage\.md/u);
  assert.match(distillMd, /--strict-prd-coverage/u);
  assert.match(distillMd, /Progressive Multiple-Choice Interview/u);
  assert.match(distillMd, /NEVER dump a wall of open-ended/u);
  assert.match(discoveryMd, /1\.1 Progressive Proposal-First Interview Protocol/u);
  assert.match(discoveryMd, /Ask 1 Atomic Decision at a Time/u);
  assert.match(clozeMd, /workshop\.html/u);
  assert.match(clozeMd, /scorecard-v2/u);
  assert.match(clozeMd, /locate-v2/u);
});
