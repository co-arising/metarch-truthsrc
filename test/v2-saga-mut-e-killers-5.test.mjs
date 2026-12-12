// Saga-segment mutation E-batch killers (part 5: feature-map build,
// relay edges, renderers, demo acceptance, file writers).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { buildFeatureMapV2 } from '../lib/v2/feature-map.mjs';
import {
  buildDemoAcceptanceReportV2, buildScreenSpec, renderDemoAcceptanceMarkdownV2,
  renderFeatureMapHumanV2, renderFeatureMapMarkdownV2, writeFeatureMapFiles,
} from '../lib/v2/feature-map/_internal/render.mjs';

function shopCanonical() {
  return {
    system: 'shop', context: 'orders', canonicalSha256: 'deadbeef',
    structures: {
      roles: [{ name: 'Buyer', kind: 'human' }, { name: 'Seller', kind: 'human' }],
      aggregates: [{
        name: 'Order',
        stateFields: [{ name: 'orderId', type: 'String' }],
        commands: [{ name: 'Place', parameters: [{ name: 'orderId', type: 'String' }] },
          { name: 'Ship', parameters: [{ name: 'orderId', type: 'String' }] }],
        events: [{ name: 'Placed' }, { name: 'Shipped' }],
      }],
      readModels: [{
        name: 'OrderView', sourceAggregate: 'Order', sourceEvents: ['Order.Placed'],
        fields: [{ name: 'orderId', type: 'String', source: 'aggregateIdentity' }],
      }],
      ports: [],
      stories: [
        { name: 'PlaceOrder', role: 'Buyer', goal: 'Place', dispatches: ['Order.Place'],
          views: ['OrderView'], parameters: [] },
        { name: 'ShipOrder', role: 'Seller', goal: 'Ship', readsViews: ['OrderView'],
          dispatches: ['Order.Ship'], views: [], parameters: [] },
      ],
    },
    behaviors: [
      { layer: 'domain', target: 'Order.Place',
        rules: [{ id: 'R1', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Placed' }] }] },
      { layer: 'domain', target: 'Order.Ship',
        rules: [{ id: 'R2', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Shipped' }] }] },
    ],
  };
}

describe('feature-map killers', () => {
  test('empty canonical exact envelope, summary, diagnostics, renders', () => {
    const fm = buildFeatureMapV2();
    assert.deepEqual([fm.schemaVersion, fm.system, fm.context, fm.canonicalSha256],
      ['co-arising.feature-map/v1', 'unknown', 'core', null]);
    assert.deepEqual(fm.summary, {
      roleCount: 0, stageCount: 1, totalCells: 0, populatedCells: 0, emptyCells: 0,
      storyCount: 0, automatedEdges: 0, humanDecisionEdges: 0, notificationEdges: 0,
      sameFeatureEdges: 0, filteredNoiseEdges: 0, diagnosticCount: 1,
      automatedPolicyStatus: 'no-signal', demoStepCount: 0, runnableDemoSteps: 0,
      blockedDemoSteps: 0, screenCount: 0,
    });
    assert.deepEqual(fm.stages, [{
      id: 'core', name: 'Core', journeyId: null, journeyName: null, timeline: null,
      timelineSource: 'default', storyNames: [], orderedStories: [],
    }]);
    assert.deepEqual([fm.roles, fm.matrix, fm.edges, fm.filteredEdges, fm.demoPlan, fm.screenSpec],
      [[], [], [], [], [], []]);
    assert.deepEqual(fm.diagnostics.map(d => [d.code, d.severity, d.target]),
      [['FM_NO_AUTOMATED_POLICY_SIGNAL', 'info', 'automated-policies']]);
    assert.equal(renderFeatureMapHumanV2(fm), [
      '[feature-map-v2] unknown/core',
      '  Matrix: 0 roles x 1 stages (0/0 populated, 0 empty)',
      '  Stories: 0 | Screens: 0 | Edges: 0 automated, 0 human-decision, 0 notification (policy: no-signal, diagnostics: 1)',
      '  Demo Plan: 0/0 runnable (0 blocked)',
    ].join('\n'));
    const md = renderFeatureMapMarkdownV2(fm);
    assert.equal(md.split('\n')[0], '# Feature Map & Executable Demo Plan (unknown/core)');
    assert.equal(md.split('\n')[2], '> Schema: `co-arising.feature-map/v1` | Canonical SHA-256: `n/a`');
  });

  test('shop canonical: summary, matrix, human edge, diagnostics, demo, screens exact', () => {
    const fm = buildFeatureMapV2(shopCanonical());
    assert.deepEqual(fm.summary, {
      roleCount: 2, stageCount: 1, totalCells: 2, populatedCells: 2, emptyCells: 0,
      storyCount: 2, automatedEdges: 0, humanDecisionEdges: 1, notificationEdges: 0,
      sameFeatureEdges: 0, filteredNoiseEdges: 0, diagnosticCount: 2,
      automatedPolicyStatus: 'suspected-missing', demoStepCount: 2,
      runnableDemoSteps: 0, blockedDemoSteps: 2, screenCount: 2,
    });
    assert.deepEqual(fm.roles, ['Buyer', 'Seller']);
    assert.deepEqual(fm.stages[0].orderedStories, [
      { story: 'PlaceOrder', role: 'Buyer', stageOrder: 1, globalOrder: 1, stepLabel: '1.1' },
      { story: 'ShipOrder', role: 'Seller', stageOrder: 2, globalOrder: 2, stepLabel: '1.2' },
    ]);
    assert.deepEqual(fm.matrix.map(r => [r.role,
      r.cells.map(c => [c.stageId, c.empty, c.stories.map(s => s.name)])]),
    [['Buyer', [['core', false, ['PlaceOrder']]]],
     ['Seller', [['core', false, ['ShipOrder']]]]]);
    assert.equal(fm.edges.length, 1);
    const edge = fm.edges[0];
    assert.deepEqual(
      [edge.id, edge.kind, edge.relayType, edge.source, edge.confirmed,
       edge.fromStory, edge.toStory, edge.viaEvent, edge.viaReadModel, edge.actor],
      ['human:PlaceOrder->ShipOrder:OrderView', 'human-decision', 'human', 'derived',
       false, 'PlaceOrder', 'ShipOrder', 'Order.Placed', 'OrderView', 'Seller']);
    assert.deepEqual(edge.lineage.fromCommands, ['Order.Place']);
    assert.deepEqual(edge.lineage.events, ['Order.Placed']);
    assert.deepEqual(fm.diagnostics.map(d => [d.code, d.severity, d.target]), [
      ['FM_UNDECLARED_AUTOMATED_POLICY', 'warning', 'automated-policies'],
      ['FM_UNCONFIRMED_HUMAN_EDGE', 'info', 'PlaceOrder->ShipOrder:OrderView'],
    ]);
    assert.deepEqual(fm.demoPlan.map(s => [s.stepNo, s.story, s.writeCommands,
      s.expectedEvents, s.readBackModel, s.runnable, s.blockReason]), [
      [1, 'PlaceOrder', ['Order.Place'], ['Order.Placed'], 'OrderView', false, 'no-write-http-route'],
      [2, 'ShipOrder', ['Order.Ship'], ['Order.Shipped'], null, false, 'no-write-http-route'],
    ]);
    assert.deepEqual(fm.screenSpec.map(s => [s.screenId, s.role, s.stories,
      s.readModels.map(r => r.name), s.actions]), [
      ['buyer-core', 'Buyer', ['PlaceOrder'], ['OrderView'], []],
      ['seller-core', 'Seller', ['ShipOrder'], ['OrderView'], []],
    ]);
    assert.deepEqual(fm.screenSpec[0].readModels[0].fields,
      [{ name: 'orderId', type: 'String', sensitivity: 'none' }]);
  });

  test('noAutomatedPolicies declaration suppresses policy diagnostic', () => {
    const canonical = shopCanonical();
    canonical.structures.noAutomatedPolicies = true;
    const fm = buildFeatureMapV2(canonical);
    assert.equal(fm.diagnostics.some(d => d.code === 'FM_UNDECLARED_AUTOMATED_POLICY'), false);
    assert.equal(fm.summary.automatedPolicyStatus, 'confirmed-none');
  });
  test('bare derived field and rationale mismatch diagnostics exact', () => {
    const canonical = shopCanonical();
    canonical.structures.readModels[0].fields.push(
      { name: 'score', type: 'Int', source: 'derived' });
    canonical.structures.readModels[0].rationale = {
      question: 'q', sourceEvents: ['Order.Shipped'],
    };
    const fm = buildFeatureMapV2(canonical);
    const codes = fm.diagnostics.map(d => [d.code, d.severity, d.target]);
    assert.deepEqual(codes.filter(c => c[0].startsWith('FM_BARE') || c[0].startsWith('FM_RATIONALE')), [
      ['FM_BARE_DERIVED_FIELD', 'warning', 'OrderView.score'],
      ['FM_RATIONALE_SOURCE_EVENTS_MISMATCH', 'warning', 'OrderView'],
    ]);
    const mismatch = fm.diagnostics.find(d => d.code === 'FM_RATIONALE_SOURCE_EVENTS_MISMATCH');
    assert.equal(mismatch.message,
      'readModel "OrderView" rationale.sourceEvents mismatches sourceEvents (onlyInRationale=[Shipped], onlyInSourceEvents=[Placed])');
  });

  test('explicit notification relay edge is confirmed and counted', () => {
    const canonical = shopCanonical();
    canonical.structures.relays = [{
      id: 'r-notify-1', kind: 'notification',
      from: { story: 'PlaceOrder' }, to: { story: 'ShipOrder' },
      event: 'Order.Placed', channel: 'websocket',
    }];
    const fm = buildFeatureMapV2(canonical);
    const explicit = fm.edges.filter(e => e.source === 'explicit-relay');
    assert.equal(explicit.length, 1);
    assert.deepEqual(
      [explicit[0].id, explicit[0].kind, explicit[0].relayType, explicit[0].confirmed,
       explicit[0].fromStory, explicit[0].toStory, explicit[0].viaEvent, explicit[0].channel],
      ['r-notify-1', 'notification', 'notification', true,
       'PlaceOrder', 'ShipOrder', 'Order.Placed', 'websocket']);
    assert.equal(fm.summary.notificationEdges, 1);
  });
});

describe('render killers', () => {
  const planStep = (stepNo, story, runnable = true) => ({
    stepNo, stageId: 'core', stageName: 'Core', role: 'Buyer', story,
    writeRoute: runnable ? `POST /api/${story}` : null,
    writeCommands: [`Order.${story}`], expectedEvents: [`Order.${story}ed`],
    readBackModel: 'OrderView', readBackRoute: 'GET /api/view',
    rationale: null, runnable, blockReason: runnable ? null : 'no-write-http-route',
  });
  const fm = steps => ({
    system: 'shop', context: 'orders', canonicalSha256: 'deadbeef', demoPlan: steps,
  });

  test('demo acceptance stop-at-first-failure exact counts and statuses', () => {
    const report = buildDemoAcceptanceReportV2(
      fm([planStep(1, 'Place'), planStep(2, 'Ship'), planStep(3, 'Archive')]),
      [{ stepNo: 1, passed: true, writeStatus: 201, note: 'ok' },
       { stepNo: 2, passed: false, writeStatus: 500, note: 'boom' },
       { stepNo: 3, passed: true }]);
    assert.equal(report.schemaVersion, 'co-arising.demo-acceptance/v1');
    assert.equal(report.overallPassed, false);
    assert.equal(report.stoppedAtStep, 2);
    assert.deepEqual(report.counts,
      { total: 3, passed: 1, failed: 1, blocked: 0, pending: 0, skippedAfterFailure: 1 });
    assert.deepEqual(report.steps.map(s => [s.stepNo, s.status, s.writeStatus, s.note]), [
      [1, 'PASS', 201, 'ok'],
      [2, 'FAIL', 500, 'boom'],
      [3, 'SKIPPED_AFTER_FAILURE', null, 'Stopped after step 2 failed'],
    ]);
  });

  test('demo acceptance pending/blocked/pass combinations and overallPassed rule', () => {
    const pending = buildDemoAcceptanceReportV2(fm([planStep(1, 'Place')]), []);
    assert.deepEqual([pending.overallPassed, pending.counts,
      pending.steps[0].status, pending.steps[0].note],
    [false, { total: 1, passed: 0, failed: 0, blocked: 0, pending: 1, skippedAfterFailure: 0 },
     'PENDING', 'Not executed yet']);
    // blocked steps do not fail the verdict when another step passes
    const mixed = buildDemoAcceptanceReportV2(
      fm([planStep(1, 'Place'), planStep(2, 'Ship', false)]),
      [{ stepNo: 1, passed: true }]);
    assert.equal(mixed.overallPassed, true);
    assert.deepEqual(mixed.counts,
      { total: 2, passed: 1, failed: 0, blocked: 1, pending: 0, skippedAfterFailure: 0 });
    assert.deepEqual([mixed.steps[1].status, mixed.steps[1].note],
      ['BLOCKED', 'no-write-http-route']);
    // all blocked: no passes => not passed
    const allBlocked = buildDemoAcceptanceReportV2(fm([planStep(1, 'Place', false)]), []);
    assert.equal(allBlocked.overallPassed, false);
    // empty plan
    const empty = buildDemoAcceptanceReportV2(fm([]), []);
    assert.deepEqual([empty.overallPassed, empty.stoppedAtStep, empty.counts.total],
      [false, null, 0]);
    // result payload fields pass through, missing become null
    const payload = buildDemoAcceptanceReportV2(fm([planStep(1, 'Place')]),
      [{ stepNo: 1, passed: true, writtenPayload: { id: 1 }, readBackStatus: 200,
         readBackSnapshot: { status: 'placed' }, expected: 'placed', actual: 'placed' }]);
    assert.deepEqual(
      [payload.steps[0].writtenPayload, payload.steps[0].readBackStatus,
       payload.steps[0].readBackSnapshot, payload.steps[0].expected,
       payload.steps[0].actual, payload.steps[0].note],
      [{ id: 1 }, 200, { status: 'placed' }, 'placed', 'placed', null]);
  });

  test('renderDemoAcceptanceMarkdownV2 exact lines for pass and fail', () => {
    const report = buildDemoAcceptanceReportV2(
      fm([planStep(1, 'Place'), planStep(2, 'Ship', false)]),
      [{ stepNo: 1, passed: true, writeStatus: 201, readBackStatus: 200, note: 'ok' }]);
    assert.equal(renderDemoAcceptanceMarkdownV2(report), [
      '# Demo Acceptance Evidence (shop/orders)',
      '',
      '> Verdict: **PASS** | Passed: 1/2 | Failed: 0 | Blocked: 1 | Pending: 0 | Skipped: 0',
      '',
      '| # | Story | Write Route | Write Status | Read-Back Route | Read-Back Status | Verdict | Note |',
      '| :---: | :--- | :--- | :---: | :--- | :---: | :---: | :--- |',
      '| 1 | `Place` | POST /api/Place | 201 | GET /api/view | 200 | **PASS** | ok |',
      '| 2 | `Ship` | — | — | GET /api/view | — | **BLOCKED** | no-write-http-route |',
      '',
    ].join('\n'));
  });

  test('buildScreenSpec dedupes views in order, skips empty cells, exact actions', () => {
    const story = {
      name: 'PlaceOrder',
      readsViews: [{ name: 'OrderView' }],
      views: [{ name: 'OrderView' }, { name: 'AuditView' }],
      updatedReadModels: [{ name: 'OrderView' }],
      httpRoutes: [{ method: 'POST', path: '/api/place', operation: 'OrderPort.place',
        formFields: ['amount'], forbiddenUntrustedFields: ['ts'] }],
      rejectCodes: ['TOO_BIG'],
    };
    const matrix = [{
      role: 'Buyer',
      cells: [
        { role: 'Buyer', stageId: 'core', stageName: 'Core', timeline: null,
          empty: false, stories: [story] },
        { role: 'Buyer', stageId: 'later', stageName: 'Later', timeline: null,
          empty: true, stories: [] },
      ],
    }];
    const idx = {
      rmByName: new Map([
        ['OrderView', { rationale: 'why', fields: [
          { name: 'id', type: 'String', sensitivity: 'pii' }, { name: 'total', type: 'Decimal' }] }],
      ]),
      rmRoutesByName: new Map([['OrderView', ['GET /api/view']]]),
    };
    assert.deepEqual(buildScreenSpec(matrix, idx), [{
      screenId: 'buyer-core', role: 'Buyer', stageId: 'core', stageName: 'Core',
      timeline: null, stories: ['PlaceOrder'],
      readModels: [
        { name: 'OrderView', httpRoutes: ['GET /api/view'], rationale: 'why',
          fields: [{ name: 'id', type: 'String', sensitivity: 'pii' },
                   { name: 'total', type: 'Decimal', sensitivity: 'none' }] },
        { name: 'AuditView', httpRoutes: [], rationale: null, fields: [] },
      ],
      actions: [{
        story: 'PlaceOrder', method: 'POST', path: '/api/place',
        operation: 'OrderPort.place', formFields: ['amount'],
        forbiddenUntrustedFields: ['ts'], rejectCodes: ['TOO_BIG'],
        refreshesViews: ['OrderView'],
      }],
    }]);
    assert.deepEqual(buildScreenSpec([], idx), []);
  });

  test('writeFeatureMapFiles writes only requested artifacts with exact content', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-e5-'));
    const featureMap = buildFeatureMapV2(shopCanonical());
    const outJson = path.join(dir, 'nested/fm.json');
    const outMd = path.join(dir, 'fm.md');
    const written = writeFeatureMapFiles(featureMap, { outJson, outMd });
    assert.deepEqual(Object.keys(written).sort(), ['outJson', 'outMd']);
    assert.equal(written.outJson, outJson);
    assert.equal(written.outMd, outMd);
    const parsed = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(parsed.summary.storyCount, 2);
    assert.equal(fs.readFileSync(outMd, 'utf8'), renderFeatureMapMarkdownV2(featureMap));
    assert.deepEqual(writeFeatureMapFiles(featureMap, {}), {});
    assert.deepEqual(writeFeatureMapFiles(featureMap), {});
  });
});
