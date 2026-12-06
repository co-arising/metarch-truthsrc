import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBlindBackTranslationPacketV2,
  diffOriginalPrdAgainstBlindV2,
  extractPrdClauses,
  renderBackTranslationDeltaMarkdownV2,
  renderBackTranslationHumanV2,
  renderBlindBackTranslationMarkdownV2,
  tokenizeBilingual,
  writeBackTranslationFiles,
} from '../lib/v2/back-translation.mjs';
import { emitSignoffDocs } from '../lib/v2/signoff.mjs';
import { backTranslateV2Cli } from '../lib/v2/cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeCanonicalWithPrdMetadata() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'wallet',
    subdomain: 'payments',
    context: 'transfers',
    canonicalSha256: '1234567890abcdef1234567890abcdef',
    structures: {
      prdRequirements: {
        sourceFile: 'docs/prd.md',
        items: [{ id: 'REQ-1', summary: 'SECRET_PRD_ONLY_TEXT' }],
      },
      stateApi: { enabled: true },
      roles: [
        { name: 'Customer', kind: 'human', description: 'End user initiating transfers' },
        { name: 'Scheduler', kind: 'scheduler' },
      ],
      aggregates: [
        {
          name: 'Transfer',
          idField: 'transferId',
          stateFields: [
            { name: 'status', type: 'String', enumValues: ['pending', 'settled'] },
            { name: 'amount', type: 'Decimal' },
            { name: 'state' },
          ],
          commands: [
            { name: 'InitiateTransfer', produces: ['TransferInitiated'] },
            { name: 'CancelTransfer', produces: ['TransferCancelled'] },
            { name: 'NoOpPing', produces: [] },
          ],
          events: [
            { name: 'TransferInitiated' },
            { name: 'TransferCancelled' },
            { name: 'UnfoldedAudit' },
          ],
        },
        {
          name: 'EmptyAgg',
          stateFields: [],
          commands: [],
          events: [],
        },
      ],
      readModels: [
        {
          name: 'transfer-status-view',
          sourceAggregate: 'Transfer',
          visibleTo: ['Customer'],
          rowScope: 'self',
          prdRefs: ['REQ-1'],
          fields: [{ name: 'status', type: 'String' }, { name: 'amount', type: 'Decimal' }],
        },
        {
          name: 'ops-audit-view',
          sourceAggregate: 'Transfer',
          visibleTo: ['Ops'],
          fields: [{ name: 'status', type: 'String' }],
        },
        {
          name: 'resolved-rm-view',
          fields: [{ name: 'flag' }],
        },
      ],
      ports: [
        {
          name: 'TransferPortal',
          operations: [
            {
              name: 'initiate',
              returns: 'TransferAck',
              callerKind: 'human',
              authz: { mode: 'static-roles', action: 'transfers:init', allowedRoles: ['Customer'] },
            },
            {
              name: 'getTransfer',
              returns: 'transfer-status-view',
              callerKind: 'human',
              authz: { mode: 'static-roles', action: 'transfers:get', allowedRoles: ['Customer'] },
            },
            {
              name: 'queryLimits',
              returns: 'LimitsDto',
              callerKind: 'human',
              authz: { mode: 'public', action: 'transfers:limits' },
            },
            {
              name: 'rawHealth',
              returns: 'HealthAck',
              callerKind: 'human',
            },
            {
              name: 'fetchViaResolved',
              returnsResolvedType: { typeName: 'resolved-rm-view' },
              callerKind: 'human',
              authz: { mode: 'public', action: 'transfers:resolved' },
            },
          ],
        },
      ],
      stories: [
        {
          name: 'InitiateTransferStory',
          role: 'Customer',
          goal: 'Submit a domestic bank transfer',
          soThat: 'Funds move safely with balance validation',
          prdRefs: ['REQ-1'],
          views: ['ops-audit-view'],
        },
        {
          name: 'TransferQueryStory',
          role: 'Customer',
          queryPort: 'TransferPortal',
          description: 'Inspect transfer status and daily limits',
          views: ['transfer-status-view'],
        },
        {
          name: 'WaivedOpsStory',
          role: 'Ops',
          waiveBehavior: true,
        },
        {
          name: 'DeferredForexStory',
          status: 'deferred',
        },
        {
          name: 'NarrativeOnlyStory',
          role: 'Auditor',
        },
      ],
      journeys: [
        {
          id: 'pay-journey',
          name: 'Payment Journey',
          persona: 'Customer',
          goal: 'Send and track transfers',
          stages: [{ name: 'Send', stories: ['InitiateTransferStory', 'TransferQueryStory'] }],
        },
      ],
      pipelines: [
        { name: 'NightlySettlement', steps: [{ id: 's1', command: 'Transfer.SettleBatch' }, { id: 's2', invokeSaga: 'CompSaga' }] },
      ],
      sagas: [
        { name: 'RefundSaga', triggerEvent: 'Transfer.TransferFailed' },
        { id: 'IdOnlySaga' },
      ],
      externContracts: [
        {
          name: 'BankClearingGateway',
          ownerPort: 'TransferPortal',
          protocol: {
            transport: 'http',
            legacyAnchor: 'LegacyBank.java:42',
            counterpartyDocRef: 'partner-doc://v1',
            verification: { tier: 'counterparty-fixture' },
          },
        },
        {
          name: 'SmsNotifier',
          ownerPort: 'TransferPortal',
          protocol: { transport: 'mq' },
        },
        {
          name: 'BareExtern',
        },
      ],
      compliance: {
        industry: 'finance',
        jurisdictions: ['CN-PIPL'],
        dataResidency: 'cn-mainland',
        erasureRequired: true,
        piiStrategy: 'pii-vault',
        retentionPolicy: '5y',
        obligations: [{ id: 'OB-1', regulation: 'PIPL', summary: 'mask', legalSignoff: 'approved' }],
      },
      eventFlow: {
        hotspots: [
          { id: 'HS-CUTOFF', status: 'open', blocking: true, question: 'Cutoff time?' },
          { id: 'HS-DONE', status: 'resolved', blocking: false, question: 'Done' },
        ],
      },
    },
    behaviors: [
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Transfer.InitiateTransfer',
        axioms: [
          { kind: 'invariant', name: 'non_negative_amount' },
          { kind: 'invariant', id: 'INV_ID_ONLY' },
          { kind: 'invariant' },
          { kind: 'precondition', name: 'ignored_non_invariant' },
        ],
        rules: [
          {
            id: 'R1',
            command: 'InitiateTransfer',
            actions: [
              { kind: 'reject', code: 'INSUFFICIENT_FUNDS' },
              { kind: 'reject' },
              { kind: 'emit', modality: 'MAY', event: 'TransferCancelled' },
            ],
          },
          {
            id: 'R2',
            actions: [
              { kind: 'emit', modality: 'SHALL', event: 'TransferInitiated' },
              { kind: 'emit', modality: 'SHALL', event: 'UnfoldedAudit' },
              { kind: 'emit', modality: 'SHALL' },
            ],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Transfer.NoOpPing',
        rules: [{ id: 'R3', command: 'NoOpPing', actions: [] }],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'InitiateTransferStory',
        rules: [
          { id: 'S1', command: 'TransferPortal.initiate', actions: [{ kind: 'dispatch', target: 'Transfer.InitiateTransfer' }, { kind: 'dispatch' }] },
          { id: 'S1b', command: 'TransferPortal.rawHealth', actions: [] },
        ],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'TransferQueryStory',
        rules: [
          { id: 'S2', command: 'TransferPortal.getTransfer', actions: [] },
          { id: 'S3', command: 'TransferPortal.queryLimits', actions: [] },
          { id: 'S4', command: 'TransferPortal.fetchViaResolved', actions: [] },
        ],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'SettlementPolicy',
        rules: [
          {
            id: 'P1',
            triggerKind: 'event',
            when: 'Transfer.TransferInitiated',
            actions: [{ kind: 'dispatch', target: 'Transfer.ConfirmClearing' }, { kind: 'dispatch' }],
          },
        ],
      },
    ],
    eventFolds: [
      {
        aggregate: 'Transfer',
        event: 'TransferInitiated',
        assignments: [
          { target: { segments: ['state', 'status'] } },
          { target: { segments: ['amount'] } },
          { target: { segments: ['state'] } },
          { target: { segments: [] } },
          {},
        ],
      },
    ],
    prdCoverage: {
      schemaVersion: 'co-arising.prd-coverage/v1',
      sourceFile: 'docs/prd.md',
      sourceStatus: 'verified',
      counts: {
        totalItems: 1,
        coveredTargets: 1,
        coveredMatched: 1,
        executableMatched: 1,
        narrativeOnly: 0,
        uncovered: 0,
        deferred: 0,
        outOfScope: 0,
        requiredTruthUnits: 0,
        tracedTruthUnits: 0,
        orphanTruthUnits: 0,
        totalSubstantiveLines: 1,
        coveredSubstantiveLines: 1,
        unmappedLineCount: 0,
      },
      forwardCoveragePct: 100,
      executableCoveragePct: 100,
      reverseCoveragePct: 100,
      lineCoveragePct: 100,
      uncoveredIds: [],
      narrativeOnlyIds: [],
      items: [],
      truthUnits: [],
      unmappedLines: [],
    },
  };
}

