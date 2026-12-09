import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDemoAcceptanceReportV2,
  buildFeatureMapV2,
  renderDemoAcceptanceMarkdownV2,
  renderFeatureMapHtmlV2,
  renderFeatureMapHumanV2,
  renderFeatureMapMarkdownV2,
  writeFeatureMapFiles,
} from '../lib/v2/feature-map.mjs';
import { emitSignoffDocs } from '../lib/v2/signoff.mjs';
import { featureMapV2Cli } from '../lib/v2/cli.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function buildSyntheticCanonical() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'parcel-hub',
    context: 'dispatch',
    canonicalSha256: 'abc123def456',
    structures: {
      roles: [
        { name: 'Sender', kind: 'human' },
        { name: 'Courier', kind: 'human' },
        { name: 'Auditor', kind: 'human' },
      ],
      aggregates: [
        {
          name: 'Parcel',
          stateFields: [{ name: 'parcelId', type: 'String' }],
          commands: [
            { name: 'Create', parameters: [{ name: 'parcelId', type: 'String' }] },
            { name: 'Assign', parameters: [{ name: 'parcelId', type: 'String' }] },
            { name: 'Archive', parameters: [{ name: 'parcelId', type: 'String' }] },
          ],
          events: [
            { name: 'ParcelCreated' },
            { name: 'ParcelAssigned' },
            { name: 'ParcelArchived' },
          ],
        },
      ],
      readModels: [
        {
          name: 'ParcelSummaryView',
          sourceAggregate: 'Parcel',
          sourceEvents: ['Parcel.ParcelCreated', 'Parcel.ParcelAssigned'],
          rationale: {
            question: 'Which parcels are waiting for pickup?',
            decision: 'Accept or skip a parcel assignment',
            actor: 'Courier',
          },
          fields: [
            { name: 'parcelId', type: 'String', source: 'aggregateIdentity', sensitivity: 'public' },
            { name: 'status', type: 'String', source: 'eventField:Parcel.ParcelCreated.status', sensitivity: 'internal' },
            { name: 'courierId', type: 'String', source: 'eventField:Parcel.ParcelAssigned.courierId', sensitivity: 'pii' },
          ],
        },
        {
          name: 'ArchiveLedgerView',
          sourceAggregate: 'Parcel',
          sourceEvents: ['Parcel.ParcelArchived'],
          fields: [
            { name: 'parcelId', type: 'String', source: 'aggregateIdentity' },
          ],
        },
      ],
      ports: [
        {
          name: 'ParcelCommandPort',
          kind: 'inbound',
          operations: [
            {
              name: 'createParcel',
              callerKind: 'human',
              forbiddenUntrustedFields: ['serverTimestamp'],
              authz: { mode: 'rbac', action: 'create', allowedRoles: ['Sender'], bindPrincipal: ['senderId'] },
              parameters: [
                { name: 'parcelId', type: 'String' },
                { name: 'senderId', type: 'String' },
                { name: 'serverTimestamp', type: 'String' },
                { name: 'note', type: 'Optional<String>' },
              ],
            },
            {
              name: 'assignParcel',
              callerKind: 'human',
              authz: { mode: 'rbac', action: 'assign', allowedRoles: ['Courier'] },
              parameters: [{ name: 'parcelId', type: 'String' }],
            },
            {
              name: 'archiveParcel',
              callerKind: 'human',
              authz: { mode: 'rbac', action: 'archive', allowedRoles: ['Courier'] },
              parameters: [{ name: 'parcelId', type: 'String' }],
            },
            {
              name: 'runSweep',
              callerKind: 'scheduler',
              parameters: [],
            },
          ],
        },
        {
          name: 'ParcelQueryPort',
          kind: 'inbound',
          operations: [
            {
              name: 'getParcelSummary',
              callerKind: 'human',
              returns: 'ParcelSummaryView',
              authz: { mode: 'rbac', action: 'read', allowedRoles: ['Sender', 'Courier'] },
              parameters: [{ name: 'parcelId', type: 'String' }],
            },
          ],
        },
      ],
      stories: [
        {
          name: 'CreateParcel',
          role: 'Sender',
          goal: 'Submit a new parcel',
          soThat: 'It enters dispatch',
          dispatches: ['Parcel.Create'],
          views: ['ParcelSummaryView'],
          parameters: [{ name: 'parcelId', type: 'String' }],
        },
        {
          name: 'QueryParcelSummary',
          role: 'Sender',
          goal: 'Check parcel status',
          queryPort: 'ParcelQueryPort',
          dispatches: [],
          views: ['ParcelSummaryView'],
          parameters: [{ name: 'parcelId', type: 'String' }],
        },
        {
          name: 'AssignParcel',
          role: 'Courier',
          goal: 'Claim a waiting parcel',
          readsViews: ['ParcelSummaryView'],
          dispatches: ['Parcel.Assign'],
          views: ['ParcelSummaryView'],
          parameters: [{ name: 'parcelId', type: 'String' }],
        },
        {
          name: 'NotifyOnAssign',
          role: null,
          goal: 'React to parcel assignment',
          dispatches: ['Parcel.Ping'],
          views: [],
          parameters: [],
        },
        {
          name: 'ArchiveParcel',
          role: 'Courier',
          goal: 'Archive completed parcel',
          dispatches: ['Parcel.Archive'],
          views: ['ArchiveLedgerView'],
          parameters: [{ name: 'parcelId', type: 'String' }],
        },
        {
          name: 'OrphanSweep',
          role: 'BatchScheduler',
          goal: 'Nightly sweep',
          dispatches: ['Parcel.Sweep'],
          views: [],
          parameters: [],
        },
      ],
      journeys: [
        {
          id: 'parcel-lifecycle',
          name: 'Parcel Lifecycle',
          stages: [
            {
              name: 'Intake',
              timeline: 'tl-intake',
              stories: ['QueryParcelSummary', 'CreateParcel'],
            },
            {
              name: 'Delivery',
              stories: ['AssignParcel', 'NotifyOnAssign'],
            },
            {
              name: 'Closure',
              stories: ['ArchiveParcel'],
            },
          ],
        },
      ],
      eventFlow: {
        timelines: [
          {
            id: 'tl-intake',
            name: 'Intake Timeline',
            events: [
              { fq: 'Parcel.ParcelCreated', event: 'ParcelCreated', sequence: 1, step: 1 },
            ],
          },
          {
            id: 'tl-delivery',
            name: 'Delivery Timeline',
            events: [
              { fq: 'Parcel.ParcelAssigned', event: 'ParcelAssigned', sequence: 2, step: 1 },
            ],
          },
        ],
      },
    },
    behaviors: [
      {
        layer: 'domain',
        target: 'Parcel.Create',
        rules: [
          {
            command: 'Create',
            actions: [
              { kind: 'reject', code: 'DUPLICATE_PARCEL' },
              { kind: 'emit', modality: 'SHALL', event: 'ParcelCreated' },
              { kind: 'emit', modality: 'SHALL_NOT', event: 'ParcelIgnored' },
            ],
          },
        ],
      },
      {
        layer: 'domain',
        target: 'Parcel.Assign',
        rules: [
          {
            actions: [
              { kind: 'reject', code: 'PARCEL_NOT_OPEN' },
              { kind: 'emit', modality: 'SHALL', event: 'ParcelAssigned' },
            ],
          },
        ],
      },
      {
        layer: 'domain',
        target: 'Parcel.Archive',
        rules: [
          {
            command: 'Archive',
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'ParcelArchived' }],
          },
        ],
      },
      {
        layer: 'application',
        target: 'CreateParcel',
        rules: [
          { triggerKind: 'command', command: 'ParcelCommandPort.createParcel', actions: [{ kind: 'dispatch', target: 'Parcel.Create' }] },
        ],
      },
      {
        layer: 'application',
        target: 'QueryParcelSummary',
        rules: [
          { triggerKind: 'command', command: 'ParcelQueryPort.getParcelSummary', actions: [] },
        ],
      },
      {
        layer: 'application',
        target: 'AssignParcel',
        rules: [
          { triggerKind: 'command', command: 'ParcelCommandPort.assignParcel', actions: [{ kind: 'dispatch', target: 'Parcel.Assign' }] },
        ],
      },
      {
        layer: 'application',
        target: 'NotifyOnAssign',
        rules: [
          { triggerKind: 'event', when: 'Parcel.ParcelAssigned', actions: [{ kind: 'dispatch', target: 'Parcel.Ping' }] },
        ],
      },
      {
        layer: 'application',
        target: 'ArchiveParcel',
        rules: [
          { triggerKind: 'command', command: 'ParcelCommandPort.archiveParcel', actions: [{ kind: 'dispatch', target: 'Parcel.Archive' }] },
        ],
      },
      {
        layer: 'application',
        target: 'OrphanSweep',
        rules: [
          { triggerKind: 'command', command: 'ParcelCommandPort.runSweep', actions: [{ kind: 'dispatch', target: 'Parcel.Sweep' }] },
        ],
      },
    ],
    eventFolds: [],
    lineage: { coverage: {}, waivers: [], authzMatrix: [] },
  };
}

