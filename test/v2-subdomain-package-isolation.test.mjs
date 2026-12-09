// Issue #27 live ScalaTest E2E integration:
// Single root truthsrc.v2.json -> runCheckV2 --sync -> real scalac + ScalaTest across 3 isolated subdomains -> scorecard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { renderCheckV2Human, runCheckV2 } from '../lib/v2/check-v2.mjs';
import { buildQualityScorecardV2 } from '../lib/v2/scorecard-v2.mjs';
import { detectScalaToolchain } from '../lib/v2/verify-gate.mjs';

function writeFile(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

function scaffoldThreeSubdomainTruth(root) {
  writeFile(root, 'truth/domain-map.yaml', `
system: timedbox
boundedContexts:
  - name: timedbox-monolith
    subdomains: [identity, planning, execution]
    package: cn.timedbox
integrations:
  - id: identity-to-execution
    upstreamSubdomain: identity
    upstreamEvent: UserAccount.AccountRegistered
    downstreamSubdomain: execution
    downstreamTarget: FocusSession.Start
    pattern: ACL
`);
  writeFile(root, 'truth/identity/structures/identity.yaml', `
system: timedbox
subdomain: identity
context: identity
aggregates:
  - name: UserAccount
    aliases: [account, state]
    stateFields:
      - name: accountId
        type: String
        default: ""
      - name: active
        type: Bool
        default: false
    commands:
      - name: Register
        produces: [AccountRegistered]
        parameters:
          - name: accountId
            type: String
    events:
      - name: AccountRegistered
        fields:
          - name: accountId
            type: String
`);
  writeFile(root, 'truth/identity/behaviors/domain/identity.ears', `
slice UserAccount.Register
axioms:
  [ACC_INV] ALWAYS account.active == false OR account.accountId != ""
rules:
  [ACC_EMPTY] IF accountId == "" THEN SHALL reject request with ACC_EMPTY
  [ACC_OK]    WHILE accountId != ""
              WHEN Register
              SHALL emit AccountRegistered
              post:
                account.accountId' = accountId
                account.active' = true
`);
  writeFile(root, 'truth/planning/structures/planning.yaml', `
system: timedbox
subdomain: planning
context: planning
aggregates:
  - name: TimeBlock
    aliases: [block, state]
    stateFields:
      - name: blockId
        type: String
        default: ""
      - name: minutes
        type: Int
        default: 0
    commands:
      - name: Schedule
        produces: [TimeBlockScheduled]
        parameters:
          - name: blockId
            type: String
          - name: minutes
            type: Int
    events:
      - name: TimeBlockScheduled
        fields:
          - name: blockId
            type: String
          - name: minutes
            type: Int
`);
  writeFile(root, 'truth/planning/behaviors/domain/planning.ears', `
slice TimeBlock.Schedule
axioms:
  [BLK_INV] ALWAYS block.minutes >= 0
rules:
  [BLK_BAD] IF minutes <= 0 THEN SHALL reject request with BLK_BAD
  [BLK_OK]  WHILE minutes > 0
            WHEN Schedule
            SHALL emit TimeBlockScheduled
            post:
              block.blockId' = blockId
              block.minutes' = minutes
`);
  writeFile(root, 'truth/execution/structures/execution.yaml', `
system: timedbox
subdomain: execution
context: execution
aggregates:
  - name: FocusSession
    aliases: [session, state]
    stateFields:
      - name: sessionId
        type: String
        default: ""
      - name: running
        type: Bool
        default: false
    commands:
      - name: Start
        produces: [FocusSessionStarted]
        parameters:
          - name: sessionId
            type: String
    events:
      - name: FocusSessionStarted
        fields:
          - name: sessionId
            type: String
`);
  writeFile(root, 'truth/execution/behaviors/domain/execution.ears', `
slice FocusSession.Start
axioms:
  [FOC_INV] ALWAYS session.running == false OR session.sessionId != ""
rules:
  [FOC_EMPTY] IF sessionId == "" THEN SHALL reject request with FOC_EMPTY
  [FOC_OK]    WHILE sessionId != ""
              WHEN Start
              SHALL emit FocusSessionStarted
              post:
                session.sessionId' = sessionId
                session.running' = true
`);
}

test('Issue #27 E2E: single root truthsrc.v2.json -> runCheckV2 --sync + live ScalaTest oracle + scorecard', () => {
  const work = mkdtempSync(join(tmpdir(), 'truthsrc-issue27-e2e-'));
  try {
    scaffoldThreeSubdomainTruth(work);
    writeFile(work, 'truthsrc.v2.json', JSON.stringify({
      schemaVersion: 'co-arising.project/v2',
      system: 'timedbox',
      context: 'timedbox-monolith',
      packageName: 'cn.timedbox',
      targets: ['scala-cqrs-play-service-v2'],
      packageIsolation: 'subdomain',
      rootBuild: true,
      domainMap: 'truth/domain-map.yaml',
      subdomains: [
        { name: 'identity', truthRoot: 'truth/identity' },
        { name: 'planning', truthRoot: 'truth/planning', hasHandwrittenTests: false },
        { name: 'execution', truthRoot: 'truth/execution' },
      ],
    }, null, 2));
    writeFile(work, 'build.sbt', 'ThisBuild / scalaVersion := "2.13.14"\n');
    writeFile(work, 'target/test-reports/TEST-TimedboxSpec.xml', '<testsuite name="TimedboxSpec" tests="6" failures="0" errors="0" skipped="0"></testsuite>\n');

    const tc = detectScalaToolchain();
    const check = runCheckV2({
      rootDir: work,
      sync: true,
      strict: tc.available,
    });
    assert.equal(check.passed, true, renderCheckV2Human(check));
    assert.equal(check.verify.manifestCheck.passed, true);
    assert.equal(check.verify.onionCheck.passed, true);
    assert.equal(check.verify.subdomainIsolationCheck.enabled, true);
    assert.equal(check.verify.subdomainIsolationCheck.passed, true);
    assert.ok(check.verify.subdomainIsolationCheck.checkedCount >= 6);
    if (tc.available) {
      assert.equal(check.verify.scalaCheck.skipped, false);
      assert.equal(check.verify.scalaCheck.passed, true);
      assert.ok(check.verify.scalaCheck.suiteClasses.length >= 3, 'all 3 subdomain specs must execute in one ScalaTest run');
    }
    assert.match(renderCheckV2Human(check), /subdomainIso=\d+ files \(0 violations\)/);

    const sc = buildQualityScorecardV2({ rootDir: work });
    assert.equal(sc.passed, true);
    assert.equal(sc.kpis.aggregateAxiomCoverage.totalAggregates, 3);
    assert.equal(sc.kpis.aggregateAxiomCoverage.coveragePct, 100);
    assert.equal(sc.kpis.ciExecution.junit?.tests, 6);
    assert.equal(sc.subdomainIsolation?.enabled, true);
    assert.deepEqual(sc.evidencePack.subdomainIsolation?.subdomains, ['identity', 'planning', 'execution']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