test('buildBlindBackTranslationPacketV2 strips all PRD/legacy metadata and renders clean reverse-PRD draft', () => {
  const packet = buildBlindBackTranslationPacketV2(makeCanonicalWithPrdMetadata());
  assert.equal(packet.schemaVersion, 'co-arising.back-translation-packet/v1');
  assert.equal(packet.readOnly, true);
  assert.equal(packet.leakCheck.passed, true);
  assert.deepEqual(packet.leakCheck.leakedKeys, []);

  // Verify zero PRD/legacy string leakage
  const serialized = JSON.stringify(packet);
  assert.equal(serialized.includes('SECRET_PRD_ONLY_TEXT'), false);
  assert.equal(serialized.includes('LegacyBank.java'), false);
  assert.equal(serialized.includes('partner-doc://v1'), false);
  assert.equal(serialized.includes('REQ-1'), false);

  // Actors & journeys
  assert.equal(packet.roles.length, 2);
  assert.equal(packet.roles[0].name, 'Customer');
  assert.equal(packet.roles[0].kind, 'human');
  assert.equal(packet.roles[0].description, 'End user initiating transfers');
  assert.equal(packet.roles[1].kind, 'scheduler');
  assert.equal(packet.roles[1].description, '');
  assert.equal(packet.journeys.length, 1);
  assert.equal(packet.journeys[0].id, 'pay-journey');
  assert.equal(packet.journeys[0].goal, 'Send and track transfers');
  assert.equal(packet.journeys[0].stages[0].name, 'Send');

  // Stories & implementation truth
  const byStory = new Map(packet.stories.map(s => [s.name, s]));
  assert.equal(byStory.get('InitiateTransferStory').status, 'implemented');
  assert.equal(byStory.get('InitiateTransferStory').routes.length, 2);
  const rawRoute = byStory.get('InitiateTransferStory').routes.find(r => r.operation === 'TransferPortal.rawHealth');
  assert.equal(rawRoute.authzMode, 'undeclared');
  assert.deepEqual(rawRoute.allowedRoles, []);
  assert.equal(byStory.get('TransferQueryStory').status, 'implemented');
  assert.equal(byStory.get('TransferQueryStory').goal, 'Inspect transfer status and daily limits');
  assert.equal(byStory.get('TransferQueryStory').routes.length, 3);
  assert.equal(byStory.get('WaivedOpsStory').status, 'waived');
  assert.equal(byStory.get('DeferredForexStory').status, 'deferred');
  assert.equal(byStory.get('NarrativeOnlyStory').status, 'narrative-only');

  // Domain capabilities
  const transfer = packet.domainCapabilities[0];
  assert.equal(transfer.aggregate, 'Transfer');
  assert.deepEqual(transfer.invariants, ['INV_ID_ONLY', 'invariant', 'non_negative_amount']);
  assert.deepEqual(transfer.stateFields[0].enumValues, ['pending', 'settled']);
  assert.equal(transfer.stateFields[2].type, 'unknown');
  const initCmd = transfer.commands.find(c => c.command === 'InitiateTransfer');
  assert.equal(initCmd.implemented, true);
  assert.equal(initCmd.ruleCount, 2);
  assert.deepEqual(initCmd.rejectCodes, ['INSUFFICIENT_FUNDS']);
  assert.deepEqual(initCmd.emittedEvents, ['TransferInitiated', 'UnfoldedAudit']);
  assert.deepEqual(initCmd.postUpdatedFields, ['amount', 'state', 'status']);
  const noOpCmd = transfer.commands.find(c => c.command === 'NoOpPing');
  assert.equal(noOpCmd.implemented, true);
  assert.deepEqual(noOpCmd.rejectCodes, []);
  assert.deepEqual(noOpCmd.emittedEvents, []);
  assert.deepEqual(noOpCmd.postUpdatedFields, []);
  const cancelCmd = transfer.commands.find(c => c.command === 'CancelTransfer');
  assert.equal(cancelCmd.implemented, false);
  const emptyAgg = packet.domainCapabilities.find(d => d.aggregate === 'EmptyAgg');
  assert.deepEqual(emptyAgg.stateFields, []);
  assert.deepEqual(emptyAgg.commands, []);

  // ReadModels, automations, externs, compliance, exclusions
  const byRm = new Map(packet.readModels.map(r => [r.name, r]));
  assert.equal(byRm.get('transfer-status-view').hasHttpRoute, true);
  assert.equal(byRm.get('transfer-status-view').httpRoutes.length, 3);
  assert.equal(byRm.get('transfer-status-view').rowScope, 'self');
  assert.deepEqual(byRm.get('transfer-status-view').visibleTo, ['Customer']);
  assert.equal(byRm.get('transfer-status-view').stateApiRoute, 'GET /api/v1/transfers/aggregates/transfer/:id');
  assert.equal(byRm.get('ops-audit-view').hasHttpRoute, false);
  assert.equal(byRm.get('resolved-rm-view').hasHttpRoute, true);
  assert.equal(byRm.get('resolved-rm-view').fields[0].type, 'unknown');
  assert.equal(byRm.get('resolved-rm-view').stateApiRoute, null);

  assert.equal(packet.automations.policies.length, 1);
  assert.deepEqual(packet.automations.policies[0].triggerEvents, ['Transfer.TransferInitiated']);
  assert.deepEqual(packet.automations.policies[0].dispatchedCommands, ['Transfer.ConfirmClearing']);
  assert.equal(packet.automations.pipelines.length, 1);
  assert.equal(packet.automations.pipelines[0].steps[0].command, 'Transfer.SettleBatch');
  assert.equal(packet.automations.pipelines[0].steps[1].command, 'CompSaga');
  assert.equal(packet.automations.sagas.length, 2);
  assert.equal(packet.automations.sagas[0].triggerEvent, 'Transfer.TransferFailed');
  assert.equal(packet.automations.sagas[1].name, 'IdOnlySaga');
  assert.equal(packet.externalDependencies.find(e => e.name === 'BankClearingGateway').verified, true);
  assert.equal(packet.externalDependencies.find(e => e.name === 'SmsNotifier').verified, false);
  assert.equal(packet.externalDependencies.find(e => e.name === 'SmsNotifier').verificationTier, 'unverified');
  assert.equal(packet.externalDependencies.find(e => e.name === 'BareExtern').transport, 'unspecified');
  assert.equal(packet.compliance.industry, 'finance');
  assert.deepEqual(packet.compliance.jurisdictions, ['CN-PIPL']);
  assert.equal(packet.compliance.dataResidency, 'cn-mainland');
  assert.equal(packet.compliance.erasureRequired, true);
  assert.equal(packet.compliance.piiStrategy, 'pii-vault');
  assert.equal(packet.compliance.retentionPolicy, '5y');
  assert.equal(packet.compliance.obligationsCount, 1);
  assert.deepEqual(packet.exclusionsAndOpenItems.unimplementedCommands, ['Transfer.CancelTransfer']);
  assert.deepEqual(packet.exclusionsAndOpenItems.unimplementedStories, [
    'WaivedOpsStory (waived)',
    'DeferredForexStory (deferred)',
    'NarrativeOnlyStory (narrative-only)',
  ]);
  assert.deepEqual(packet.exclusionsAndOpenItems.unexposedReadModels, ['ops-audit-view']);
  assert.equal(packet.exclusionsAndOpenItems.openHotspots.length, 1);
  assert.equal(packet.exclusionsAndOpenItems.openHotspots[0].id, 'HS-CUTOFF');
  assert.equal(packet.exclusionsAndOpenItems.openHotspots[0].blocking, true);

  const md = renderBlindBackTranslationMarkdownV2(packet);
  assert.match(md, /BLIND BACK-TRANSLATION INPUT ONLY/);
  assert.match(md, /sha=1234567890ab/);
  assert.match(md, /leakCheck\.passed=true/);
  assert.match(md, /\*\*Customer\*\* \(`human`\): End user initiating transfers/);
  assert.match(md, /### Payment Journey/);
  assert.match(md, /- \*\*Send\*\*: InitiateTransferStory, TransferQueryStory/);
  assert.match(md, /### InitiateTransferStory \[IMPLEMENTED\]/);
  assert.match(md, /- \*\*Actor\*\*: Customer/);
  assert.match(md, /- \*\*Goal\*\*: Submit a domestic bank transfer/);
  assert.match(md, /- \*\*Outcome\*\*: Funds move safely with balance validation/);
  assert.match(md, /- \*\*HTTP Endpoints\*\*: `POST \/api\/v1\/transfers\/transfer-portal\/initiate`/);
  assert.match(md, /### NarrativeOnlyStory \[NOT IMPLEMENTED \(narrative-only\)\]/);
  assert.match(md, /- \*\*HTTP Endpoints\*\*: none/);
  assert.match(md, /- \*\*Tracked State\*\*: status:String, amount:Decimal, state:unknown/);
  assert.match(md, /- \*\*Tracked State\*\*: none/);
  assert.match(md, /- \*\*Invariants\*\*: INV_ID_ONLY, invariant, non_negative_amount/);
  assert.equal((md.match(/- \*\*Invariants\*\*:/gu) ?? []).length, 1);
  assert.match(md, /INSUFFICIENT_FUNDS/);
  assert.match(md, /\*\*NoOpPing\*\* \(1 rules\): emits=none; updates=none; rejects=none/);
  assert.match(md, /\*\*CancelTransfer\*\*: \*NOT IMPLEMENTED/);
  assert.match(md, /\| `ops-audit-view` \| Ops \| — \| status \| \*\(none\)\* \|/);
  assert.match(md, /`SettlementPolicy`: reacts to \[Transfer\.TransferInitiated\] → dispatches \[Transfer\.ConfirmClearing\]/);
  assert.match(md, /NightlySettlement/);
  assert.match(md, /BankClearingGateway/);
  assert.match(md, /industry=finance, jurisdictions=\[CN-PIPL\], erasureRequired=true, piiStrategy=pii-vault/);
  assert.match(md, /HS-CUTOFF/);

  const human = renderBackTranslationHumanV2(packet);
  assert.match(human, /\[BACK-TRANSLATION BLIND PACKET\] wallet\/transfers \(leakCheck=PASS\)/);
  assert.match(human, /stories\s+: 2\/5 implemented/);
  assert.match(human, /aggregates\s+: 2 \(1 unimplemented command\(s\)\)/);
  assert.match(human, /readModels\s+: 3 \(1 without HTTP route\)/);
  assert.match(human, /externs\s+: 3 \| openHotspots=1/);
  assert.match(
    renderBackTranslationHumanV2({ ...packet, leakCheck: { passed: false, strippedFields: [], leakedKeys: ['prdRefs'] } }),
    /leakCheck=FAIL/,
  );
});

test('buildBlindBackTranslationPacketV2 handles empty canonical gracefully', () => {
  const packet = buildBlindBackTranslationPacketV2({});
  assert.equal(packet.meta.system, 'unknown');
  assert.equal(packet.meta.context, 'core');
  assert.equal(packet.leakCheck.passed, true);
  const md = renderBlindBackTranslationMarkdownV2(packet);
  assert.match(md, /No explicit roles declared/);
  assert.match(md, /No user journeys declared/);
  assert.match(md, /No stories declared/);
  assert.match(md, /No domain aggregates declared/);
  assert.match(md, /No read models declared/);

  const bareAggPacket = buildBlindBackTranslationPacketV2({
    structures: {
      aggregates: [{ name: 'Bare' }],
      ports: [{ name: 'EmptyPort' }, { name: 'ReaderPort', operations: [{ name: 'searchPost', returns: 'Ack', callerKind: 'human', authz: { mode: 'public', action: 'x' } }] }],
      readModels: [{ name: 'bare-rm' }, { name: 'post-query-rm', fields: [] }],
      stories: [
        { name: 'UnimplementedViewStory', views: ['bare-rm'] },
        { name: 'PortalReaderStory', queryPort: 'ReaderPort', views: ['post-query-rm'] },
      ],
      journeys: [{ name: 'BareJourney', stages: [{ name: 'S1' }] }, { id: 'NoStageJourney' }],
      pipelines: [{ id: 'BarePipe' }],
      compliance: {},
    },
    behaviors: [
      { layer: 'application', target: 'PortalReaderStory', rules: [{ id: 'R1', command: 'ReaderPort.searchPost', actions: [] }] },
    ],
  });
  assert.deepEqual(bareAggPacket.domainCapabilities[0].stateFields, []);
  assert.deepEqual(bareAggPacket.domainCapabilities[0].commands, []);
  assert.equal(bareAggPacket.readModels.find(r => r.name === 'post-query-rm').hasHttpRoute, true);
  assert.equal(bareAggPacket.readModels.find(r => r.name === 'bare-rm').hasHttpRoute, false);
  assert.equal(bareAggPacket.compliance.obligationsCount, 0);
  assert.equal(buildBlindBackTranslationPacketV2(null).meta.system, 'unknown');
});

test('extractPrdClauses, tokenizeBilingual, and diffOriginalPrdAgainstBlindV2 classify EN and ZH/CJK clauses accurately', () => {
  const prdText = [
    '# Payment PRD',
    '<!-- comment ignored -->',
    '---',
    '```yaml',
    'ignoredCodeBlock: true',
    '```',
    '| ColA | ColB |',
    '| :--- | :--- |',
    '| Domestic Transfer | Submit a domestic bank transfer with INSUFFICIENT_FUNDS balance validation |',
    '',
    '## Chinese Rules',
    '- 客户可以提交国内银行转账并校验账户余额。',
    '- 系统必须在每日 16:00 自动冻结高风险跨境外汇交易并发送邮件告警给合规总监。',
    '- Customers can inspect transfer status via transfer-status-view with daily limits.',
    '- Users must complete biometric face recognition before setting custom avatar stickers.',
  ].join('\n');

  const blindText = [
    '# Blind Reverse-PRD',
    'Customer can submit a domestic bank transfer with balance validation and rejects INSUFFICIENT_FUNDS.',
    '客户可以提交国内银行转账并校验账户余额。',
    'Customers inspect transfer status through transfer-status-view and query daily limits.',
  ].join('\n');

  const clauses = extractPrdClauses(prdText);
  assert.equal(clauses.length, 5);
  assert.equal(clauses[0].id, 'PRD-C001');
  assert.equal(clauses[0].section, 'Payment PRD');
  assert.equal(clauses[1].section, 'Chinese Rules');

  const zhTokens = tokenizeBilingual('客户提交转账单');
  assert.ok(zhTokens.has('客户'));
  assert.ok(zhTokens.has('转账'));
  const singleZh = tokenizeBilingual('中');
  assert.ok(singleZh.has('中'));
  const camelTokens = tokenizeBilingual('TransferInitiated the must a');
  assert.ok(camelTokens.has('transfer'));
  assert.ok(camelTokens.has('initiated'));
  assert.equal(camelTokens.has('the'), false);
  assert.equal(camelTokens.has('must'), false);
  assert.equal(camelTokens.has('a'), false);

  // Empty PRD gives 100% coverage ratio (pct(0, 0) === 100)
  const emptyDelta = diffOriginalPrdAgainstBlindV2({ originalPrdText: '', blindPrdText: '' });
  assert.equal(emptyDelta.summary.totalClauses, 0);
  assert.equal(emptyDelta.summary.coveragePct, 100);

  // Short lines (< 6 chars) skipped; stopword-only clause gets overlapRatio=1; links stripped
  const miscClauses = extractPrdClauses('short\n- [Transfer Guide](https://example.com) must shall should.\n');
  assert.equal(miscClauses.length, 1);
  assert.equal(miscClauses[0].text, 'Transfer Guide must shall should.');
  const stopwordOnlyDelta = diffOriginalPrdAgainstBlindV2({
    originalPrdText: 'the and for that with from this must shall',
    blindPrdText: 'unrelated',
  });
  assert.equal(stopwordOnlyDelta.clauses[0].overlapRatio, 1);
  assert.equal(stopwordOnlyDelta.clauses[0].status, 'likely-covered');

  const delta = diffOriginalPrdAgainstBlindV2({
    originalPrdText: prdText,
    blindPrdText: blindText,
    prdFile: 'docs/prd.md',
    blindFile: 'signoff/blind-prd.md',
  });
  assert.equal(delta.schemaVersion, 'co-arising.back-translation-delta/v1');
  assert.equal(delta.summary.totalClauses, 5);
  assert.equal(delta.summary.likelyCovered, 3);
  assert.equal(delta.summary.candidateMissing, 2);
  assert.equal(delta.summary.coveragePct, 60);
  assert.ok(delta.clauses[0].bestMatchLine >= 1);
  assert.ok(delta.clauses[0].bestMatchScore > 0);
  assert.ok(delta.clauses[0].bestMatchExcerpt.length > 0);
  assert.ok(delta.clauses[0].tokenCount > 0);
  assert.ok(delta.clauses[0].matchedTokens > 0);
  assert.ok(delta.candidateMissingClauses.some(c => c.text.includes('16:00')));
  assert.ok(delta.candidateMissingClauses.some(c => c.text.includes('biometric')));

  const md = renderBackTranslationDeltaMarkdownV2(delta);
  assert.match(md, /# Layer 2 Blind Back-Translation Delta Audit Worksheet/);
  assert.match(md, /docs\/prd\.md/);
  assert.match(md, /signoff\/blind-prd\.md/);
  assert.match(md, /Candidate Missing Requirements \(2\)/);
  assert.match(md, /biometric/);
  assert.match(md, /No partial-overlap drift candidates detected/);

  const human = renderBackTranslationHumanV2(delta);
  assert.match(human, /\[BACK-TRANSLATION DELTA\] 3\/5 likely covered \(60%\)/);
  assert.match(human, /candidate-missing/);

  // Exact boundary tests: needs-review (partial overlap) + pipe escaping + >10 candidate-missing truncation
  const driftDelta = diffOriginalPrdAgainstBlindV2({
    originalPrdText: 'Submit domestic transfer with secret fee rebate surcharge penalty waiver.',
    blindPrdText: 'Submit domestic transfer with balance validation.',
  });
  assert.equal(driftDelta.summary.needsReview, 1);
  assert.equal(driftDelta.summary.candidateMissing, 0);
  assert.ok(driftDelta.needsReviewClauses[0].bestMatchExcerpt.includes('Submit domestic transfer'));
  const driftMd = renderBackTranslationDeltaMarkdownV2(driftDelta);
  assert.match(driftMd, /No candidate missing clauses detected/);
  assert.match(driftMd, /Needs-Review \/ Potential Semantic Drift \(1\)/);
  assert.match(driftMd, /Submit domestic transfer with balance validation/);

  // Pipe character inside clause text escaped in markdown table
  const pipeDelta = diffOriginalPrdAgainstBlindV2({
    originalPrdText: 'OptionA | OptionB exotic unicorn galaxy nebula',
    blindPrdText: 'transfer status',
  });
  assert.match(renderBackTranslationDeltaMarkdownV2(pipeDelta), /OptionA — OptionB/);

  const manyMissingPrd = Array.from({ length: 12 }, (_, idx) => `- Unmentioned feature number alpha${idx} zebra${idx} quartz${idx}.`).join('\n');
  const manyDelta = diffOriginalPrdAgainstBlindV2({
    originalPrdText: manyMissingPrd,
    blindPrdText: 'Completely unrelated transfer summary.',
  });
  assert.equal(manyDelta.summary.candidateMissing, 12);
  assert.match(renderBackTranslationHumanV2(manyDelta), /\.\.\. and 2 more candidate missing clauses/);
});

test('emitSignoffDocs, writeBackTranslationFiles, backTranslateV2Cli, and bin/truthsrc.js work end-to-end (exit 0)', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-back-translate-'));
  try {
    const canonical = makeCanonicalWithPrdMetadata();

    // 1. emitSignoffDocs auto-emits signoff/blind-prd-draft.md
    const signoffDir = join(tmpDir, 'signoff');
    const emitted = emitSignoffDocs(canonical, signoffDir);
    assert.ok(emitted.some(e => e.kind === 'signoff-blind-prd-draft' && existsSync(e.file)));
    const draftContent = readFileSync(join(signoffDir, 'blind-prd-draft.md'), 'utf8');
    assert.match(draftContent, /BLIND BACK-TRANSLATION INPUT ONLY/);
    assert.equal(draftContent.includes('SECRET_PRD_ONLY_TEXT'), false);

    // 2. Setup project root + PRD file
    const projRoot = join(tmpDir, 'proj');
    mkdirSync(join(projRoot, '.truthsrc'), { recursive: true });
    const canonicalFile = join(projRoot, '.truthsrc', 'canonical-v2.json');
    writeFileSync(canonicalFile, JSON.stringify(canonical, null, 2), 'utf8');
    const prdFile = join(projRoot, 'prd.md');
    writeFileSync(prdFile, '# PRD\n- Submit a domestic bank transfer.\n- Unrelated lunar rocket launch procedure.\n', 'utf8');
    const blindFile = join(projRoot, 'blind.md');
    writeFileSync(blindFile, '# Blind\n- Submit a domestic bank transfer.\n', 'utf8');

    // Mode A via --root + --out-json + --out-md
    const outPacketJson = join(tmpDir, 'out', 'packet.json');
    const outDraftMd = join(tmpDir, 'out', 'draft.md');
    const modeARes = backTranslateV2Cli(['--root', projRoot, '--out-json', outPacketJson, '--out-md', outDraftMd, '--format', 'human']);
    assert.equal(modeARes.format, 'human');
    assert.equal(modeARes.leakCheck.passed, true);
    assert.ok(existsSync(outPacketJson));
    assert.ok(existsSync(outDraftMd));

    // Mode B with explicit --blind-prd
    const outDeltaJson = join(tmpDir, 'out', 'delta.json');
    const outDeltaMd = join(tmpDir, 'out', 'delta.md');
    const modeBExplicit = backTranslateV2Cli([
      '--diff-prd', prdFile,
      '--blind-prd', blindFile,
      '--out', outDeltaJson,
      '--out-md', outDeltaMd,
    ]);
    assert.equal(modeBExplicit.schemaVersion, 'co-arising.back-translation-delta/v1');
    assert.equal(modeBExplicit.summary.candidateMissing, 1);
    assert.ok(existsSync(outDeltaJson));
    assert.ok(existsSync(outDeltaMd));

    // Mode B directly from --canonical (deterministic draft fallback)
    const modeBDirect = backTranslateV2Cli(['--diff-prd', prdFile, '--canonical', canonicalFile, '--format', 'human']);
    assert.equal(modeBDirect.schemaVersion, 'co-arising.back-translation-delta/v1');
    assert.equal(modeBDirect.blindFile, null);
    assert.equal(modeBDirect.summary.candidateMissing, 1);

    // writeBackTranslationFiles helper directly
    const directWritten = writeBackTranslationFiles(modeBDirect, {
      outJson: join(tmpDir, 'w', 'd.json'),
      outMd: join(tmpDir, 'w', 'd.md'),
    });
    assert.ok(existsSync(directWritten.outJson));
    assert.ok(existsSync(directWritten.outMd));

    // Error paths
    assert.throws(() => backTranslateV2Cli(['--format', 'yaml']), /--format must be human or json/);
    assert.throws(() => backTranslateV2Cli(['--root', join(tmpDir, 'no-such-dir')]), /back-translate-v2 requires --canonical/);

    // Subprocess bin/truthsrc.js exits 0 in both Mode A and Mode B
    const modeAOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'truthsrc.js'), 'back-translate-v2', '--canonical', canonicalFile, '--format', 'human'],
      { encoding: 'utf8' },
    );
    assert.match(modeAOut, /\[BACK-TRANSLATION BLIND PACKET\] wallet\/transfers \(leakCheck=PASS\)/);

    const modeBOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'truthsrc.js'), 'back-translate-v2', '--diff-prd', prdFile, '--blind-prd', blindFile, '--format', 'human'],
      { encoding: 'utf8' },
    );
    assert.match(modeBOut, /\[BACK-TRANSLATION DELTA\] 1\/2 likely covered \(50%\)/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