describe('feature-map-v2 engine & executable demo acceptance (#21)', () => {
  it('builds Role x Stage matrix with empty cells preserved, timeline alignment, wiring edges, screenSpec & demoPlan', () => {
    const fm = buildFeatureMapV2(buildSyntheticCanonical());
    assert.equal(fm.schemaVersion, 'co-arising.feature-map/v1');
    assert.equal(fm.system, 'parcel-hub');
    assert.equal(fm.context, 'dispatch');
    assert.equal(fm.canonicalSha256, 'abc123def456');

    assert.deepEqual(fm.stages.map(s => [s.id, s.name, s.journeyId, s.journeyName, s.timeline, s.timelineSource]), [
      ['parcel-lifecycle-intake', 'Intake', 'parcel-lifecycle', 'Parcel Lifecycle', 'tl-intake', 'explicit'],
      ['parcel-lifecycle-delivery', 'Delivery', 'parcel-lifecycle', 'Parcel Lifecycle', 'tl-delivery', 'inferred'],
      ['parcel-lifecycle-closure', 'Closure', 'parcel-lifecycle', 'Parcel Lifecycle', null, 'unaligned'],
      ['unplaced', 'Unplaced', null, null, null, 'unplaced'],
    ]);

    assert.deepEqual(fm.roles, ['Sender', 'Courier', 'Auditor', 'System', 'BatchScheduler']);
    assert.equal(fm.summary.roleCount, 5);
    assert.equal(fm.summary.stageCount, 4);
    assert.equal(fm.summary.totalCells, 20);
    assert.equal(fm.summary.populatedCells, 5);
    assert.equal(fm.summary.emptyCells, 15);
    assert.equal(fm.summary.storyCount, 6);
    assert.equal(fm.summary.screenCount, 5);

    const auditorRow = fm.matrix.find(r => r.role === 'Auditor');
    assert.equal(auditorRow.cells.every(c => c.empty && c.stories.length === 0), true);

    const senderIntake = fm.matrix.find(r => r.role === 'Sender').cells[0];
    assert.equal(senderIntake.empty, false);
    assert.deepEqual(senderIntake.stories.map(s => s.name), ['CreateParcel', 'QueryParcelSummary']);

    const createSlice = senderIntake.stories[0];
    assert.equal(createSlice.goal, 'Submit a new parcel');
    assert.equal(createSlice.soThat, 'It enters dispatch');
    assert.equal(createSlice.triggerKind, 'http');
    assert.deepEqual(createSlice.emittedEvents, ['Parcel.ParcelCreated']);
    assert.deepEqual(createSlice.firstEventCoord, { timelineId: 'tl-intake', sequence: 1, step: 1 });
    assert.deepEqual(createSlice.httpRoutes[0].forbiddenUntrustedFields, ['senderId', 'serverTimestamp']);
    assert.deepEqual(createSlice.httpRoutes[0].formFields, [
      { name: 'parcelId', type: 'String', required: true },
      { name: 'note', type: 'Optional<String>', required: false },
    ]);
    assert.deepEqual(createSlice.rejectCodes, ['DUPLICATE_PARCEL']);

    const notifySlice = fm.matrix.find(r => r.role === 'System').cells[1].stories[0];
    assert.equal(notifySlice.triggerKind, 'event');
    assert.deepEqual(notifySlice.triggerEvents, ['Parcel.ParcelAssigned']);

    const sweepSlice = fm.matrix.find(r => r.role === 'BatchScheduler').cells[3].stories[0];
    assert.equal(sweepSlice.triggerKind, 'scheduler');

    assert.equal(fm.summary.automatedEdges, 1);
    assert.equal(fm.summary.humanDecisionEdges, 1);
    assert.equal(fm.summary.notificationEdges, 0);
    assert.equal(fm.summary.automatedPolicyStatus, 'declared');
    assert.equal(fm.edges.length, 2);
    assert.deepEqual(
      fm.edges.map(({ kind, relayType, source, confirmed, fromStory, toStory, viaEvent, viaReadModel, viaHttpRoutes }) => ({
        kind, relayType, source, confirmed, fromStory, toStory, viaEvent, viaReadModel, viaHttpRoutes,
      })),
      [
        {
          kind: 'automated-policy',
          relayType: 'system',
          source: 'derived',
          confirmed: true,
          fromStory: 'AssignParcel',
          toStory: 'NotifyOnAssign',
          viaEvent: 'Parcel.ParcelAssigned',
          viaReadModel: null,
          viaHttpRoutes: [],
        },
        {
          kind: 'human-decision',
          relayType: 'human',
          source: 'derived',
          confirmed: false,
          fromStory: 'CreateParcel',
          toStory: 'AssignParcel',
          viaEvent: 'Parcel.ParcelCreated',
          viaReadModel: 'ParcelSummaryView',
          viaHttpRoutes: ['GET /api/v1/dispatch/parcel-query-port/get-parcel-summary'],
        },
      ],
    );
    assert.deepEqual(fm.edges[0].lineage.policyChain, {
      triggerEvent: 'Parcel.ParcelAssigned',
      policy: 'NotifyOnAssign',
      targetCommands: ['Parcel.Ping'],
      resultingEvents: [],
      updatedReadModels: [],
    });
    assert.deepEqual(fm.edges[1].lineage.updatedFields, [
      { field: 'status', source: 'eventField:Parcel.ParcelCreated.status' },
    ]);
    assert.equal(fm.edges[1].lineage.viewer.actor, 'Courier');
    assert.equal(fm.edges[1].lineage.decision, 'Accept or skip a parcel assignment');

    assert.equal(fm.summary.demoStepCount, 5);
    assert.equal(fm.summary.runnableDemoSteps, 2);
    assert.equal(fm.summary.blockedDemoSteps, 3);
    assert.equal(fm.demoPlan[0].stepNo, 1);
    assert.equal(fm.demoPlan[0].story, 'CreateParcel');
    assert.equal(fm.demoPlan[0].writeRoute, 'POST /api/v1/dispatch/parcel-command-port/create-parcel');
    assert.deepEqual(fm.demoPlan[0].writeCommands, ['Parcel.Create']);
    assert.deepEqual(fm.demoPlan[0].expectedEvents, ['Parcel.ParcelCreated']);
    assert.equal(fm.demoPlan[0].runnable, true);
    assert.equal(fm.demoPlan[0].blockReason, null);
    assert.equal(fm.demoPlan[0].readBackModel, 'ParcelSummaryView');
    assert.equal(fm.demoPlan[0].readBackRoute, 'GET /api/v1/dispatch/parcel-query-port/get-parcel-summary');
    assert.equal(fm.demoPlan[0].rationale.actor, 'Courier');

    const notifyStep = fm.demoPlan.find(s => s.story === 'NotifyOnAssign');
    assert.equal(notifyStep.runnable, false);
    assert.equal(notifyStep.writeRoute, null);
    assert.equal(notifyStep.blockReason, 'no-write-http-route');

    const archiveStep = fm.demoPlan.find(s => s.story === 'ArchiveParcel');
    assert.equal(archiveStep.runnable, false);
    assert.equal(archiveStep.readBackModel, 'ArchiveLedgerView');
    assert.equal(archiveStep.readBackRoute, null);
    assert.equal(archiveStep.blockReason, 'no-readback-http-route');

    const intakeScreen = fm.screenSpec.find(sc => sc.role === 'Sender' && sc.stageName === 'Intake');
    assert.equal(intakeScreen.screenId, 'sender-parcel-lifecycle-intake');
    assert.equal(intakeScreen.readModels[0].name, 'ParcelSummaryView');
    assert.equal(intakeScreen.readModels[0].fields[2].sensitivity, 'pii');
    assert.deepEqual(intakeScreen.actions[0].rejectCodes, ['DUPLICATE_PARCEL']);
    assert.deepEqual(intakeScreen.actions[0].refreshesViews, ['ParcelSummaryView']);

    const closureScreen = fm.screenSpec.find(sc => sc.role === 'Courier' && sc.stageName === 'Closure');
    assert.equal(closureScreen.readModels[0].fields[0].sensitivity, 'none');
    assert.deepEqual(closureScreen.readModels[0].httpRoutes, []);
  });

  it('ranks multi-view fallback routes by token overlap, sorts same-sequence steps, merges multi-event fields & handles internal/unspecified roles', () => {
    const canonical = {
      system: 'ledger-app',
      context: 'core',
      structures: {
        aggregates: [
          {
            name: 'Order',
            events: [{ name: 'AlphaDone' }, { name: 'BetaDone' }, { name: 'GammaDone' }],
          },
        ],
        readModels: [
          {
            name: 'OrderDetailView',
            sourceAggregate: 'Order',
            sourceEvents: ['Order.AlphaDone', 'Order.BetaDone'],
            fields: [
              { name: 'aField', type: 'String', source: 'eventField:Order.AlphaDone.aField' },
              { name: 'bField', type: 'String', source: 'eventField:Order.BetaDone.bField' },
            ],
          },
          {
            name: 'CardStatusView',
            sourceAggregate: 'Order',
            sourceEvents: ['Order.AlphaDone'],
            fields: [{ name: 'cardId', type: 'String', source: 'eventField:Order.AlphaDone.cardId' }],
          },
        ],
        ports: [
          {
            name: 'Portal',
            kind: 'inbound',
            operations: [
              { name: 'checkCard', callerKind: 'human', parameters: [] },
              { name: 'queryOrderDetail', callerKind: 'human', parameters: [] },
              { name: 'submitAlpha', callerKind: 'human', parameters: [] },
            ],
          },
        ],
        stories: [
          {
            name: 'QueryHub',
            role: 'User',
            queryPort: 'Portal',
            views: ['OrderDetailView', 'CardStatusView'],
            dispatches: [],
          },
          {
            name: 'WriteSecond',
            role: 'User',
            dispatches: ['Order.DoBeta'],
          },
          {
            name: 'WriteFirst',
            role: 'User',
            readsViews: ['OrderDetailView'],
            dispatches: ['Order.DoAlpha', 'Order.DoBeta'],
          },
          {
            name: 'WriteThird',
            role: 'User',
            dispatches: ['Order.DoGamma'],
          },
          {
            name: 'BackgroundJob',
            role: null,
            dispatches: [],
          },
          {
            name: 'ShortTriggerPolicy',
            role: null,
            dispatches: [],
          },
        ],
        eventFlow: {
          timelines: [
            {
              id: 'tl-main',
              events: [
                { event: 'AlphaDone', sequence: 1, step: 1 },
                { fq: 'Order.BetaDone', event: 'BetaDone', sequence: 1, step: 2 },
                { fq: 'Order.GammaDone', event: 'GammaDone', sequence: 2, step: 1 },
              ],
            },
          ],
        },
      },
      behaviors: [
        { layer: 'domain', target: 'Order.DoAlpha', rules: [{ command: 'DoAlpha', actions: [{ kind: 'emit', modality: 'SHALL', event: 'AlphaDone' }] }] },
        { layer: 'domain', target: 'Order.DoBeta', rules: [{ command: 'DoBeta', actions: [{ kind: 'emit', modality: 'SHALL', event: 'BetaDone' }] }] },
        { layer: 'domain', target: 'Order.DoGamma', rules: [{ command: 'DoGamma', actions: [{ kind: 'emit', modality: 'SHALL', event: 'GammaDone' }] }] },
        {
          layer: 'application',
          target: 'QueryHub',
          rules: [
            { triggerKind: 'command', command: 'Portal.checkCard', actions: [] },
            { triggerKind: 'command', command: 'Portal.queryOrderDetail', actions: [] },
          ],
        },
        {
          layer: 'application',
          target: 'WriteFirst',
          rules: [{ triggerKind: 'command', command: 'Portal.submitAlpha', actions: [{ kind: 'dispatch', target: 'Order.DoAlpha' }] }],
        },
        {
          layer: 'application',
          target: 'ShortTriggerPolicy',
          rules: [
            { triggerKind: 'event', command: 'AlphaDone', actions: [] },
            { triggerKind: 'event', when: 'Order.GammaDone', actions: [] },
          ],
        },
      ],
    };

    const fm = buildFeatureMapV2(canonical);
    // Timeline-only fallback sets stage name to tl.id when tl.name is omitted
    assert.equal(fm.stages[0].id, 'tl-main');
    assert.equal(fm.stages[0].name, 'tl-main');
    assert.equal(fm.stages[0].timelineSource, 'event-flow');

    // WriteFirst (seq 1, step 1) < WriteSecond (seq 1, step 2) < WriteThird (seq 2, step 1)
    const userCell = fm.matrix.find(r => r.role === 'User').cells[0];
    assert.deepEqual(userCell.stories.map(s => s.name), ['WriteFirst', 'WriteSecond', 'WriteThird']);
    assert.equal(fm.summary.automatedEdges, 2);
    assert.equal(fm.summary.humanDecisionEdges, 1);

    // Multi-event updatedReadModels merges fields from both AlphaDone & BetaDone
    const writeFirst = userCell.stories[0];
    const orderDetail = writeFirst.updatedReadModels.find(rm => rm.name === 'OrderDetailView');
    assert.deepEqual(orderDetail.fields, ['aField', 'bField']);
    // Token-overlap ranking selects query-order-detail ahead of check-card for OrderDetailView
    assert.equal(orderDetail.httpRoutes[0], 'GET /api/v1/core/portal/query-order-detail');
    const cardStatus = writeFirst.updatedReadModels.find(rm => rm.name === 'CardStatusView');
    assert.equal(cardStatus.httpRoutes[0], 'GET /api/v1/core/portal/check-card');

    // Demo step for WriteFirst picks OrderDetailView (higher overlap) and its query-order-detail route
    assert.equal(fm.demoPlan[0].readBackModel, 'OrderDetailView');
    assert.equal(fm.demoPlan[0].readBackRoute, 'GET /api/v1/core/portal/query-order-detail');

    // BackgroundJob gets Unspecified role + internal triggerKind
    const bgCell = fm.matrix.find(r => r.role === 'Unspecified').cells.find(c => !c.empty);
    assert.equal(bgCell.stories[0].name, 'BackgroundJob');
    assert.equal(bgCell.stories[0].triggerKind, 'internal');

    // Short-name event trigger creates automated-policy edge without self-loop human-decision edge on WriteFirst
    assert.ok(fm.edges.some(e => e.kind === 'automated-policy' && e.fromStory === 'WriteFirst' && e.toStory === 'ShortTriggerPolicy'));
    assert.equal(fm.edges.some(e => e.kind === 'human-decision' && e.fromStory === 'WriteFirst' && e.toStory === 'WriteFirst'), false);
    // WriteSecond updates OrderDetailView which WriteFirst readsViews -> human-decision edge
    assert.ok(fm.edges.some(e => e.kind === 'human-decision' && e.fromStory === 'WriteSecond' && e.toStory === 'WriteFirst'));
  });

  it('handles minimal no-journey/no-flow canonical and empty canonical defaults', () => {
    const minimal = {
      system: 'mini',
      context: 'core',
      structures: {
        stories: [{ name: 'WriteOnly', dispatches: ['Item.Save'], parameters: [{ name: 'id', type: 'String' }] }],
        ports: [{ name: 'ItemPort', kind: 'inbound', operations: [{ name: 'save', authz: { mode: 'rbac', allowedRoles: ['Editor'] } }] }],
        aggregates: [{ name: 'Item', events: [{ name: 'Saved' }] }],
        readModels: [],
      },
      behaviors: [
        { layer: 'domain', target: 'Item.Save', rules: [{ command: 'Save', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Saved' }] }] },
        { layer: 'application', target: 'WriteOnly', rules: [{ triggerKind: 'command', command: 'ItemPort.save', actions: [{ kind: 'dispatch', target: 'Item.Save' }] }] },
      ],
    };
    const fmMin = buildFeatureMapV2(minimal);
    assert.equal(fmMin.stages.length, 1);
    assert.equal(fmMin.stages[0].id, 'core');
    assert.equal(fmMin.stages[0].timelineSource, 'default');
    assert.equal(fmMin.roles[0], 'Editor');
    assert.equal(fmMin.demoPlan[0].runnable, false);
    assert.equal(fmMin.demoPlan[0].blockReason, 'no-updated-readmodel');
    assert.equal(fmMin.screenSpec[0].actions[0].formFields[0].name, 'id');

    const fmEmpty = buildFeatureMapV2();
    assert.equal(fmEmpty.system, 'unknown');
    assert.equal(fmEmpty.context, 'core');
    assert.equal(fmEmpty.canonicalSha256, null);
    const mdEmpty = renderFeatureMapMarkdownV2(fmEmpty);
    assert.match(mdEmpty, /Canonical SHA-256: `n\/a`/u);
    assert.match(mdEmpty, /No cross-story wiring edges detected yet/u);
    assert.match(mdEmpty, /No write stories available/u);
  });

  it('enforces stop-at-first-failure in buildDemoAcceptanceReportV2 and renders markdown evidence', () => {
    const fm = buildFeatureMapV2(buildSyntheticCanonical());

    const passReport = buildDemoAcceptanceReportV2(fm, [
      { stepNo: 1, writtenPayload: { parcelId: 'p-1' }, writeStatus: 201, readBackStatus: 200, readBackSnapshot: { status: 'OPEN' }, expected: 'OPEN', actual: 'OPEN', passed: true, note: 'Read-back matched' },
      { stepNo: 2, writeStatus: 200, readBackStatus: 200, passed: true, note: 'Courier assigned' },
    ]);
    assert.equal(passReport.schemaVersion, 'co-arising.demo-acceptance/v1');
    assert.equal(passReport.overallPassed, true);
    assert.equal(passReport.stoppedAtStep, null);
    assert.deepEqual(passReport.counts, { total: 5, passed: 2, failed: 0, blocked: 3, pending: 0, skippedAfterFailure: 0 });
    assert.deepEqual(passReport.steps[0].writtenPayload, { parcelId: 'p-1' });
    assert.equal(passReport.steps[0].readBackStatus, 200);
    const passMd = renderDemoAcceptanceMarkdownV2(passReport);
    assert.match(passMd, /Verdict: \*\*PASS\*\*/u);
    assert.doesNotMatch(passMd, /Stopped at Step/u);

    const failReport = buildDemoAcceptanceReportV2(fm, [
      {
        stepNo: 1,
        writtenPayload: { parcelId: 'p-1' },
        writeStatus: 201,
        readBackStatus: 404,
        expected: 'status=OPEN',
        actual: '404 Not Found',
        passed: false,
        note: 'Projection lag or missing route',
      },
      { stepNo: 2, writeStatus: 200, readBackStatus: 200, passed: true },
    ]);
    assert.equal(failReport.overallPassed, false);
    assert.equal(failReport.stoppedAtStep, 1);
    assert.equal(failReport.counts.failed, 1);
    assert.equal(failReport.counts.skippedAfterFailure, 4);
    assert.equal(failReport.steps[1].status, 'SKIPPED_AFTER_FAILURE');
    assert.match(failReport.steps[1].note, /Stopped after step 1 failed/u);
    const failMd = renderDemoAcceptanceMarkdownV2(failReport);
    assert.match(failMd, /Verdict: \*\*FAIL\*\*/u);
    assert.match(failMd, /Stopped at Step 1/u);
    assert.match(failMd, /SKIPPED_AFTER_FAILURE/u);

    const pendingReport = buildDemoAcceptanceReportV2(fm);
    assert.equal(pendingReport.overallPassed, false);
    assert.equal(pendingReport.counts.pending, 2);
    assert.equal(pendingReport.steps[0].status, 'PENDING');
    assert.equal(pendingReport.steps[0].note, 'Not executed yet');

    // Zero runnable/passed steps must NEVER report overallPassed=true
    const emptyReport = buildDemoAcceptanceReportV2(buildFeatureMapV2({}), []);
    assert.equal(emptyReport.overallPassed, false);
    assert.equal(emptyReport.counts.total, 0);

    // Markdown table renders exact placeholders for null statuses/routes/notes
    assert.match(passMd, /\| 1 \| `CreateParcel` \| POST \/api\/v1\/dispatch\/parcel-command-port\/create-parcel \| 201 \| GET \/api\/v1\/dispatch\/parcel-query-port\/get-parcel-summary \| 200 \| \*\*PASS\*\* \| Read-back matched \|/u);
    assert.match(passMd, /\| 3 \| `NotifyOnAssign` \| — \| — \| — \| — \| \*\*BLOCKED\*\* \| no-write-http-route \|/u);
    const noNoteReport = buildDemoAcceptanceReportV2(fm, [{ stepNo: 1, passed: true }]);
    assert.match(renderDemoAcceptanceMarkdownV2(noNoteReport), /\| 1 \| `CreateParcel` \| POST \/api\/v1\/dispatch\/parcel-command-port\/create-parcel \| — \| GET \/api\/v1\/dispatch\/parcel-query-port\/get-parcel-summary \| — \| \*\*PASS\*\* \| — \|/u);
  });

  it('renders markdown/human summaries, writes files, emits signoff docs, and works via CLI', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-fm-cli-'));
    try {
      const canonical = buildSyntheticCanonical();
      const canonicalFile = join(tmp, 'canonical-v2.json');
      writeFileSync(canonicalFile, JSON.stringify(canonical, null, 2), 'utf8');

      const fm = buildFeatureMapV2(canonical);
      const md = renderFeatureMapMarkdownV2(fm);
      assert.match(md, /Intake \(`tl-intake`\)/u);
      assert.match(md, /\| \*\*Auditor\*\* \| — \| — \| — \| — \|/u);
      assert.match(md, /flowchart LR/u);
      assert.match(md, /event: Parcel\.ParcelAssigned/u);
      assert.match(md, /reads: ParcelSummaryView/u);
      assert.match(md, /\| `CreateParcel` \| Sender \| — \| `POST \/api\/v1\/dispatch\/parcel-command-port\/create-parcel` \| `Parcel\.Create` \| `Parcel\.ParcelCreated` \| `ParcelSummaryView` \(GET \/api\/v1\/dispatch\/parcel-query-port\/get-parcel-summary\) \|/u);
      assert.match(md, /\| `AssignParcel` \| Courier \| `ParcelSummaryView` \|/u);
      assert.match(md, /\| `QueryParcelSummary` \| Sender \| — \| `GET \/api\/v1\/dispatch\/parcel-query-port\/get-parcel-summary` \| — \| — \| — \|/u);
      assert.match(md, /\| `ArchiveParcel` \| Courier \| — \| `POST \/api\/v1\/dispatch\/parcel-command-port\/archive-parcel` \| `Parcel\.Archive` \| `Parcel\.ParcelArchived` \| `ArchiveLedgerView` \(no-http-route\) \|/u);
      assert.match(md, /\| `NotifyOnAssign` \| System \| — \| \(event\) \| `Parcel\.Ping` \| — \| — \|/u);
      assert.match(md, /\| 1 \| Intake \| Sender \| `CreateParcel` \| `POST \/api\/v1\/dispatch\/parcel-command-port\/create-parcel` \| `ParcelSummaryView` \(GET \/api\/v1\/dispatch\/parcel-query-port\/get-parcel-summary\) \| RUNNABLE \|/u);
      assert.match(md, /\| 3 \| Delivery \| System \| `NotifyOnAssign` \| — \| — \| BLOCKED \(no-write-http-route\) \|/u);
      assert.match(md, /\| 4 \| Closure \| Courier \| `ArchiveParcel` \| `POST \/api\/v1\/dispatch\/parcel-command-port\/archive-parcel` \| `ArchiveLedgerView` \(no-http-route\) \| BLOCKED \(no-readback-http-route\) \|/u);

      const human = renderFeatureMapHumanV2(fm);
      assert.match(human, /\[feature-map-v2\] parcel-hub\/dispatch/u);
      assert.match(human, /\[1\] \(RUNNABLE\) Sender@Intake CreateParcel: POST \/api\/v1\/dispatch\/parcel-command-port\/create-parcel -> ParcelSummaryView \(GET \/api\/v1\/dispatch\/parcel-query-port\/get-parcel-summary\)/u);
      assert.match(human, /\[3\] \(BLOCKED:no-write-http-route\) System@Delivery NotifyOnAssign: no-write-route -> no-readmodel \(no-read-route\)/u);
      assert.match(human, /\[4\] \(BLOCKED:no-readback-http-route\) Courier@Closure ArchiveParcel: POST \/api\/v1\/dispatch\/parcel-command-port\/archive-parcel -> ArchiveLedgerView \(no-read-route\)/u);

      const outJson = join(tmp, 'out', 'feature-map.json');
      const outMd = join(tmp, 'out', 'feature-map.md');
      const outHtml = join(tmp, 'out', 'feature-map.html');
      const outScreen = join(tmp, 'out', 'screen-spec.json');
      assert.deepEqual(writeFeatureMapFiles(fm), {});
      const written = writeFeatureMapFiles(fm, { outJson, outMd, outHtml, outScreenSpec: outScreen });
      assert.equal(existsSync(written.outJson), true);
      assert.equal(existsSync(written.outMd), true);
      assert.equal(existsSync(written.outHtml), true);
      assert.equal(existsSync(written.outScreenSpec), true);
      const htmlContent = readFileSync(written.outHtml, 'utf8');
      assert.match(htmlContent, /<title>Feature Map &amp; Story Relays \(parcel-hub\/dispatch\)<\/title>/u);
      assert.match(htmlContent, /id="feature-map-data"/u);
      assert.doesNotMatch(htmlContent, /\{\{FEATURE_MAP_TITLE\}\}|\{\{FEATURE_MAP_JSON\}\}/u);

      // Verify HTML/script injection escaping on renderFeatureMapHtmlV2
      const unsafeHtml = renderFeatureMapHtmlV2({
        ...fm,
        system: 'sys<&>"test',
        context: 'ctx\u2028\u2029</script>',
      });
      assert.match(unsafeHtml, /sys&lt;&amp;&gt;&quot;test/u);
      assert.match(unsafeHtml, /\\u003c\/script\\u003e/u);
      assert.match(unsafeHtml, /\\u2028\\u2029/u);
      assert.doesNotMatch(unsafeHtml, /<\/script><\/script>/u);

      const screenDoc = JSON.parse(readFileSync(written.outScreenSpec, 'utf8'));
      assert.equal(screenDoc.schemaVersion, 'co-arising.screen-spec/v1');
      assert.equal(screenDoc.screens.length, 5);

      const signoffDir = join(tmp, 'signoff');
      const emitted = emitSignoffDocs(canonical, signoffDir);
      assert.ok(emitted.some(e => e.kind === 'signoff-feature-map-json'));
      assert.ok(emitted.some(e => e.kind === 'signoff-feature-map-md'));
      assert.ok(emitted.some(e => e.kind === 'signoff-feature-map-html'));
      assert.equal(existsSync(join(signoffDir, 'feature-map.json')), true);
      assert.equal(existsSync(join(signoffDir, 'feature-map.md')), true);
      assert.equal(existsSync(join(signoffDir, 'feature-map.html')), true);

      assert.throws(() => featureMapV2Cli(['--canonical', canonicalFile, '--format', 'xml']), /--format must be human or json/u);
      // Default format is json and --out / --out-html write outJson / outHtml
      const outAlias = join(tmp, 'alias', 'fm.json');
      const outCliHtml = join(tmp, 'alias', 'fm.html');
      const cliDefault = featureMapV2Cli(['--canonical', canonicalFile, '--out', outAlias, '--out-html', outCliHtml]);
      assert.equal(cliDefault.format, 'json');
      assert.equal(cliDefault.outJson, outAlias);
      assert.equal(cliDefault.outHtml, outCliHtml);
      assert.equal(existsSync(outAlias), true);
      assert.equal(existsSync(outCliHtml), true);

      const cliHuman = featureMapV2Cli(['--canonical', canonicalFile, '--format', 'human']);
      assert.equal(cliHuman.format, 'human');
      assert.equal(cliHuman.summary.storyCount, 6);

      const stdout = execFileSync(process.execPath, [
        join(REPO_ROOT, 'bin', 'truthsrc.js'),
        'feature-map-v2',
        '--canonical', canonicalFile,
        '--format', 'human',
      ], { encoding: 'utf8' });
      assert.match(stdout, /\[feature-map-v2\] parcel-hub\/dispatch/u);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ships generic coarising-feature-map-demo skill within size limit and without domain hardcoding', () => {
    const skillPath = join(REPO_ROOT, 'skills', 'coarising_feature_map_demo', 'SKILL.md');
    assert.equal(existsSync(skillPath), true);
    const text = readFileSync(skillPath, 'utf8');
    const lineCount = text.split('\n').length;
    assert.ok(lineCount <= 120, `SKILL.md too long: ${lineCount} lines`);
    assert.match(text, /Never Hand Over the First Attempt/u);
    assert.match(text, /Every Write Must Be Followed by a Read-Back/u);
    assert.match(text, /Stop at the First Failing Step/u);
    assert.match(text, /Empty Cells Stay Empty/u);
    assert.match(text, /Every Human Correction Becomes a Deterministic Check/u);
  });
});
