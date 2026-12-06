import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCompletenessReportV2,
  renderCompletenessHumanV2,
  renderCompletenessMarkdownV2,
  writeCompletenessReportFiles,
} from '../lib/v2/completeness.mjs';
import { emitSignoffDocs } from '../lib/v2/signoff.mjs';
import { completenessV2Cli } from '../lib/v2/cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeRichCanonical() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'acme',
    subdomain: 'billing',
    context: 'payments',
    canonicalSha256: 'abcdef1234567890abcdef1234567890',
    structures: {
      stateApi: { enabled: true },
      aggregates: [
        {
          name: 'Order',
          idField: 'orderId',
          commands: [
            { name: 'PlaceOrder', produces: ['OrderPlaced', 'UnusedPromoApplied'] },
            { name: 'NotifyAudit', produces: ['AuditPinged'] },
            { name: 'CancelOrder', produces: ['Order.OrderCancelled'] },
            { name: 'UnimplementedCmd', produces: ['NeverEmittedEvent'] },
          ],
          events: [
            { name: 'OrderPlaced' },
            { name: 'OrderCancelled' },
            { name: 'AuditPinged' },
            { name: 'PolicyOnlyEvent' },
            { name: 'NeverEmittedEvent' },
          ],
          stateFields: [
            { name: 'status', type: 'String' },
            { name: 'deadField', type: 'Int' },
            { name: 'writeOnlyField', type: 'String' },
            { name: 'unwrittenField', type: 'Decimal' },
            { name: 'waivedConfig', type: 'Int' },
          ],
        },
      ],
      readModels: [
        {
          name: 'order-summary-view',
          sourceAggregate: 'Order',
          sourceEvents: ['OrderPlaced', 'Order.OrderCancelled'],
          visibleTo: ['Customer'],
          fields: [
            { name: 'orderId', type: 'String', source: 'aggregateIdentity' },
            { name: 'amount', type: 'Decimal', source: 'eventField:OrderPlaced.amount' },
          ],
        },
        {
          name: 'order-detail-view',
          sourceAggregate: 'Order',
          sourceEvents: [],
          visibleTo: ['Customer'],
          fields: [
            { name: 'status', type: 'String', source: 'eventField:Order.OrderPlaced.status' },
          ],
        },
        {
          name: 'orphan-internal-view',
          sourceAggregate: 'Order',
          sourceEvents: ['OrderPlaced'],
          visibleTo: ['Ops'],
          fields: [
            { name: 'mystery', type: 'String' },
          ],
        },
      ],
      ports: [
        {
          name: 'OrderPortal',
          operations: [
            { name: 'placeOrder', returns: 'PlaceOrderAck', callerKind: 'human', authz: { mode: 'static-roles', action: 'a', allowedRoles: ['Customer'] } },
            { name: 'getSummary', returns: 'order-summary-view', callerKind: 'human', authz: { mode: 'static-roles', action: 'b', allowedRoles: ['Customer'] } },
            { name: 'limitQuota', returns: 'QuotaLimitDto', callerKind: 'human', authz: { mode: 'static-roles', action: 'c', allowedRoles: ['Customer'] } },
            { name: 'internalSync', returns: 'SyncAck', callerKind: 'system', authz: { mode: 'internal-only', action: 'd' } },
          ],
        },
      ],
      stories: [
        {
          name: 'PlaceOrderStory',
          role: 'Customer',
          entryPort: 'OrderPortal',
          views: ['orphan-internal-view'],
        },
        {
          name: 'OrderQueryStory',
          role: 'Customer',
          queryPort: 'OrderPortal',
          views: ['order-detail-view'],
        },
        {
          name: 'NarrativeOnlyStory',
          role: 'Ops',
        },
        {
          name: 'WaivedStory',
          entryPort: 'OpsPort',
          waiveBehavior: true,
        },
        {
          name: 'DeferredStory',
          status: 'deferred',
        },
      ],
      journeys: [
        {
          id: 'checkout-journey',
          name: 'Checkout Journey',
          stages: [
            { name: 'Checkout', stories: ['PlaceOrderStory', 'OrderQueryStory', 'WaivedStory'] },
          ],
        },
      ],
      sagas: [
        {
          name: 'RefundSaga',
          triggerEvent: 'Order.OrderCancelled',
          steps: [{ onEvent: 'OrderPlaced', compensateOn: 'PolicyOnlyEvent' }],
        },
      ],
      eventFlow: {
        hotspots: [
          { id: 'HS-BLOCK', question: 'Confirm settlement cutoff', status: 'open', blocking: true, linkedEvents: ['Order.OrderPlaced'] },
          { id: 'HS-INFO', question: 'Check retry delay', status: 'open', blocking: false, linkedEvents: [] },
          { id: 'HS-DONE', question: 'Already settled', status: 'resolved', blocking: false, linkedEvents: ['Order.OrderPlaced'] },
        ],
      },
      externContracts: [
        { name: 'VerifiedBank', ownerPort: 'OrderPortal', protocol: { transport: 'http', verification: { tier: 'counterparty-fixture' } } },
        { name: 'UnverifiedSftp', ownerPort: 'BatchPort', protocol: { transport: 'sftp' } },
        { name: 'ExplicitUnverified', protocol: { transport: 'mq', verification: { tier: 'unverified' } } },
      ],
    },
    behaviors: [
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Order.PlaceOrder',
        sourceFile: 'order-place.ears',
        rules: [
          {
            id: 'R1',
            command: 'PlaceOrder',
            actions: [
              { kind: 'emit', modality: 'SHALL', event: 'OrderPlaced' },
              { kind: 'emit', modality: 'MAY', event: 'UnusedPromoApplied' },
            ],
          },
          {
            id: 'R2',
            actions: [{ kind: 'reject', code: 'BAD' }],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Order.NotifyAudit',
        sourceFile: 'order-audit.ears',
        rules: [
          {
            id: 'R3',
            command: 'NotifyAudit',
            actions: [
              { kind: 'emit', modality: 'SHALL', event: 'AuditPinged' },
              { kind: 'emit', modality: 'SHALL', event: 'PolicyOnlyEvent' },
            ],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Order.CancelOrder',
        sourceFile: 'order-cancel.ears',
        rules: [
          {
            id: 'R4',
            command: 'CancelOrder',
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'OrderCancelled' }],
          },
        ],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'PlaceOrderStory',
        sourceFile: 'place-order.story.ears',
        rules: [{ id: 'S1', command: 'OrderPortal.placeOrder', actions: [] }],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'OrderQueryStory',
        sourceFile: 'order-query.story.ears',
        rules: [
          { id: 'S2', command: 'OrderPortal.getSummary', actions: [] },
          { id: 'S3', command: 'OrderPortal.limitQuota', actions: [] },
        ],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'PolicyReactor',
        sourceFile: 'policy.integration.ears',
        rules: [
          { id: 'P1', triggerKind: 'event', when: 'Order.PolicyOnlyEvent', actions: [] },
        ],
      },
    ],
    eventFolds: [
      {
        aggregate: 'Order',
        event: 'OrderPlaced',
        sourceRuleIds: ['R1'],
        assignments: [
          { target: { segments: ['state', 'status'] } },
          { target: { segments: ['writeOnlyField'] } },
        ],
      },
      {
        aggregate: 'Order',
        event: 'OrderCancelled',
        sourceRuleIds: ['R4'],
        assignments: [{ target: { segments: ['state', 'status'] } }],
      },
      {
        aggregate: 'Order',
        event: 'AuditPinged',
        sourceRuleIds: [],
        assignments: [],
      },
    ],
    readside: {
      materializedViews: [
        { name: 'mv_order_summary', servesReadModels: ['order-summary-view'] },
      ],
    },
    lineage: {
      coverage: {
        unspecifiedCommands: ['Order.UnimplementedCmd'],
        unemittedEvents: ['Order.NeverEmittedEvent'],
        unusedProduces: ['Order.PlaceOrder->UnusedPromoApplied'],
        unconsumedEventFields: ['Order.OrderPlaced.traceId'],
        deadStateFields: ['Order.deadField'],
        writeOnlyStateFields: ['Order.writeOnlyField'],
        unwrittenStateFields: ['Order.unwrittenField'],
        unsourcedReadModelFields: ['orphan-internal-view.mystery'],
        undeclaredAuthzOperations: ['OrderPortal.rawOp'],
      },
      waivers: [
        { target: 'Order.*', kind: 'event-field', reason: 'audit-only' },
        { target: 'Order.tempField', kind: 'event-field', reason: 'todo' },
        { target: 'Order.CancelOrder', kind: 'command', reason: 'legacy-compat' },
        { target: 'Order.CancelOrder', kind: 'command', reason: 'legacy-compat', ref: 'JIRA-1' },
        { target: 'orphan-internal-view.mystery', kind: 'read-model-field', reason: 'derived' },
        { target: 'Order.customState', kind: 'state-field', reason: 'custom-reason' },
        { target: 'Order.OrderPlaced.sagaKey', kind: 'event-field', reason: 'saga-trigger' },
        { target: 'Order.OrderPlaced.sagaKeyWithRef', kind: 'event-field', reason: 'saga-trigger', ref: 'ADR-7' },
        { target: 'Order.OrderPlaced.legacy', kind: 'event-field', reason: 'legacy-compat' },
        { target: 'Order.waivedConfig', kind: 'state-field', reason: 'immutable-config', ref: 'CFG-1', note: 'static cap' },
      ],
    },
    prdCoverage: {
      schemaVersion: 'co-arising.prd-coverage/v1',
      sourceFile: 'docs/prd.md',
      sourceStatus: 'verified',
      counts: {
        totalItems: 1,
        coveredTargets: 1,
        coveredMatched: 0,
        executableMatched: 0,
        narrativeOnly: 0,
        uncovered: 1,
        deferred: 0,
        outOfScope: 0,
        requiredTruthUnits: 0,
        tracedTruthUnits: 0,
        orphanTruthUnits: 0,
        totalSubstantiveLines: 1,
        coveredSubstantiveLines: 1,
        unmappedLineCount: 0,
      },
      forwardCoveragePct: 0,
      executableCoveragePct: 0,
      reverseCoveragePct: 100,
      lineCoveragePct: 100,
      uncoveredIds: ['REQ-99'],
      narrativeOnlyIds: [],
      items: [],
      truthUnits: [],
      unmappedLines: [],
    },
  };
}

