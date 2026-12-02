import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function buildProtocolProject(extraProtocolLines) {
  const root = mkdtempSync(join(tmpdir(), 'truthsrc-issue6-'));
  const structs = join(root, 'truth', 'structures');
  const behs = join(root, 'truth', 'behaviors');
  mkdirSync(structs, { recursive: true });
  mkdirSync(behs, { recursive: true });

  writeFileSync(join(structs, 'context.yaml'), `
system: demo
context: onboard
types:
  - name: CustomerId
    base: String
    constraints:
      minLength: 1
      maxLength: 32
ports:
  - name: KycGateway
    kind: outbound
  - name: OnboardPortal
    kind: inbound
    operations:
      - name: enroll
        parameters:
          - customerId: CustomerId
aggregates:
  - name: Account
    id: accountId
    aliases: [account]
    stateFields:
      - name: accountId
        type: String
      - name: status
        type: String
        default: "PENDING"
        enum: [PENDING, ACTIVE]
    commands:
      - name: Activate
        parameters:
          - accountId: String
    events:
      - name: AccountActivated
        payload:
          - accountId: String
externContracts:
  - name: kycApproved
    ownerPort: KycGateway
    params:
      - customerId: CustomerId
    protocol:
      transport: http
      endpoint:
        urlKey: kyc.server.url
        method: POST
      wire:
        format: json
        envelope: []
        bodyFields: [customerId]
      outcomeMapping:
        - when: { field: ok, eq: "1" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: customerId
      timeout: 5s
      retries: { max: 1, backoff: fixed }
${extraProtocolLines}
stories:
  - name: EnrollCustomer
    role: Customer
    goal: "Enroll after KYC approval"
    soThat: "Only verified accounts activate"
    coversUseCases: []
    pins: []
    responses: []
`, 'utf8');

  writeFileSync(join(behs, 'account.domain.ears'), `
slice Account.Activate

rules:
  [ACT_DONE] IF account.status != "PENDING"
             WHEN Activate
             THEN SHALL succeed-empty

  [ACT_OK]   WHILE account.status == "PENDING"
             WHEN Activate
             SHALL emit AccountActivated
             post:
               account.status' = "ACTIVE"
`, 'utf8');

  writeFileSync(join(behs, 'enroll.story.ears'), `
story EnrollCustomer layer application

where:
  extern kycApproved(customerId) as "KYC approved"

rules:
  [KYC_01] IF not kycApproved(customerId)
           WHEN OnboardPortal.enroll
           THEN SHALL reject request with KYC_REJECTED

  [KYC_02] WHILE kycApproved(customerId)
           WHEN OnboardPortal.enroll
           SHALL dispatch Account.Activate
`, 'utf8');

  return { root, structs, behs };
}

