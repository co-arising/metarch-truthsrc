import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { emitV1ReadsideSuite } from '../lib/v2/targets/scala-play/readside.mjs';
import { emitExecutableScalaReadsideProjectionTckSpecs } from '../lib/v2/test-emitter/readside-projection-tck.mjs';

function makeSampleCanonical() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    system: 'demo',
    context: 'orders',
    canonicalSha256: 'a'.repeat(64),
    structures: {
      exactTypes: [],
      valueObjects: [],
      aggregates: [
        {
          name: 'OrderBatch',
          identityField: 'batchId',
          stateFields: [
            { name: 'phase', resolvedType: { kind: 'string' }, defaultValue: 'new' },
            { name: 'totalCount', resolvedType: { kind: 'int' }, defaultValue: '0' },
            { name: 'successCount', resolvedType: { kind: 'int' }, defaultValue: '0' },
            { name: 'pendingCount', resolvedType: { kind: 'int' }, defaultValue: '0' },
            { name: 'note', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
            { name: 'minLimit', resolvedType: { kind: 'decimal', scale: 2 }, defaultValue: '100.00' },
          ],
          events: [
            {
              name: 'BatchStarted',
              fields: [
                { name: 'itemIds', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
                { name: 'remark', resolvedType: { kind: 'string' } },
              ],
            },
            {
              name: 'ItemSettled',
              fields: [
                { name: 'itemId', resolvedType: { kind: 'string' } },
              ],
            },
          ],
        },
      ],
      readModels: [
        {
          name: 'order-batch-view',
          sourceAggregate: 'OrderBatch',
          sourceEvents: ['BatchStarted', 'ItemSettled'],
          fields: [
            { name: 'batchId', source: 'aggregateIdentity', resolvedType: { kind: 'string' } },
            { name: 'phase', source: 'stateField:phase', resolvedType: { kind: 'string' } },
            { name: 'totalCount', source: 'stateField:totalCount', resolvedType: { kind: 'int' } },
            { name: 'successCount', source: 'stateField:successCount', resolvedType: { kind: 'int' } },
            { name: 'pendingCount', source: 'stateField:pendingCount', resolvedType: { kind: 'int' } },
            { name: 'note', source: 'stateField:note', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
            { name: 'minLimit', source: 'stateField:minLimit', resolvedType: { kind: 'decimal', scale: 2 } },
            { name: 'lastItemId', source: 'eventField:ItemSettled.itemId', resolvedType: { kind: 'string' } },
            { name: 'label', source: 'derived:batch-display-label', resolvedType: { kind: 'string' } },
          ],
        },
      ],
    },
    eventFolds: [
      {
        aggregate: 'OrderBatch',
        event: 'BatchStarted',
        assignments: [
          { target: { segments: ['state', 'phase'], index: null }, value: { kind: 'string', value: 'running' } },
          { target: { segments: ['state', 'totalCount'], index: null }, value: { kind: 'call', name: 'len', args: [{ kind: 'var', name: 'itemIds' }] } },
          { target: { segments: ['state', 'note'], index: null }, value: { kind: 'var', name: 'remark' } },
        ],
      },
      {
        aggregate: 'OrderBatch',
        event: 'ItemSettled',
        assignments: [
          { target: { segments: ['state', 'phase'], index: null }, value: { kind: 'string', value: 'settled' } },
          {
            target: { segments: ['state', 'successCount'], index: null },
            value: { kind: 'arith', op: '+', left: { kind: 'member', object: { kind: 'var', name: 'batch' }, field: 'successCount' }, right: { kind: 'number', value: '1', scale: 0 } },
          },
          {
            target: { segments: ['state', 'pendingCount'], index: null },
            value: { kind: 'arith', op: '-', left: { kind: 'member', object: { kind: 'var', name: 'batch' }, field: 'pendingCount' }, right: { kind: 'number', value: '1', scale: 0 } },
          },
        ],
      },
    ],
  };
}

describe('v1-strict-readside generic eventFolds AST, derived @cloze hooks & TCK', () => {
  it('compiles canonical-v2 eventFolds AST, inherits stateField defaults, mixes eventField+stateField, and emits derived @cloze hooks', () => {
    const cv2 = makeSampleCanonical();
    const out = emitV1ReadsideSuite(cv2, { packageName: 'example.demo' });

    const viewFile = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchView.scala'];
    assert.ok(viewFile.includes('phase: String = "new"'), 'inherits string stateField defaultValue');
    assert.ok(viewFile.includes('minLimit: BigDecimal = BigDecimal("100.00")'), 'inherits decimal stateField defaultValue');

    const projFile = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchReadsideProjector.scala'];
    assert.ok(projFile, 'emits pure framework-free Projector');
    assert.ok(!projFile.includes('akka.'), 'Projector has zero Akka imports');
    assert.ok(projFile.includes('phase = "running"'), 'emits string literal fold');
    assert.ok(projFile.includes('totalCount = e.itemIds.size.toLong'), 'emits len() call fold');
    assert.ok(projFile.includes('note = Some(e.remark)'), 'emits renamed var fold with Option wrap');
    assert.ok(projFile.includes('lastItemId = e.itemId'), 'preserves eventField alongside stateField folds');
    assert.ok(projFile.includes('successCount = (base.successCount + 1L)'), 'emits arithmetic increment fold');
    assert.ok(projFile.includes('pendingCount = (base.pendingCount - 1L)'), 'emits arithmetic decrement fold');
    assert.ok(projFile.includes('label = derived.deriveLabel(updated, e)'), 'invokes derived semantics hook on updated row');

    const derivedTrait = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchReadsideDerivedSemantics.scala'];
    assert.ok(derivedTrait.includes('def deriveLabel(current: OrderBatchView, event: Any): String'));

    const derivedStub = out.handwrittenFiles['handwritten/scala/example/demo/infrastructure/projection/OrderBatchReadsideDerivedSemanticsImpl.scala'];
    assert.ok(derivedStub.includes('// @cloze:start(readside:order-batch-view:label)'));
    assert.ok(derivedStub.includes('CLOZE_NOT_IMPLEMENTED'));
    assert.ok(derivedStub.includes('// @cloze:end(readside:order-batch-view:label)'));

    assert.equal(out.readsideProjections[0].hasDerived, true);

    const handlerFile = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchReadsideProjectionHandler.scala'];
    assert.ok(handlerFile.includes('projector.applyEvent(base, e)'), 'ProjectionHandler delegates to pure Projector');
    assert.ok(handlerFile.includes('final class DerivedBindings @Inject()'), 'emits Guice-injectable DerivedBindings');
  });

  it('emits ReadSide Projection TCK specs asserting fold mutations, eventFields, derived hooks, and unmatched events', () => {
    const cv2 = makeSampleCanonical();
    const specs = emitExecutableScalaReadsideProjectionTckSpecs(cv2, { packageName: 'example.demo' });
    assert.equal(specs.length, 1);
    const code = specs[0].content;
    assert.ok(code.includes('new OrderBatchReadsideProjector(new OrderBatchReadsideDerivedSemanticsImpl())'));
    assert.ok(code.includes('phase = "__before_running"'));
    assert.ok(code.includes('successCount = 5L'));
    assert.ok(code.includes('pendingCount = 5L'));
    assert.ok(code.includes('assert(updated.phase == ("running")'));
    assert.ok(code.includes('assert(updated.successCount == ((base.successCount + 1L))'));
    assert.ok(code.includes('ignores unmatched events'));
  });

  it('clean sample reports no readside diagnostics', () => {
    const out = emitV1ReadsideSuite(makeSampleCanonical(), { packageName: 'example.demo' });
    assert.deepEqual(out.diagnostics, []);
  });

  it('never substitutes a same-named event field for a fold it cannot compile, and surfaces it as V2_READMODEL_FOLD_NOT_PROJECTABLE', () => {
    const cv2 = makeSampleCanonical();
    const batch = cv2.structures.aggregates[0];
    // Give BatchStarted a same-named `note` field so a silent fallback WOULD be possible ...
    batch.events[0].fields.push({ name: 'note', resolvedType: { kind: 'string' } });
    // ... then make the state.note fold unprojectable (a var that is not an event field).
    cv2.eventFolds[0].assignments[2] = { target: { segments: ['state', 'note'], index: null }, value: { kind: 'var', name: 'ghost' } };

    const out = emitV1ReadsideSuite(cv2, { packageName: 'example.demo' });
    const projFile = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchReadsideProjector.scala'];
    const startedArm = projFile.match(/case e: OrderBatchEntity\.BatchStarted =>\n([\s\S]*?)(?=\n\s+case )/u)?.[1] ?? '';
    assert.ok(!startedArm.includes('note = e.note'), 'no silent same-name fallback');
    assert.ok(!startedArm.includes('note ='), 'column is left untouched on that event');
    assert.ok(startedArm.includes('phase = "running"'), 'sibling columns on the same event still project');

    const warned = out.diagnostics.filter(d => d.code === 'V2_READMODEL_FOLD_NOT_PROJECTABLE');
    assert.equal(warned.length, 1);
    assert.equal(warned[0].severity, 'warning');
    assert.match(warned[0].message, /column "note"/);
    assert.match(warned[0].message, /OrderBatch\.BatchStarted/);
  });

  it('reports heuristic sibling eventField propagation once per (column, sibling event) at info level', () => {
    const cv2 = makeSampleCanonical();
    const batch = cv2.structures.aggregates[0];
    batch.events.push({ name: 'ItemVoided', fields: [{ name: 'itemId', resolvedType: { kind: 'string' } }] });
    cv2.structures.readModels[0].sourceEvents.push('ItemVoided');
    cv2.eventFolds.push({ aggregate: 'OrderBatch', event: 'ItemVoided', assignments: [] });

    const out = emitV1ReadsideSuite(cv2, { packageName: 'example.demo' });
    const projFile = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchReadsideProjector.scala'];
    // The sample view carries a derived:* field, so arms take the `val updated = ...` shape.
    assert.match(projFile, /case e: OrderBatchEntity\.ItemVoided =>\n\s+val updated = base\.copy\(lastItemId = e\.itemId\)/u);
    const propagated = out.diagnostics.filter(d => d.code === 'V2_READMODEL_EVENTFIELD_PROPAGATED');
    assert.equal(propagated.length, 1, 'reported once (the ApplyEvent pass must not duplicate it)');
    assert.equal(propagated[0].severity, 'info');
    assert.match(propagated[0].message, /OrderBatch\.ItemVoided/);
    assert.match(propagated[0].message, /same-named, same-kind event field/);
  });

  it('emits value-asserting TCK cases for truth-declared examples on derived:* fields', () => {
    const cv2 = makeSampleCanonical();
    const labelField = cv2.structures.readModels[0].fields.find(f => f.name === 'label');
    labelField.examples = [
      { name: 'running batch', event: 'BatchStarted', eventFields: { remark: 'vip' }, expect: 'BATCH:running' },
    ];
    const specs = emitExecutableScalaReadsideProjectionTckSpecs(cv2, { packageName: 'example.demo' });
    const code = specs[0].content;
    assert.ok(code.includes('derived label matches truth example: running batch (BatchStarted)'));
    assert.ok(code.includes('remark = "vip"'));
    assert.ok(code.includes('assert(projected.get.label == ("BATCH:running")'));
  });

  it('supports cross-aggregate sourceEvents (Agg.Event) and event-field row key routing in ProjectionHandler', () => {
    const cv2 = makeSampleCanonical();
    cv2.structures.aggregates.push({
      name: 'PaymentBatch',
      idField: 'id',
      stateFields: [],
      events: [
        {
          name: 'PaymentSettled',
          fields: [
            { name: 'batchId', resolvedType: { kind: 'string' } },
            { name: 'amount', resolvedType: { kind: 'decimal', scale: 2 } },
          ],
        },
      ],
    });
    cv2.structures.readModels[0].sourceEvents.push('PaymentBatch.PaymentSettled');
    const out = emitV1ReadsideSuite(cv2, { packageName: 'example.demo' });
    const proj = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchReadsideProjector.scala'];
    assert.ok(proj.includes('import example.demo.domain.entities.PaymentBatchEntity'));
    assert.ok(proj.includes('case e: PaymentBatchEntity.PaymentSettled =>'));
    const handler = out.files['app/example/demo/application/readmodels/order_batch_readside/OrderBatchReadsideProjectionHandler.scala'];
    assert.ok(handler.includes('case e: PaymentBatchEntity.PaymentSettled =>'));
    assert.ok(handler.includes('val entityKey = e.batchId'));
    const specs = emitExecutableScalaReadsideProjectionTckSpecs(cv2, { packageName: 'example.demo' });
    assert.ok(specs[0].content.includes('PaymentBatchEntity.PaymentSettled'));
  });
});