test('buildCompletenessReportV2 handles empty canonical gracefully with 100% empty ratios', () => {
  const report = buildCompletenessReportV2({});
  assert.equal(report.schemaVersion, 'co-arising.completeness-report/v1');
  assert.equal(report.system, 'unknown');
  assert.equal(report.context, 'core');
  assert.equal(report.readOnly, true);
  assert.equal(report.summary.totalNamedGaps, 0);
  assert.equal(report.summary.commands.coveragePct, 100);
  assert.equal(report.summary.events.coveragePct, 100);
  assert.equal(report.summary.stateFields.coveragePct, 100);
  assert.equal(report.summary.stories.coveragePct, 100);
  assert.equal(report.summary.readModels.coveragePct, 100);

  const md = renderCompletenessMarkdownV2(report);
  assert.match(md, /No structural gaps detected/);
  assert.match(md, /No commands declared/);
  assert.match(md, /No events declared/);
  assert.match(md, /No state fields declared/);
  assert.match(md, /No stories declared/);
  assert.match(md, /No readModels declared/);
  assert.match(md, /No waivers declared/);

  const human = renderCompletenessHumanV2(report);
  assert.match(human, /\[COMPLETENESS\] unknown\/core \(read-only, 0 named gap\(s\)\)/);
  assert.doesNotMatch(human, /top gaps:/);
});

