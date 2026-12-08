// Fast (<1s, Phase 1) surgical unit tests for Ring 0 field-level truth completeness &
// refactored internal modules to maintain >85% incremental JS mutation kill rate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { auditInputAndExternLineage } from '../lib/v2/lineage/_internal/input-and-extern-lineage.mjs';
import { collectReadModelConsumers } from '../lib/v2/lineage/_internal/readmodel-consumers.mjs';
import {
  buildNestedStateLeafIndex,
  collectDeepExprPaths,
  createNestedLineageTracker,
  markNestedPathAccess,
} from '../lib/v2/lineage/_internal/nested-field-lineage.mjs';
import {
  validateEventFieldSource,
  validateStateFieldSource,
} from '../lib/v2/structure-loader/_internal/readmodel-source-check.mjs';
import { buildEventPropagations, collectExprPathRoots, verifyV2DataLineage } from '../lib/v2/lineage.mjs';
import {
  buildCompletenessReportV2,
  renderCompletenessHumanV2,
  renderCompletenessMarkdownV2,
} from '../lib/v2/completeness.mjs';

test('auditInputAndExternLineage: exact branch coverage across actions, authz, queryPort, dispatches, waivers, and extern AST shapes', () => {
  const diagnostics = [];
  const pushDiag = (list, d) => list.push(d);
  const audit = {
    diagnostics,
    waivers: [],
    unusedCommandParameters: [],
    unusedPortParameters: [],
    unusedExternOutputs: [],
  };
  const structures = {
    valueObjects: [{
      name: 'QuoteRes',
      fields: [
        { name: 'ok', resolvedType: { kind: 'bool' } },
        { name: 'rate', resolvedType: { kind: 'int' } },
        { name: 'viaAction', resolvedType: { kind: 'string' } },
        { name: 'waivedOut', resolvedType: { kind: 'string' }, waiveLineage: { reason: 'audit-only', note: 'kept-for-log' } },
        { name: 'deadOut', resolvedType: { kind: 'string' } },
      ],
    }],
    aggregates: [{
      name: 'FundOrder',
      idField: 'fundOrderKey',
      aliases: ['ord', 'state'],
      commands: [
        { name: 'NoParams', parameters: [] },
        { name: 'NoRules', parameters: [{ name: 'ignored' }] },
        {
          name: 'Execute',
          parameters: [
            { name: 'fromGuard' },
            { name: 'fromPostVal' },
            { name: 'fromPostIdx' },
            { name: 'fromProp' },
            { name: 'fromActionExpr' },
            { name: 'fromActionVal' },
            { name: 'fromActionConstraint' },
            { name: 'fromPinInput' },
            { name: 'fromSupplyField' },
            { name: 'waivedCmd', waiveLineage: { reason: 'transient-input', note: 'cmd-note' } },
            { name: 'deadCmd' },
          ],
        },
      ],
    }],
    readModels: [{
      name: 'fund-order-view',
      sourceAggregate: 'FundOrder',
      fields: [{ name: 'viewFilter' }],
    }],
    ports: [
      {
        name: 'OrderPortal',
        callerContract: { idempotencyKey: '(portIdemKey)' },
        operations: [
          { name: 'noParams', parameters: [] },
          { name: 'noStory', parameters: [{ name: 'ignored' }] },
          {
            name: 'submit',
            authz: {
              contextParams: ['ctxP'],
              bindPrincipal: ['bpStr', { param: 'bpObj' }],
              resource: { ownerField: 'ownerP', idParam: 'resIdP', tenantField: 'tenantP' },
            },
            parameters: [
              { name: 'portIdemKey' },
              { name: 'storyIdemKey' },
              { name: 'ctxP' },
              { name: 'bpStr' },
              { name: 'bpObj' },
              { name: 'ownerP' },
              { name: 'resIdP' },
              { name: 'tenantP' },
              { name: 'guardP' },
              { name: 'pinP' },
              { name: 'entityAliasP' },
              { name: 'dispatchPropP' },
              { name: 'waivedPort', waiveLineage: { reason: 'cloze-consumed', note: 'port-note' } },
              { name: 'deadPort' },
            ],
          },
        ],
      },
      {
        name: 'OrderQueryPort',
        operations: [{
          name: 'find',
          returns: 'fund-order-view',
          returnsResolvedType: { kind: 'read-model', typeName: 'fund-order-view' },
          parameters: [
            { name: 'viewFilter' },
            { name: 'id' },
            { name: 'entityId' },
            { name: 'fundOrderKey' },
            { name: 'fundOrderId' },
            { name: 'orderId' },
            { name: 'deadQueryParam' },
          ],
        }],
      },
    ],
    stories: [
      { name: 'SubmitStory', callerContract: { idempotencyKey: '(storyIdemKey)' } },
      { name: 'QueryStory', queryPort: 'OrderQueryPort', views: ['fund-order-view'] },
    ],
    externContracts: [
      { name: 'atomicMoney', returnsResolvedType: { kind: 'record', exactForm: 'unit-decimal', fields: { amount: { kind: 'decimal' } } } },
      { name: 'unusedExt', returnsResolvedType: { kind: 'record', typeName: 'QuoteRes', fields: { x: { kind: 'string' } } } },
      {
        name: 'quote',
        returnsResolvedType: {
          kind: 'record',
          typeName: 'QuoteRes',
          fields: {
            ok: { kind: 'bool' },
            rate: { kind: 'int' },
            viaAction: { kind: 'string' },
            waivedOut: { kind: 'string' },
            deadOut: { kind: 'string' },
          },
        },
      },
    ],
  };
  const behaviors = [
    {
      kind: 'slice',
      layer: 'domain',
      target: 'OtherAgg.Execute',
      rules: [{ command: 'Execute', guard: { kind: 'var', name: 'deadCmd' }, post: [], actions: [] }],
      eventPropagations: [{ command: 'Execute', bindings: [{ paramName: 'deadCmd' }] }],
    },
    {
      kind: 'slice',
      layer: 'domain',
      target: 'FundOrder.Execute',
      eventPropagations: [
        { command: 'OtherCmd', bindings: [{ paramName: 'deadCmd' }] },
        { command: 'Execute', bindings: [{ paramName: 'fromProp' }, { paramName: null }] },
      ],
      rules: [{
        command: 'Execute',
        guard: { kind: 'binary', left: { kind: 'var', name: 'fromGuard' }, right: { kind: 'member', object: { kind: 'var', name: 'ord' }, field: 'deadCmd' } },
        post: [{
          target: { segments: ['ord', 'map'], index: { kind: 'var', name: 'fromPostIdx' } },
          value: { kind: 'var', name: 'fromPostVal' },
        }],
        actions: [
          { kind: 'keep', expr: { kind: 'var', name: 'fromActionExpr' } },
          { kind: 'transition', value: { kind: 'var', name: 'fromActionVal' } },
          { kind: 'respond', constraint: { kind: 'var', name: 'fromActionConstraint' } },
          { kind: 'pin', inputs: ['fromPinInput'] },
          { kind: 'supply', fields: ['fromSupplyField'] },
        ],
      }],
    },
    {
      kind: 'story',
      layer: 'application',
      target: 'SubmitStory',
      externs: [{ name: 'otherExt' }, { name: 'quote' }],
      rules: [
        { command: 'OrderPortal.otherOp', guard: { kind: 'var', name: 'deadPort' }, actions: [] },
        {
          command: 'OrderPortal.submit',
          guard: {
            kind: 'binary',
            left: { kind: 'binary', left: { kind: 'var', name: 'guardP' }, right: { kind: 'member', object: { kind: 'var', name: 'someObj' }, field: 'deadOut' } },
            right: { kind: 'member', object: { kind: 'extern-ref', index: 1, args: [] }, field: 'ok' },
          },
          actions: [
            { kind: 'pin', inputs: ['pinP'] },
            { kind: 'keep', expr: { kind: 'member', object: { kind: 'extern-ref', index: 0, args: [] }, field: 'deadOut' } },
            { kind: 'respond', constraint: { kind: 'member', object: { kind: 'call', name: 'quote', args: [] }, field: 'viaAction' } },
          ],
        },
      ],
    },
    {
      kind: 'story',
      layer: 'application',
      target: 'QueryStory',
      externs: [],
      rules: [{ command: 'OrderQueryPort.find', guard: null, actions: [] }],
    },
  ];
  const dispatches = [
    {
      trigger: 'OrderPortal.submit',
      entityIdBinding: { field: 'fundOrderKey', matchedInput: 'entityAliasP', source: '@ALIAS' },
      bindings: [
        { param: 'dispatchPropP', source: '@PROPAGATED' },
        { param: 'rate', source: '@FROM_EXTERN', extern: 'quote.rate' },
        { param: 'other', source: '@FROM_EXTERN', extern: 'otherExt.deadOut' },
        { param: 'deadPort', source: 'unbound' },
      ],
    },
    {
      trigger: 'OrderPortal.submit',
      entityIdBinding: null,
      bindings: [],
    },
    {
      trigger: 'OrderPortal.otherOp',
      entityIdBinding: { field: 'deadPort', source: '@PROPAGATED' },
      bindings: [{ param: 'deadPort', source: '@PROPAGATED' }],
    },
  ];

  auditInputAndExternLineage({ behaviors, structures, dispatches, audit, collectRoots: collectExprPathRoots, pushDiag });

  assert.deepEqual(audit.unusedCommandParameters, ['FundOrder.Execute.deadCmd']);
  assert.deepEqual(audit.unusedPortParameters, ['OrderPortal.submit.deadPort', 'OrderQueryPort.find.deadQueryParam']);
  assert.deepEqual(audit.unusedExternOutputs, ['quote.deadOut']);
  assert.deepEqual(audit.waivers, [
    { target: 'FundOrder.Execute.waivedCmd', kind: 'command-param', reason: 'transient-input', note: 'cmd-note' },
    { target: 'OrderPortal.submit.waivedPort', kind: 'port-param', reason: 'cloze-consumed', note: 'port-note' },
    { target: 'quote.waivedOut', kind: 'extern-output', reason: 'audit-only', note: 'kept-for-log' },
  ]);
  assert.equal(diagnostics.length, 4);
  assert.deepEqual(diagnostics.map(d => d.code), [
    'V2_LINEAGE_UNUSED_COMMAND_PARAM',
    'V2_LINEAGE_UNUSED_PORT_PARAM',
    'V2_LINEAGE_UNUSED_PORT_PARAM',
    'V2_LINEAGE_UNUSED_EXTERN_OUTPUT',
  ]);
  assert.equal(diagnostics[0].target, 'FundOrder.Execute');
  assert.equal(diagnostics[1].target, 'OrderPortal.submit');
  assert.equal(diagnostics[3].target, 'quote');
});

