// Mutation killers for the non-causal-order wave1 survivors: proto-schema
// reserved validation/rendering, feature-map markdown step labels, read-model
// consumer eventFields typing, api-auth external-pdp emission, binder
// port/pin diagnostics, and the generator .github write deny-zone.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { renderProtoSchemaFiles } from '../lib/v2/targets/scala-play/families/proto-schema.mjs';
import { renderFeatureMapMarkdownV2 } from '../lib/v2/feature-map/_internal/render.mjs';
import { collectReadModelConsumers } from '../lib/v2/lineage/_internal/readmodel-consumers.mjs';
import { emitV1ApiAuthSuite } from '../lib/v2/targets/scala-play/api-auth.mjs';
import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import { bindEarsSpec } from '../lib/ears/binder.mjs';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';

describe('proto-schema reserved field numbers', () => {
  const input = (reserved, fieldNumber = 1) => ({
    schemaVersion: 'truthsrc.proto-schema-input/v1',
    files: [{
      path: 'app/protobuf/demo.proto', kind: 'proto', packageName: 'demo.proto',
      imports: ['scalapb/scalapb.proto'], deps: [],
      sources: [{ document: 'demo', pointer: '/aggregates/Demo' }],
      messages: [{ name: 'DemoPO', reserved, fields: [{ modifier: '', type: 'string', name: 'id', number: fieldNumber }] }],
    }],
  });
  const reservedLine = reserved => renderProtoSchemaFiles(input(reserved))[0].content
    .split('\n').find(line => line.trimStart().startsWith('reserved '));

  test('non-array reserved is rejected with the reserved diagnostic', () => {
    assert.throws(() => renderProtoSchemaFiles(input('2')), /reserved must be an array of positive integers/u);
    assert.throws(() => renderProtoSchemaFiles(input(2)), /reserved must be an array of positive integers/u);
  });

  test('zero, fractional, and string reserved numbers are rejected', () => {
    for (const bad of [[0], [-1], [1.5], ['2'], [2, 0]]) {
      assert.throws(() => renderProtoSchemaFiles(input(bad)), /reserved must be an array of positive integers/u, JSON.stringify(bad));
    }
  });

  test('reserved number 1 is a valid positive integer', () => {
    const [file] = renderProtoSchemaFiles(input([1], 2));
    assert.equal(file.content.split('\n').find(line => line.includes('reserved')), '  reserved 1;');
  });

  test('reserved numbers render in ascending numeric order', () => {
    assert.equal(reservedLine([10, 3, 2]), '  reserved 2, 3, 10;');
    assert.equal(reservedLine([3, 2]), '  reserved 2, 3;');
  });

  test('duplicate reserved numbers and field reuse are rejected', () => {
    assert.throws(() => renderProtoSchemaFiles(input([2, 2])), /duplicate reserved field number 2/u);
    assert.throws(() => renderProtoSchemaFiles(input([1], 1)), /reuses a reserved number/u);
  });
});

describe('feature-map markdown step labels', () => {
  const storySlice = (name, stepLabel) => ({
    name, role: 'Parent', httpRoutes: [], readsViews: [], triggerKind: 'human',
    dispatchedCommands: [], emittedEvents: [], updatedReadModels: [],
    ...(stepLabel ? { stepLabel } : {}),
  });
  const matrixRow = (stage, stories) => {
    const featureMap = {
      system: 'demo', context: 'core', schemaVersion: 'test/v1', canonicalSha256: 'abc',
      summary: {
        roleCount: 1, stageCount: 1, totalCells: 1, populatedCells: 1, emptyCells: 0,
        storyCount: stories.length, screenCount: 0, automatedEdges: 0, humanDecisionEdges: 0,
        notificationEdges: 0, automatedPolicyStatus: 'n/a', runnableDemoSteps: 0, demoStepCount: 0,
      },
      stages: [stage],
      matrix: [{ role: 'Parent', cells: [{ empty: false, stories }] }],
      edges: [], filteredEdges: [], diagnostics: [], demoPlan: [],
    };
    return renderFeatureMapMarkdownV2(featureMap).split('\n').find(line => line.startsWith('| **Parent** |'));
  };

  test('single-story stage hides the step label', () => {
    const row = matrixRow({ name: 'Plan', orderedStories: ['Alpha'] }, [storySlice('Alpha', 'Step 1')]);
    assert.equal(row, '| **Parent** | `Alpha` |');
  });

  test('multi-story stage shows labels only for stories that have one', () => {
    const row = matrixRow(
      { name: 'Plan', orderedStories: ['Alpha', 'Beta'] },
      [storySlice('Alpha', 'Step 1'), storySlice('Beta')],
    );
    assert.equal(row, '| **Parent** | Step 1 `Alpha`<br>`Beta` |');
  });

  test('multi-story stage shows every label', () => {
    const row = matrixRow(
      { name: 'Plan', orderedStories: ['Alpha', 'Beta'] },
      [storySlice('Alpha', 'Step 1'), storySlice('Beta', 'Step 2')],
    );
    assert.equal(row, '| **Parent** | Step 1 `Alpha`<br>Step 2 `Beta` |');
  });

  test('stage without orderedStories falls back to the cell story count', () => {
    const row = matrixRow(
      { name: 'Plan' },
      [storySlice('Alpha', 'Step 1'), storySlice('Beta', 'Step 2')],
    );
    assert.equal(row, '| **Parent** | Step 1 `Alpha`<br>Step 2 `Beta` |');
    const single = matrixRow({ name: 'Plan' }, [storySlice('Alpha', 'Step 1')]);
    assert.equal(single, '| **Parent** | `Alpha` |');
  });
});

