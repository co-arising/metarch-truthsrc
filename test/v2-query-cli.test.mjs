import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  renderWhereReadLineV2,
  renderWhichAggregatesLineV2,
  renderWhichStoriesLineV2,
  whereReadByEventV2,
  whichAggregatesByTargetV2,
  whichStoriesByAggregateV2,
} from '../lib/v2/query-cli.mjs';
import {
  whereReadV2Cli,
  whichAggregatesV2Cli,
  whichStoriesV2Cli,
} from '../lib/v2/cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeQueryCanonical() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'savings',
    context: 'plan',
    structures: {
      aggregates: [
        {
          name: 'SalaryPlan',
          commands: [{ name: 'ConfigurePlan', produces: ['PlanConfigured'] }, { name: 'OtherCmd', produces: ['OtherEvent'] }],
          events: [{ name: 'PlanConfigured' }, { name: 'OrphanEvent' }, { name: 'OtherEvent' }],
          stateFields: [{ name: 'schedulerDate' }, { name: 'amount' }, { name: 'state' }],
        },
        {
          name: 'QuotaPool',
          commands: [{ name: 'ReserveQuota', produces: ['QuotaReserved'] }],
          events: [{ name: 'QuotaReserved' }],
          stateFields: [{ name: 'remaining' }],
        },
        {
          name: 'LonelyAgg',
          commands: [],
          events: [],
          stateFields: [],
        },
      ],
      readModels: [
        {
          name: 'plan-detail-view',
          sourceAggregate: 'SalaryPlan',
          sourceEvents: ['PlanConfigured'],
          rationale: { question: 'What is my configured plan?', decision: 'Reconfigure or delete', actor: 'Customer' },
          fields: [
            { name: 'schedulerDate', source: 'stateField:schedulerDate' },
            { name: 'amount', source: 'eventField:PlanConfigured.amount' },
          ],
        },
        {
          name: 'quota-direct-view',
          sourceAggregate: 'QuotaPool',
          sourceEvents: [],
          fields: [
            { name: 'remaining', source: 'eventField:QuotaPool.QuotaReserved.remaining' },
          ],
        },
        {
          name: 'internal-unexposed-view',
          sourceAggregate: 'SalaryPlan',
          sourceEvents: ['SalaryPlan.PlanConfigured'],
          fields: [],
        },
        {
          name: 'resolved-type-view',
          sourceAggregate: 'SalaryPlan',
          sourceEvents: ['PlanConfigured'],
          fields: [],
        },
      ],
      ports: [
        {
          name: 'EmptyPort',
        },
        {
          name: 'PlanPortal',
          operations: [
            { name: 'configure', returns: 'Ack', callerKind: 'human', authz: { mode: 'public', action: 'a' } },
            { name: 'getPlan', returns: 'PlanDto', callerKind: 'human', authz: { mode: 'public', action: 'b' } },
            { name: 'getQuota', returns: 'quota-direct-view', callerKind: 'human', authz: { mode: 'public', action: 'c' } },
            { name: 'searchPost', returns: 'PlanDto', callerKind: 'human', authz: { mode: 'public', action: 'd' } },
            { name: 'lookupResolved', returnsResolvedType: { typeName: 'resolved-type-view' }, callerKind: 'human', authz: { mode: 'public', action: 'e' } },
          ],
        },
      ],
      stories: [
        {
          name: 'ConfigurePlanStory',
          dispatches: ['SalaryPlan.ConfigurePlan'],
          views: ['internal-unexposed-view'],
        },
        {
          name: 'PlanQueryStory',
          queryPort: 'PlanPortal',
          views: ['plan-detail-view'],
        },
        {
          name: 'QuotaQueryStory',
          views: ['quota-direct-view'],
        },
        {
          name: 'EmptyStory',
        },
        {
          name: 'PortReaderStory',
          queryPort: 'PlanPortal',
          views: ['plan-detail-view'],
        },
      ],
      journeys: [
        {
          id: 'main-journey',
          stages: [
            { name: 'Setup', stories: ['ConfigurePlanStory', 'PlanQueryStory'] },
          ],
        },
      ],
    },
    behaviors: [
      {
        layer: 'domain',
        target: 'SalaryPlan.ConfigurePlan',
        sourceFile: 'salary-plan-configure.ears',
        rules: [
          {
            id: 'R1',
            command: 'ConfigurePlan',
            actions: [
              { kind: 'reject', code: 'VERIFY_ERROR_SCHEDULERDATE' },
              { kind: 'reject' },
            ],
          },
          {
            id: 'R2',
            actions: [
              { kind: 'emit', modality: 'SHALL', event: 'PlanConfigured' },
              { kind: 'emit', modality: 'MAY', event: 'OrphanEvent' },
            ],
          },
        ],
      },
      {
        layer: 'domain',
        target: 'SalaryPlan.OtherCmd',
        sourceFile: 'salary-plan-other.ears',
        rules: [
          {
            id: 'RO1',
            command: 'OtherCmd',
            actions: [
              { kind: 'emit', modality: 'SHALL', event: 'OtherEvent' },
              { kind: 'reject', code: 'OTHER_ERR' },
            ],
          },
        ],
      },
      {
        layer: 'application',
        target: 'ConfigurePlanStory',
        rules: [
          {
            id: 'S1',
            command: 'PlanPortal.configure',
            actions: [{ kind: 'dispatch', target: 'SalaryPlan.ConfigurePlan' }],
          },
        ],
      },
      {
        layer: 'application',
        target: 'PlanQueryStory',
        rules: [
          { id: 'S2', command: 'PlanPortal.getPlan', actions: [] },
          { id: 'S3', command: 'PlanPortal.searchPost', actions: [] },
        ],
      },
      {
        layer: 'application',
        target: 'QuotaQueryStory',
        rules: [
          { id: 'S4', command: 'PlanPortal.getQuota', actions: [] },
          { id: 'S5', command: 'PlanPortal.lookupResolved', actions: [] },
        ],
      },
      {
        layer: 'application',
        target: 'PortReaderStory',
        rules: [
          { id: 'S6', command: 'PlanPortal.searchPost', actions: [] },
        ],
      },
      {
        layer: 'application',
        target: 'PlanQuotaPolicy',
        rules: [
          {
            id: 'P1',
            triggerKind: 'event',
            when: 'SalaryPlan.PlanConfigured',
            actions: [{ kind: 'dispatch', target: 'QuotaPool.ReserveQuota' }],
          },
        ],
      },
    ],
    eventFolds: [
      {
        aggregate: 'SalaryPlan',
        event: 'PlanConfigured',
        sourceRuleIds: ['R2'],
        assignments: [
          { target: { segments: ['state', 'schedulerDate'] } },
          { target: { segments: ['amount'] } },
          { target: { segments: ['state'] } },
          { target: { segments: [] } },
          {},
        ],
      },
      {
        aggregate: 'SalaryPlan',
        event: 'OtherEvent',
      },
    ],
    readside: {
      materializedViews: [
        { name: 'mv_plan_detail', servesReadModels: ['plan-detail-view'] },
      ],
    },
  };
}

