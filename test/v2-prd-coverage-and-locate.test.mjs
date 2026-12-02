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

test('coarising_distill and coarising_cloze_worker skills include PRD coverage, 5-archetype gap routing, jurisdiction-first legal funnel, and 5-item demo showcase', () => {
  const distillMd = readFileSync(join(REPO_ROOT, 'skills', 'coarising_distill', 'SKILL.md'), 'utf8');
  const discoveryMd = readFileSync(join(REPO_ROOT, 'skills', 'coarising_distill', 'references', 'discovery_and_uncertainty.md'), 'utf8');
  const clozeMd = readFileSync(join(REPO_ROOT, 'skills', 'coarising_cloze_worker', 'SKILL.md'), 'utf8');
  assert.ok(distillMd.split('\n').length <= 140, `coarising_distill SKILL.md must stay <= 140 lines (got ${distillMd.split('\n').length})`);
  assert.ok(clozeMd.split('\n').length <= 140, `coarising_cloze_worker SKILL.md must stay <= 140 lines (got ${clozeMd.split('\n').length})`);
  assert.match(distillMd, /signoff\/prd-coverage\.md/u);
  assert.match(distillMd, /--strict-prd-coverage/u);
  assert.match(distillMd, /5-Archetype Gap Matrix/u);
  assert.match(distillMd, /Jurisdiction-First/u);
  assert.match(distillMd, /NEVER dump a wall of open-ended/u);
  assert.match(discoveryMd, /1\.1 Progressive Proposal-First Interview Protocol/u);
  assert.match(discoveryMd, /1\.2 Information-Gap Routing Matrix/u);
  assert.match(discoveryMd, /1\.3 Plain-Language Summary & Zero-Jargon Debt Translation/u);
  assert.match(discoveryMd, /2-Step Jurisdiction-First Funnel/u);
  assert.match(discoveryMd, /Technical Evidence Intake/u);
  assert.match(clozeMd, /plain language/u);
  assert.match(clozeMd, /workshop\.html/u);
  assert.match(clozeMd, /scorecard-v2/u);
  assert.match(clozeMd, /locate-v2/u);
});

test('Ring 5 anti-fake-green gates: dual-metric PRD coverage, V2_LINEAGE_UNSPECIFIED_STORY, openDebt, and scorecard-v2 releaseReadiness', async () => {
  const { buildQualityScorecardV2, renderQualityScorecardMarkdown } = await import('../lib/v2/scorecard-v2.mjs');
  const prdText = [
    '# Exam PRD',
    '',
    'Candidates can deposit exam fees into their wallet.',
    'Refunds after triple-UNKNOWN timeout are handled manually.',
  ].join('\n') + '\n';

  const fixture = buildPrdFixture({
    prdText,
    prdRequirementsYaml: `prdRequirements:
  sourceFile: docs/prd.md
  sourceSha256: "__SHA__"
  items:
    - id: REQ-001
      section: "Deposit"
      summary: "Deposit exam fee"
      disposition: covered
      lineRange: [3, 3]
    - id: REQ-002
      section: "ManualRefund"
      summary: "Manual refund after triple UNKNOWN"
      disposition: covered
      lineRange: [4, 4]
externContracts:
  - name: gatewayNotify
    ownerPort: WalletApi
    params:
      - walletId: String
    protocol:
      description: "Notify external payment gateway"
      transport: http
      endpoint:
        urlKey: gateway.url
      outcomeMapping:
        - when: { field: code, eq: "0" }
          result: true
        - when: { default: true }
          result: unknown
      counterpartyDocRef: "counterparty-spec://gw-v1"
      verification:
        tier: unverified`,
    storyPrdRefs: '    prdRefs: [REQ-001, REQ-002]',
    useCasePrdRefs: '    prdRefs: [REQ-001]',
  });

  // Add a second narrative-only story mapped exclusively to REQ-002 (no dispatches, no .ears!)
  const yamlPath = join(fixture.structsDir, 'core.yaml');
  const updatedYaml = readFileSync(yamlPath, 'utf8')
    .replace('    prdRefs: [REQ-001, REQ-002]', '    prdRefs: [REQ-001]')
    + `  - name: ManualRefundStory
    role: Customer
    goal: Handle manual refund
    prdRefs: [REQ-002]
`;
  writeFileSync(yamlPath, updatedYaml, 'utf8');

  try {
    const canPath = join(fixture.root, '.truthsrc', 'canonical-v2.json');
    const res = compileCanonicalV2({
      structuresDir: fixture.structsDir,
      specsPath: fixture.behsDir,
      outFile: canPath,
      outSignoffDir: fixture.signoffDir,
      projectRoot: fixture.root,
      strictPrdCoverage: true,
      checkBilingual: false,
    });
    assert.equal(res.passed, true, `Phase 1 compile should pass with honest warnings, got: ${JSON.stringify(res.diagnostics)}`);

    // 1. V2_LINEAGE_UNSPECIFIED_STORY & V2_PRD_NARRATIVE_ONLY warnings surfaced loudly
    const codes = new Set(res.diagnostics.map(d => d.code));
    assert.ok(codes.has('V2_LINEAGE_UNSPECIFIED_STORY'), `expected V2_LINEAGE_UNSPECIFIED_STORY in ${[...codes]}`);
    assert.ok(codes.has('V2_PRD_NARRATIVE_ONLY'), `expected V2_PRD_NARRATIVE_ONLY in ${[...codes]}`);

    // 2. Dual-metric PRD coverage catches shallow narrative-only shell (100% narrative vs 50% executable!)
    assert.equal(res.canonical.prdCoverage.forwardCoveragePct, 100);
    assert.equal(res.canonical.prdCoverage.executableCoveragePct, 50);
    assert.deepEqual(res.canonical.prdCoverage.narrativeOnlyIds, ['REQ-002']);

    // 3. Honest openDebt surfaced on compile result & signoff/prd-coverage.md
    assert.equal(res.openDebt.unverifiedExterns.length, 1);
    assert.equal(res.openDebt.unverifiedExterns[0].name, 'gatewayNotify');
    assert.ok(res.openDebt.narrativeOnlyStories.includes('ManualRefundStory'));

    const covMd = readFileSync(join(fixture.signoffDir, 'prd-coverage.md'), 'utf8');
    assert.match(covMd, /Executable Behavior Coverage/u);
    assert.match(covMd, /1\/2 \(50%\)/u);
    assert.match(covMd, /NARRATIVE-ONLY/u);
    assert.match(covMd, /Honest Open-Debt & Release Readiness Ledger/u);

    // 4. scorecard-v2 KPI-5 blocks release on unverifiedExterns & narrativeOnlyStories
    const scStrict = buildQualityScorecardV2({ rootDir: fixture.root, canonicalFile: canPath });
    assert.equal(scStrict.kpis.releaseReadiness.passed, false);
    assert.equal(scStrict.kpis.releaseReadiness.unverifiedExterns.length, 1);
    assert.ok(scStrict.kpis.releaseReadiness.narrativeOnlyStories.includes('ManualRefundStory'));
    assert.match(renderQualityScorecardMarkdown(scStrict), /5\. Release Readiness/u);

    // Passing allowUnverifiedExterns waives only unverified externs (narrativeOnlyStories still flags unless deferred)
    const scDemo = buildQualityScorecardV2({ rootDir: fixture.root, canonicalFile: canPath, allowUnverifiedExterns: true });
    assert.equal(scDemo.kpis.releaseReadiness.allowUnverifiedExterns, true);
    assert.ok(!scDemo.kpis.releaseReadiness.issues.some(i => i.includes('tier=unverified')));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