describe('read-model consumer eventFields typing', () => {
  const collect = eventFields => {
    const agg = { name: 'SalaryPlan', events: [{ name: 'PlanConfigured', fields: [] }] };
    const structures = {
      aggregates: [agg],
      readModels: [{
        name: 'PlanView', sourceAggregate: 'SalaryPlan', sourceEvents: ['PlanConfigured'],
        fields: [{ name: 'total', source: 'derived', examples: [{ event: 'PlanConfigured', eventFields }] }],
      }],
    };
    const state = { consumedEventFields: new Set(), readStateFields: new Set(), nested: null };
    collectReadModelConsumers(structures, new Map([['SalaryPlan', agg]]), state);
    return state;
  };

  test('array eventFields is rejected', () => {
    assert.throws(() => collect(['amount']));
  });

  test('non-object eventFields is rejected', () => {
    assert.throws(() => collect('amount'));
    assert.throws(() => collect(42));
    assert.throws(() => collect(true));
  });

  test('object eventFields records exactly its keys', () => {
    const state = collect({ amount: 1, currency: 'CNY' });
    assert.deepEqual([...state.consumedEventFields].sort(), [
      'SalaryPlan.PlanConfigured.amount',
      'SalaryPlan.PlanConfigured.currency',
    ]);
  });

  test('missing eventFields records nothing', () => {
    const state = collect(undefined);
    assert.deepEqual([...state.consumedEventFields], []);
  });
});

describe('api-auth external-pdp emission', () => {
  const canon = mode => ({
    system: 'demo', context: 'core',
    behaviors: [{ layer: 'application', target: 'SubmitStory', rules: [{ command: 'OrderPort.submit' }] }],
    structures: {
      ports: [{
        name: 'OrderPort',
        operations: [{ name: 'submit', parameters: [{ name: 'orderId', type: 'String' }], authz: { mode, roles: ['operator'] } }],
      }],
      aggregates: [], readModels: [],
    },
  });
  const handwrittenKeys = mode => Object.keys(
    emitV1ApiAuthSuite(canon(mode), { packageName: 'example.v2' }).handwrittenFiles,
  ).sort();

  test('external-pdp route emits AuthorizationPortImpl', () => {
    assert.deepEqual(handwrittenKeys('external-pdp'), [
      'handwritten/scala/example/v2/infrastructure/api/AuthorizationPortImpl.scala',
      'handwritten/scala/example/v2/infrastructure/api/ServerSnapshotProviderImpl.scala',
    ]);
  });

  test('non-external-pdp routes emit no AuthorizationPortImpl', () => {
    // internal-only has no HTTP surface at all (conditional emission, H-28
    // first slice), so even the snapshot cloze is not emitted.
    const expected = {
      'auth-core': ['handwritten/scala/example/v2/infrastructure/api/ServerSnapshotProviderImpl.scala'],
      public: ['handwritten/scala/example/v2/infrastructure/api/ServerSnapshotProviderImpl.scala'],
      'internal-only': [],
    };
    for (const [mode, keys] of Object.entries(expected)) {
      assert.deepEqual(handwrittenKeys(mode), keys, mode);
    }
  });
});