test('buildCompletenessReportV2 computes all 6 matrices, waiver risks, open debt, and sorted gaps accurately', () => {
  const report = buildCompletenessReportV2(makeRichCanonical());

  // 1. Commands
  assert.equal(report.summary.commands.total, 4);
  assert.equal(report.summary.commands.specified, 3);
  assert.equal(report.summary.commands.unspecified, 1);
  assert.equal(report.summary.commands.unusedProduces, 1);
  assert.equal(report.summary.commands.coveragePct, 75);
  const placeRow = report.matrices.commands.find(c => c.key === 'Order.PlaceOrder');
  assert.equal(placeRow.ruleCount, 2);
  assert.deepEqual(placeRow.slices, ['Order.PlaceOrder']);
  assert.deepEqual(placeRow.sourceFiles, ['order-place.ears']);
  assert.deepEqual(placeRow.produces, ['OrderPlaced', 'UnusedPromoApplied']);
  assert.deepEqual(placeRow.emittedEvents, ['OrderPlaced']);
  assert.deepEqual(placeRow.unusedProduces, ['UnusedPromoApplied']);
  const unimplRow = report.matrices.commands.find(c => c.key === 'Order.UnimplementedCmd');
  assert.equal(unimplRow.status, 'unspecified');
  assert.equal(unimplRow.ruleCount, 0);
  assert.deepEqual(unimplRow.slices, []);
  assert.deepEqual(unimplRow.sourceFiles, []);
  assert.deepEqual(unimplRow.unusedProduces, []);

  // 2. Events
  const byEvent = new Map(report.matrices.events.map(e => [e.event, e]));
  assert.equal(byEvent.get('OrderPlaced').status, 'complete');
  assert.deepEqual(byEvent.get('OrderPlaced').producedBy, ['PlaceOrder']);
  assert.deepEqual(byEvent.get('OrderPlaced').emittedBy, ['PlaceOrder']);
  assert.equal(byEvent.get('OrderPlaced').foldAssignments, 2);
  assert.deepEqual(byEvent.get('OrderPlaced').foldedByRules, ['R1']);
  assert.deepEqual(byEvent.get('OrderPlaced').readModelSubscribers, ['order-detail-view', 'order-summary-view', 'orphan-internal-view']);
  assert.deepEqual(byEvent.get('OrderPlaced').sagaSubscribers, ['RefundSaga']);
  assert.equal(byEvent.get('OrderCancelled').status, 'complete');
  assert.deepEqual(byEvent.get('OrderCancelled').producedBy, ['CancelOrder']);
  assert.deepEqual(byEvent.get('OrderCancelled').sagaSubscribers, ['RefundSaga']);
  assert.equal(byEvent.get('AuditPinged').status, 'orphan');
  assert.equal(byEvent.get('AuditPinged').folded, false);
  assert.equal(byEvent.get('AuditPinged').foldAssignments, 0);
  assert.equal(byEvent.get('PolicyOnlyEvent').status, 'subscriber-only');
  assert.deepEqual(byEvent.get('PolicyOnlyEvent').policySubscribers, ['PolicyReactor']);
  assert.deepEqual(byEvent.get('PolicyOnlyEvent').sagaSubscribers, ['RefundSaga']);
  assert.equal(byEvent.get('NeverEmittedEvent').status, 'unemitted');
  assert.equal(byEvent.get('NeverEmittedEvent').foldAssignments, 0);
  assert.deepEqual(byEvent.get('NeverEmittedEvent').foldedByRules, []);
  assert.equal(report.summary.events.total, 5);
  assert.equal(report.summary.events.produced, 4);
  assert.equal(report.summary.events.emitted, 4);
  assert.equal(report.summary.events.folded, 2);
  assert.equal(report.summary.events.subscribed, 3);
  assert.equal(report.summary.events.unfolded, 3);
  assert.equal(report.summary.events.unsubscribed, 2);
  assert.equal(report.summary.events.orphan, 1);
  assert.equal(report.summary.events.unemitted, 1);
  assert.equal(report.summary.events.coveragePct, 80);

  // 3. State fields
  const bySf = new Map(report.matrices.stateFields.map(s => [s.field, s]));
  assert.equal(bySf.get('status').status, 'active');
  assert.equal(bySf.get('status').read, true);
  assert.equal(bySf.get('status').written, true);
  assert.equal(bySf.get('status').type, 'String');
  assert.equal(bySf.get('status').waived, false);
  assert.equal(bySf.get('status').waiverReason, null);
  assert.equal(bySf.get('deadField').status, 'dead');
  assert.equal(bySf.get('deadField').read, false);
  assert.equal(bySf.get('deadField').written, false);
  assert.equal(bySf.get('writeOnlyField').status, 'write-only');
  assert.equal(bySf.get('writeOnlyField').read, false);
  assert.equal(bySf.get('writeOnlyField').written, true);
  assert.equal(bySf.get('unwrittenField').status, 'unwritten');
  assert.equal(bySf.get('unwrittenField').read, true);
  assert.equal(bySf.get('unwrittenField').written, false);
  assert.equal(bySf.get('waivedConfig').status, 'waived');
  assert.equal(bySf.get('waivedConfig').waived, true);
  assert.equal(bySf.get('waivedConfig').read, true);
  assert.equal(bySf.get('waivedConfig').written, false);
  assert.equal(bySf.get('waivedConfig').waiverReason, 'immutable-config');
  assert.equal(report.summary.stateFields.active, 1);
  assert.equal(report.summary.stateFields.dead, 1);
  assert.equal(report.summary.stateFields.writeOnly, 1);
  assert.equal(report.summary.stateFields.unwritten, 1);
  assert.equal(report.summary.stateFields.waived, 1);
  assert.equal(report.summary.stateFields.coveragePct, 40);

  // 4. Stories & Journeys
  const byStory = new Map(report.matrices.stories.map(s => [s.name, s]));
  assert.equal(byStory.get('PlaceOrderStory').status, 'complete');
  assert.equal(byStory.get('PlaceOrderStory').behaviorFile, 'place-order.story.ears');
  assert.equal(byStory.get('PlaceOrderStory').ruleCount, 1);
  assert.deepEqual(byStory.get('PlaceOrderStory').journeys, ['checkout-journey']);
  assert.deepEqual(byStory.get('PlaceOrderStory').stages, ['checkout-journey/Checkout']);
  assert.equal(byStory.get('NarrativeOnlyStory').status, 'narrative-only');
  assert.equal(byStory.get('NarrativeOnlyStory').ruleCount, 0);
  assert.equal(byStory.get('NarrativeOnlyStory').behaviorFile, null);
  assert.equal(byStory.get('NarrativeOnlyStory').unplaced, true);
  assert.equal(byStory.get('WaivedStory').status, 'waived');
  assert.equal(byStory.get('DeferredStory').status, 'deferred');
  assert.equal(byStory.get('DeferredStory').unplaced, false);
  assert.equal(report.summary.stories.total, 5);
  assert.equal(report.summary.stories.specified, 2);
  assert.equal(report.summary.stories.placedOnJourney, 3);
  assert.equal(report.summary.stories.narrativeOnly, 1);
  assert.equal(report.summary.stories.unplaced, 1);
  assert.equal(report.summary.stories.waived, 1);
  assert.equal(report.summary.stories.deferred, 1);
  assert.equal(report.summary.stories.coveragePct, 50);

  // 5. ReadModels & HTTP routes
  const byRm = new Map(report.matrices.readModels.map(r => [r.name, r]));
  assert.equal(byRm.get('order-summary-view').status, 'complete');
  assert.equal(byRm.get('order-summary-view').fieldCount, 2);
  assert.deepEqual(byRm.get('order-summary-view').visibleTo, ['Customer']);
  assert.equal(byRm.get('order-summary-view').reachableHttpRoutes.length, 1);
  assert.equal(byRm.get('order-summary-view').reachableHttpRoutes[0].via, 'op-return');
  assert.deepEqual(byRm.get('order-summary-view').materializedViews, ['mv_order_summary']);
  assert.equal(byRm.get('order-summary-view').stateApiRoute, 'GET /api/v1/payments/aggregates/order/:id');

  assert.equal(byRm.get('order-detail-view').status, 'complete');
  assert.deepEqual(byRm.get('order-detail-view').referencedByStories, ['OrderQueryStory']);
  assert.equal(byRm.get('order-detail-view').reachableHttpRoutes.length, 2);
  assert.ok(byRm.get('order-detail-view').reachableHttpRoutes.every(r => r.via === 'story-view'));

  // PlaceOrderStory only exposes POST /place-order (mutation), so orphan-internal-view has NO HTTP query route
  assert.equal(byRm.get('orphan-internal-view').hasHttpRoute, false);
  assert.equal(byRm.get('orphan-internal-view').status, 'unsourced-fields');
  assert.deepEqual(byRm.get('orphan-internal-view').unsourcedFields, ['orphan-internal-view.mystery']);
  assert.equal(report.summary.readModels.total, 3);
  assert.equal(report.summary.readModels.withHttpRoute, 2);
  assert.equal(report.summary.readModels.withoutHttpRoute, 1);
  assert.equal(report.summary.readModels.materialized, 1);
  assert.equal(report.summary.readModels.withUnsourcedFields, 1);
  assert.equal(report.summary.readModels.coveragePct, 66.67);

  // 6. Waivers risk classification
  assert.equal(report.summary.waivers.total, 10);
  assert.equal(report.summary.waivers.highRisk, 3);
  assert.equal(report.summary.waivers.mediumRisk, 4);
  assert.equal(report.summary.waivers.lowRisk, 3);
  assert.equal(report.summary.waivers.byReason['audit-only'], 1);
  assert.equal(report.summary.waivers.byReason['saga-trigger'], 2);
  assert.equal(report.summary.waivers.byReason['legacy-compat'], 3);
  const cfgWaiver = report.matrices.waivers.find(w => w.target === 'Order.waivedConfig');
  assert.equal(cfgWaiver.ref, 'CFG-1');
  assert.equal(cfgWaiver.note, 'static cap');
  assert.equal(cfgWaiver.owner, 'Order');
  assert.equal(cfgWaiver.risk, 'low');

  // 7. Open Debt & Gaps sorting + exact category assertions
  assert.equal(report.summary.openDebt.openHotspots, 2);
  assert.equal(report.summary.openDebt.blockingHotspots, 1);
  assert.equal(report.summary.openDebt.unverifiedExterns, 2);
  assert.deepEqual(
    report.openDebt.unverifiedExterns.map(e => `${e.name}:${e.ownerPort ?? 'none'}:${e.transport}:${e.tier}`).sort(),
    ['ExplicitUnverified:none:mq:unverified', 'UnverifiedSftp:BatchPort:sftp:unverified'],
  );
  assert.deepEqual(report.openDebt.openHotspots[0].linkedEvents, ['Order.OrderPlaced']);
  assert.equal(report.summary.openDebt.undeclaredAuthzOperations, 1);
  assert.equal(report.summary.openDebt.unmappedPrdRequirements, 1);
  assert.equal(report.summary.openDebt.total, 8);

  const byCat = cat => report.gaps.filter(g => g.category === cat).map(g => `${g.severity}:${g.target}:${g.owner}`);
  assert.deepEqual(byCat('command'), [
    'gap:Order.UnimplementedCmd:Order',
    'warning:Order.PlaceOrder->UnusedPromoApplied:Order',
  ]);
  assert.deepEqual(byCat('event'), [
    'gap:Order.NeverEmittedEvent:Order',
    'warning:Order.AuditPinged:Order',
  ]);
  assert.deepEqual(byCat('event-field'), [
    'warning:Order.OrderPlaced.traceId:Order',
  ]);
  assert.deepEqual(byCat('state-field'), [
    'gap:Order.deadField:Order',
    'warning:Order.unwrittenField:Order',
    'warning:Order.writeOnlyField:Order',
  ]);
  assert.deepEqual(byCat('story'), [
    'gap:NarrativeOnlyStory:Ops',
    'warning:NarrativeOnlyStory:Ops',
  ]);
  assert.deepEqual(byCat('read-model'), [
    'gap:orphan-internal-view.mystery:orphan-internal-view',
    'warning:orphan-internal-view:Order',
  ]);
  assert.deepEqual(byCat('waiver'), [
    'warning:Order.*:Order',
    'warning:Order.CancelOrder:Order',
    'warning:Order.tempField:Order',
  ]);
  assert.deepEqual(byCat('hotspot'), [
    'gap:HS-BLOCK:Order',
    'warning:HS-INFO:discovery',
  ]);
  assert.deepEqual(byCat('extern'), [
    'warning:ExplicitUnverified:integration',
    'warning:UnverifiedSftp:BatchPort',
  ]);
  assert.deepEqual(byCat('authz'), [
    'gap:OrderPortal.rawOp:OrderPortal',
  ]);
  assert.deepEqual(byCat('prd'), [
    'warning:REQ-99:product',
  ]);

  const firstWarningIdx = report.gaps.findIndex(g => g.severity === 'warning');
  assert.ok(firstWarningIdx > 0, 'gaps with severity=gap must sort before warning');
  assert.ok(report.gaps.slice(0, firstWarningIdx).every(g => g.severity === 'gap'));

  // Markdown & Human rendering (including exact table columns and > 15 gaps truncation line)
  const md = renderCompletenessMarkdownV2(report);
  assert.match(md, /# Layer 1 Completeness Report — No Silent Gaps \(acme\/payments\)/);
  assert.match(md, /canonicalSha256: abcdef123456/);
  assert.match(md, /## 1\. Executive Completeness Summary/);
  assert.match(md, /## 2\. Named Gaps Inventory \(\d+\)/);
  assert.match(md, /## 8\. Waiver Details & Risk Classification/);
  assert.match(md, /\| `Order\.PlaceOrder` \| `specified` \| 2 \|/);
  assert.match(md, /\| `Order\.OrderPlaced` \| `complete` \| PlaceOrder \| 2 \|/);
  assert.match(md, /\| `Order\.status` \| `String` \| yes \| yes \| `active` \| — \|/);
  assert.match(md, /\| `Order\.deadField` \| `Int` \| no \| no \| `dead` \| — \|/);
  assert.match(md, /\| `Order\.writeOnlyField` \| `String` \| no \| yes \| `write-only` \| — \|/);
  assert.match(md, /\| `Order\.waivedConfig` \| `Int` \| yes \| no \| `waived` \| immutable-config \|/);
  assert.match(md, /\| `PlaceOrderStory` \| `complete` \| 1 \| place-order\.story\.ears \| checkout-journey\/Checkout \|/);
  assert.match(md, /\| `order-summary-view` \| Order \| `complete` \| mv_order_summary \|/);
  assert.match(md, /\(op-return\)/);
  assert.match(md, /\| `Order\.waivedConfig` \| state-field \| `immutable-config` \| `low` \| CFG-1 \|/);

  const human = renderCompletenessHumanV2(report);
  assert.match(human, /\[COMPLETENESS\] acme\/payments \(read-only, 21 named gap\(s\)\)/);
  assert.match(human, /commands\s+: 3\/4 specified \(75%\)/);
  assert.match(human, /events\s+: 4\/5 emitted \(80%\)/);
  assert.match(human, /stateFields : 2\/5 active\/waived \(40%\)/);
  assert.match(human, /stories\s+: 2\/4 specified \(50%\)/);
  assert.match(human, /readModels\s+: 2\/3 with HTTP route \(66\.67%\)/);
  assert.match(human, /waivers\s+: 10 total \(high=3, medium=4, low=3\)/);
  assert.match(human, /openDebt\s+: 8 total \(openHotspots=2, unverifiedExterns=2, undeclaredAuthz=1\)/);
  assert.match(human, /\.\.\. and 6 more/);
});

test('buildCompletenessReportV2 handles fold-only events, fallback state fields without lineage.coverage, and unplaced story status', () => {
  const canonical = {
    system: 'mini',
    context: 'demo',
    structures: {
      aggregates: [
        {
          name: 'Ledger',
          commands: [{ name: 'Credit', produces: ['Credited'] }],
          events: [{ name: 'Credited' }],
          stateFields: [
            { name: 'balance', type: 'Int' },
            { name: 'cap', type: 'Int' },
          ],
        },
      ],
      stories: [{ name: 'CreditStory', role: 'Teller' }],
      journeys: [],
      readModels: [
        { name: 'ledger-view', sourceAggregate: 'Ledger', sourceEvents: [], fields: [] },
      ],
      ports: [
        {
          name: 'LedgerPort',
          operations: [{ name: 'credit', returns: 'Ack', callerKind: 'human', authz: { mode: 'public', action: 'a' } }],
        },
      ],
    },
    behaviors: [
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Ledger.Credit',
        rules: [{ id: 'R1', command: 'Credit', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Credited' }] }],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'CreditStory',
        rules: [{ id: 'S1', command: 'LedgerPort.credit', actions: [] }],
      },
    ],
    eventFolds: [
      {
        aggregate: 'Ledger',
        event: 'Credited',
        assignments: [{ target: { segments: ['state', 'balance'] } }],
      },
    ],
  };

  const report = buildCompletenessReportV2(canonical);
  assert.equal(report.matrices.events[0].status, 'fold-only');
  assert.deepEqual(report.matrices.events[0].foldedByRules, []);
  assert.equal(report.matrices.stateFields.find(f => f.field === 'balance').status, 'active');
  const capField = report.matrices.stateFields.find(f => f.field === 'cap');
  assert.equal(capField.status, 'unwritten');
  assert.equal(capField.read, true);
  assert.equal(capField.written, false);
  assert.equal(report.matrices.stories[0].status, 'unplaced');
  assert.equal(report.matrices.readModels[0].status, 'no-http-route');
  assert.deepEqual(
    report.gaps.filter(g => g.category === 'story').map(g => g.target),
    ['CreditStory'],
  );
});

test('buildCompletenessReportV2 handles sparse structures, coarse event/story waivers, and fallback prdCoverage fields', () => {
  const canonical = {
    system: 'sparse',
    context: 'edge',
    structures: {
      aggregates: [
        { name: 'EmptyAgg' },
        {
          name: 'SparseAgg',
          commands: [{ name: 'DoThing' }, { name: 'DomainOnly' }],
          events: [{ name: 'DidThing' }],
          stateFields: [{ name: 'x' }, { name: 'bareWritten' }, { name: 'state' }],
        },
      ],
      readModels: [
        { name: 'bare-view', sourceAggregate: 'SparseAgg' },
      ],
      stories: [
        { name: 'KindOnlyStory', views: ['bare-view'] },
        { name: 'LayerOnlyStory' },
      ],
      journeys: [{ stages: [{ stories: ['KindOnlyStory', 'LayerOnlyStory'] }] }],
      sagas: [{ id: 'BareSaga', triggers: ['SparseAgg.DidThing'] }],
      eventFlow: {
        hotspots: [{ id: 'HS-BARE', status: 'open' }],
      },
    },
    behaviors: [
      { layer: 'domain', rules: [{ id: 'R0' }] },
      { layer: 'domain', target: 'SparseAgg', rules: [{ id: 'R0b', actions: [] }] },
      { layer: 'domain', target: 'SparseAgg.DomainOnly', rules: [{ id: 'RD', actions: [] }] },
      { kind: 'slice', target: 'SparseAgg.DoThing', rules: [{ id: 'R1', actions: [{ kind: 'emit', modality: 'SHALL', event: 'DidThing' }] }] },
      { kind: 'story', target: 'KindOnlyStory' },
      { layer: 'application', target: 'LayerOnlyStory', rules: [{ id: 'PE', triggerKind: 'event', event: 'DidThing' }] },
    ],
    eventFolds: [
      { aggregate: 'SparseAgg', event: 'DidThing', assignments: [{}, { target: { segments: ['bareWritten'] } }, { target: { segments: ['state'] } }] },
      { aggregate: 'EmptyAgg', event: 'EmptyFold' },
    ],
    readside: {
      materializedViews: [{ name: 'mv_empty' }],
    },
    lineage: {
      coverage: { unconsumedEventFields: ['.bareField'] },
      waivers: [
        {},
        { target: 'SparseAgg.DidThing', kind: 'event', reason: 'audit-only' },
        { target: 'KindOnlyStory', kind: 'story', reason: 'deferred' },
      ],
    },
    prdCoverage: {
      unmappedRequirements: ['REQ-ALT'],
    },
  };

  const report = buildCompletenessReportV2(canonical);
  assert.equal(report.matrices.commands.find(c => c.command === 'DoThing').specified, true);
  assert.equal(report.matrices.commands.find(c => c.command === 'DoThing').ruleCount, 1);
  assert.equal(report.matrices.commands.find(c => c.command === 'DomainOnly').specified, true);
  assert.deepEqual(report.matrices.events[0].foldedByRules, []);
  assert.deepEqual(report.matrices.events[0].policySubscribers, ['LayerOnlyStory']);
  assert.deepEqual(report.matrices.events[0].sagaSubscribers, ['BareSaga']);
  assert.equal(report.matrices.stories.find(s => s.name === 'KindOnlyStory').hasBehaviorSlice, true);
  assert.equal(report.matrices.stories.find(s => s.name === 'LayerOnlyStory').hasBehaviorSlice, true);
  assert.equal(report.matrices.readModels[0].hasHttpRoute, false);
  assert.deepEqual(report.matrices.readModels[0].sourceEvents, []);
  assert.equal(report.matrices.waivers[0].kind, 'unknown');
  assert.equal(report.matrices.waivers[0].risk, 'high');
  assert.equal(report.matrices.waivers[1].risk, 'high');
  assert.equal(report.matrices.waivers[2].risk, 'high');
  assert.equal(report.summary.waivers.byReason.unspecified, 1);
  assert.equal(report.openDebt.openHotspots[0].question, '');
  assert.deepEqual(report.openDebt.unmappedPrdRequirements, ['REQ-ALT']);
  assert.equal(report.gaps.find(g => g.target === '.bareField').owner, 'domain');

  // Verify fold-only state field detection for bare segments without lineage.coverage
  const noCovReport = buildCompletenessReportV2({
    ...canonical,
    lineage: undefined,
  });
  assert.equal(noCovReport.matrices.stateFields.find(f => f.field === 'bareWritten').status, 'active');
  assert.equal(noCovReport.matrices.stateFields.find(f => f.field === 'state').status, 'active');
  assert.equal(noCovReport.matrices.stateFields.find(f => f.field === 'x').status, 'unwritten');
});

test('emitSignoffDocs and completenessV2Cli emit JSON/Markdown files and CLI exits 0 read-only', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-completeness-'));
  try {
    const canonical = makeRichCanonical();

    // 1. emitSignoffDocs entrypoint
    const signoffDir = join(tmpDir, 'signoff');
    const emitted = emitSignoffDocs(canonical, signoffDir);
    assert.ok(emitted.some(e => e.kind === 'signoff-completeness-json' && existsSync(e.file)));
    assert.ok(emitted.some(e => e.kind === 'signoff-completeness-md' && existsSync(e.file)));
    const signoffJson = JSON.parse(readFileSync(join(signoffDir, 'completeness-report.json'), 'utf8'));
    assert.equal(signoffJson.schemaVersion, 'co-arising.completeness-report/v1');
    assert.equal(signoffJson.summary.commands.total, 4);

    // 2. writeCompletenessReportFiles helper
    const written = writeCompletenessReportFiles(signoffJson, {
      outJson: join(tmpDir, 'nested', 'out.json'),
      outMd: join(tmpDir, 'nested', 'out.md'),
    });
    assert.ok(existsSync(written.outJson));
    assert.ok(existsSync(written.outMd));

    // 3. completenessV2Cli with --root auto-discovery and --canonical
    const projRoot = join(tmpDir, 'proj');
    mkdirSync(join(projRoot, '.truthsrc'), { recursive: true });
    const canonicalFile = join(projRoot, '.truthsrc', 'canonical-v2.json');
    writeFileSync(canonicalFile, JSON.stringify(canonical, null, 2), 'utf8');

    const cliFromRoot = completenessV2Cli(['--root', projRoot, '--format', 'human']);
    assert.equal(cliFromRoot.format, 'human');
    assert.equal(cliFromRoot.readOnly, true);
    assert.equal(cliFromRoot.summary.commands.total, 4);

    const cliOutJson = join(tmpDir, 'cli-out.json');
    const cliOutMd = join(tmpDir, 'cli-out.md');
    const cliFromFile = completenessV2Cli(['--canonical', canonicalFile, '--out-json', cliOutJson, '--out-md', cliOutMd]);
    assert.equal(cliFromFile.format, 'json');
    assert.ok(existsSync(cliOutJson));
    assert.ok(existsSync(cliOutMd));

    // Aliases (--in, --out) and implicit cwd auto-discovery
    const cliAliasOut = join(tmpDir, 'cli-alias-out.json');
    const cliFromAlias = completenessV2Cli(['--in', canonicalFile, '--out', cliAliasOut]);
    assert.equal(cliFromAlias.summary.commands.total, 4);
    assert.ok(existsSync(cliAliasOut));

    const prevCwd = process.cwd();
    try {
      process.chdir(projRoot);
      const cliFromCwd = completenessV2Cli([]);
      assert.equal(cliFromCwd.summary.commands.total, 4);
    } finally {
      process.chdir(prevCwd);
    }

    // Error paths
    assert.throws(() => completenessV2Cli(['--format', 'xml']), /--format must be human or json/);
    assert.throws(() => completenessV2Cli(['--root', join(tmpDir, 'missing-dir')]), /completeness-v2 requires --canonical/);

    // 4. End-to-end bin/truthsrc.js invocation exits 0 even with gaps
    const stdout = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'truthsrc.js'), 'completeness-v2', '--canonical', canonicalFile, '--format', 'human'],
      { encoding: 'utf8' },
    );
    assert.match(stdout, /\[COMPLETENESS\] acme\/payments \(read-only,/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
