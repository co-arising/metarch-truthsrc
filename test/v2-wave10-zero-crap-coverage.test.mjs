import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createMultiModuleLayout,
  inferModule,
  protoSchemaPath,
  remapPlanEntries,
  resolveFileLayout,
  scalaDirPath,
} from '../lib/layout/layout-strategy.mjs';
import { compileExecution, validateExecutionDeclarations } from '../lib/execution/compile.mjs';
import { family as aggregateInvariantRulesFamily } from '../lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs';
import { family as valueObjectFamily } from '../lib/v2/targets/scala-play/families/value-object.mjs';
import { family as protocolLayerFamily } from '../lib/v2/targets/scala-play/families/protocol-layer.mjs';
import { collectAggregateHostFnDecls, scalaStrictCodegenPlugin } from '../lib/v2/targets/scala-play/scala-domain.mjs';
import { emitV1ReadsideSuite } from '../lib/v2/targets/scala-play/readside.mjs';
import { emitV1BlockC } from '../lib/v2/targets/scala-play/block-cd.mjs';
import { emitStrictInterfacesAndAuthz } from '../lib/v2/targets/scala-play/interfaces-authz-play.mjs';
import { derivePipelineSpecs } from '../lib/v2/targets/scala-play/orchestration.mjs';
import { runSmtJob } from '../lib/ears/smt-solver.mjs';
import { checkSpecCli, renderCheckSpecHuman } from '../lib/ears/cli.mjs';
import { buildTestIr } from '../lib/ears/test-ir.mjs';
import { collectRatchetableDebt } from '../lib/v2/baseline-v2.mjs';
import { renderAdoptV2Human } from '../lib/v2/adopt-v2.mjs';
import { evaluatePrdCoverage } from '../lib/v2/prd-coverage.mjs';
import { parseMavenCoordinate } from '../lib/runtime-profile.mjs';
import { verifyV2DataLineage } from '../lib/v2/lineage.mjs';
import { resolveScalaTestClasspath } from '../lib/v2/verify-gate.mjs';
import { typescriptCodegenPlugin } from '../lib/v2/codegen/typescript.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('layout-strategy covers inferModule, resolveFileLayout, multi-module layout, scalaDirPath, and remapPlanEntries', () => {
  assert.equal(inferModule('domain'), 'domain');
  assert.equal(inferModule('interfaces'), 'interfaces');
  assert.equal(inferModule('modules'), 'bootstrap');
  assert.equal(inferModule('infrastructure', 'infrastructure.bootstrap'), 'bootstrap');
  assert.equal(inferModule('infrastructure', 'infrastructure.persistence'), 'infrastructure');
  assert.equal(inferModule('application'), 'application');

  assert.equal(resolveFileLayout(null).id, 'single-module-play');
  assert.equal(resolveFileLayout('single-module-play').id, 'single-module-play');
  assert.equal(resolveFileLayout('multi-module-layered').id, 'multi-module-layered');
  assert.equal(resolveFileLayout({ fileLayout: 'multi-module-layered' }).id, 'multi-module-layered');
  const customLayout = { id: 'custom', resolveScalaPath: () => 'x', resolveProtoPath: () => 'p' };
  assert.equal(resolveFileLayout(customLayout), customLayout);
  assert.throws(() => resolveFileLayout('unknown-preset'), /unknown fileLayout preset/u);
  assert.throws(() => resolveFileLayout({ invalid: true }), /FileLayoutStrategy/u);

  const multi = createMultiModuleLayout({ modules: { domain: 'mod-domain' } });
  assert.equal(multi.scalaSourceRoot({ module: 'domain' }), 'mod-domain/src/main/scala');
  assert.equal(multi.scalaSourceRoot({ layer: 'interfaces', subpackage: 'interfaces.http' }), 'interfaces/src/main/scala');
  assert.equal(multi.scalaSourceRoot({ packageName: 'demo.modules' }), 'bootstrap/src/main/scala');
  assert.equal(multi.protoDir(), 'infrastructure/src/main/protobuf');
  assert.equal(multi.testScalaRoot(), 'bootstrap/src/test/scala');
  assert.equal(multi.testResourceRoot(), 'bootstrap/src/test/resources');
  assert.equal(multi.configRoot(), 'bootstrap/src/main/resources');
  assert.match(scalaDirPath('demo.domain.entities', { layout: 'multi-module-layered', subpackage: 'domain.entities' }), /^domain\/src\/main\/scala/u);
  assert.equal(protoSchemaPath('orders.proto', { fileLayout: 'multi-module-layered' }), 'infrastructure/src/main/protobuf/orders.proto');

  const rawEntries = [
    { path: 'app/protobuf/orders.proto', deps: ['build.sbt'] },
    { path: 'app/demo/domain/Order.scala', deps: ['app/protobuf/orders.proto', 'app/demo/other/Helper.scala'] },
    { path: 'app/TopLevel.scala' },
    { path: 'src/test/scala/OrderSpec.scala' },
    { path: 'src/test/resources/logback.xml' },
    { path: 'conf/routes' },
    { path: 'build.sbt' },
  ];
  assert.equal(remapPlanEntries(rawEntries, 'single-module-play'), rawEntries);
  const remapped = remapPlanEntries(rawEntries, 'multi-module-layered');
  assert.equal(remapped[0].path, 'infrastructure/src/main/protobuf/orders.proto');
  assert.equal(remapped[1].path, 'domain/src/main/scala/demo/domain/Order.scala');
  assert.equal(remapped[1].deps[0], 'infrastructure/src/main/protobuf/orders.proto');
  assert.equal(remapped[2].path, 'app/TopLevel.scala');
  assert.equal(remapped[3].path, 'bootstrap/src/test/scala/OrderSpec.scala');
  assert.equal(remapped[4].path, 'bootstrap/src/test/resources/logback.xml');
  assert.equal(remapped[5].path, 'bootstrap/src/main/resources/routes');
  assert.equal(remapped[6].path, 'build.sbt');
});