describe('binder story port and pin diagnostics', () => {
  const bind = ({ storyExtra = {}, portDefs = new Map() } = {}) => {
    const story = {
      name: 'MetaStory', entryPort: 'GhostEntry', queryPort: 'GhostQuery', pins: [],
      parameters: [{ name: 'actor', resolvedType: { kind: 'string' } }],
      ...storyExtra,
    };
    const symbolTable = {
      aggregates: new Map(), stories: new Map([[story.name, story]]),
      readModels: new Set(), exactMap: new Map(), portDefs,
    };
    const norm = normalizeEars(parseEars(
      'story MetaStory layer application\nrules:\n  [S1] WHEN actor SHALL pin OriginalReq from (actor)\n',
    ));
    return bindEarsSpec(norm, symbolTable, { strictDomainBoundary: true }).diagnostics;
  };
  const byCode = (diagnostics, code) => diagnostics.filter(d => d.code === code);

  test('no declared ports at all: entry/query port metadata is not flagged', () => {
    assert.deepEqual(byCode(bind(), 'EARS_UNKNOWN_PORT_OP'), []);
  });

  test('declared ports present: undeclared entry and query ports are flagged', () => {
    const portDefs = new Map([['RealPort', { operations: [] }]]);
    const diagnostics = byCode(bind({ portDefs }), 'EARS_UNKNOWN_PORT_OP');
    assert.deepEqual(diagnostics.map(d => d.message), [
      'story "MetaStory" declares undeclared entryPort "GhostEntry"',
      'story "MetaStory" declares undeclared queryPort "GhostQuery"',
    ]);
  });

  test('pin with no declared pins is an undeclared-pin warning', () => {
    const diagnostics = bind().filter(d => d.code.startsWith('EARS_PIN') || d.code.startsWith('EARS_UNKNOWN_PIN'));
    assert.deepEqual(diagnostics.map(d => [d.severity, d.code]), [['warning', 'EARS_PIN_UNDECLARED']]);
  });

  test('pin of a declared artifact produces no pin diagnostic', () => {
    const diagnostics = bind({ storyExtra: { pins: ['OriginalReq'] } })
      .filter(d => d.code.startsWith('EARS_PIN') || d.code.startsWith('EARS_UNKNOWN_PIN'));
    assert.deepEqual(diagnostics, []);
  });

  test('pin outside the declared set is an unknown-pin error', () => {
    const diagnostics = bind({ storyExtra: { pins: ['OtherReq'] } })
      .filter(d => d.code.startsWith('EARS_PIN') || d.code.startsWith('EARS_UNKNOWN_PIN'));
    assert.deepEqual(diagnostics.map(d => [d.severity, d.code]), [['error', 'EARS_UNKNOWN_PIN_ARTIFACT']]);
  });
});

describe('generator .github write deny-zone records', () => {
  const canonical = { system: 'demo', context: 'core', behaviors: [], structures: { aggregates: [] } };
  const ciRecord = result => result.files.find(f => f.path === '.github/workflows/ci.yml');

  test('differing existing ci.yml is preserved and recorded as deny-zone skip', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave1-deny-'));
    try {
      const ciPath = path.join(tmpDir, '.github/workflows/ci.yml');
      fs.mkdirSync(path.dirname(ciPath), { recursive: true });
      fs.writeFileSync(ciPath, '# CUSTOM CI - DO NOT OVERWRITE\n');
      const result = generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.v2' });
      assert.equal(fs.readFileSync(ciPath, 'utf8'), '# CUSTOM CI - DO NOT OVERWRITE\n');
      const rec = ciRecord(result);
      assert.equal(rec.skippedExisting, true);
      assert.equal(rec.denyZone, true);
      assert.equal(rec.sha256, null);
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });

  test('identical existing ci.yml is a plain skip, not a deny-zone skip, and is not rewritten', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave1-deny-'));
    try {
      const first = generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.v2' });
      const firstRec = ciRecord(first);
      assert.equal(firstRec.skippedExisting, false);
      assert.match(firstRec.sha256, /^[0-9a-f]{64}$/u);
      const ciPath = path.join(tmpDir, '.github/workflows/ci.yml');
      const content = fs.readFileSync(ciPath, 'utf8');
      const second = generateScalaCqrsPlayServiceV2(canonical, { outDir: tmpDir, packageName: 'example.v2' });
      assert.equal(fs.readFileSync(ciPath, 'utf8'), content);
      const rec = ciRecord(second);
      assert.equal(rec.skippedExisting, true);
      assert.equal(rec.denyZone, undefined);
      assert.equal(rec.sha256, null);
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });
});