test('whereReadByEventV2 resolves readModels, folded fields, HTTP routes, producers, policies, rationale, and NOT_FOUND', () => {
  const canonical = makeQueryCanonical();

  const res = whereReadByEventV2(canonical, 'PlanConfigured');
  assert.equal(res.schemaVersion, 'co-arising.query-where-read/v1');
  assert.equal(res.found, true);
  assert.equal(res.matches.length, 1);
  const m = res.matches[0];
  assert.equal(m.event, 'SalaryPlan.PlanConfigured');
  assert.deepEqual(m.producedByCommands, ['SalaryPlan.ConfigurePlan']);
  assert.deepEqual(m.rejectCodesOnProducers, ['VERIFY_ERROR_SCHEDULERDATE']);
  assert.deepEqual(m.sourceFiles, ['salary-plan-configure.ears']);
  assert.deepEqual(m.foldedStateFields, ['amount', 'schedulerDate', 'state']);
  assert.deepEqual(m.foldRules, ['R2']);
  assert.deepEqual(m.policySubscribers, ['PlanQuotaPolicy']);

  const detailRm = m.readModels.find(r => r.name === 'plan-detail-view');
  assert.deepEqual(detailRm.fields, ['amount', 'schedulerDate']);
  assert.equal(detailRm.httpRoutes.length, 2);
  assert.deepEqual(detailRm.materializedViews, ['mv_plan_detail']);
  assert.equal(detailRm.rationale.question, 'What is my configured plan?');

  const resolvedRm = m.readModels.find(r => r.name === 'resolved-type-view');
  assert.deepEqual(resolvedRm.httpRoutes, ['GET /api/v1/plan/plan-portal/lookup-resolved']);

  const unexposedRm = m.readModels.find(r => r.name === 'internal-unexposed-view');
  assert.deepEqual(unexposedRm.fields, []);
  assert.deepEqual(unexposedRm.httpRoutes, []);

  const line = renderWhereReadLineV2(res);
  assert.match(line, /^SalaryPlan\.PlanConfigured \| readModels=plan-detail-view\[amount,schedulerDate\]\(GET /);
  assert.match(line, /internal-unexposed-view\(no-http-route\)/);
  assert.match(line, /folded=amount,schedulerDate,state \(R2\)/);
  assert.match(line, /producedBy=SalaryPlan\.ConfigurePlan/);
  assert.match(line, /policies=PlanQuotaPolicy/);

  // OtherEvent has fold with no assignments/sourceRuleIds and only OtherCmd producer
  const otherRes = whereReadByEventV2(canonical, 'OtherEvent');
  assert.deepEqual(otherRes.matches[0].producedByCommands, ['SalaryPlan.OtherCmd']);
  assert.deepEqual(otherRes.matches[0].rejectCodesOnProducers, ['OTHER_ERR']);
  assert.deepEqual(otherRes.matches[0].foldedStateFields, []);
  assert.deepEqual(otherRes.matches[0].foldRules, []);

  // Qualified lookup + eventField-only readModel matched via op.returns
  const quotaRes = whereReadByEventV2(canonical, 'QuotaPool.QuotaReserved');
  assert.equal(quotaRes.found, true);
  assert.equal(quotaRes.matches[0].readModels[0].name, 'quota-direct-view');
  assert.deepEqual(quotaRes.matches[0].readModels[0].fields, ['remaining']);
  assert.deepEqual(quotaRes.matches[0].readModels[0].httpRoutes, [
    'GET /api/v1/plan/plan-portal/get-quota',
    'GET /api/v1/plan/plan-portal/lookup-resolved',
  ]);
  assert.match(renderWhereReadLineV2(quotaRes), /folded=none \| producedBy=none \| policies=none/);

  // Unemitted orphan event (MAY emit must NOT count as producer)
  const orphanRes = whereReadByEventV2(canonical, 'OrphanEvent');
  assert.equal(orphanRes.found, true);
  assert.deepEqual(orphanRes.matches[0].producedByCommands, []);
  assert.match(renderWhereReadLineV2(orphanRes), /readModels=none \| folded=none \| producedBy=none/);

  // Missing event + empty canonical
  const miss = whereReadByEventV2(canonical, 'DoesNotExist');
  assert.equal(miss.found, false);
  assert.equal(renderWhereReadLineV2(miss), 'NOT_FOUND: no event matching "DoesNotExist" in savings/plan');
  assert.equal(whereReadByEventV2(null, 'X').system, 'unknown');
});

test('whichAggregatesByTargetV2 resolves policies, stories, readModel aggregates, and NOT_FOUND', () => {
  const canonical = makeQueryCanonical();

  const pol = whichAggregatesByTargetV2(canonical, 'PlanQuotaPolicy');
  assert.equal(pol.schemaVersion, 'co-arising.query-which-aggregates/v1');
  assert.equal(pol.found, true);
  assert.equal(pol.kind, 'policy');
  assert.deepEqual(pol.aggregates, ['QuotaPool', 'SalaryPlan']);
  assert.deepEqual(pol.triggerEvents, ['SalaryPlan.PlanConfigured']);
  assert.deepEqual(pol.dispatchedCommands, ['QuotaPool.ReserveQuota']);
  assert.equal(
    renderWhichAggregatesLineV2(pol),
    'PlanQuotaPolicy (policy) | aggregates=QuotaPool, SalaryPlan | triggers=SalaryPlan.PlanConfigured | dispatches=QuotaPool.ReserveQuota',
  );

  const st = whichAggregatesByTargetV2(canonical, 'PlanQueryStory');
  assert.equal(st.found, true);
  assert.equal(st.kind, 'story');
  assert.deepEqual(st.aggregates, ['SalaryPlan']);
  assert.deepEqual(st.readModelAggregates, ['SalaryPlan']);
  assert.match(renderWhichAggregatesLineV2(st), /PlanQueryStory \(story\) \| aggregates=SalaryPlan \| triggers=none \| dispatches=none/);

  const emptySt = whichAggregatesByTargetV2(canonical, 'EmptyStory');
  assert.equal(emptySt.found, true);
  assert.deepEqual(emptySt.aggregates, []);
  assert.match(renderWhichAggregatesLineV2(emptySt), /aggregates=none/);

  const miss = whichAggregatesByTargetV2(canonical, 'GhostPolicy');
  assert.equal(miss.found, false);
  assert.equal(renderWhichAggregatesLineV2(miss), 'NOT_FOUND: no story or policy matching "GhostPolicy" in savings/plan');
  assert.equal(whichAggregatesByTargetV2(null, 'X').context, 'core');
});

test('whichStoriesByAggregateV2 resolves write/read/react stories, routes, journey stages, and NOT_FOUND', () => {
  const canonical = makeQueryCanonical();

  const res = whichStoriesByAggregateV2(canonical, 'SalaryPlan');
  assert.equal(res.schemaVersion, 'co-arising.query-which-stories/v1');
  assert.equal(res.found, true);
  const byName = new Map(res.stories.map(s => [s.name, s]));
  assert.deepEqual(byName.get('ConfigurePlanStory').roles, ['read', 'write']);
  assert.deepEqual(byName.get('ConfigurePlanStory').journeyStages, ['main-journey/Setup']);
  assert.deepEqual(byName.get('PlanQueryStory').roles, ['read']);
  assert.deepEqual(byName.get('PlanQuotaPolicy').roles, ['react']);
  assert.deepEqual(byName.get('PlanQuotaPolicy').httpRoutes, []);

  const line = renderWhichStoriesLineV2(res);
  assert.match(line, /^SalaryPlan \| stories=ConfigurePlanStory\(read\+write,POST /);
  assert.match(line, /PlanQuotaPolicy\(react\)/);

  const lonely = whichStoriesByAggregateV2(canonical, 'LonelyAgg');
  assert.equal(lonely.found, true);
  assert.equal(renderWhichStoriesLineV2(lonely), 'LonelyAgg | stories=none');

  const miss = whichStoriesByAggregateV2(canonical, 'UnknownAgg');
  assert.equal(miss.found, false);
  assert.equal(renderWhichStoriesLineV2(miss), 'NOT_FOUND: no aggregate matching "UnknownAgg" in savings/plan');
  assert.equal(whichStoriesByAggregateV2(null, 'X').system, 'unknown');
});

test('where-read, which-aggregates, and which-stories CLIs and bin/truthsrc.js work end-to-end', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-query-cli-'));
  try {
    mkdirSync(join(tmpDir, '.truthsrc'), { recursive: true });
    const canonicalFile = join(tmpDir, '.truthsrc', 'canonical-v2.json');
    writeFileSync(canonicalFile, JSON.stringify(makeQueryCanonical(), null, 2), 'utf8');

    // Direct CLI handlers (flags + positional + json/line + errors)
    const wrLine = whereReadV2Cli(['--event', 'PlanConfigured', '--root', tmpDir]);
    assert.equal(wrLine.format, 'line');
    assert.equal(wrLine.found, true);
    const wrPos = whereReadV2Cli(['PlanConfigured', '--canonical', canonicalFile, '--format', 'json']);
    assert.equal(wrPos.format, 'json');

    const waPol = whichAggregatesV2Cli(['--policy', 'PlanQuotaPolicy', '--canonical', canonicalFile]);
    assert.equal(waPol.kind, 'policy');
    const waStory = whichAggregatesV2Cli(['--story', 'PlanQueryStory', '--canonical', canonicalFile]);
    assert.equal(waStory.kind, 'story');
    const waTarget = whichAggregatesV2Cli(['--target', 'PlanQueryStory', '--canonical', canonicalFile]);
    assert.equal(waTarget.found, true);
    const waPos = whichAggregatesV2Cli(['PlanQueryStory', '--canonical', canonicalFile, '--format', 'json']);
    assert.equal(waPos.format, 'json');

    const wsFlag = whichStoriesV2Cli(['--aggregate', 'SalaryPlan', '--canonical', canonicalFile]);
    assert.equal(wsFlag.found, true);
    const wsPos = whichStoriesV2Cli(['SalaryPlan', '--canonical', canonicalFile, '--format', 'json']);
    assert.equal(wsPos.format, 'json');

    assert.throws(() => whereReadV2Cli(['--canonical', canonicalFile]), /where-read requires --event/);
    assert.throws(() => whichAggregatesV2Cli(['--canonical', canonicalFile]), /which-aggregates requires --policy/);
    assert.throws(() => whichStoriesV2Cli(['--canonical', canonicalFile]), /which-stories requires --aggregate/);
    assert.throws(() => whereReadV2Cli(['--event', 'X', '--format', 'xml']), /--format must be line or json/);

    // Subprocess bin/truthsrc.js verification
    const out1 = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'truthsrc.js'), 'where-read', '--event', 'PlanConfigured', '--canonical', canonicalFile],
      { encoding: 'utf8' },
    );
    assert.match(out1, /SalaryPlan\.PlanConfigured \| readModels=plan-detail-view/);

    const out2 = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'truthsrc.js'), 'which-aggregates', '--policy', 'PlanQuotaPolicy', '--canonical', canonicalFile],
      { encoding: 'utf8' },
    );
    assert.match(out2, /PlanQuotaPolicy \(policy\) \| aggregates=QuotaPool, SalaryPlan/);

    const out3 = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'truthsrc.js'), 'which-stories', '--aggregate', 'SalaryPlan', '--canonical', canonicalFile],
      { encoding: 'utf8' },
    );
    assert.match(out3, /SalaryPlan \| stories=ConfigurePlanStory/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
