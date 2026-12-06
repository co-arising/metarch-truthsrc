import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RUNTIME_PROFILE } from '../lib/runtime-profile.mjs';
import {
  family,
  generateProjectionApplyEvent,
} from '../lib/v2/targets/scala-play/families/projection-apply-event.mjs';

function makeValidInput() {
  return {
    schemaVersion: 'truthsrc.projection-apply-event-input/v1',
    basePackage: 'example.demo',
    moduleName: 'DemoProjectionModule',
    views: [
      {
        viewLabel: '订单视图',
        viewName: 'OrderRow',
        tableObject: 'OrderTables',
        kernelClass: 'OrderApplyEvent',
        semanticsFace: 'OrderSemantics',
        semanticsImpl: 'DefaultOrderSemantics',
        identityScheme: null,
        hooks: ['emptyRow', 'stamped', 'text'],
        kernelHelpers: ['upsertBy'],
        events: [
          {
            name: 'OrderCreated',
            fqn: 'example.demo.domain.event.OrderCreated',
            applyForm: 'create',
            docNote: '初始建行',
            columns: [
              { name: 'type', value: 'sem.text(e.kind)' },
              { name: 'createdAt', value: 'sem.stamped(e.at)' },
              { name: 'items', value: 'upsertBy(existing.map(_.items).getOrElse(Nil), e.item)(_.id)' },
            ],
          },
          {
            name: 'OrderUpdated',
            fqn: 'example.demo.domain.event.OrderUpdated',
            applyForm: 'updateOnly',
            columns: [],
          },
          {
            name: 'OrderDeleted',
            fqn: 'example.demo.domain.event.OrderDeleted',
            applyForm: 'delete',
            deletePairs: [
              { name: 'orderId', expr: 'e.orderId' },
              { name: 'tenantId', expr: 'e.tenantId' },
            ],
          },
        ],
      },
      {
        viewLabel: '快照视图',
        viewName: 'LedgerRow',
        tableObject: 'LedgerTables',
        kernelClass: 'LedgerApplyEvent',
        semanticsFace: 'LedgerSemantics',
        semanticsImpl: 'DefaultLedgerSemantics',
        identityScheme: 'persistenceId',
        hooks: ['emptyRow'],
        kernelHelpers: [],
        events: [
          {
            name: 'LedgerOpened',
            fqn: 'example.demo.domain.event.LedgerOpened',
            applyForm: 'persistenceIdCreate',
            tenantEventField: 'e.tenantId',
            columns: [
              { name: 'balance', value: 'e.amount' },
            ],
          },
        ],
      },
    ],
    supplied: [
      {
        role: 'frozen-spec',
        path: 'truth/spec.yaml',
        sha256: 'a'.repeat(64),
      },
    ],
  };
}

function cloneMutate(fn) {
  const input = makeValidInput();
  fn(input);
  return input;
}

test('projection-apply-event generates kernel, semantics traits, and Guice module across all 4 applyForms', () => {
  const outputs = generateProjectionApplyEvent(makeValidInput());
  const keys = Object.keys(outputs).sort();
  assert.equal(keys.length, 5);

  const orderKernel = outputs['app/example/demo/application/projection/handlers/OrderApplyEvent.scala'];
  assert.ok(orderKernel.includes('private def upsertBy[A]'));
  assert.ok(orderKernel.includes('`type` = sem.text(e.kind)'));
  assert.ok(orderKernel.includes('def onOrderUpdated(row: OrderRow, e: OrderUpdated): OrderRow =\n    row'));
  assert.ok(orderKernel.includes('def onOrderDeleted(e: OrderDeleted): (String, String) =\n    (e.orderId, e.tenantId)'));

  const ledgerTrait = outputs['app/example/demo/application/projection/handlers/LedgerSemantics.scala'];
  assert.ok(ledgerTrait.includes('def emptyRow(entityId: String, tenantId: String): LedgerRow'));
  assert.ok(ledgerTrait.includes('诚实最小面'));

  const ledgerKernel = outputs['app/example/demo/application/projection/handlers/LedgerApplyEvent.scala'];
  assert.ok(ledgerKernel.includes('sem.emptyRow(entityId, e.tenantId).copy('));

  const mod = outputs['app/example/demo/infrastructure/bootstrap/DemoProjectionModule.scala'];
  assert.ok(mod.includes('bind(classOf[OrderSemantics])'));
  assert.ok(mod.includes('bind(classOf[LedgerSemantics])'));
});

