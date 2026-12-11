import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeCanonicalsForBc } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { buildCompletenessReportV2 } from '../lib/v2/completeness.mjs';
import {
  buildFeatureMapV2,
  renderFeatureMapHtmlV2,
  renderFeatureMapHumanV2,
  renderFeatureMapMarkdownV2,
} from '../lib/v2/feature-map.mjs';
import {
  checkReadModelLineageIntegrity,
  findRationaleSourceEventsMismatch,
  isBareDerivedReadModelField,
} from '../lib/v2/readmodel-rationale.mjs';
import { applyStoryAndJourneyWiring } from '../lib/v2/story-wiring.mjs';

function makeTempStructures(yamlText) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-28-29-'));
  const structsDir = join(tmpDir, 'structures');
  mkdirSync(structsDir, { recursive: true });
  writeFileSync(join(structsDir, 'core.yaml'), yamlText, 'utf8');
  return { tmpDir, structsDir };
}

function makeSubdomainCanonical(subdomain, { stories, stages, journeyMeta = {}, relays = [], noAutomatedPolicies = false }) {
  const roles = [
    { name: 'Parent', kind: 'human' },
    { name: 'Child', kind: 'human' },
    { name: 'System', kind: 'system' },
  ];
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'family-loop',
    subdomain,
    context: subdomain,
    canonicalSha256: `${subdomain}-sha`.padEnd(64, '0'),
    structures: {
      roles,
      exactTypes: [],
      valueObjects: [],
      readModels: [],
      ports: [],
      externContracts: [],
      aggregates: [],
      stories,
      useCases: [],
      journeys: [
        {
          id: 'family-main-loop',
          name: 'Family Main Loop',
          persona: 'Family',
          goal: 'Complete daily task and reward loop',
          release: 'r1',
          ...journeyMeta,
          stages,
        },
      ],
      ...(relays.length > 0 ? { relays } : {}),
      ...(noAutomatedPolicies ? { noAutomatedPolicies: true } : {}),
      sagas: [],
      pipelines: [],
      effects: [],
    },
    behaviors: [],
    eventFolds: [],
    clozeSlots: [],
    verificationSummary: { solver: 'z3', passed: true, behaviorCount: 0, deterministicCount: 0, clozeCount: 0 },
  };
}

describe('Issue #28: cross-subdomain journey union merge by id & stage name', () => {
  it('merges 3 subdomains sharing the same journey id from 18 stages down to 6 stages with all 13 stories placed', () => {
    const stageNames = ['Register', 'Plan', 'Execute', 'EarnPoints', 'Incentive', 'RedeemWish'];
    const blankStages = () => stageNames.map(name => ({ name }));

    const idStages = blankStages();
    idStages[0] = { name: 'Register', stories: ['RegisterFamily', 'AddMember'], timeline: 'tl-reg', painPoints: ['setup'] };

    const planStages = blankStages();
    planStages[1] = { name: 'Plan', stories: ['CreateRoutine', 'ImportTemplates', 'AdjustSchedule'], release: 'r1', screens: ['plan-board'] };
    planStages[0] = { name: 'Register', stories: ['AddMember'], useCases: ['UC-REG'] };

    const execStages = blankStages();
    execStages[2] = { name: 'Execute', stories: ['CompleteTodo', 'ApproveTodo', 'CoordinateTodoReload'], channel: 'mobile', emotionScore: 4 };
    execStages[3] = { name: 'EarnPoints', stories: ['AwardPoints', 'ViewPointsHistory'] };
    execStages[4] = { name: 'Incentive', stories: ['SettleStreakBonus'] };
    execStages[5] = { name: 'RedeemWish', stories: ['SubmitWish', 'PriceAndActivateWish'] };

    const makeStory = (name, role) => ({ name, role, dispatches: [] });
    const cIdentity = makeSubdomainCanonical('identity', {
      stories: [makeStory('RegisterFamily', 'Parent'), makeStory('AddMember', 'Parent')],
      stages: idStages,
      noAutomatedPolicies: true,
    });
    const cPlanning = makeSubdomainCanonical('planning', {
      stories: [makeStory('CreateRoutine', 'Parent'), makeStory('ImportTemplates', 'Parent'), makeStory('AdjustSchedule', 'Parent')],
      stages: planStages,
      noAutomatedPolicies: true,
    });
    const cExecution = makeSubdomainCanonical('execution', {
      stories: [
        makeStory('CompleteTodo', 'Child'),
        makeStory('ApproveTodo', 'Parent'),
        makeStory('CoordinateTodoReload', 'Parent'),
        makeStory('AwardPoints', 'System'),
        makeStory('ViewPointsHistory', 'Child'),
        makeStory('SettleStreakBonus', 'System'),
        makeStory('SubmitWish', 'Child'),
        makeStory('PriceAndActivateWish', 'Parent'),
      ],
      stages: execStages,
      relays: [{ id: 'r-exec-1', kind: 'notification', from: { story: 'CompleteTodo' }, event: 'TodoFinished', channel: 'websocket' }],
    });

    // Each individual subdomain still renders a 3 x 6 feature map (does not collapse)
    assert.equal(buildFeatureMapV2(cIdentity).summary.stageCount, 6);
    assert.equal(buildFeatureMapV2(cPlanning).summary.stageCount, 6);
    assert.equal(buildFeatureMapV2(cExecution).summary.stageCount, 6);

    const { mergedCanonical } = mergeCanonicalsForBc([cIdentity, cPlanning, cExecution], { bcName: 'family-monolith' });
    assert.equal(mergedCanonical.structures.journeys.length, 1);
    const mergedJourney = mergedCanonical.structures.journeys[0];
    assert.equal(mergedJourney.id, 'family-main-loop');
    assert.deepEqual(mergedJourney.stages.map(s => s.name), stageNames);
    assert.deepEqual(mergedJourney.stages[0].stories, ['RegisterFamily', 'AddMember']);
    assert.deepEqual(mergedJourney.stages[0].useCases, ['UC-REG']);
    assert.deepEqual(mergedJourney.stages[0].painPoints, ['setup']);
    assert.equal(mergedJourney.stages[0].timeline, 'tl-reg');
    assert.equal(mergedJourney.stages[1].release, 'r1');
    assert.deepEqual(mergedJourney.stages[1].screens, ['plan-board']);
    assert.equal(mergedJourney.stages[2].channel, 'mobile');
    assert.equal(mergedJourney.stages[2].emotionScore, 4);
    assert.equal(mergedCanonical.structures.relays.length, 1);
    assert.equal(mergedCanonical.structures.noAutomatedPolicies, undefined);

    // Merged feature map is 3 roles x 6 stages = 18 cells (not 18 stages = 54 cells) with all 13 stories placed
    const mergedFm = buildFeatureMapV2(mergedCanonical);
    assert.equal(mergedFm.summary.roleCount, 3);
    assert.equal(mergedFm.summary.stageCount, 6);
    assert.equal(mergedFm.summary.totalCells, 18);
    assert.equal(mergedFm.summary.storyCount, 13);
    assert.equal(mergedFm.stages.some(s => s.id === 'unplaced'), false);

    // Intra-cell order preserves journey stage order (RegisterFamily before AddMember, NOT alphabetical!)
    const regCell = mergedFm.matrix.find(r => r.role === 'Parent').cells[0];
    assert.deepEqual(regCell.stories.map(s => s.name), ['RegisterFamily', 'AddMember']);
    const planCell = mergedFm.matrix.find(r => r.role === 'Parent').cells[1];
    assert.deepEqual(planCell.stories.map(s => s.name), ['CreateRoutine', 'ImportTemplates', 'AdjustSchedule']);

    // When all subdomains confirm noAutomatedPolicies, merged canonical preserves it and omits empty relays
    const mergedNoPol = mergeCanonicalsForBc([cIdentity, cPlanning], { bcName: 'admin-bc' });
    assert.equal(mergedNoPol.mergedCanonical.structures.noAutomatedPolicies, true);
    assert.equal(mergedNoPol.mergedCanonical.structures.relays, undefined);

    // Stage scalar/list merge preserves absence of unset keys (no undefined own props or empty arrays)
    assert.equal('release' in mergedJourney.stages[0], false);
    assert.equal(mergedJourney.stages[0].screens, undefined);

    // Input stages are not mutated by merge
    assert.deepEqual(idStages[0].stories, ['RegisterFamily', 'AddMember']);
    assert.equal(idStages[0].useCases, undefined);
  });

  it('rejects conflicting journey metadata or stage scalar metadata across subdomains with BC_MERGE_CONFLICT', () => {
    const c1 = makeSubdomainCanonical('subA', {
      stories: [{ name: 'S1', role: 'Parent', dispatches: [] }],
      stages: [{ name: 'Stage1', stories: ['S1'], timeline: 'tl-a', emotionScore: 4 }],
      journeyMeta: { persona: 'Parent' },
    });
    const cMetaConflict = makeSubdomainCanonical('subB', {
      stories: [{ name: 'S2', role: 'Child', dispatches: [] }],
      stages: [{ name: 'Stage1', stories: ['S2'] }],
      journeyMeta: { persona: 'Child' },
    });
    assert.throws(
      () => mergeCanonicalsForBc([c1, cMetaConflict], { bcName: 'bc' }),
      /BC_MERGE_CONFLICT: conflicting journey "family-main-loop" metadata/u,
    );

    const cStageConflict = makeSubdomainCanonical('subB', {
      stories: [{ name: 'S2', role: 'Child', dispatches: [] }],
      stages: [{ name: 'Stage1', stories: ['S2'], timeline: 'tl-b' }],
      journeyMeta: { persona: 'Parent' },
    });
    assert.throws(
      () => mergeCanonicalsForBc([c1, cStageConflict], { bcName: 'bc' }),
      /BC_MERGE_CONFLICT: conflicting journey "family-main-loop" stage "Stage1" field "timeline"/u,
    );

    // Fallback to context name when subdomain is omitted in conflict diagnostics
    const cNoSub = { ...c1, subdomain: undefined, context: 'ctx-alpha' };
    const cNoSubConflict = { ...cMetaConflict, subdomain: undefined, context: 'ctx-beta' };
    assert.throws(
      () => mergeCanonicalsForBc([cNoSub, cNoSubConflict], { bcName: 'bc' }),
      /ctx-alpha vs ctx-beta/u,
    );

    // Identical journey across subdomains merges cleanly without duplicating stories
    const cIdentical = makeSubdomainCanonical('subB', {
      stories: [{ name: 'S1', role: 'Parent', dispatches: [] }],
      stages: [{ name: 'Stage1', stories: ['S1'], timeline: 'tl-a', emotionScore: 4 }],
      journeyMeta: { persona: 'Parent' },
    });
    const { mergedCanonical } = mergeCanonicalsForBc([c1, cIdentical], { bcName: 'bc' });
    assert.deepEqual(mergedCanonical.structures.journeys[0].stages[0].stories, ['S1']);
  });
});