test('execution compile-pure covers validateExecutionDeclarations and sourceResolver merge branches', () => {
  const stepWithoutPipelineExec = validateExecutionDeclarations({
    id: 'p1',
    steps: [{ id: 's1', execution: { kind: 'activity' } }, 'non-object'],
  });
  assert.ok(stepWithoutPipelineExec.some(d => d.pointer === '/steps/0/execution'));

  const withPipelineExec = validateExecutionDeclarations({
    id: 'p2',
    execution: { schemaVersion: 'truthsrc.execution/v2', runner: 'monarch', durability: 'persistent', inputs: [] },
    steps: [{ id: 's1', execution: { kind: 'bad-kind' } }, null],
  });
  assert.ok(Array.isArray(withPipelineExec));

  const res = compileExecution(
    { pipelines: [] },
    {
      schemaVersion: 'truthsrc.execution-binding/v2',
      pipelines: [],
      sourceMap: {
        canonical: { '/pipelines': { file: 'canonical.json', path: '/pipelines', location: { line: 1 } } },
        binding: { '/pipelines': { file: 'binding.json', path: '/pipelines' } },
      },
      sagaBindings: {
        schemaVersion: 'truthsrc.saga-binding/v2',
        sagas: [],
        sourceMap: {
          canonical: { '/sagas': { file: 'saga-c.json' } },
          binding: { '/sagas': { file: 'saga-b.json' } },
        },
      },
    },
  );
  assert.ok(res && typeof res === 'object');

  const badHintRes = compileExecution(
    { pipelines: [] },
    {
      schemaVersion: 'truthsrc.execution-binding/v2',
      pipelines: [],
      sourceMap: { invalidKey: 123 },
      sagaBindings: { sourceMap: 'not-an-object' },
    },
  );
  assert.ok(badHintRes && typeof badHintRes === 'object');
});