test('projection-apply-event checkInput rejects malformed top-level, view, event, hook, and supplied invariants fail-closed', () => {
  const legacyPrefix = `${DEFAULT_RUNTIME_PROFILE.packagePrefix}.metarch`;
  const invalidCases = [
    ['wrong schemaVersion', (i) => { i.schemaVersion = 'bad/v0'; }],
    ['bad basePackage', (i) => { i.basePackage = 'Example.Bad'; }],
    ['empty basePackage', (i) => { i.basePackage = ''; }],
    ['non-Pascal moduleName', (i) => { i.moduleName = 'badModule'; }],
    ['empty views', (i) => { i.views = []; }],
    ['missing required top field', (i) => { delete i.moduleName; }],
    ['invalid identityScheme', (i) => { i.views[0].identityScheme = 'uuid'; }],
    ['empty hooks', (i) => { i.views[0].hooks = []; }],
    ['duplicate hooks', (i) => { i.views[0].hooks = ['emptyRow', 'emptyRow']; }],
    ['unknown hook', (i) => { i.views[0].hooks = ['emptyRow', 'bogus']; }],
    ['non-array kernelHelpers', (i) => { i.views[0].kernelHelpers = 'upsertBy'; }],
    ['duplicate kernelHelpers', (i) => { i.views[0].kernelHelpers = ['upsertBy', 'upsertBy']; }],
    ['unknown kernel helper', (i) => { i.views[0].kernelHelpers = ['unknownHelper']; }],
    ['empty view events', (i) => { i.views[0].events = []; }],
    ['banned raw event field', (i) => { i.views[0].events[0].applyExpr = 'raw'; }],
    ['bad event name', (i) => { i.views[0].events[0].name = '123bad'; }],
    ['duplicate event name', (i) => { i.views[0].events.push({ ...i.views[0].events[0] }); }],
    ['legacy metarch fqn', (i) => { i.views[0].events[0].fqn = `${legacyPrefix}.Evt`; }],
    ['unsupported applyForm', (i) => { i.views[0].events[0].applyForm = 'degraded'; }],
    ['persistenceId mixing create', (i) => { i.views[1].events[0].applyForm = 'create'; }],
    ['delete with != 2 pairs', (i) => { i.views[0].events[2].deletePairs = [{ name: 'onlyOne', expr: 'e.id' }]; }],
    ['non-array columns', (i) => { i.views[0].events[0].columns = 'bad'; }],
    ['bad tenantEventField', (i) => { i.views[1].events[0].tenantEventField = 'tenantId'; }],
    ['empty create columns', (i) => { i.views[0].events[0].columns = []; }],
    ['bad column identifier', (i) => { i.views[0].events[0].columns[0].name = 'bad-col'; }],
    ['duplicate column', (i) => { i.views[0].events[0].columns.push({ name: 'type', value: 'e.x' }); }],
    ['raw-debt token in column value', (i) => { i.views[0].events[0].columns[0].value = 'Instant.now()'; }],
    ['dead/missing hook parity', (i) => { i.views[1].hooks = ['emptyRow', 'text']; }],
    ['dead/missing helper parity', (i) => { i.views[0].kernelHelpers = []; }],
    ['duplicate semanticsFace', (i) => { i.views[1].semanticsFace = i.views[0].semanticsFace; }],
    ['non-array supplied', (i) => { i.supplied = null; }],
    ['invalid supplied sha256', (i) => { i.supplied[0].sha256 = 'not-a-sha'; }],
  ];

  for (const [label, mutate] of invalidCases) {
    assert.throws(
      () => family.checkInput(cloneMutate(mutate)),
      (err) => err && err.code === 'FORMAL_INPUT',
      `expected FORMAL_INPUT error for: ${label}`,
    );
  }
});