describe('Issue #29: single-role stories + feature/epic grouping, rich readsViews, typed relays, causal order & diagnostics', () => {
  it('derives all 3 flagship cases (wish review, todo approval, system points award, websocket notify) with standard single-role stories and filters reload noise', () => {
    const { tmpDir, structsDir } = makeTempStructures(`
system: family-loop
context: execution
roles:
  - name: Child
    kind: human
  - name: Parent
    kind: human
  - name: System
    kind: system
aggregates:
  - name: Wish
    idField: wishId
    stateFields:
      - name: status
        type: String
    commands:
      - name: SubmitWish
        parameters: [{ name: wishId, type: String }]
        produces: [WishSubmitted]
      - name: PriceAndActivateWish
        parameters: [{ name: wishId, type: String }]
        produces: [WishActivated]
    events:
      - name: WishSubmitted
        fields: [{ name: status, type: String }]
      - name: WishActivated
        fields: [{ name: status, type: String }]
  - name: TodoItem
    idField: todoId
    stateFields:
      - name: status
        type: String
    commands:
      - name: CompleteTodo
        parameters: [{ name: todoId, type: String }]
        produces: [TodoApprovalRequested, TodoFinished]
      - name: ApproveTodo
        parameters: [{ name: todoId, type: String }]
        produces: [TodoApproved]
    events:
      - name: TodoApprovalRequested
        fields: [{ name: status, type: String }]
      - name: TodoFinished
        fields: [{ name: status, type: String }]
      - name: TodoApproved
        fields: [{ name: status, type: String }]
  - name: PointsLedger
    idField: memberId
    stateFields:
      - name: balance
        type: Int
    commands:
      - name: AwardPoints
        parameters: [{ name: memberId, type: String }]
        produces: [PointsAwarded]
    events:
      - name: PointsAwarded
        fields: [{ name: balance, type: Int }]
readModels:
  - name: wish-view
    sourceAggregate: Wish
    sourceEvents: [Wish.WishSubmitted, Wish.WishActivated]
    rationale:
      question: Which wishes need parent pricing or are ready to redeem?
      decision: Price and activate child wishes
      actor: Parent
      sourceEvents: [WishSubmitted, WishActivated]
    fields:
      - name: wishId
        type: String
        source: aggregateIdentity
      - name: status
        type: String
        source: eventField:Wish.WishSubmitted.status
  - name: todo-item-view
    sourceAggregate: TodoItem
    sourceEvents: [TodoItem.TodoApprovalRequested, TodoItem.TodoApproved]
    fields:
      - name: todoId
        type: String
        source: aggregateIdentity
      - name: status
        type: String
        source: eventField:TodoItem.TodoApprovalRequested.status
  - name: points-balance-view
    sourceAggregate: PointsLedger
    sourceEvents: [PointsLedger.PointsAwarded]
    fields:
      - name: memberId
        type: String
        source: aggregateIdentity
      - name: balance
        type: Int
        source: eventField:PointsLedger.PointsAwarded.balance
ports:
  - name: ExecutionQueryPort
    operations:
      - name: listPendingWishes
        returns: wish-view
      - name: listPendingTodos
        returns: todo-item-view
      - name: getPointsBalance
        returns: points-balance-view
stories:
  - name: SubmitWish
    role: Child
    epic: RewardLoop
    feature: ManageWishList
    dispatches: [Wish.SubmitWish]
    readsViews:
      - view: points-balance-view
        actor: Child
        decision: Check points before submitting wish
  - name: PriceAndActivateWish
    role: Parent
    epic: RewardLoop
    feature: ManageWishList
    dispatches: [Wish.PriceAndActivateWish]
    readsViews:
      - view: wish-view
        actor: Parent
        when: before-command
        decision: Price and activate pending child wish
        filter:
          status: PENDING_REVIEW
          groupBy: memberId
        queueLabel: Pending Wish Review Queue
        queueEffect: "+1"
        queryOperation: ExecutionQueryPort.listPendingWishes
  - name: CompleteTodo
    role: Child
    epic: DailyExecution
    feature: ManageTodoItem
    dispatches: [TodoItem.CompleteTodo]
  - name: ApproveTodo
    role: Parent
    epic: DailyExecution
    feature: ManageTodoItem
    dispatches: [TodoItem.ApproveTodo]
    readsViews:
      - view: todo-item-view
        actor: Parent
        decision: Approve and score completed todo
        filter:
          status: PENDING_APPROVAL
          groupBy: memberId
        queueLabel: Pending Todo Approval Queue
  - name: CoordinateTodoReload
    role: Parent
    dispatches: []
    readsViews:
      - view: todo-item-view
        purpose: reload
      - view: wish-view
        excludeFromRelay: true
  - name: AwardPoints
    role: System
    dispatches: [PointsLedger.AwardPoints]
relays:
  - id: todo-finished-award-points
    kind: system
    from:
      story: CompleteTodo
      command: TodoItem.CompleteTodo
    event: TodoItem.TodoFinished
    policy: PointsAwardPolicy
    to:
      story: AwardPoints
      command: PointsLedger.AwardPoints
      event: PointsLedger.PointsAwarded
    viaReadModel: points-balance-view
  - id: todo-approval-ws-notify
    kind: notification
    from:
      story: CompleteTodo
    event: TodoItem.TodoApprovalRequested
    to:
      story: ApproveTodo
    actor: Parent
    channel: websocket
    refreshMode: targeted-reread
    reloadsViews: [todo-item-view]
`);

    try {
      const loaded = loadV2Structures(structsDir);
      const errors = loaded.diagnostics.filter(d => d.severity === 'error');
      assert.deepEqual(errors, []);
      assert.equal(loaded.diagnostics.filter(d => d.code === 'V2_READMODEL_RATIONALE_EVENTS_MISMATCH').length, 0);

      const canonical = {
        system: loaded.system,
        context: loaded.context,
        canonicalSha256: 'e'.repeat(64),
        structures: loaded.structures,
        behaviors: [
          { layer: 'domain', target: 'Wish.SubmitWish', rules: [{ command: 'SubmitWish', actions: [{ kind: 'emit', modality: 'SHALL', event: 'WishSubmitted' }] }] },
          { layer: 'domain', target: 'Wish.PriceAndActivateWish', rules: [{ command: 'PriceAndActivateWish', actions: [{ kind: 'emit', modality: 'SHALL', event: 'WishActivated' }] }] },
          { layer: 'domain', target: 'TodoItem.CompleteTodo', rules: [{ command: 'CompleteTodo', actions: [{ kind: 'emit', modality: 'SHALL', event: 'TodoApprovalRequested' }, { kind: 'emit', modality: 'SHALL', event: 'TodoFinished' }] }] },
          { layer: 'domain', target: 'TodoItem.ApproveTodo', rules: [{ command: 'ApproveTodo', actions: [{ kind: 'emit', modality: 'SHALL', event: 'TodoApproved' }] }] },
          { layer: 'domain', target: 'PointsLedger.AwardPoints', rules: [{ command: 'AwardPoints', actions: [{ kind: 'emit', modality: 'SHALL', event: 'PointsAwarded' }] }] },
        ],
        eventFolds: [],
      };

      const fm = buildFeatureMapV2(canonical);
      assert.equal(fm.summary.automatedPolicyStatus, 'declared');
      assert.equal(fm.summary.automatedEdges, 1);
      assert.equal(fm.summary.notificationEdges, 1);
      assert.equal(fm.summary.sameFeatureEdges, 3);
      assert.equal(fm.summary.filteredNoiseEdges, 4);

      // 1. Child SubmitWish -> Parent PriceAndActivateWish (sameFeature: ManageWishList, cross-role)
      const wishRelay = fm.edges.find(
        e => e.kind === 'human-decision' && e.fromStory === 'SubmitWish' && e.toStory === 'PriceAndActivateWish',
      );
      assert.ok(wishRelay, 'expected SubmitWish -> PriceAndActivateWish relay');
      assert.equal(wishRelay.relayType, 'human');
      assert.equal(wishRelay.sameFeature, true);
      assert.equal(wishRelay.fromFeature, 'ManageWishList');
      assert.equal(wishRelay.fromEpic, 'RewardLoop');
      assert.equal(wishRelay.confirmed, true);
      assert.equal(wishRelay.actor, 'Parent');
      assert.equal(wishRelay.decision, 'Price and activate pending child wish');
      assert.deepEqual(wishRelay.filter, { status: 'PENDING_REVIEW', groupBy: 'memberId' });
      assert.match(wishRelay.queueChange.summary, /Parent 的 Pending Wish Review Queue \(\+1\) \[status=PENDING_REVIEW, groupBy=memberId\]/u);
      assert.deepEqual(wishRelay.lineage.fromCommands, ['Wish.SubmitWish']);
      assert.deepEqual(wishRelay.lineage.events, ['Wish.WishSubmitted']);
      assert.deepEqual(wishRelay.lineage.updatedFields, [{ field: 'status', source: 'eventField:Wish.WishSubmitted.status' }]);
      assert.equal(wishRelay.lineage.viewer.queryOperation, 'ExecutionQueryPort.listPendingWishes');

      // 2. Child CompleteTodo -> Parent ApproveTodo (sameFeature: ManageTodoItem, cross-role)
      const todoRelay = fm.edges.find(
        e => e.kind === 'human-decision' && e.fromStory === 'CompleteTodo' && e.toStory === 'ApproveTodo',
      );
      assert.ok(todoRelay, 'expected CompleteTodo -> ApproveTodo relay');
      assert.equal(todoRelay.sameFeature, true);
      assert.equal(todoRelay.actor, 'Parent');
      assert.equal(todoRelay.confirmed, true);
      assert.match(todoRelay.queueChange.summary, /Parent 的 Pending Todo Approval Queue \(\+1\)/u);

      // 3. System policy relay: CompleteTodo -> AwardPoints
      const sysRelay = fm.edges.find(e => e.kind === 'automated-policy');
      assert.ok(sysRelay, 'expected explicit system relay');
      assert.equal(sysRelay.relayType, 'system');
      assert.equal(sysRelay.fromStory, 'CompleteTodo');
      assert.equal(sysRelay.toStory, 'AwardPoints');
      assert.deepEqual(sysRelay.lineage.policyChain, {
        triggerEvent: 'TodoItem.TodoFinished',
        policy: 'PointsAwardPolicy',
        targetCommands: ['PointsLedger.AwardPoints'],
        resultingEvents: ['PointsLedger.PointsAwarded'],
        updatedReadModels: ['points-balance-view'],
      });

      // 4. WebSocket notification relay: CompleteTodo -> ApproveTodo
      const notifRelay = fm.edges.find(e => e.kind === 'notification');
      assert.ok(notifRelay, 'expected notification relay');
      assert.equal(notifRelay.relayType, 'notification');
      assert.equal(notifRelay.channel, 'websocket');
      assert.deepEqual(notifRelay.lineage.notification, {
        channel: 'websocket',
        actor: 'Parent',
        refreshMode: 'targeted-reread',
        reloadsViews: ['todo-item-view'],
      });

      // 5. Reload & excluded noise edges are filtered out of active edges and recorded in filteredEdges
      assert.equal(fm.edges.some(e => e.toStory === 'CoordinateTodoReload'), false);
      assert.ok(fm.filteredEdges.some(f => f.toStory === 'CoordinateTodoReload' && f.reason === 'excluded-by-purpose:reload'));
      assert.ok(fm.filteredEdges.some(f => f.toStory === 'CoordinateTodoReload' && f.reason === 'excluded-by-flag'));

      // 6. Markdown and human output distinguish all 3 edge types, lineage table & diagnostics
      const md = renderFeatureMapMarkdownV2(fm);
      assert.match(md, /- \*\*Cross-Story Wiring\*\*: 1 automated policy edge\(s\), 3 human-decision read-model edge\(s\), 1 notification edge\(s\) \(policy status: declared\)/u);
      assert.match(md, /SubmitWish\["SubmitWish"\] -\.->\|"human \| reads: wish-view \| Parent 的 Pending Wish Review Queue \(\+1\) \[status=PENDING_REVIEW, groupBy=memberId\]"\| PriceAndActivateWish\["PriceAndActivateWish"\]/u);
      assert.match(md, /-->\|"system \| event: TodoItem\.TodoFinished via PointsAwardPolicy"\|/u);
      assert.match(md, /==>\|"notify \(websocket\) \| event: TodoItem\.TodoApprovalRequested -> todo-item-view"\|/u);
      assert.match(md, /### 3b\. Relay Edge Lineage Details/u);
      assert.match(md, /\| system \| `CompleteTodo` \| `AwardPoints` \| yes \| event `TodoItem\.TodoFinished` -> policy `PointsAwardPolicy` -> cmd `PointsLedger\.AwardPoints` -> event `PointsLedger\.PointsAwarded` \|/u);
      assert.match(md, /\| notification \| `CompleteTodo` \| `ApproveTodo` \| yes \| event `TodoItem\.TodoApprovalRequested` -> channel `websocket` -> actor `Parent` -> reloads `todo-item-view` \(targeted-reread\) \|/u);
      assert.match(md, /\| human \| `SubmitWish` \| `PriceAndActivateWish` \| yes \| event `Wish\.WishSubmitted` -> `wish-view` \[status\] -> Parent 的 Pending Wish Review Queue \(\+1\) \[status=PENDING_REVIEW, groupBy=memberId\] -> actor `Parent` -> Price and activate pending child wish \|/u);
      assert.match(md, /### 3c\. Relay & Lineage Diagnostics/u);
      assert.match(md, /- \*\*\[filtered\]\*\* `CompleteTodo` -> `CoordinateTodoReload` via `todo-item-view` \(excluded-by-purpose:reload\)/u);

      const human = renderFeatureMapHumanV2(fm);
      assert.match(human, /1 automated, 3 human-decision, 1 notification \(policy: declared, diagnostics: 0\)/u);

      // Verify story slice feature/epic metadata & rich readsViews fields
      const submitSlice = fm.matrix.flatMap(r => r.cells).flatMap(c => c.stories).find(s => s.name === 'SubmitWish');
      assert.equal(submitSlice.epic, 'RewardLoop');
      assert.equal(submitSlice.feature, 'ManageWishList');
      const priceSlice = fm.matrix.flatMap(r => r.cells).flatMap(c => c.stories).find(s => s.name === 'PriceAndActivateWish');
      assert.equal(priceSlice.readsViews[0].actor, 'Parent');
      assert.equal(priceSlice.readsViews[0].when, 'before-command');
      assert.equal(priceSlice.readsViews[0].queueEffect, '+1');

      // Render edge cases: unconfirmed human edge with quotes in label, system edge where policy===toStory, notification without refreshMode, and zero-diagnostics map omitting 3c
      const edgeCaseFm = buildFeatureMapV2({
        system: 'render-edge',
        context: 'core',
        structures: {
          noAutomatedPolicies: true,
          roles: [{ name: 'User', kind: 'human' }],
          aggregates: [{ name: 'Task', events: [{ name: 'Done' }] }],
          readModels: [{ name: 'task-view', sourceAggregate: 'Task', sourceEvents: ['Task.Done'], fields: [] }],
          ports: [{ name: 'TaskQ', kind: 'inbound', operations: [{ name: 'listTasks', parameters: [] }] }],
          stories: [
            { name: 'DoTask', role: 'User', dispatches: ['Task.Finish'] },
            {
              name: 'WatchTask',
              role: 'User',
              queryPort: 'TaskQ',
              dispatches: [],
              readsViews: [{ view: 'task-view', confirmed: false, when: 'on-load', queueLabel: 'My "Quoted" Queue' }],
            },
            { name: 'AutoPolicy', role: 'System', dispatches: [] },
          ],
          relays: [
            { id: 'n-simple', kind: 'notification', from: { story: 'DoTask' }, event: 'Task.Done', channel: 'voice', actor: 'User' },
          ],
        },
        behaviors: [
          { layer: 'domain', target: 'Task.Finish', rules: [{ command: 'Finish', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Done' }] }] },
          { layer: 'application', target: 'WatchTask', rules: [{ triggerKind: 'command', command: 'TaskQ.listTasks', actions: [] }] },
          { layer: 'application', target: 'AutoPolicy', rules: [{ triggerKind: 'event', when: 'Task.Done', actions: [] }] },
        ],
        eventFolds: [],
      });
      const watchSlice = edgeCaseFm.matrix.flatMap(r => r.cells).flatMap(c => c.stories).find(s => s.name === 'WatchTask');
      assert.equal(watchSlice.readsViews[0].confirmed, false);
      assert.deepEqual(watchSlice.readsViews[0].httpRoutes, ['GET /api/v1/core/task-q/list-tasks']);

      const edgeCaseMd = renderFeatureMapMarkdownV2(edgeCaseFm);
      assert.match(edgeCaseMd, /-->\|"system \| event: Task\.Done"\|/u);
      assert.match(edgeCaseMd, /My 'Quoted' Queue/u);
      assert.match(edgeCaseMd, /\| human \| `DoTask` \| `WatchTask` \| no \| event `Task\.Done` -> `task-view` \[—\] -> User 的 My "Quoted" Queue \(\+1\) -> actor `User` -> _\(unconfirmed\)_ \|/u);
      assert.match(edgeCaseMd, /\| notification \| `DoTask` \| `User` \| yes \| event `Task\.Done` -> channel `voice` -> actor `User` -> reloads `—` \|/u);
      assert.match(edgeCaseMd, /- \*\*\[info\] `FM_UNCONFIRMED_HUMAN_EDGE`\*\*/u);

      // Zero diagnostics & zero filteredEdges omits section 3c and 3b completely
      const cleanNoDiagMd = renderFeatureMapMarkdownV2(buildFeatureMapV2({
        system: 'clean',
        context: 'core',
        structures: { noAutomatedPolicies: true, stories: [], readModels: [], aggregates: [], ports: [] },
        behaviors: [],
      }));
      assert.doesNotMatch(cleanNoDiagMd, /### 3c\. Relay & Lineage Diagnostics/u);
      assert.doesNotMatch(cleanNoDiagMd, /### 3b\. Relay Edge Lineage Details/u);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('orders stories inside a cell causally via relay topological order, journey order & cycle-safe fallback', () => {
    const fm = buildFeatureMapV2({
      system: 'order-demo',
      context: 'core',
      structures: {
        noAutomatedPolicies: true,
        roles: [{ name: 'Parent', kind: 'human' }],
        aggregates: [
          { name: 'Family', events: [{ name: 'Created' }, { name: 'MemberAdded' }] },
          { name: 'Cycle', events: [{ name: 'Ping' }, { name: 'Pong' }] },
        ],
        readModels: [
          { name: 'family-view', sourceAggregate: 'Family', sourceEvents: ['Family.Created'], fields: [] },
          { name: 'ping-view', sourceAggregate: 'Cycle', sourceEvents: ['Cycle.Ping'], fields: [] },
          { name: 'pong-view', sourceAggregate: 'Cycle', sourceEvents: ['Cycle.Pong'], fields: [] },
        ],
        ports: [],
        stories: [
          // Listed in reverse causal order in journey stage AND alphabetically AddMember < RegisterFamily
          { name: 'AddMember', role: 'Parent', dispatches: ['Family.Add'], readsViews: [{ view: 'family-view', decision: 'Add child' }] },
          { name: 'RegisterFamily', role: 'Parent', dispatches: ['Family.Create'] },
          // Bidirectional cycle inside same cell must still terminate deterministically in journey order
          { name: 'CycleFirst', role: 'Parent', dispatches: ['Cycle.DoPing'], readsViews: ['pong-view'] },
          { name: 'CycleSecond', role: 'Parent', dispatches: ['Cycle.DoPong'], readsViews: ['ping-view'] },
        ],
        journeys: [{
          id: 'j1',
          name: 'J1',
          stages: [
            { name: 'Onboard', stories: ['AddMember', 'RegisterFamily'] },
            { name: 'Loop', stories: ['CycleFirst', 'CycleSecond'] },
          ],
        }],
      },
      behaviors: [
        { layer: 'domain', target: 'Family.Create', rules: [{ command: 'Create', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Created' }] }] },
        { layer: 'domain', target: 'Family.Add', rules: [{ command: 'Add', actions: [{ kind: 'emit', modality: 'SHALL', event: 'MemberAdded' }] }] },
        { layer: 'domain', target: 'Cycle.DoPing', rules: [{ command: 'DoPing', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Ping' }] }] },
        { layer: 'domain', target: 'Cycle.DoPong', rules: [{ command: 'DoPong', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Pong' }] }] },
      ],
      eventFolds: [],
    });

    const onboardStories = fm.matrix[0].cells[0].stories.map(s => s.name);
    assert.deepEqual(onboardStories, ['RegisterFamily', 'AddMember']);
    const loopStories = fm.matrix[0].cells[1].stories.map(s => s.name);
    assert.deepEqual(loopStories, ['CycleFirst', 'CycleSecond']);
    // Demo plan also respects causal order
    assert.equal(fm.demoPlan[0].story, 'RegisterFamily');
    assert.equal(fm.demoPlan[1].story, 'AddMember');
  });

  it('distinguishes suspected-missing automated policies vs genuine none vs confirmed-none and flags bare derived + rationale mismatch', () => {
    const { tmpDir, structsDir } = makeTempStructures(`
system: family-loop
context: planning
roles:
  - name: Parent
    kind: human
aggregates:
  - name: PlanTemplate
    idField: planId
    stateFields: [{ name: name, type: String }]
    commands:
      - name: ImportPlan
        parameters: [{ name: planId, type: String }]
        produces: [PlanImported, ImportFailed]
    events:
      - name: PlanImported
        fields: [{ name: name, type: String }]
      - name: ImportFailed
        fields: [{ name: reason, type: String }]
readModels:
  - name: import-failure-view
    sourceAggregate: PlanTemplate
    sourceEvents: [ImportFailed]
    rationale:
      question: Why did template import fail?
      decision: Fix CSV rows and retry import
      actor: Parent
      sourceEvents: [PlanImported]
    fields:
      - name: failureCount
        type: Int
        source: derived
      - name: failureSummary
        type: String
        source: derived
      - name: validFormulaField
        type: String
        source: derived
        formula: concat(reason)
      - name: validInputsField
        type: Int
        source: derived
        inputs: [ImportFailed.reason]
      - name: validNamedDerived
        type: String
        source: derived:formatFailure
stories:
  - name: ImportTemplates
    role: Parent
    dispatches: [PlanTemplate.ImportPlan]
`);

    try {
      const loaded = loadV2Structures(structsDir);
      assert.deepEqual(loaded.diagnostics.filter(d => d.severity === 'error'), []);
      const bareWarnings = loaded.diagnostics.filter(d => d.code === 'V2_READMODEL_BARE_DERIVED');
      assert.equal(bareWarnings.length, 2);
      assert.match(bareWarnings[0].message, /failureCount/u);
      assert.match(bareWarnings[1].message, /failureSummary/u);

      const ratMismatch = loaded.diagnostics.filter(d => d.code === 'V2_READMODEL_RATIONALE_EVENTS_MISMATCH');
      assert.equal(ratMismatch.length, 1);
      assert.match(ratMismatch[0].message, /only in rationale\.sourceEvents: \[PlanImported\]/u);
      assert.match(ratMismatch[0].message, /only in sourceEvents: \[ImportFailed\]/u);

      const canonical = {
        system: 'family-loop',
        context: 'planning',
        canonicalSha256: 'f'.repeat(64),
        structures: loaded.structures,
        behaviors: [
          { layer: 'domain', target: 'PlanTemplate.ImportPlan', rules: [{ command: 'ImportPlan', actions: [{ kind: 'emit', modality: 'SHALL', event: 'ImportFailed' }] }] },
        ],
        eventFolds: [],
      };

      // Planning has headless internal write story -> suspected-missing until HTTP route or noAutomatedPolicies
      const fmHeadless = buildFeatureMapV2(canonical);
      assert.equal(fmHeadless.summary.automatedPolicyStatus, 'suspected-missing');
      assert.ok(fmHeadless.diagnostics.some(d => d.code === 'FM_UNDECLARED_AUTOMATED_POLICY' && d.severity === 'warning'));
      assert.equal(fmHeadless.diagnostics.filter(d => d.code === 'FM_BARE_DERIVED_FIELD').length, 2);
      assert.equal(fmHeadless.diagnostics.filter(d => d.code === 'FM_RATIONALE_SOURCE_EVENTS_MISMATCH').length, 1);

      // Completeness report also surfaces bare derived + rationale mismatch warnings
      const comp = buildCompletenessReportV2(canonical);
      assert.equal(comp.gaps.filter(g => g.detail.includes('bare "derived"')).length, 2);
      assert.equal(comp.gaps.filter(g => g.detail.includes('rationale.sourceEvents mismatches')).length, 1);

      // Genuine no-policy planning (all stories HTTP-driven, no sagas, no cross-agg signals) -> no-signal (info, not warning)
      const httpPlanning = {
        ...canonical,
        structures: {
          ...canonical.structures,
          ports: [{ name: 'PlanPort', kind: 'inbound', operations: [{ name: 'importPlan', parameters: [] }] }],
          stories: [{ name: 'ImportTemplates', role: 'Parent', entryPort: 'PlanPort', entryOperation: 'importPlan', dispatches: ['PlanTemplate.ImportPlan'] }],
        },
        behaviors: [
          ...canonical.behaviors,
          { layer: 'application', target: 'ImportTemplates', rules: [{ triggerKind: 'command', command: 'PlanPort.importPlan', actions: [{ kind: 'dispatch', target: 'PlanTemplate.ImportPlan' }] }] },
        ],
      };
      const fmNoSignal = buildFeatureMapV2(httpPlanning);
      assert.equal(fmNoSignal.summary.automatedPolicyStatus, 'no-signal');
      assert.ok(fmNoSignal.diagnostics.some(d => d.code === 'FM_NO_AUTOMATED_POLICY_SIGNAL' && d.severity === 'info'));
      assert.equal(fmNoSignal.diagnostics.some(d => d.code === 'FM_UNDECLARED_AUTOMATED_POLICY'), false);

      // Confirmed-none when noAutomatedPolicies: true
      const fmConfirmedNone = buildFeatureMapV2({
        ...httpPlanning,
        structures: { ...httpPlanning.structures, noAutomatedPolicies: true },
      });
      assert.equal(fmConfirmedNone.summary.automatedPolicyStatus, 'confirmed-none');
      assert.equal(fmConfirmedNone.diagnostics.some(d => d.code === 'FM_NO_AUTOMATED_POLICY_SIGNAL'), false);

      // Cross-aggregate signals (sagas + cross-agg readModel + cross-agg eventFlow) trigger suspected-missing
      const fmSignals = buildFeatureMapV2({
        ...httpPlanning,
        structures: {
          ...httpPlanning.structures,
          sagas: [{ name: 'RewardSaga' }],
          readModels: [
            { name: 'cross-view', sourceAggregate: 'AggA', sourceEvents: ['AggB.Done'], fields: [] },
          ],
          eventFlow: {
            timelines: [{ id: 'tl-x', events: [{ fq: 'AggA.Started', sequence: 1 }, { fq: 'AggB.Done', sequence: 2 }] }],
          },
        },
      });
      assert.equal(fmSignals.summary.automatedPolicyStatus, 'suspected-missing');
      const polWarn = fmSignals.diagnostics.find(d => d.code === 'FM_UNDECLARED_AUTOMATED_POLICY');
      assert.match(polWarn.message, /sagas declared \(RewardSaga\)/u);
      assert.match(polWarn.message, /cross-aggregate readModels \(cross-view\)/u);
      assert.match(polWarn.message, /cross-aggregate eventFlow timelines \(tl-x\)/u);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates rich readsViews, explicit relays error paths & readmodel-rationale helpers cleanly', () => {
    const diagnostics = [];
    const normalizedStories = [
      { name: 'StoryA', role: 'User', dispatches: [] },
      { name: 'StoryB', role: 'Admin', dispatches: [] },
    ];
    const bag = {
      stories: [
        {
          name: 'StoryA',
          sourceFile: 's.yaml',
          readsViews: [
            { view: '' },
            { view: 'MissingView', actor: 'GhostRole', purpose: 'invalid-purpose', filter: 'status=OPEN' },
            { name: 'ViewA', actor: 'User', purpose: 'display', filter: { status: 'OPEN', empty: '' }, confirmed: true },
            { name: 'ViewA', actor: 'User', purpose: 'display' },
            'ViewA',
            'ViewA',
            'MissingStringView',
          ],
        },
        { name: 'StoryB', sourceFile: 's.yaml' },
      ],
      journeys: [],
      relays: [
        'not-an-object',
        {
          id: 'dup-id',
          kind: 'bogus',
          from: {},
          to: {},
          event: 'Agg.MissingEv',
          viaReadModel: 'MissingRm',
          reloadsViews: ['MissingReloadRm'],
          actor: 'GhostRole',
          refreshMode: 'bad-mode',
          sourceFile: 'r.yaml',
        },
        {
          id: 'dup-id',
          kind: 'notification',
          from: { story: 'GhostStory' },
          to: { story: 'StoryA' },
          sourceFile: 'r.yaml',
        },
        {
          kind: 'human',
          from: 'StoryA',
          to: 'StoryB',
          event: 'Done',
          viaReadModel: 'ViewA',
          actor: 'Admin',
          decision: 'Approve',
          filter: 'phase=REVIEW',
          sourceFile: 'r.yaml',
        },
      ],
    };
    const readModelMap = new Map([['ViewA', { name: 'ViewA' }]]);
    const aggByName = new Map([['Agg', { name: 'Agg', events: [{ name: 'Done' }] }]]);
    const roleNameSet = new Set(['User', 'Admin']);

    const { normalizedRelays } = applyStoryAndJourneyWiring({
      bag,
      normalizedStories,
      normalizedJourneys: [],
      normalizedEventFlow: null,
      readModelMap,
      aggByName,
      roleNameSet,
      diagnostics,
    });

    const codes = new Set(diagnostics.map(d => d.code));
    assert.ok(codes.has('V2_STORY_UNKNOWN_READS_VIEW'));
    assert.ok(codes.has('V2_STORY_READS_VIEW_UNKNOWN_ACTOR'));
    assert.ok(codes.has('V2_STORY_READS_VIEW_INVALID_PURPOSE'));
    assert.ok(codes.has('V2_DUPLICATE_RELAY'));
    assert.ok(codes.has('V2_RELAY_INVALID_KIND'));
    assert.ok(codes.has('V2_RELAY_UNKNOWN_STORY'));
    assert.ok(codes.has('V2_RELAY_MISSING_EVENT'));
    assert.ok(codes.has('V2_RELAY_UNKNOWN_EVENT'));
    assert.ok(codes.has('V2_RELAY_UNKNOWN_READMODEL'));
    assert.ok(codes.has('V2_RELAY_UNKNOWN_ACTOR'));
    assert.ok(codes.has('V2_RELAY_MISSING_CHANNEL'));
    assert.ok(codes.has('V2_RELAY_INVALID_REFRESH_MODE'));

    assert.equal(normalizedRelays.length, 3);
    assert.equal(normalizedRelays[2].id, 'relay-4');
    assert.equal(normalizedRelays[2].from.story, 'StoryA');
    assert.equal(normalizedRelays[2].to.story, 'StoryB');
    assert.equal(normalizedRelays[2].filter, 'phase=REVIEW');

    // Direct helper edge checks for readmodel-rationale
    assert.equal(isBareDerivedReadModelField({ source: 'eventField:A.b' }), false);
    assert.equal(isBareDerivedReadModelField({ source: 'derived', examples: [{ event: 'A' }] }), false);
    assert.equal(isBareDerivedReadModelField({ source: 'derived', formula: '   ' }), true);
    assert.equal(isBareDerivedReadModelField({ source: 'derived', inputs: [] }), true);
    assert.equal(isBareDerivedReadModelField({ source: 'derived' }), true);
    assert.equal(findRationaleSourceEventsMismatch({ sourceEvents: ['A'], rationale: { sourceEvents: [] } }), null);
    assert.equal(findRationaleSourceEventsMismatch({ sourceEvents: [], rationale: { sourceEvents: ['A'] } }), null);
    assert.deepEqual(
      findRationaleSourceEventsMismatch({ sourceAggregate: 'Agg', sourceEvents: ['Agg.A'], rationale: { sourceEvents: ['A', 'Other.B'] } }),
      { onlyInRationale: ['Other.B'], onlyInSourceEvents: [] },
    );
    assert.deepEqual(
      findRationaleSourceEventsMismatch({ sourceAggregate: 'Agg', sourceEvents: ['A', 'B'], rationale: { sourceEvents: ['A'] } }),
      { onlyInRationale: [], onlyInSourceEvents: ['B'] },
    );
    const diagList = [];
    checkReadModelLineageIntegrity([
      { name: 'V1', sourceEvents: ['A'], rationale: { sourceEvents: ['A'] }, fields: [] },
      { name: 'V2', sourceFile: 'v2.yaml', sourceEvents: ['A', 'B'], rationale: { sourceEvents: ['A'] }, fields: [] },
      { name: 'V3', sourceEvents: ['A'], rationale: { sourceEvents: ['A', 'C'] }, fields: [] },
    ], diagList);
    assert.equal(diagList.length, 2);
    assert.match(diagList[0].message, /^readModel "V2" rationale\.sourceEvents disagrees with sourceEvents \(only in sourceEvents: \[B\]\)$/u);
    assert.match(diagList[1].message, /^readModel "V3" rationale\.sourceEvents disagrees with sourceEvents \(only in rationale\.sourceEvents: \[C\]\)$/u);

    const richRv = normalizedStories[0].readsViews.find(rv => typeof rv === 'object' && rv.view === 'ViewA');
    assert.deepEqual(richRv, {
      view: 'ViewA',
      actor: 'User',
      purpose: 'display',
      filter: { status: 'OPEN' },
      confirmed: true,
    });

    // Verify loadV2Structures handles noAutomatedPolicies, relay file, whitespace formula & empty inputs
    const singleDocTmp = mkdtempSync(join(tmpdir(), 'truthsrc-singledoc-relay-'));
    try {
      const sDir = join(singleDocTmp, 'structures');
      mkdirSync(sDir, { recursive: true });
      writeFileSync(join(sDir, 'base.yaml'), `
system: single-doc
context: core
noAutomatedPolicies: true
aggregates:
  - name: Job
    idField: jobId
    stateFields: [{ name: st, type: String }]
    commands: [{ name: Run, produces: [Ran] }]
    events: [{ name: Ran, fields: [{ name: st, type: String }] }]
readModels:
  - name: job-view
    sourceAggregate: Job
    sourceEvents: [Ran]
    fields:
      - name: blankFormula
        type: String
        source: derived
        formula: "   "
      - name: filteredInputs
        type: String
        source: derived
        inputs: ["", "Ran.st"]
stories:
  - name: RunJob
    dispatches: [Job.Run]
`, 'utf8');
      writeFileSync(join(sDir, 'relay.yaml'), `
relays:
  - id: job-ws
    kind: notification
    from: { story: RunJob }
    event: Job.Ran
    channel: websocket
`, 'utf8');
      const loadedSingle = loadV2Structures(sDir);
      assert.deepEqual(loadedSingle.diagnostics.filter(d => d.severity === 'error'), []);
      assert.equal(loadedSingle.structures.noAutomatedPolicies, true);
      assert.equal(loadedSingle.structures.relays.length, 1);
      const rmFields = loadedSingle.structures.readModels[0].fields;
      assert.equal(rmFields.find(f => f.name === 'blankFormula').formula, undefined);
      assert.deepEqual(rmFields.find(f => f.name === 'filteredInputs').inputs, ['Ran.st']);
      assert.equal(loadedSingle.diagnostics.filter(d => d.code === 'V2_READMODEL_BARE_DERIVED').length, 1);
    } finally {
      rmSync(singleDocTmp, { recursive: true, force: true });
    }
  });

  it('covers explicit human/system/notification relay fallbacks, queueChange variants, short unknown events & FM_POSSIBLE_MISSING_READS_VIEW', () => {
    const d1 = [];
    const { normalizedRelays: nr } = applyStoryAndJourneyWiring({
      bag: {
        stories: [
          { name: 'S1', sourceFile: 's.yaml' },
          { name: 'S2', sourceFile: 's.yaml' },
        ],
        journeys: [],
        relays: [
          {
            id: 'r-short-unknown',
            kind: 'system',
            from: '  ',
            to: 'S2',
            event: 'UnknownShortEvent',
            filter: '   ',
            reloadsViews: ['ViewA', 'ViewA', ''],
            sourceFile: 'r.yaml',
          },
          {
            id: 'r-empty-filter',
            kind: 'human',
            from: { story: 'S1' },
            to: { story: 'S2' },
            filter: { onlyNull: null, onlyUndef: undefined },
          },
        ],
      },
      normalizedStories: [{ name: 'S1' }, { name: 'S2' }],
      normalizedJourneys: [],
      normalizedEventFlow: null,
      readModelMap: new Map([['ViewA', { name: 'ViewA' }]]),
      aggByName: new Map([['Agg', { name: 'Agg', events: [{ name: 'KnownEv' }] }]]),
      roleNameSet: new Set(['Admin']),
      diagnostics: d1,
    });
    assert.ok(d1.some(x => x.code === 'V2_RELAY_UNKNOWN_EVENT' && x.message.includes('UnknownShortEvent')));
    assert.ok(d1.some(x => x.code === 'V2_RELAY_UNKNOWN_STORY' && x.message.includes('from.story is required')));
    assert.equal(nr[0].filter, undefined);
    assert.deepEqual(nr[0].reloadsViews, ['ViewA']);
    assert.equal(nr[1].filter, undefined);

    const fm = buildFeatureMapV2({
      system: 'relay-matrix',
      context: 'core',
      structures: {
        roles: [{ name: 'Maker', kind: 'human' }, { name: 'Checker', kind: 'human' }, { name: 'Bot', kind: 'system' }],
        aggregates: [
          { name: 'Order', events: [{ name: 'Created' }, { name: 'Cancelled' }] },
          { name: 'Audit', events: [{ name: 'Logged' }] },
        ],
        readModels: [
          {
            name: 'order-queue-view',
            sourceAggregate: 'Order',
            sourceEvents: ['Order.Created'],
            rationale: { question: 'What orders wait?', decision: 'Approve order', actor: 'Checker' },
            fields: [
              { name: 'orderId', type: 'String', source: 'aggregateIdentity' },
              { name: 'status', type: 'String', source: 'eventField:Order.Created.status' },
            ],
          },
          {
            name: 'audit-view',
            sourceAggregate: 'Audit',
            sourceEvents: ['Audit.Logged'],
            fields: [{ name: 'msg', type: 'String', source: 'eventField:Audit.Logged.msg' }],
          },
        ],
        ports: [],
        stories: [
          {
            name: 'PlaceOrder',
            role: 'Maker',
            feature: 'OrderLifecycle',
            dispatches: ['Order.Create', 'Order.Cancel', 'Order.NoBehaviorCmd'],
            readsViews: ['order-queue-view'],
          },
          {
            name: 'ReviewOrder',
            role: 'Checker',
            feature: 'OrderLifecycle',
            dispatches: ['Order.Approve'],
            readsViews: [
              { view: 'order-queue-view', filter: 'status=NEW', confirmed: true },
            ],
          },
          {
            name: 'MissedReader',
            role: 'Checker',
            dispatches: ['Order.Reject'],
            readsViews: [],
          },
          {
            name: 'AuditBot',
            role: 'Bot',
            dispatches: ['Audit.Log'],
          },
          {
            name: 'DeltaOnlyReader',
            role: null,
            dispatches: [],
            readsViews: [{ view: 'order-queue-view', queueEffect: '-1', confirmed: true }],
          },
        ],
        relays: [
          {
            id: 'sys-audit',
            kind: 'system',
            from: { story: 'PlaceOrder' },
            event: 'Order.Created',
            to: { story: 'AuditBot' },
          },
          {
            id: 'human-explicit-audit',
            kind: 'human',
            from: { story: 'AuditBot' },
            event: 'Audit.Logged',
            to: { story: 'ReviewOrder' },
            viaReadModel: 'audit-view',
            queueDelta: '+1',
          },
          {
            id: 'notify-via-rm',
            kind: 'notification',
            from: { story: 'PlaceOrder' },
            event: 'Order.Created',
            viaReadModel: 'order-queue-view',
            channel: 'push',
            actor: 'Checker',
          },
        ],
      },
      behaviors: [
        { layer: 'domain', target: 'Order.Create', rules: [{ command: 'Create', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Created' }] }] },
        { layer: 'domain', target: 'Order.Cancel', rules: [{ command: 'Cancel', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Cancelled' }] }] },
        { layer: 'domain', target: 'Audit.Log', rules: [{ command: 'Log', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Logged' }] }] },
        { layer: 'application', target: 'AuditBot', rules: [{ triggerKind: 'event', when: 'Order.Created', actions: [{ kind: 'dispatch', target: 'Audit.Log' }] }] },
      ],
      eventFolds: [],
    });

    const explicitSys = fm.edges.find(e => e.id === 'sys-audit');
    assert.ok(explicitSys);
    assert.deepEqual(explicitSys.lineage.fromCommands, ['Order.Create']);
    assert.deepEqual(explicitSys.lineage.policyChain, {
      triggerEvent: 'Order.Created',
      policy: 'AuditBot',
      targetCommands: ['Audit.Log'],
      resultingEvents: ['Audit.Logged'],
      updatedReadModels: ['audit-view'],
    });

    const reviewEdge = fm.edges.find(e => e.fromStory === 'PlaceOrder' && e.toStory === 'ReviewOrder');
    assert.ok(reviewEdge);
    assert.equal(reviewEdge.sameFeature, true);
    assert.equal(reviewEdge.actor, 'Checker');
    assert.equal(reviewEdge.decision, 'Approve order');
    assert.equal(reviewEdge.queueChange.label, 'order-queue-view');
    assert.equal(reviewEdge.queueChange.delta, '+1');
    assert.equal(reviewEdge.queueChange.summary, 'Checker 的 order-queue-view (+1) [status=NEW]');

    const deltaEdge = fm.edges.find(e => e.toStory === 'DeltaOnlyReader');
    assert.ok(deltaEdge);
    assert.equal(deltaEdge.queueChange.delta, '-1');
    assert.equal(deltaEdge.queueChange.label, 'order-queue-view');

    const expHuman = fm.edges.find(e => e.id === 'human-explicit-audit');
    assert.ok(expHuman);
    assert.equal(expHuman.actor, 'Checker');
    assert.deepEqual(expHuman.lineage.updatedFields, [{ field: 'msg', source: 'eventField:Audit.Logged.msg' }]);
    assert.equal(expHuman.lineage.viewer.when, 'before-command');

    const expNotify = fm.edges.find(e => e.id === 'notify-via-rm');
    assert.ok(expNotify);
    assert.equal(expNotify.toStory, 'Checker');
    assert.deepEqual(expNotify.lineage.notification.reloadsViews, ['order-queue-view']);
    assert.equal(expNotify.lineage.viewer.when, 'on-notification');

    // Same-story readsViews does NOT produce self-loop on PlaceOrder
    assert.equal(fm.edges.some(e => e.fromStory === 'PlaceOrder' && e.toStory === 'PlaceOrder'), false);

    // MissedReader (role Checker, dispatches Order.Reject, no readsViews) triggers FM_POSSIBLE_MISSING_READS_VIEW
    assert.ok(fm.diagnostics.some(d => d.code === 'FM_POSSIBLE_MISSING_READS_VIEW' && d.target === 'MissedReader->order-queue-view'));
  });

  it('orders cross-role and intra-role stories across a stage with feedback-cycle breaking, writer->viewer ordering, and step labels', () => {
    const fm = buildFeatureMapV2({
      system: 'timedbox-order',
      context: 'core',
      structures: {
        noAutomatedPolicies: true,
        roles: [
          { name: 'Parent', kind: 'human' },
          { name: 'Child', kind: 'human' },
          { name: 'System', kind: 'system' },
        ],
        aggregates: [
          { name: 'TodoItem', events: [{ name: 'TodoReloaded' }, { name: 'TodoApprovalRequested' }, { name: 'TodoApproved' }, { name: 'FocusLogged' }] },
          { name: 'Points', events: [{ name: 'PointsAwarded' }] },
          { name: 'WishItem', events: [{ name: 'WishSubmitted' }, { name: 'WishActivated' }, { name: 'WishRedeemRequested' }] },
        ],
        readModels: [
          {
            name: 'todo-item-view',
            sourceAggregate: 'TodoItem',
            sourceEvents: ['TodoItem.TodoReloaded', 'TodoItem.TodoApprovalRequested', 'TodoItem.TodoApproved'],
            fields: [],
          },
          {
            name: 'credit-balance-view',
            sourceAggregate: 'Points',
            sourceEvents: ['Points.PointsAwarded'],
            fields: [],
          },
          {
            name: 'wish-view',
            sourceAggregate: 'WishItem',
            sourceEvents: ['WishItem.WishSubmitted', 'WishItem.WishActivated', 'WishItem.WishRedeemRequested'],
            fields: [],
          },
        ],
        ports: [],
        stories: [
          { name: 'CoordinateTodoReload', role: 'Parent', dispatches: ['TodoItem.Reload'], readsViews: [{ view: 'todo-item-view', purpose: 'reload' }] },
          { name: 'CompleteTodo', role: 'Child', dispatches: ['TodoItem.Complete'], readsViews: [{ view: 'todo-item-view', decision: 'Complete task' }] },
          {
            name: 'ApproveTodo',
            role: 'Parent',
            dispatches: ['TodoItem.Approve'],
            readsViews: [{ view: 'todo-item-view', decision: 'Approve task', filter: { status: 'PENDING_APPROVAL' }, queueLabel: 'Pending Queue' }],
          },
          { name: 'TrackFocusTimer', role: 'Child', dispatches: ['TodoItem.LogFocus'] },
          { name: 'ViewCreditLedger', role: 'Child', dispatches: [], views: ['credit-balance-view'] },
          { name: 'AwardTaskPoints', role: 'System', dispatches: ['Points.Award'] },
          { name: 'SubmitWish', role: 'Child', dispatches: ['WishItem.Submit'] },
          {
            name: 'PriceAndActivateWish',
            role: 'Parent',
            dispatches: ['WishItem.Activate'],
            readsViews: [{ view: 'wish-view', decision: 'Price wish', filter: { status: 'PENDING_REVIEW' }, queueLabel: 'Wish Review' }],
          },
          {
            name: 'RedeemWish',
            role: 'Child',
            dispatches: ['WishItem.Redeem'],
            readsViews: [{ view: 'wish-view', decision: 'Redeem wish', filter: { status: 'ACTIVE' }, queueLabel: 'Active Wishes' }],
          },
        ],
        journeys: [{
          id: 'main-loop',
          name: 'Main Loop',
          stages: [
            { name: 'Exec', stories: ['CoordinateTodoReload', 'CompleteTodo', 'ApproveTodo', 'TrackFocusTimer'] },
            // Listed viewer before writer intentionally to verify writer -> pure-viewer causal ordering
            { name: 'Points', stories: ['ViewCreditLedger', 'AwardTaskPoints'] },
            { name: 'Wish', stories: ['SubmitWish', 'PriceAndActivateWish', 'RedeemWish'] },
          ],
        }],
        relays: [
          { id: 'notify-todo-ws', kind: 'notification', from: { story: 'CompleteTodo' }, event: 'TodoItem.TodoApprovalRequested', to: { story: 'ApproveTodo' }, actor: 'Parent', channel: 'websocket' },
        ],
      },
      behaviors: [
        { layer: 'domain', target: 'TodoItem.Reload', rules: [{ command: 'Reload', actions: [{ kind: 'emit', modality: 'SHALL', event: 'TodoReloaded' }] }] },
        { layer: 'domain', target: 'TodoItem.Complete', rules: [{ command: 'Complete', actions: [{ kind: 'emit', modality: 'SHALL', event: 'TodoApprovalRequested' }] }] },
        { layer: 'domain', target: 'TodoItem.Approve', rules: [{ command: 'Approve', actions: [{ kind: 'emit', modality: 'SHALL', event: 'TodoApproved' }] }] },
        { layer: 'domain', target: 'TodoItem.LogFocus', rules: [{ command: 'LogFocus', actions: [{ kind: 'emit', modality: 'SHALL', event: 'FocusLogged' }] }] },
        { layer: 'domain', target: 'Points.Award', rules: [{ command: 'Award', actions: [{ kind: 'emit', modality: 'SHALL', event: 'PointsAwarded' }] }] },
        { layer: 'domain', target: 'WishItem.Submit', rules: [{ command: 'Submit', actions: [{ kind: 'emit', modality: 'SHALL', event: 'WishSubmitted' }] }] },
        { layer: 'domain', target: 'WishItem.Activate', rules: [{ command: 'Activate', actions: [{ kind: 'emit', modality: 'SHALL', event: 'WishActivated' }] }] },
        { layer: 'domain', target: 'WishItem.Redeem', rules: [{ command: 'Redeem', actions: [{ kind: 'emit', modality: 'SHALL', event: 'WishRedeemRequested' }] }] },
      ],
      eventFolds: [],
    });

    // Stage 1 (Exec): feedback edge ApproveTodo -> CompleteTodo must NOT push TrackFocusTimer ahead of CompleteTodo
    assert.deepEqual(
      fm.stages[0].orderedStories.map(s => [s.stepLabel, s.role, s.story]),
      [
        ['1.1', 'Parent', 'CoordinateTodoReload'],
        ['1.2', 'Child', 'CompleteTodo'],
        ['1.3', 'Parent', 'ApproveTodo'],
        ['1.4', 'Child', 'TrackFocusTimer'],
      ],
    );
    // Parent & Child cells preserve interleaved stage step labels (1.1, 1.3 vs 1.2, 1.4)
    const parentExec = fm.matrix.find(r => r.role === 'Parent').cells[0].stories;
    const childExec = fm.matrix.find(r => r.role === 'Child').cells[0].stories;
    assert.deepEqual(parentExec.map(s => [s.stepLabel, s.name]), [['1.1', 'CoordinateTodoReload'], ['1.3', 'ApproveTodo']]);
    assert.deepEqual(childExec.map(s => [s.stepLabel, s.name]), [['1.2', 'CompleteTodo'], ['1.4', 'TrackFocusTimer']]);
    assert.deepEqual(fm.demoPlan.slice(0, 4).map(d => d.story), ['CoordinateTodoReload', 'CompleteTodo', 'ApproveTodo', 'TrackFocusTimer']);

    // Stage 2 (Points): writer AwardTaskPoints is ordered BEFORE pure-viewer ViewCreditLedger even when listed after
    assert.deepEqual(
      fm.stages[1].orderedStories.map(s => [s.stepLabel, s.role, s.story]),
      [
        ['2.1', 'System', 'AwardTaskPoints'],
        ['2.2', 'Child', 'ViewCreditLedger'],
      ],
    );

    // Stage 3 (Wish): zig-zag cross-role order Child 3.1 -> Parent 3.2 -> Child 3.3
    assert.deepEqual(
      fm.stages[2].orderedStories.map(s => [s.stepLabel, s.role, s.story]),
      [
        ['3.1', 'Child', 'SubmitWish'],
        ['3.2', 'Parent', 'PriceAndActivateWish'],
        ['3.3', 'Child', 'RedeemWish'],
      ],
    );

    // Markdown & HTML surface step labels and timeline sub-column overlay hooks
    const md = renderFeatureMapMarkdownV2(fm);
    assert.match(md, /1\.1 `CoordinateTodoReload`<br>1\.3 `ApproveTodo`/u);
    assert.match(md, /1\.2 `CompleteTodo`<br>1\.4 `TrackFocusTimer`/u);
    assert.match(md, /3\.1 `SubmitWish`<br>3\.3 `RedeemWish`/u);

    const html = renderFeatureMapHtmlV2(fm);
    assert.match(html, /id="matrixOverlay"/u);
    assert.match(html, /renderTimelineMatrix/u);
    assert.match(html, /"orderedStories":\[/u);
  });
});