test('collectReadModelConsumers: covers qualified/unqualified/fallback eventField:, sibling propagation, stateField:, and derived examples', () => {
  const aggregates = [
    {
      name: 'Order',
      stateFields: [{ name: 'meta', resolvedType: { kind: 'record', typeName: 'Meta', fields: { tag: { kind: 'string' }, code: { kind: 'string' } } } }],
      events: [
        { name: 'Placed', fields: [{ name: 'payload', resolvedType: { kind: 'record', typeName: 'P', fields: { a: { kind: 'string' }, b: { kind: 'string' } } } }, { name: 'shared', resolvedType: { kind: 'string' } }] },
        { name: 'Updated', fields: [{ name: 'shared', resolvedType: { kind: 'string' } }] },
      ],
    },
    {
      name: 'Other',
      stateFields: [],
      events: [{ name: 'Pinged', fields: [{ name: 'x', resolvedType: { kind: 'string' } }] }],
    },
  ];
  const aggMap = new Map(aggregates.map(a => [a.name, a]));
  const nestedEvents = [];
  const nestedStates = [];
  const state = {
    consumedEventFields: new Set(),
    readStateFields: new Set(),
    nested: {
      recordEventPathConsumed: (evKey, segs) => nestedEvents.push(`${evKey}:${segs.join('.')}`),
      recordStatePathRead: (agg, segs) => nestedStates.push(`${agg}:${segs.join('.')}`),
    },
  };
  const structures = {
    aggregates,
    readModels: [
      {
        name: 'rm1',
        sourceAggregate: 'Order',
        sourceEvents: ['Placed', 'Order.Updated', ''],
        fields: [
          { name: 'f0' },
          { name: 'f1', source: 'eventField:Order.Placed.payload.a' },
          { name: 'f2', source: 'eventField:Placed.shared' },
          { name: 'f3', source: 'stateField:Order.meta.tag' },
          { name: 'f4', source: 'stateField:meta.code' },
          { name: 'f5', source: 'derived:sum', examples: [{ event: 'Pinged', eventFields: { x: '1' } }, { event: 'MissingEv', eventFields: { z: '1' } }] },
          { name: 'f6', source: 'derived', examples: [{ event: 'Order.Updated', eventFields: { shared: 'v' } }] },
        ],
      },
      {
        name: 'rm2',
        sourceAggregate: null,
        sourceEvents: ['Pinged'],
        fields: [
          { name: 'g1', source: 'eventField:Pinged.x' },
          { name: 'g2', source: 'stateField:NoSuchAgg.meta' },
        ],
      },
    ],
  };

  collectReadModelConsumers(structures, aggMap, state);

  assert.ok(state.consumedEventFields.has('Order.Placed.payload'));
  assert.ok(state.consumedEventFields.has('Order.Placed.shared'));
  assert.ok(state.consumedEventFields.has('Order.Updated.shared'));
  assert.ok(state.consumedEventFields.has('Other.Pinged.x'));
  assert.ok(state.readStateFields.has('Order.meta'));
  assert.ok(nestedEvents.includes('Order.Placed:payload.a'));
  assert.ok(nestedEvents.includes('Order.Updated:shared'));
  assert.ok(nestedEvents.includes('Other.Pinged:x'));
  assert.deepEqual(nestedStates, ['Order:meta.tag', 'Order:meta.code']);
});

