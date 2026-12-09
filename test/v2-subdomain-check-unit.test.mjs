// Fast check-v2 orchestration tests for Issue #27 (TS target, zero scalac spawns).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { renderCheckV2Human, runCheckV2 } from '../lib/v2/check-v2.mjs';

function writeFile(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

function scaffoldTwoSubdomains(root) {
  writeFile(root, 'truth/domain-map.yaml', `
system: timedbox
boundedContexts:
  - name: timedbox-monolith
    subdomains: [identity, execution]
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
rules:
  [ACC_EMPTY] IF accountId == "" THEN SHALL reject request with ACC_EMPTY
  [ACC_OK]    WHILE accountId != ""
              WHEN Register
              SHALL emit AccountRegistered
              post:
                account.accountId' = accountId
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
rules:
  [FOC_EMPTY] IF sessionId == "" THEN SHALL reject request with FOC_EMPTY
  [FOC_OK]    WHILE sessionId != ""
              WHEN Start
              SHALL emit FocusSessionStarted
              post:
                session.sessionId' = sessionId
`);
}

test('Issue #27 check-v2 unit: missing truth, hard red-line baseline block, pass with/without domainMap & compile error tagging', () => {
  const missingWork = mkdtempSync(join(tmpdir(), 'truthsrc-issue27-chk-miss-'));
  try {
    writeFile(missingWork, 'truthsrc.v2.json', JSON.stringify({
      schemaVersion: 'co-arising.project/v2',
      packageName: 'cn.timedbox',
      packageIsolation: 'subdomain',
      brownfield: true,
      subdomains: [{ name: 'ghost', truthRoot: 'truth/ghost' }],
    }));
    const failCheck = runCheckV2({ rootDir: missingWork, strict: false, checkGaps: false });
    assert.equal(failCheck.passed, false);
    assert.equal(failCheck.brownfieldMode, undefined);
    assert.equal(failCheck.failedStage, 'compile');
    assert.equal(failCheck.compile.diagnostics[0].code, 'V2_SUBDOMAIN_TRUTH_MISSING');
  } finally {
    rmSync(missingWork, { recursive: true, force: true });
  }

  const checkWork = mkdtempSync(join(tmpdir(), 'truthsrc-issue27-chk-'));
  try {
    scaffoldTwoSubdomains(checkWork);
    writeFile(checkWork, 'truthsrc.v2.json', JSON.stringify({
      schemaVersion: 'co-arising.project/v2',
      packageName: 'cn.timedbox',
      targets: ['typescript'],
      packageIsolation: 'subdomain',
      domainMap: 'truth/domain-map.yaml',
      subdomains: [
        { name: 'identity', truthRoot: 'truth/identity' },
        { name: 'execution', truthRoot: 'truth/execution' },
      ],
    }));
    writeFile(checkWork, 'handwritten/scala/cn/timedbox/execution/domain/Bad.scala', [
      'package cn.timedbox.execution.domain',
      'import cn.timedbox.identity.domain.entities.UserAccountEntity',
      'object Bad',
    ].join('\n'));
    writeFile(checkWork, '.truthsrc/baseline.json', JSON.stringify({ schemaVersion: 'co-arising.baseline/v1', items: [] }));

    const failIsoCheck = runCheckV2({
      rootDir: checkWork,
      sync: true,
      strict: false,
      checkGaps: false,
      baselineFile: '.truthsrc/baseline.json',
    });
    assert.equal(failIsoCheck.passed, false);
    assert.equal(failIsoCheck.failedStage, 'verify');
    assert.match(renderCheckV2Human(failIsoCheck), /\[SUBDOMAIN_ISOLATION\]/);
    const mergedFromCheck = JSON.parse(readFileSync(join(checkWork, '.truthsrc/canonical-v2.json'), 'utf8'));
    assert.equal(mergedFromCheck.context, 'monolith');
    assert.equal(mergedFromCheck.subdomainIsolation.allowedCrossSubdomain.length, 1);

    rmSync(join(checkWork, 'handwritten/scala/cn/timedbox/execution/domain/Bad.scala'));
    writeFile(checkWork, 'truthsrc.v2.json', JSON.stringify({
      schemaVersion: 'co-arising.project/v2',
      packageName: 'cn.timedbox',
      targets: ['typescript'],
      packageIsolation: 'subdomain',
      subdomains: [
        { name: 'identity', truthRoot: 'truth/identity' },
        { name: 'execution', truthRoot: 'truth/execution' },
      ],
    }));
    const passIsoCheck = runCheckV2({ rootDir: checkWork, strict: false, checkGaps: false, baselineFile: '.truthsrc/baseline.json' });
    assert.equal(passIsoCheck.passed, true, renderCheckV2Human(passIsoCheck));
    assert.match(renderCheckV2Human(passIsoCheck), /subdomainIso=\d+ files \(0 violations\)/);
    const mergedNoDm = JSON.parse(readFileSync(join(checkWork, '.truthsrc/canonical-v2.json'), 'utf8'));
    assert.deepEqual(mergedNoDm.subdomainIsolation.allowedCrossSubdomain, []);

    writeFile(checkWork, 'truth/execution/behaviors/domain/execution.ears', 'slice FocusSession.Start\nrules:\n  [BROKEN] IF nonexistentField == 1 THEN SHALL reject request with ERR\n');
    const failCompile = runCheckV2({ rootDir: checkWork, strict: false, checkGaps: false });
    assert.equal(failCompile.passed, false);
    assert.equal(failCompile.failedStage, 'compile');
    assert.ok(failCompile.compile.diagnostics.some(d => d.subdomain === 'execution'));
  } finally {
    rmSync(checkWork, { recursive: true, force: true });
  }
});
