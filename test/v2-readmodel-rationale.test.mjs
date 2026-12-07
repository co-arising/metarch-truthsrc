import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { buildCompletenessReportV2 } from '../lib/v2/completeness.mjs';
import { renderWhereReadLineV2, whereReadByEventV2 } from '../lib/v2/query-cli.mjs';
import { renderSignoffLineageMarkdown } from '../lib/v2/signoff.mjs';

function makeTempStructuresDir(yamlText) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-rationale-'));
  const structsDir = join(tmpDir, 'structures');
  mkdirSync(structsDir, { recursive: true });
  writeFileSync(join(structsDir, 'core.yaml'), yamlText, 'utf8');
  return { tmpDir, structsDir };
}

test('structure-loader normalizes 4-field readModel rationale and validates completeness + declared actor role', () => {
  const { tmpDir, structsDir } = makeTempStructuresDir(`
system: demo
context: plan
roles:
  - name: Customer
    kind: human
aggregates:
  - name: SalaryPlan
    idField: customerId
    stateFields:
      - name: schedulerDate
        type: Int
    commands:
      - name: ConfigurePlan
        parameters:
          - name: schedulerDate
            type: Int
        produces:
          - PlanConfigured
    events:
      - name: PlanConfigured
        fields:
          - name: schedulerDate
            type: Int
readModels:
  - name: plan-detail-view
    sourceAggregate: SalaryPlan
    sourceEvents:
      - PlanConfigured
    visibleTo:
      - Customer
    rationale:
      question: What execution day is currently configured?
      decision: Decide whether to reconfigure or delete the salary plan
      actor: Customer
      sourceEvents:
        - PlanConfigured
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
  - name: bare-view
    sourceAggregate: SalaryPlan
    sourceEvents:
      - PlanConfigured
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
`);

  try {
    const loaded = loadV2Structures(structsDir);
    const errors = loaded.diagnostics.filter(d => d.severity === 'error');
    assert.deepEqual(errors, []);
    const detailRm = loaded.structures.readModels.find(rm => rm.name === 'plan-detail-view');
    assert.deepEqual(detailRm.rationale, {
      question: 'What execution day is currently configured?',
      decision: 'Decide whether to reconfigure or delete the salary plan',
      actor: 'Customer',
      sourceEvents: ['PlanConfigured'],
    });
    const bareRm = loaded.structures.readModels.find(rm => rm.name === 'bare-view');
    assert.equal(bareRm.rationale, undefined);

    // Downstream integration: completeness-v2, where-read, and signoff/lineage.md
    const canonical = {
      system: 'demo',
      context: 'plan',
      canonicalSha256: 'abc123def456',
      structures: loaded.structures,
      behaviors: [],
      eventFolds: [],
      lineage: { coverage: {}, waivers: [], authzMatrix: [] },
    };

    const comp = buildCompletenessReportV2(canonical);
    assert.equal(comp.summary.readModels.withRationale, 1);
    assert.equal(comp.matrices.readModels.find(r => r.name === 'plan-detail-view').hasRationale, true);
    assert.equal(comp.matrices.readModels.find(r => r.name === 'bare-view').hasRationale, false);

    const wr = whereReadByEventV2(canonical, 'PlanConfigured');
    assert.equal(wr.matches[0].readModels[0].rationale.question, 'What execution day is currently configured?');
    assert.match(renderWhereReadLineV2(wr), /\{why:What execution day is currently configured\?\}/);

    const lineageMd = renderSignoffLineageMarkdown(canonical);
    assert.match(lineageMd, /## 4b\. ReadModel Design Rationale \(Query-First ADR\)/);
    assert.match(lineageMd, /\| `plan-detail-view` \| Customer \| What execution day is currently configured\? \| Decide whether to reconfigure or delete the salary plan \| PlanConfigured \|/);

    // Signoff edge cases: omitted readModels and rationale without sourceEvents
    const noRmMd = renderSignoffLineageMarkdown({ system: 's', context: 'c', canonicalSha256: 'abc', structures: {} });
    assert.doesNotMatch(noRmMd, /4b\. ReadModel Design Rationale/);
    const noEventsMd = renderSignoffLineageMarkdown({
      system: 's',
      context: 'c',
      canonicalSha256: 'abc',
      structures: {
        readModels: [{ name: 'v1', rationale: { actor: 'Customer', question: 'Q?', decision: 'D' } }],
      },
    });
    assert.match(noEventsMd, /\| `v1` \| Customer \| Q\? \| D \| — \|/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('structure-loader rejects incomplete readModel rationale, non-object rationale, and validates actor only when roles declared', () => {
  const { tmpDir, structsDir } = makeTempStructuresDir(`
system: demo
context: plan
roles:
  - name: Customer
    kind: human
aggregates:
  - name: SalaryPlan
    idField: customerId
    stateFields:
      - name: schedulerDate
        type: Int
    commands: []
    events: []
readModels:
  - name: missing-question-view
    sourceAggregate: SalaryPlan
    rationale:
      decision: Dec
      actor: Customer
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
  - name: missing-decision-view
    sourceAggregate: SalaryPlan
    rationale:
      question: Q?
      actor: Customer
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
  - name: missing-actor-view
    sourceAggregate: SalaryPlan
    rationale:
      question: Q?
      decision: Dec
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
  - name: bad-actor-view
    sourceAggregate: SalaryPlan
    rationale:
      question: Who is reading?
      decision: Approve batch
      actor: GhostRole
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
  - name: array-rationale-view
    sourceAggregate: SalaryPlan
    rationale:
      - not-an-object
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
  - name: string-rationale-view
    sourceAggregate: SalaryPlan
    rationale: just-a-string
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
`);

  try {
    const loaded = loadV2Structures(structsDir);
    const incompleteDiags = loaded.diagnostics.filter(d => d.code === 'V2_READMODEL_INCOMPLETE_RATIONALE');
    assert.equal(incompleteDiags.length, 3);
    assert.equal(loaded.diagnostics.filter(d => d.code === 'V2_READMODEL_UNKNOWN_RATIONALE_ACTOR').length, 1);
    const badActorRm = loaded.structures.readModels.find(rm => rm.name === 'bad-actor-view');
    assert.equal(badActorRm.rationale.actor, 'GhostRole');
    assert.equal(badActorRm.rationale.sourceEvents, undefined);
    assert.equal(loaded.structures.readModels.find(rm => rm.name === 'array-rationale-view').rationale, undefined);
    assert.equal(loaded.structures.readModels.find(rm => rm.name === 'string-rationale-view').rationale, undefined);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // When no roles are declared (roleNameSet.size === 0), any rationale.actor is accepted without error
  const noRoles = makeTempStructuresDir(`
system: demo
context: noroles
aggregates:
  - name: SalaryPlan
    idField: customerId
    stateFields:
      - name: schedulerDate
        type: Int
    commands: []
    events: []
readModels:
  - name: free-actor-view
    sourceAggregate: SalaryPlan
    rationale:
      question: Any question?
      decision: Any decision
      actor: UnlistedActor
    fields:
      - name: schedulerDate
        type: Int
        source: stateField:schedulerDate
`);
  try {
    const loaded = loadV2Structures(noRoles.structsDir);
    assert.equal(loaded.diagnostics.filter(d => d.code === 'V2_READMODEL_UNKNOWN_RATIONALE_ACTOR').length, 0);
    assert.equal(loaded.structures.readModels[0].rationale.actor, 'UnlistedActor');
  } finally {
    rmSync(noRoles.tmpDir, { recursive: true, force: true });
  }
});