test('readmodel-source-check: covers all valid & error branches for nested eventField: and stateField:', () => {
  const agg = {
    name: 'Invoice',
    stateFields: [{
      name: 'meta',
      resolvedType: { kind: 'optional', element: { kind: 'record', typeName: 'Meta', fields: { version: { kind: 'int' } } } },
    }],
    events: [{
      name: 'Cancelled',
      fields: [{
        name: 'meta',
        resolvedType: { kind: 'record', typeName: 'Meta', fields: { version: { kind: 'int' } } },
      }],
    }],
  };
  const aggByName = new Map([['Invoice', agg]]);
  const resolveEvFields = (_a, e) => e.fields;
  const runEv = (src, fieldType = { kind: 'int' }, sourceAgg = agg) => {
    const diagnostics = [];
    validateEventFieldSource({ name: 'rm' }, { name: 'f', resolvedType: fieldType }, src, { diagnostics, file: 'f.yaml', sourceAgg, aggByName }, resolveEvFields);
    return diagnostics;
  };
  const runSt = (src, fieldType = { kind: 'int' }, sourceAgg = agg) => {
    const diagnostics = [];
    validateStateFieldSource({ name: 'rm' }, { name: 'f', resolvedType: fieldType }, src, { diagnostics, file: 'f.yaml', sourceAgg, aggByName });
    return diagnostics;
  };

  assert.equal(runEv('eventField:Invoice.Cancelled.meta.version').length, 0);
  assert.equal(runEv('eventField:Cancelled.meta.version').length, 0);
  assert.equal(runEv('eventField:Cancelled.meta.version', { kind: 'int' }, null).length, 0);
  assert.equal(runEv('eventField:OnlyOne')[0].code, 'V2_READMODEL_INVALID_SOURCE');
  assert.equal(runEv('eventField:A..b')[0].code, 'V2_READMODEL_INVALID_SOURCE');
  assert.equal(runEv('eventField:BadAgg.BadEv.f')[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_EVENT');
  assert.match(runEv('eventField:BadAgg.BadEv.f')[0].message, /BadAgg\.BadEv/u);
  assert.equal(runEv('eventField:BadEv.f')[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_EVENT');
  assert.equal(runEv('eventField:Cancelled.missing')[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD');
  assert.equal(runEv('eventField:Cancelled.meta.missing')[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD');
  assert.match(runEv('eventField:Cancelled.meta.missing')[0].message, /no member "missing"/u);
  assert.equal(runEv('eventField:Cancelled.meta.version', { kind: 'string' })[0].code, 'V2_READMODEL_FIELD_TYPE_MISMATCH');

  assert.equal(runSt('stateField:Invoice.meta.version').length, 0);
  assert.equal(runSt('stateField:meta.version').length, 0);
  assert.equal(runSt('stateField:')[0].code, 'V2_READMODEL_INVALID_SOURCE');
  assert.equal(runSt('stateField:Invoice..version')[0].code, 'V2_READMODEL_INVALID_SOURCE');
  assert.equal(runSt('stateField:BadAgg.x')[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_AGGREGATE');
  assert.equal(runSt('stateField:meta.version', { kind: 'int' }, null)[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_AGGREGATE');
  assert.equal(runSt('stateField:Invoice.missing')[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD');
  assert.equal(runSt('stateField:Invoice.meta.missing')[0].code, 'V2_READMODEL_UNKNOWN_SOURCE_FIELD');
  assert.equal(runSt('stateField:Invoice.meta.version', { kind: 'string' })[0].code, 'V2_READMODEL_FIELD_TYPE_MISMATCH');
});

test('nested-field-lineage tracker: waiver reasons, blanket threshold (2 vs 3), unemitted events, event waiver ref/note, and buildEventPropagations dot-state errors', () => {
  const aggregates = [{
    name: 'Doc',
    aliases: ['doc', 'state'],
    stateFields: [
      {
        name: 'pair',
        waiveLineage: { reason: 'audit-log', note: 'root-note' },
        resolvedType: { kind: 'record', typeName: 'Pair', fields: { a: { kind: 'string' }, b: { kind: 'string' } } },
      },
      {
        name: 'cfg',
        resolvedType: { kind: 'record', typeName: 'Cfg', fields: { ro: { kind: 'int' }, wo: { kind: 'string' }, badWaive: { kind: 'int' } } },
      },
    ],
    commands: [{ name: 'Run', parameters: [] }],
    events: [
      { name: 'Unemitted', fields: [{ name: 'p', resolvedType: { kind: 'record', typeName: 'EvP', fields: { x: { kind: 'string' } } } }] },
      { name: 'Emitted', fields: [{ name: 'p', resolvedType: { kind: 'record', typeName: 'EvP2', fields: { w: { kind: 'string' }, u: { kind: 'string' } } } }] },
    ],
  }];
  const valueObjects = [
    {
      name: 'Cfg',
      fields: [
        { name: 'ro', waiveLineage: { reason: 'seed-only', note: 'seeded' } },
        { name: 'wo', waiveLineage: { reason: 'external-read', note: 'ext-rd' } },
        { name: 'badWaive', waiveLineage: { reason: 'audit-log' } },
      ],
    },
    {
      name: 'EvP2',
      fields: [{ name: 'w', waiveLineage: { reason: 'audit-only', ref: 'REQ-1', note: 'ev-note' } }],
    },
  ];
  const tracker = createNestedLineageTracker(aggregates, valueObjects);
  // Read cfg.ro (unwritten + seed-only waiver -> accepted), write cfg.wo (write-only + external-read -> accepted),
  // read cfg.badWaive (unwritten + audit-log -> rejected!)
  tracker.recordStatePathRead('Doc', ['cfg', 'ro']);
  tracker.recordStatePathRead('Doc', ['cfg', 'badWaive']);
  tracker.recordAssignment({ target: { segments: ['doc', 'cfg', 'wo'] }, value: { kind: 'literal', value: 'x' } }, 'Doc', new Set(['doc', 'state']));

  const audit = {
    coverageSeverity: 'warning',
    emittedEvents: new Set(['Doc.Emitted']),
    diagnostics: [],
    waivers: [],
    deadNestedStateFields: [],
    writeOnlyNestedStateFields: [],
    unwrittenNestedStateFields: [],
    unconsumedNestedEventFields: [],
  };
  tracker.audit(aggregates, audit, (list, d) => list.push(d));

  // pair has only 2 sub-fields waived by root -> NO blanket waiver (<3)
  assert.equal(audit.diagnostics.some(d => d.code === 'V2_LINEAGE_BLANKET_WAIVER'), false);
  // cfg.badWaive is unwritten with audit-log (not immutable-config/seed-only) -> NOT waived
  assert.deepEqual(audit.unwrittenNestedStateFields, ['Doc.cfg.badWaive']);
  assert.deepEqual(audit.unconsumedNestedEventFields, ['Doc.Emitted.p.u']);
  assert.ok(audit.waivers.some(w => w.target === 'Doc.cfg.ro' && w.note === 'seeded'));
  assert.ok(audit.waivers.some(w => w.target === 'Doc.cfg.wo' && w.note === 'ext-rd'));
  assert.ok(audit.waivers.some(w => w.target === 'Doc.Emitted.p.w' && w.ref === 'REQ-1' && w.note === 'ev-note'));

  // Verify buildEventPropagations resolves top-level, nested, missing-root, and missing-sub state sources
  const props = buildEventPropagations(
    { rules: [{ id: 'R1', command: 'Run', actions: [{ kind: 'emit', modality: 'SHALL', event: 'EvTest' }] }] },
    {
      name: 'Doc',
      stateFields: aggregates[0].stateFields,
      commands: aggregates[0].commands,
      events: [{
        name: 'EvTest',
        fields: [
          { name: 'topPair', type: 'Pair', source: 'state.pair', resolvedType: aggregates[0].stateFields[0].resolvedType },
          { name: 'okVer', type: 'Int', source: 'state.cfg.ro', resolvedType: { kind: 'int' } },
          { name: 'badVer', type: 'Int', source: 'state.cfg.missing', resolvedType: { kind: 'int' } },
          { name: 'badRoot', type: 'Int', source: 'state.noSuch.sub', resolvedType: { kind: 'int' } },
        ],
      }],
    },
  );
  assert.equal(props[0].bindings[0].sourceType.kind, 'record');
  assert.deepEqual(props[0].bindings[1].sourceType, { kind: 'int' });
  assert.equal(props[0].bindings[2].sourceType, null);
  assert.equal(props[0].bindings[3].sourceType, null);

  // Verify verifyV2DataLineage application guard consumers (event trigger + non-state aggregate alias)
  const linRes = verifyV2DataLineage(
    [
      {
        kind: 'slice',
        layer: 'domain',
        target: 'Doc.Run',
        theory: { codegenChannel: 'deterministic' },
        rules: [{ id: 'D1', command: 'Run', guard: null, post: [], actions: [{ kind: 'emit', modality: 'SHALL', event: 'Emitted' }] }],
        eventPropagations: [],
        axioms: [],
      },
      {
        kind: 'story',
        layer: 'application',
        target: 'ReactStory',
        externs: [],
        rules: [{
          id: 'S1',
          triggerKind: 'event',
          command: 'Doc.Emitted',
          guard: {
            kind: 'binary',
            left: { kind: 'member', object: { kind: 'var', name: 'doc' }, field: 'cfg' },
            right: { kind: 'member', object: { kind: 'var', name: 'p' }, field: 'u' },
          },
          actions: [],
        }],
      },
    ],
    { aggregates, valueObjects, readModels: [], ports: [], stories: [], externContracts: [] },
  );
  assert.deepEqual(linRes.lineage.coverage.unconsumedNestedEventFields, []);
  assert.ok(!linRes.lineage.coverage.deadStateFields.includes('Doc.cfg'));

  // Verify collectDeepExprPaths handles index key expressions and depth truncation
  const idxPaths = collectDeepExprPaths({
    kind: 'member',
    field: 'status',
    object: { kind: 'index', collection: { kind: 'var', name: 'slots' }, index: { kind: 'var', name: 'k' } },
  });
  assert.deepEqual(idxPaths, [
    { chain: ['k'], metaOnly: false },
    { chain: ['slots', '{}', 'status'], metaOnly: false },
  ]);
  const deepChain = buildNestedStateLeafIndex([{
    name: 'D',
    stateFields: [{
      name: 'r',
      resolvedType: {
        kind: 'record', typeName: 'L1', fields: {
          a: { kind: 'record', typeName: 'L2', fields: {
            b: { kind: 'record', typeName: 'L3', fields: {
              c: { kind: 'record', typeName: 'L4', fields: {
                d: { kind: 'record', typeName: 'L5', fields: {
                  e: { kind: 'record', typeName: 'L6', fields: { f: { kind: 'int' } } },
                } },
              } },
            } },
          } },
        },
      },
    }],
  }], []);
  assert.deepEqual(deepChain.leavesByAgg.get('D').map(l => l.key), ['D.r.a.b.c.d.e']);

  // Prefix read with metaOnly=true does NOT mark children
  const sink = new Set();
  markNestedPathAccess('Doc', ['pair'], buildNestedStateLeafIndex(aggregates, valueObjects), sink, { metaOnly: true });
  assert.equal(sink.size, 0);
});

test('completeness & render.mjs: exact gap owners/details, arithmetic totals, zero-section omission, and >15 gap truncation', () => {
  const canonical = {
    system: 'sys',
    context: 'ctx',
    canonicalSha256: '1234567890abcdef',
    structures: {
      aggregates: [{
        name: 'Order',
        stateFields: [
          { name: 'ok', type: 'String' },
          {
            name: 'meta',
            type: 'Meta',
            resolvedType: { kind: 'record', typeName: 'Meta', fields: { a: { kind: 'string' }, b: { kind: 'string' }, c: { kind: 'string' }, d: { kind: 'string' } } },
          },
        ],
        commands: [{ name: 'Cmd1', produces: [] }],
        events: [{ name: 'Ev1' }],
      }],
      stories: [
        { name: 'S1' },
        { name: 'S2', status: 'deferred' },
      ],
      readModels: [],
      ports: [],
    },
    behaviors: [{
      layer: 'domain',
      kind: 'slice',
      target: 'Order.Cmd1',
      rules: [{ id: 'R1', command: 'Cmd1', actions: [{ kind: 'emit', modality: 'SHALL', event: 'Ev1' }] }],
    }],
    lineage: {
      dispatches: [
        { story: 'S1', ruleId: 'R1', target: 'Order.Cmd1', bindings: [{ param: 'u1', source: 'unbound' }, { param: 'u2', source: '@PROPAGATED' }] },
        { story: '', ruleId: 'R2', target: 'Order.Cmd1', bindings: [{ param: 'u3', source: 'unbound' }] },
      ],
      coverage: {
        deadNestedStateFields: ['Order.meta.a'],
        writeOnlyNestedStateFields: ['Order.meta.b'],
        unwrittenNestedStateFields: ['Order.meta.c'],
        unconsumedNestedEventFields: ['Order.Ev1.p.x', '.orphan'],
        unusedCommandParameters: ['Order.Cmd1.p1', '.bareCmd'],
        unusedPortParameters: ['Portal.op.p2', '.barePort'],
        unusedExternOutputs: ['ext.f3', '.bareExt'],
      },
      waivers: [
        { kind: 'state-field', target: 'Order.ok', reason: 'immutable-config' },
        { kind: 'state-field', target: 'Order.meta.d', reason: 'audit-log' },
      ],
    },
  };
  const report = buildCompletenessReportV2(canonical);
  assert.equal(report.summary.inputAndDispatchLineage.unusedCommandParameters, 2);
  assert.equal(report.summary.inputAndDispatchLineage.unusedPortParameters, 2);
  assert.equal(report.summary.inputAndDispatchLineage.unusedExternOutputs, 2);
  assert.equal(report.summary.inputAndDispatchLineage.unboundDispatchParams, 2);
  assert.equal(report.summary.inputAndDispatchLineage.total, 8);

  // Verify exact detail prefixes & fallback owners
  const nestedDead = report.gaps.find(g => g.target === 'Order.meta.a');
  assert.equal(nestedDead.detail, 'nested state field is neither read nor written (dead state island)');
  assert.equal(nestedDead.owner, 'Order');
  assert.equal(report.gaps.find(g => g.target === 'Order.meta.b').detail, 'nested state field is written by folds but never read by guards, invariants, or readModels');
  assert.equal(report.gaps.find(g => g.target === 'Order.meta.c').detail, 'nested state field is never written by any event fold (unwritten / read-only)');
  assert.equal(report.gaps.find(g => g.target === '.orphan').owner, 'domain');
  assert.equal(report.gaps.find(g => g.target === '.bareCmd').owner, 'domain');
  assert.equal(report.gaps.find(g => g.target === '.barePort').owner, 'interfaces');
  assert.equal(report.gaps.find(g => g.target === '.bareExt').owner, 'integration');
  assert.equal(report.gaps.find(g => g.target === '[R2]->Order.Cmd1.u3').owner, 'application');
  assert.equal(report.gaps.find(g => g.target === 'S1[R1]->Order.Cmd1.u1').owner, 'S1');

  const md = renderCompletenessMarkdownV2(report);
  assert.match(md, /\| State Fields \(Active \+ Waived\) \| 2 \/ 2 \| 100% \| dead=0, writeOnly=0, unwritten=0, waived=1 \|/u);
  assert.match(md, /\| Nested State Fields \(VO\/Record Leaves\) \| 1 \/ 4 \| 25% \|/u);
  assert.match(md, /\| Stories ↔ Slices ↔ Journeys \| 0 \/ 1 \| 0% \|/u);
  assert.match(md, /\| Input \/ Extern \/ Dispatch Field Gaps \| 8 items \|/u);
  assert.match(md, /\| `Order\.Cmd1` \| `specified` \| 1 \| Order\.Cmd1 \| — \| — \|/u);
  assert.match(md, /\| `Order\.Ev1` \| `orphan` \| Cmd1 \| 0 \| — \| — \|/u);
  assert.match(md, /\| `Order\.meta\.d` \| `meta` \| 2 \| `String` \| yes \| no \| `waived` \| audit-log \|/u);

  const human = renderCompletenessHumanV2(report);
  assert.match(human, /nestedState : 1\/4 active\/waived/u);
  assert.match(human, /inputFields : 8 gap\(s\)/u);

  // Verify omission when nestedStateFields & inputAndDispatchLineage totals are 0, and exact 15 vs >15 gaps truncation
  const emptyReport = buildCompletenessReportV2({ system: 'e', context: 'c' });
  const emptyMd = renderCompletenessMarkdownV2(emptyReport);
  assert.doesNotMatch(emptyMd, /Nested State Fields \(VO\/Record Leaves\)/u);
  assert.doesNotMatch(emptyMd, /Input \/ Extern \/ Dispatch Field Gaps/u);
  assert.doesNotMatch(emptyMd, /## 5b\./u);
  const emptyHuman = renderCompletenessHumanV2(emptyReport);
  assert.doesNotMatch(emptyHuman, /nestedState/u);
  assert.doesNotMatch(emptyHuman, /inputFields/u);

  const exact15Report = {
    ...emptyReport,
    gaps: Array.from({ length: 15 }, (_, i) => ({ severity: 'warning', category: 'c', target: `t${i}`, owner: 'o', detail: 'd' })),
  };
  assert.doesNotMatch(renderCompletenessHumanV2(exact15Report), /\.\.\. and /u);

  const manyGapsReport = {
    ...emptyReport,
    gaps: Array.from({ length: 17 }, (_, i) => ({ severity: 'warning', category: 'c', target: `t${i}`, owner: 'o', detail: 'd' })),
  };
  assert.match(renderCompletenessHumanV2(manyGapsReport), /\.\.\. and 2 more/u);
});