describe('Issue #6: coarising_extern_integrate skill, protocol metadata & strict landing gates', () => {
  it('ships complete modular skills/coarising_extern_integrate bundle with SKILL.md <= 140 lines and all 3 references', () => {
    const skillDir = join(REPO_ROOT, 'skills', 'coarising_extern_integrate');
    const skillMdPath = join(skillDir, 'SKILL.md');
    assert.ok(existsSync(skillMdPath), 'SKILL.md must exist');
    const skillMd = readFileSync(skillMdPath, 'utf8');
    const lineCount = skillMd.split('\n').length;
    assert.ok(lineCount <= 140, `SKILL.md should stay concise (<= 140 lines), got ${lineCount}`);
    assert.match(skillMd, /^---\nname: coarising-extern-integrate\n/u);
    for (const ref of ['http_sftp_protocol.md', 'mq_protocol.md', 'live_probe_and_gates.md']) {
      assert.ok(existsSync(join(skillDir, 'references', ref)), `missing reference ${ref}`);
      assert.match(skillMd, new RegExp(`references/${ref}`, 'u'));
    }
  });

  it('keeps skills/coarising_distill synced with HTTP/SFTP/MQ extern protocol collection and coarising-extern-integrate handoff', () => {
    const distillDir = join(REPO_ROOT, 'skills', 'coarising_distill');
    const skillMd = readFileSync(join(distillDir, 'SKILL.md'), 'utf8');
    const discoveryRef = readFileSync(join(distillDir, 'references', 'discovery_and_uncertainty.md'), 'utf8');
    const contractsRef = readFileSync(join(distillDir, 'references', 'contracts_and_pipelines.md'), 'utf8');

    assert.ok(skillMd.split('\n').length <= 140, `coarising_distill SKILL.md should stay concise (<= 140 lines)`);
    assert.match(skillMd, /--strict-extern-protocol/u);
    assert.match(skillMd, /coarising-extern-integrate/u);
    assert.match(skillMd, /mock-externs-v2/u);
    assert.match(discoveryRef, /3\.1 External System Protocol Collection Checklist/u);
    assert.match(discoveryRef, /transport: mq/u);
    assert.match(discoveryRef, /counterpartyDocRef/u);
    assert.match(contractsRef, /transport: mq/u);
    assert.match(contractsRef, /V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ/u);
    assert.match(contractsRef, /V2_EXTERN_PROTOCOL_DESCRIPTION_MISSING/u);
    assert.match(contractsRef, /V2_EXTERN_PROTOCOL_ANCHOR_REQUIRED/u);
    assert.match(contractsRef, /governance\/counterparty-fixtures/u);
  });

  it('normalizes description, counterpartyDocRef, and valid live-probed verification under --strict-extern-protocol', () => {
    const extra = `      description: "Verify customer KYC approval via external KYC gateway."
      counterpartyDocRef: "counterparty-spec://kyc-v2#approve"
      verification:
        tier: live-probed
        verifiedAt: "2026-12-01"
        evidenceRef: ".truthsrc/extern-evidence/kycApproved.json"
        approvedBy: "barry"`;
    const { root, structs, behs } = buildProtocolProject(extra);
    try {
      const compiled = compileCanonicalV2({
        structuresDir: structs,
        specsPath: behs,
        checkBilingual: false,
        strictExternProtocol: true,
      });
      assert.equal(compiled.passed, true, `expected pass, got: ${JSON.stringify(compiled.diagnostics)}`);
      const ec = compiled.canonical.structures.externContracts.find(e => e.name === 'kycApproved');
      assert.equal(ec.protocol.description, 'Verify customer KYC approval via external KYC gateway.');
      assert.equal(ec.protocol.counterpartyDocRef, 'counterparty-spec://kyc-v2#approve');
      assert.equal(ec.protocol.verification.tier, 'live-probed');
      assert.equal(ec.protocol.verification.evidenceRef, '.truthsrc/extern-evidence/kycApproved.json');
      assert.equal(ec.protocol.verification.approvedBy, 'barry');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces strict landing gates (missing description, missing anchor, invalid/leaking live evidence)', () => {
    // 1. Missing description & missing anchor under strictExternProtocol
    {
      const { root, structs, behs } = buildProtocolProject('');
      try {
        const compiled = compileCanonicalV2({
          structuresDir: structs,
          specsPath: behs,
          checkBilingual: false,
          strictExternProtocol: true,
        });
        assert.equal(compiled.passed, false);
        assert.ok(compiled.diagnostics.some(d => d.code === 'V2_EXTERN_PROTOCOL_DESCRIPTION_MISSING'));
        assert.ok(compiled.diagnostics.some(d => d.code === 'V2_EXTERN_PROTOCOL_ANCHOR_REQUIRED'));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    // 2. live-probed without approvedBy -> V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID
    {
      const extra = `      description: "KYC check"
      counterpartyDocRef: "counterparty-spec://kyc-v2"
      verification:
        tier: live-probed
        evidenceRef: ".truthsrc/extern-evidence/kyc.json"`;
      const { root, structs, behs } = buildProtocolProject(extra);
      try {
        const compiled = compileCanonicalV2({ structuresDir: structs, specsPath: behs, checkBilingual: false });
        assert.equal(compiled.passed, false);
        assert.ok(compiled.diagnostics.some(d => d.code === 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID'));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    // 3. Literal URL / secret leaked in evidenceRef -> V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID (urlKey red line)
    {
      const extra = `      description: "KYC check"
      counterpartyDocRef: "counterparty-spec://kyc-v2"
      verification:
        tier: live-probed
        evidenceRef: "https://sandbox.kyc.internal/probe?secret=abc"
        approvedBy: "barry"`;
      const { root, structs, behs } = buildProtocolProject(extra);
      try {
        const compiled = compileCanonicalV2({ structuresDir: structs, specsPath: behs, checkBilingual: false });
        assert.equal(compiled.passed, false);
        assert.ok(compiled.diagnostics.some(d => d.code === 'V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID'));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