test('aggregate-invariant-rules covers renderLiteral, collectHosts, and renderExpr across all expression ops', () => {
  const src = { document: 'doc.json', pointer: '/aggregates/Order' };
  const rendered = aggregateInvariantRulesFamily.renderAll({
    schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
    packages: [{ context: 'orders', package: 'demo.orders' }],
    aggregates: [
      {
        context: 'orders',
        aggregate: 'Order',
        package: 'demo.orders',
        name: 'Order',
        source: src,
        commands: [
          {
            command: 'Submit',
            source: src,
            parameters: [
              { name: 'id', valueType: { form: 'primitive', name: 'string' } },
              { name: 'qty', valueType: { form: 'primitive', name: 'integer' } },
            ],
            guards: [],
            events: [
              {
                name: 'OrderSubmitted',
                slots: [
                  { producer: { op: 'ref', scope: 'parameter', name: 'id' } },
                  { producer: { op: 'ref', scope: 'state-field', name: 'total' } },
                  { producer: { op: 'ref', scope: 'event-slot', name: 'evId' } },
                  { producer: { op: 'literal', value: 'ok', valueType: { form: 'primitive', name: 'string' } } },
                  { producer: { op: 'literal', value: true, valueType: { form: 'primitive', name: 'boolean' } } },
                  { producer: { op: 'literal', value: 7, valueType: { form: 'primitive', name: 'integer' } } },
                  { producer: { op: 'literal', value: '12.50', valueType: { form: 'primitive', name: 'decimal' } } },
                  { producer: { op: 'literal', value: { present: true, value: 'x' }, valueType: { form: 'optional', element: { form: 'primitive', name: 'string' } } } },
                  { producer: { op: 'literal', value: { present: false }, valueType: { form: 'optional', element: { form: 'primitive', name: 'string' } } } },
                  { producer: { op: 'literal', value: [1, 2], valueType: { form: 'sequence', element: { form: 'primitive', name: 'integer' } } } },
                  { producer: { op: 'literal', value: [{ key: 'k', value: 'v' }], valueType: { form: 'map', key: { form: 'primitive', name: 'string' }, value: { form: 'primitive', name: 'string' } } } },
                  { producer: { op: 'member', argument: { op: 'host', name: 'State' }, member: 'code' } },
                  { producer: { op: 'map-get', map: { op: 'host', name: 'P' }, key: { op: 'host', name: 'Hosts' } } },
                  { producer: { op: 'add', arithmetic: 'primitive', left: { op: 'host', name: 'CalcBase' }, right: { op: 'ref', scope: 'parameter', name: 'qty' } } },
                  { producer: { op: 'subtract', arithmetic: 'nominal', left: { op: 'host', name: 'CalcBase' }, right: { op: 'ref', scope: 'state-field', name: 'discount' } } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  const rulesContent = Object.entries(rendered).find(([p]) => p.endsWith('OrderRules.scala'))?.[1] ?? '';
  assert.match(rulesContent, /Some\("x"\)/u);
  assert.match(rulesContent, /Vector\(1L, 2L\)/u);
  assert.match(rulesContent, /Map\("k" -> "v"\)/u);
  assert.match(rulesContent, /java\.lang\.Math\.addExact/u);
  assert.match(rulesContent, /\.minus\(/u);
  assert.match(rulesContent, /stateResult/u);
  assert.match(rulesContent, /pResult/u);
  assert.match(rulesContent, /hostsResult/u);
});

test('value-object and protocol-layer families cover collectCrossImports, checkTypeTree, and usesOwnValues', () => {
  const src = { document: 'doc.json', pointer: '/values/V' };
  const voFiles = valueObjectFamily.renderAll({
    schemaVersion: 'truthsrc.value-object-input/v1',
    packages: [
      { context: 'orders', package: 'demo.orders' },
      { context: 'shared', package: 'demo.shared' },
    ],
    values: [
      {
        context: 'orders',
        name: 'Money',
        subpackage: 'domain.values',
        source: src,
        shape: { kind: 'exact', amountMember: 'amount', scale: 2, precision: 18, unitMember: 'currency', units: ['USD'] },
      },
      {
        context: 'orders',
        name: 'OrderStepInput',
        subpackage: 'application.process',
        source: src,
        shape: {
          kind: 'record',
          members: [
            { name: 'price', type: { form: 'nominal', context: 'orders', name: 'Money' } },
            { name: 'optPrice', type: { form: 'optional', element: { form: 'nominal', context: 'orders', name: 'Money' } } },
            { name: 'items', type: { form: 'sequence', element: { form: 'nominal', context: 'orders', name: 'OrderStepRequest' } } },
            { name: 'ledger', type: { form: 'map', key: { form: 'primitive', name: 'string' }, value: { form: 'nominal', context: 'shared', name: 'ExternalCode' } } },
          ],
        },
      },
      {
        context: 'orders',
        name: 'OrderStepRequest',
        subpackage: 'interfaces.api',
        source: src,
        shape: { kind: 'primitive', member: 'value', type: { form: 'primitive', name: 'string' } },
      },
    ],
  });
  assert.ok(Object.keys(voFiles).length >= 3);

  const badInputs = [
    { type: null },
    { type: { form: 'primitive', name: 'float' } },
    { type: { form: 'nominal', context: 'unbound', name: 'X' } },
    { type: { form: 'optional', element: { form: 'bogus' } } },
    { type: { form: 'sequence', element: { form: 'bogus' } } },
    { type: { form: 'map', key: { form: 'primitive', name: 'string' }, value: { form: 'bogus' } } },
  ];
  for (const { type } of badInputs) {
    assert.throws(() => valueObjectFamily.renderAll({
      schemaVersion: 'truthsrc.value-object-input/v1',
      packages: [{ context: 'orders', package: 'demo.orders' }],
      values: [{ context: 'orders', name: 'Bad', source: src, shape: { kind: 'primitive', member: 'value', type } }],
    }), /VO_INPUT/u);
  }

  const protoFiles = protocolLayerFamily.renderAll({
    schemaVersion: 'truthsrc.protocol-layer-input/v1',
    packages: [
      { context: 'orders', package: 'demo.orders' },
      { context: 'shared', package: 'demo.shared' },
    ],
    aggregates: [
      {
        context: 'orders',
        name: 'Order',
        source: src,
        commands: [{ name: 'Run', source: src, parameters: [{ name: 'id', valueType: { form: 'primitive', name: 'string' } }] }],
        hosts: [
          { name: 'HostPrim', command: 'Run', source: src, outputType: { form: 'primitive', name: 'integer' } },
          { name: 'HostOther', command: 'Run', source: src, outputType: { form: 'nominal', context: 'shared', name: 'ExtVal' } },
          { name: 'HostOpt', command: 'Run', source: src, outputType: { form: 'optional', element: { form: 'nominal', context: 'shared', name: 'ExtVal' } } },
          { name: 'HostSeq', command: 'Run', source: src, outputType: { form: 'sequence', element: { form: 'nominal', context: 'shared', name: 'ExtVal' } } },
          { name: 'HostMapKey', command: 'Run', source: src, outputType: { form: 'map', key: { form: 'nominal', context: 'orders', name: 'Money' }, value: { form: 'primitive', name: 'string' } } },
          { name: 'HostMapVal', command: 'Run', source: src, outputType: { form: 'map', key: { form: 'primitive', name: 'string' }, value: { form: 'nominal', context: 'orders', name: 'Money' } } },
        ],
        externalProducers: [],
      },
    ],
  });
  const compContent = Object.entries(protoFiles).find(([p]) => p.endsWith('OrderComputations.scala'))?.[1] ?? '';
  assert.match(compContent, /import demo\.orders\.domain\.values\._/u);
});

test('scala-domain covers buildV1EventSlotProducer, renderV1SlotProducerScala, and inferHostArgScalaType', () => {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-wave10-scdom-'));
  try {
    const canonicalV2 = {
      system: 'wave10',
      context: 'ledger',
      canonicalSha256: 'sha-wave10-scdom',
      structures: {
        exactTypes: [],
        valueObjects: [],
        readModels: [],
        aggregates: [
          {
            name: 'Entry',
            aliases: ['state', 'entry'],
            stateFields: [
              { name: 'id', resolvedType: { kind: 'string' } },
              { name: 'owner', resolvedType: { kind: 'string' } },
              { name: 'score', resolvedType: { kind: 'int' } },
            ],
            commands: [
              {
                name: 'Record',
                parameters: [
                  { name: 'id', resolvedType: { kind: 'string' } },
                  { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
                ],
              },
            ],
            events: [
              {
                name: 'Recorded',
                fields: [
                  { name: 'id', resolvedType: { kind: 'string' } },
                  { name: 'owner', resolvedType: { kind: 'string' } },
                  { name: 'constInt', resolvedType: { kind: 'int' } },
                  { name: 'constBool', resolvedType: { kind: 'bool' } },
                  { name: 'constDec', resolvedType: { kind: 'decimal', scale: 2 } },
                  { name: 'constStr', resolvedType: { kind: 'string' } },
                ],
              },
            ],
          },
        ],
        ports: [],
        stories: [],
      },
      behaviors: [
        {
          kind: 'slice',
          layer: 'domain',
          target: 'Entry.Record',
          theory: { tier: 'L1', logic: 'QF_LRA', codegenChannel: 'direct-l1' },
          axioms: [],
          eventPropagations: [
            {
              ruleId: 'R1',
              event: 'Recorded',
              bindings: [
                { eventField: 'id', source: '@PROPAGATED', paramName: 'id', eventFieldType: { kind: 'string' } },
                { eventField: 'owner', source: '@FROM_STATE', stateField: 'owner', eventFieldType: { kind: 'string' } },
                { eventField: 'constInt', source: '@CONSTANT', constValue: 42, eventFieldType: { kind: 'int' } },
                { eventField: 'constBool', source: '@CONSTANT', constValue: true, eventFieldType: { kind: 'bool' } },
                { eventField: 'constDec', source: '@CONSTANT', constValue: '9.99', eventFieldType: { kind: 'decimal', scale: 2 } },
                { eventField: 'constStr', source: '@CONSTANT', constValue: 'FIXED', eventFieldType: { kind: 'string' } },
              ],
            },
          ],
          rules: [
            {
              id: 'R1',
              command: 'Record',
              guard: { kind: 'compare', op: '>', left: { kind: 'var', name: 'amount' }, right: { kind: 'number', value: '0', scale: 2 } },
              actions: [{ kind: 'emit', modality: 'SHALL', event: 'Recorded' }],
            },
            {
              id: 'R2',
              command: 'Record',
              guard: { kind: 'boolean', value: true },
              actions: [{ kind: 'reject', modality: 'SHALL', code: 'NON_POSITIVE' }],
            },
          ],
        },
      ],
      eventFolds: [],
    };
    scalaStrictCodegenPlugin.generate(canonicalV2, { outDir: dir, packageName: 'demo.ledger' });
    const rulesCode = readFileSync(join(dir, 'generated-scaffold/scala/demo/ledger/domain/invariants/EntryRules.scala'), 'utf8');
    assert.match(rulesCode, /42L/u);
    assert.match(rulesCode, /BigDecimal\("9\.99"\)/u);
    assert.match(rulesCode, /"FIXED"/u);

    const hostDecls = collectAggregateHostFnDecls(
      canonicalV2.structures.aggregates[0],
      [
        {
          target: 'Entry.Record',
          rules: [
            {
              command: 'Record',
              guard: {
                kind: 'host',
                name: 'evalComplex',
                args: [
                  null,
                  { kind: 'var', name: 'amount' },
                  { kind: 'var', name: 'score' },
                  { kind: 'var', name: 'unknownVar' },
                  { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'owner' },
                  { kind: 'number', value: '5', scale: 0 },
                  { kind: 'number', value: '1.25', scale: 2 },
                  { kind: 'string', value: 's' },
                  { kind: 'boolean', value: true },
                  { kind: 'arith', op: '+', left: { kind: 'number', value: '1', scale: 0 }, right: { kind: 'number', value: '2', scale: 0 } },
                ],
              },
            },
          ],
        },
      ],
      'demo.ledger',
      { exactByName: new Map(), voByName: new Map() },
    );
    assert.equal(hostDecls.length, 1);
    assert.deepEqual(hostDecls[0].argTypes, ['Any', 'BigDecimal', 'Long', 'Any', 'String', 'Long', 'BigDecimal', 'String', 'Boolean', 'Any']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readside literalDefaultScalaExpr and block-c-persistence nested container converters cover all type kinds', () => {
  const canonicalV2 = {
    system: 'wave10',
    context: 'vault',
    canonicalSha256: 'sha-wave10-vault',
    structures: {
      exactTypes: [{ name: 'Money', form: 'unit-decimal', scale: 2, units: ['USD'], amountField: 'amount', unitField: 'currency' }],
      valueObjects: [{ name: 'Tag', fields: [{ name: 'k', resolvedType: { kind: 'string' } }] }],
      aggregates: [
        {
          name: 'Vault',
          idField: 'vaultId',
          stateFields: [
            { name: 'vaultId', resolvedType: { kind: 'string' } },
            { name: 'seqOptInt', resolvedType: { kind: 'sequence', element: { kind: 'optional', element: { kind: 'int' } } } },
            { name: 'seqOptBool', resolvedType: { kind: 'sequence', element: { kind: 'optional', element: { kind: 'bool' } } } },
            { name: 'seqOptDec', resolvedType: { kind: 'sequence', element: { kind: 'optional', element: { kind: 'decimal', scale: 2 } } } },
            { name: 'seqOptNom', resolvedType: { kind: 'sequence', element: { kind: 'optional', element: { kind: 'record', typeName: 'Money' } } } },
            { name: 'optSeqDec', resolvedType: { kind: 'optional', element: { kind: 'sequence', element: { kind: 'decimal', scale: 2 } } } },
            { name: 'optSeqNom', resolvedType: { kind: 'optional', element: { kind: 'sequence', element: { kind: 'record', typeName: 'Tag' } } } },
            { name: 'mapSeqStr', resolvedType: { kind: 'map', value: { kind: 'sequence', element: { kind: 'string' } } } },
            { name: 'seqMapDec', resolvedType: { kind: 'sequence', element: { kind: 'map', value: { kind: 'decimal', scale: 2 } } } },
            { name: 'seqMapNom', resolvedType: { kind: 'sequence', element: { kind: 'map', value: { kind: 'record', typeName: 'Tag' } } } },
            { name: 'seqMapInt', resolvedType: { kind: 'sequence', element: { kind: 'map', value: { kind: 'int' } } } },
            { name: 'seqOptRawRec', resolvedType: { kind: 'sequence', element: { kind: 'optional', element: { kind: 'record', typeName: 'OpaqueRec' } } } },
            { name: 'seqOptUnknown', resolvedType: { kind: 'sequence', element: { kind: 'optional', element: { kind: 'custom-other' } } } },
            { name: 'optPrimDec', resolvedType: { kind: 'optional', element: { kind: 'decimal', scale: 2 } } },
            { name: 'sStr', resolvedType: { kind: 'string' }, defaultValue: 'v0' },
            { name: 'bTrue', resolvedType: { kind: 'bool' }, defaultValue: true },
            { name: 'bFalse', resolvedType: { kind: 'bool' }, defaultValue: false },
            { name: 'bStrTrue', resolvedType: { kind: 'bool' }, defaultValue: 'true' },
            { name: 'bStrFalse', resolvedType: { kind: 'bool' }, defaultValue: 'false' },
            { name: 'bStrBad', resolvedType: { kind: 'bool' }, defaultValue: 'maybe' },
            { name: 'iOk', resolvedType: { kind: 'int' }, defaultValue: '12.0' },
            { name: 'iBad', resolvedType: { kind: 'int' }, defaultValue: 'abc' },
            { name: 'dOk', resolvedType: { kind: 'decimal', scale: 2 }, defaultValue: '3.50' },
            { name: 'dBad', resolvedType: { kind: 'decimal', scale: 2 }, defaultValue: 'nan' },
            { name: 'oEmpty', resolvedType: { kind: 'optional', element: { kind: 'string' } }, defaultValue: '' },
            { name: 'oNone', resolvedType: { kind: 'optional', element: { kind: 'string' } }, defaultValue: 'None' },
            { name: 'oSome', resolvedType: { kind: 'optional', element: { kind: 'int' } }, defaultValue: 9 },
            { name: 'sFallback', resolvedType: { kind: 'sequence', element: { kind: 'string' } }, defaultValue: 'x' },
          ],
          commands: [{ name: 'Touch', parameters: [{ name: 'vaultId', resolvedType: { kind: 'string' } }] }],
          events: [{ name: 'Touched', fields: [{ name: 'vaultId', resolvedType: { kind: 'string' } }] }],
        },
      ],
      readModels: [
        {
          name: 'VaultDefaultsView',
          sourceAggregate: 'Vault',
          sourceEvents: ['Touched'],
          fields: [
            { name: 'vaultId', source: 'aggregateIdentity', resolvedType: { kind: 'string' } },
            { name: 'sStr', source: 'stateField:sStr', resolvedType: { kind: 'string' } },
            { name: 'bTrue', source: 'stateField:bTrue', resolvedType: { kind: 'bool' } },
            { name: 'bFalse', source: 'stateField:bFalse', resolvedType: { kind: 'bool' } },
            { name: 'bStrTrue', source: 'stateField:bStrTrue', resolvedType: { kind: 'bool' } },
            { name: 'bStrFalse', source: 'stateField:bStrFalse', resolvedType: { kind: 'bool' } },
            { name: 'bStrBad', source: 'stateField:bStrBad', resolvedType: { kind: 'bool' } },
            { name: 'iOk', source: 'stateField:iOk', resolvedType: { kind: 'int' } },
            { name: 'iBad', source: 'stateField:iBad', resolvedType: { kind: 'int' } },
            { name: 'dOk', source: 'stateField:dOk', resolvedType: { kind: 'decimal', scale: 2 } },
            { name: 'dBad', source: 'stateField:dBad', resolvedType: { kind: 'decimal', scale: 2 } },
            { name: 'oEmpty', source: 'stateField:oEmpty', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
            { name: 'oNone', source: 'stateField:oNone', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
            { name: 'oSome', source: 'stateField:oSome', resolvedType: { kind: 'optional', element: { kind: 'int' } } },
            { name: 'sFallback', source: 'stateField:sFallback', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
          ],
        },
      ],
    },
    behaviors: [],
    eventFolds: [],
  };

  const rs = emitV1ReadsideSuite(canonicalV2, { packageName: 'demo.vault' });
  const viewCode = Object.entries(rs.files).find(([p]) => p.endsWith('VaultDefaultsView.scala'))?.[1] ?? '';
  assert.match(viewCode, /iOk: Long = 12L/u);
  assert.match(viewCode, /dOk: BigDecimal = BigDecimal\("3\.50"\)/u);
  assert.match(viewCode, /oSome: Option\[Long\] = Some\(9L\)/u);

  const blockC = emitV1BlockC(canonicalV2, { packageName: 'demo.vault' });
  const convCode = Object.entries(blockC.files).find(([p]) => p.endsWith('VaultProtoConverters.scala'))?.[1] ?? '';
  assert.match(convCode, /encodeOptIntBoxPO/u);
  assert.match(convCode, /encodeOptBoolBoxPO/u);
  assert.match(convCode, /encodeOptDecimalBoxPO/u);
  assert.match(convCode, /encodeOptMoneyBoxPO/u);
  assert.match(convCode, /encodeSeqDecimalBoxPO/u);
  assert.match(convCode, /encodeSeqTagBoxPO/u);
  assert.match(convCode, /encodeMapDecimalBoxPO/u);
  assert.match(convCode, /encodeMapTagBoxPO/u);
  assert.match(convCode, /encodeMapIntBoxPO/u);
});

test('EARS smt-solver, cli directory walk & human rendering, and test-ir outcome summaries cover all branches', () => {
  const missingZ3 = runSmtJob('(check-sat)', { solver: '__nonexistent_smt_bin__', timeoutSec: 1 });
  assert.equal(missingZ3.status, 'error');
  assert.equal(missingZ3.missingBinary, true);

  const missingCvc5 = runSmtJob('(check-sat)', { solver: 'cvc5', timeoutSec: 1 });
  assert.ok(['error', 'sat', 'unsat', 'unknown', 'timeout'].includes(missingCvc5.status));

  const satRes = runSmtJob('(set-logic QF_LIA)(declare-const x Int)(assert (> x 0))(check-sat)(get-model)', { solver: 'z3', timeoutSec: 2 });
  assert.equal(satRes.status, 'sat');

  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-wave10-earscli-'));
  try {
    mkdirSync(join(dir, 'sub'), { recursive: true });
    const validEars = [
      'slice Counter.Inc',
      '',
      'rules:',
      '  [R1] IF amount <= 0 THEN SHALL reject request with INVALID_AMOUNT',
      '  [R2] WHEN Inc AND amount > 0 SHALL emit Incremented',
    ].join('\n');
    writeFileSync(join(dir, 'sub', 'counter.ears'), validEars, 'utf8');
    writeFileSync(join(dir, 'sub', 'counter.zh.ears'), validEars, 'utf8');
    writeFileSync(join(dir, 'sub', 'readme.txt'), 'ignore', 'utf8');

    const batchNoZh = checkSpecCli(['--in', dir, '--format', 'human']);
    assert.equal(batchNoZh.count, 1);
    const batchWithZh = checkSpecCli(['--in', dir, '--include-zh']);
    assert.equal(batchWithZh.count, 2);

    const human = renderCheckSpecHuman({
      results: [
        {
          passed: true,
          target: 'Counter.Inc',
          theory: { logic: 'QF_LIA' },
          canonicalSha256: 'abcdef1234567890',
          diagnostics: [{ severity: 'warning', code: 'W1', message: 'warn msg' }],
          smt: { clarificationCards: [{ markdown: '### Card 1' }] },
        },
        {
          passed: false,
          target: 'Counter.Dec',
          theory: { logic: 'QF_LIA' },
          canonicalSha256: '1234567890abcdef',
          diagnostics: [{ severity: 'error', code: 'E1', message: 'err msg' }],
          smt: null,
        },
      ],
    });
    assert.match(human, /\[PASS\] Counter\.Inc/u);
    assert.match(human, /\[FAIL\] Counter\.Dec/u);
    assert.match(human, /### Card 1/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const testIr = buildTestIr(
    {
      kind: 'story',
      layer: 'application',
      target: 'all_actions',
      hitPolicy: 'FIRST_HIT',
      sourceFile: 'truth/all_actions.ears',
      canonicalSha256: 'sha-all-actions',
      theory: { tier: 'L1', logic: 'QF_LIA' },
      rules: [
        {
          id: 'R_ALL',
          command: 'Op',
          post: [],
          actions: [
            { kind: 'reject', modality: 'SHALL', code: 'E' },
            { kind: 'emit', modality: 'SHALL', event: 'Ev' },
            { kind: 'transition', modality: 'SHALL', value: { value: 'DONE' } },
            { kind: 'succeed-empty', modality: 'SHALL' },
            { kind: 'keep', modality: 'SHALL' },
            { kind: 'pin', modality: 'SHALL', artifact: 'art' },
            { kind: 'dispatch', modality: 'SHALL_NOT', target: 'Agg.Cmd' },
            { kind: 'respond', modality: 'SHALL', response: 'Resp' },
            { kind: 'expose', modality: 'SHALL', view: 'View' },
            { kind: 'custom-action', modality: 'SHALL' },
          ],
        },
      ],
    },
    { witnesses: [{ ruleId: 'R_ALL', scalars: {} }], bmc: [] },
  );
  assert.match(testIr.scenarios[0].examples[0].outcome, /forbid dispatch Agg\.Cmd/u);
  assert.match(testIr.scenarios[0].examples[0].outcome, /expose View/u);
  assert.match(testIr.scenarios[0].examples[0].outcome, /custom-action/u);
});

test('baseline-v2, adopt-v2, prd-coverage, runtime-profile, lineage, verify-gate, typescript compileValTs, and CLI help cover remaining hotspots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-wave10-misc-'));
  try {
    // 1. baseline-v2::readSourceLine
    writeFileSync(join(dir, 'sample.scala'), 'line1\n  val bad = 123  \nline3\n', 'utf8');
    const debt = collectRatchetableDebt({
      rootDir: dir,
      onionViolations: [
        { file: 'sample.scala', line: 2, rule: 'ONION_DIP', message: 'bad import' },
        { file: 'missing.scala', line: 1, rule: 'ONION_DIP', message: 'missing' },
        { file: 'sample.scala', line: 0, rule: 'ONION_DIP', message: 'bad line' },
      ],
    });
    assert.equal(debt.length, 3);
    assert.equal(debt.find(d => d.snippet === 'val bad = 123')?.code, 'ONION_DIP');

    // 2. adopt-v2::renderAdoptV2Human
    const humanWithHints = renderAdoptV2Human({
      system: 'sys',
      context: 'ctx',
      targets: ['scala'],
      governedRoots: ['app'],
      registeredFiles: 2,
      manifestFile: join(dir, 'm.json'),
      frozenDebtCount: 1,
      frozenDebtByStage: { onion: 1 },
      baselineFile: join(dir, 'b.json'),
      projectFile: join(dir, 'p.yaml'),
      rootDir: dir,
      sbtMountHint: ['Compile / unmanagedSourceDirectories += baseDirectory.value / "generated-scaffold/scala"'],
    });
    assert.match(humanWithHints, /build\.sbt hint/u);
    const humanNoHints = renderAdoptV2Human({
      system: 'sys',
      context: 'ctx',
      governedRoots: ['app'],
      registeredFiles: 0,
      manifestFile: join(dir, 'm.json'),
      frozenDebtCount: 0,
      baselineFile: join(dir, 'b.json'),
      projectFile: join(dir, 'p.yaml'),
      rootDir: dir,
    });
    assert.match(humanNoHints, /none/u);

    // 3. prd-coverage::normalizeRanges
    const prdPath = join(dir, 'prd.md');
    writeFileSync(prdPath, '# Title\nReq line 2\nReq line 3\nReq line 4\n', 'utf8');
    const prdRes = evaluatePrdCoverage({
      projectRoot: dir,
      structures: {
        prdRequirements: {
          sourceFile: 'prd.md',
          nonRequirementLines: [[2, 2], [4, 2], [0, 1], [1.5, 2], [1], 'bad'],
          items: [{ id: 'PRD-1', disposition: 'covered', lineRange: [3, 3], summary: 'req 3' }],
        },
        aggregates: [{ name: 'A', prdRefs: ['PRD-1'], commands: [], events: [] }],
      },
      behaviors: [],
    });
    assert.equal(prdRes.report.counts.coveredSubstantiveLines, 2);

    // 4. runtime-profile::parseMavenCoordinate
    assert.equal(parseMavenCoordinate(null), null);
    assert.equal(parseMavenCoordinate('only:two'), null);
    assert.equal(parseMavenCoordinate('BAD_ORG:art:1.0.0'), null);
    assert.deepEqual(parseMavenCoordinate('com.example:my-lib_2.13:1.2.3'), {
      organization: 'com.example',
      artifact: 'my-lib',
      scalaBinaryVersion: '2.13',
      version: '1.2.3',
    });
    assert.deepEqual(parseMavenCoordinate('com.example:my-lib:1.2.3'), {
      organization: 'com.example',
      artifact: 'my-lib',
      scalaBinaryVersion: null,
      version: '1.2.3',
    });
    assert.equal(parseMavenCoordinate('com.example:BAD_ART:1.2.3'), null);

    // 5. lineage::verifyAssignmentAgainstEvent (map index type mismatch + RHS type mismatch)
    const linRes = verifyV2DataLineage(
      [
        {
          kind: 'slice',
          layer: 'domain',
          target: 'Ledger.Update',
          rules: [
            {
              id: 'R_BAD',
              command: 'Update',
              actions: [{ kind: 'emit', modality: 'SHALL', event: 'Updated' }],
              post: [
                { target: { segments: ['state', 'balances'], index: { kind: 'var', name: 'k' } }, value: { kind: 'var', name: 'v' } },
                { target: { segments: ['state', 'flag'] }, value: { kind: 'var', name: 'v' } },
              ],
            },
          ],
        },
      ],
      {
        aggregates: [
          {
            name: 'Ledger',
            aliases: ['state'],
            stateFields: [
              { name: 'balances', resolvedType: { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } } },
              { name: 'flag', resolvedType: { kind: 'bool' } },
            ],
            commands: [
              {
                name: 'Update',
                parameters: [
                  { name: 'k', resolvedType: { kind: 'string' } },
                  { name: 'v', resolvedType: { kind: 'int' } },
                ],
              },
            ],
            events: [
              {
                name: 'Updated',
                fields: [
                  { name: 'k', resolvedType: { kind: 'int' } },
                  { name: 'v', resolvedType: { kind: 'string' } },
                ],
              },
            ],
          },
        ],
      },
    );
    const mismatches = linRes.diagnostics.filter(d => d.code === 'V2_POST_EVENT_TYPE_MISMATCH');
    assert.ok(mismatches.length >= 2);

    // 6. verify-gate::resolveScalaTestClasspath
    const dummyJar = join(dir, 'dummy.jar');
    writeFileSync(dummyJar, '', 'utf8');
    assert.equal(resolveScalaTestClasspath({ scalaClasspath: join(dir, 'nope.jar') }).source, 'explicit-missing');
    assert.equal(resolveScalaTestClasspath({ scalaClasspath: dummyJar }).source, 'flag');
    assert.equal(resolveScalaTestClasspath({ env: { COARISING_SCALA_CP: dummyJar } }).source, 'env');
    assert.equal(resolveScalaTestClasspath({ env: {}, homeDir: dir, scalaBinaryVersion: '2.13' }).source, 'not-found');
    const m2Base = join(dir, '.m2/repository/org');
    mkdirSync(join(m2Base, 'scalatest/scalatest-funsuite_2.12/3.2.19'), { recursive: true });
    mkdirSync(join(m2Base, 'scalatest/scalatest-core_2.12/3.2.19'), { recursive: true });
    mkdirSync(join(m2Base, 'scalactic/scalactic_2.12/3.2.19'), { recursive: true });
    writeFileSync(join(m2Base, 'scalatest/scalatest-funsuite_2.12/3.2.19/scalatest-funsuite_2.12-3.2.19.jar'), '', 'utf8');
    writeFileSync(join(m2Base, 'scalatest/scalatest-core_2.12/3.2.19/scalatest-core_2.12-3.2.19.jar'), '', 'utf8');
    writeFileSync(join(m2Base, 'scalactic/scalactic_2.12/3.2.19/scalactic_2.12-3.2.19.jar'), '', 'utf8');
    const cached = resolveScalaTestClasspath({ env: {}, homeDir: dir, scalaBinaryVersion: '2.12' });
    assert.ok(cached.source.startsWith('cache:'));
    assert.equal(cached.jars.length, 3);

    // 7. typescript.mjs::compileValTs extra branches (undefined expr, count call, decimal arith -> decFormat, var without prefix)
    typescriptCodegenPlugin.generate({
      system: 'wave10',
      context: 'tsval',
      canonicalSha256: 'sha-tsval',
      structures: {
        exactTypes: [],
        valueObjects: [],
        readModels: [],
        aggregates: [
          {
            name: 'Item',
            aliases: ['state'],
            stateFields: [
              { name: 'tags', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
              { name: 'price', resolvedType: { kind: 'decimal', scale: 2 } },
              { name: 'raw', resolvedType: { kind: 'string' } },
            ],
            commands: [{ name: 'Check', parameters: [{ name: 'x', resolvedType: { kind: 'decimal', scale: 2 } }] }],
            events: [{ name: 'Checked', fields: [{ name: 'x', resolvedType: { kind: 'decimal', scale: 2 } }] }],
          },
        ],
        ports: [],
        stories: [],
      },
      behaviors: [
        {
          kind: 'slice',
          layer: 'domain',
          target: 'Item.Check',
          theory: { tier: 'L1', logic: 'QF_LRA', codegenChannel: 'direct-l1' },
          axioms: [
            {
              id: 'AX_FREE_VAR',
              kind: 'invariant',
              expr: {
                kind: 'compare',
                op: '==',
                left: { kind: 'call', name: 'count', args: [{ kind: 'var', name: 'freeCol' }] },
                right: { kind: 'number', value: '0', scale: 0 },
              },
            },
          ],
          eventPropagations: [],
          rules: [
            {
              id: 'R1',
              command: 'Check',
              guard: { kind: 'boolean', value: false },
              actions: [{ kind: 'emit', modality: 'SHALL', event: 'Checked' }],
            },
          ],
        },
      ],
      eventFolds: [
        {
          aggregate: 'Item',
          event: 'Checked',
          assignments: [
            { target: { segments: ['state', 'raw'] }, value: { kind: 'arith', op: '+', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '1.00', scale: 2 } } },
            { target: { segments: ['state', 'raw'] }, value: null },
          ],
        },
      ],
    }, { outDir: dir });
    const tsBeh = readFileSync(join(dir, 'generated-scaffold/ts/item.behavior.ts'), 'utf8');
    assert.match(tsBeh, /decFormat\(decAdd/u);
    assert.match(tsBeh, /raw: undefined/u);

    // 8. bin/truthsrc.js::help (all branches: no arg, valid command, unknown command)
    const cliPath = join(REPO_ROOT, 'bin/truthsrc.js');
    const hAll = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
    assert.equal(hAll.status, 0);
    assert.match(hAll.stdout, /truthsrc/u);
    const hOne = spawnSync(process.execPath, [cliPath, 'help', 'check-v2'], { encoding: 'utf8' });
    assert.equal(hOne.status, 0);
    assert.match(hOne.stdout, /check-v2/u);
    const hBad = spawnSync(process.execPath, [cliPath, 'help', 'no-such-cmd'], { encoding: 'utf8' });
    assert.equal(hBad.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone CI CRAP coverage: appendBridgeNominalConverters, normalizePipelineStage, and generateL2ClozeParamsAndSkeleton', () => {
  // 1. interfaces-authz-play.mjs::appendBridgeNominalConverters (unit-decimal custom/default, scalar exact, VO with all field kinds)
  const bridgeCanonical = {
    system: 'wave10ci',
    context: 'core',
    canonicalSha256: 'sha-wave10-ci-bridge',
    structures: {
      exactTypes: [
        { name: 'Money', form: 'unit-decimal', scale: 2, units: ['USD'], amountField: 'amt', unitField: 'ccy' },
        { name: 'DefaultMoney', form: 'unit-decimal', scale: 2 },
        { name: 'Rate', form: 'decimal', scale: 4 },
      ],
      valueObjects: [
        {
          name: 'FilterVo',
          fields: [
            { name: 'limit', type: 'Int', resolvedType: { kind: 'int' } },
            { name: 'ratio', type: 'Decimal', resolvedType: { kind: 'decimal', scale: 2 } },
            { name: 'active', type: 'Bool', resolvedType: { kind: 'bool' } },
            { name: 'label', type: 'String', resolvedType: { kind: 'string' } },
          ],
        },
      ],
      externContracts: [
        {
          name: 'quoteGateway',
          port: 'QuoteGateway',
          params: [
            { name: 'price', resolvedType: { kind: 'record', typeName: 'Money' } },
            { name: 'fallbackPrice', resolvedType: { kind: 'record', typeName: 'DefaultMoney' } },
            { name: 'rate', resolvedType: { kind: 'record', typeName: 'Rate' } },
            { name: 'filter', resolvedType: { kind: 'record', typeName: 'FilterVo' } },
          ],
          returns: { kind: 'bool' },
        },
      ],
      aggregates: [],
      ports: [{ name: 'QuotePort', operations: [{ name: 'fetch', parameters: [] }] }],
      stories: [{ name: 'QuoteStory', ports: ['QuotePort'] }],
    },
    behaviors: [
      {
        kind: 'story',
        layer: 'application',
        target: 'QuoteStory',
        externs: [{ name: 'quoteGateway', params: ['price', 'fallbackPrice', 'rate', 'filter'] }],
        rules: [{ id: 'R1', command: 'QuotePort.fetch', actions: [{ kind: 'succeed-empty', modality: 'SHALL' }] }],
      },
    ],
  };
  const bridgeOut = emitStrictInterfacesAndAuthz(bridgeCanonical, 'demo.bridge', 'com.example.common');
  const connectorSrc = Object.entries(bridgeOut.files).find(([k]) => k.endsWith('ConnectorBackedOutboundConnectors.scala'))?.[1] ?? '';
  assert.match(connectorSrc, /private def toMoney\(v: Any\): Money =/u);
  assert.match(connectorSrc, /private def toDefaultMoney\(v: Any\): DefaultMoney =/u);
  assert.match(connectorSrc, /private def toRate\(v: Any\): Rate =/u);
  assert.match(connectorSrc, /private def toFilterVo\(v: Any\): FilterVo =/u);

  // 2. orchestration.mjs::normalizePipelineStage (string stage, rich object stage, compensate alias, fallback defaults)
  const pipelines = derivePipelineSpecs({
    structures: {
      pipelines: [
        {
          id: 'settle_flow',
          name: 'SettleFlow',
          stages: [
            'Validate',
            {
              id: 'charge_step',
              name: 'ChargeStep',
              target: 'Billing.Charge',
              invokeSaga: 'ChargeSaga',
              command: 'Charge',
              compensation: 'Refund',
              outcomes: { ok: 'next' },
            },
            {
              compensate: 'Rollback',
            },
          ],
        },
      ],
    },
  });
  assert.equal(pipelines.length, 1);
  assert.equal(pipelines[0].steps[0].id, 'Validate');
  assert.equal(pipelines[0].steps[0].name, 'Validate');
  assert.equal(pipelines[0].steps[1].invokeSaga, 'ChargeSaga');
  assert.equal(pipelines[0].steps[1].compensation, 'Refund');
  assert.equal(pipelines[0].steps[2].id, 'stage_3');
  assert.equal(pipelines[0].steps[2].name, 'Stage3');
  assert.equal(pipelines[0].steps[2].compensation, 'Rollback');

  // 3. scala-domain.mjs::generateL2ClozeParamsAndSkeleton (single-command InvariantRule + multi-command object)
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-wave10-l2-'));
  try {
    const l2Canonical = {
      system: 'wave10l2',
      context: 'core',
      canonicalSha256: 'sha-wave10-l2',
      structures: {
        exactTypes: [],
        valueObjects: [],
        aggregates: [
          {
            name: 'Ledger',
            idField: 'ledgerId',
            stateFields: [{ name: 'balance', resolvedType: { kind: 'int' } }],
            commands: [
              { name: 'AuditOne', parameters: [{ name: 'amount', resolvedType: { kind: 'int' } }], produces: ['Audited'] },
              { name: 'BatchA', parameters: [{ name: 'code', resolvedType: { kind: 'string' } }], produces: ['Audited'] },
              { name: 'BatchB', parameters: [{ name: 'flag', resolvedType: { kind: 'bool' } }], produces: ['Audited'] },
            ],
            events: [{ name: 'Audited', fields: [] }],
          },
        ],
        ports: [],
        stories: [],
      },
      behaviors: [
        {
          kind: 'slice',
          layer: 'domain',
          target: 'Ledger.AuditOne',
          theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
          rules: [{ id: 'R_ONE', command: 'AuditOne', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Audited' }] }],
        },
        {
          kind: 'slice',
          layer: 'domain',
          target: 'Ledger.BatchOps',
          theory: { tier: 'L2', logic: 'QF_UF', codegenChannel: 'cloze-tdd' },
          rules: [
            { id: 'R_A', command: 'BatchA', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Audited' }] },
            { id: 'R_B', command: 'BatchB', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Audited' }] },
          ],
        },
      ],
      eventFolds: [],
    };
    scalaStrictCodegenPlugin.generate(l2Canonical, { outDir: dir, packageName: 'demo.l2' });
    const singleImpl = readFileSync(join(dir, 'handwritten/scala/demo/l2/domain/services/impl/LedgerAuditOneImpl.scala'), 'utf8');
    const multiImpl = readFileSync(join(dir, 'handwritten/scala/demo/l2/domain/services/impl/LedgerBatchOpsImpl.scala'), 'utf8');
    assert.match(singleImpl, /object LedgerAuditOneImpl extends InvariantRule\[Event, State, AuditOneParams\]/u);
    assert.match(multiImpl, /object LedgerBatchOpsImpl \{/u);
    assert.match(multiImpl, /def apply\(state: State, p: BatchAParams\)/u);
    assert.match(multiImpl, /def apply\(state: State, p: BatchBParams\)/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
