import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildWorkshopChapters,
  buildWorkshopChecks,
  buildWorkshopEvidence,
} from '../lib/v2/view-v2/_internal/evidence.mjs';
import {
  NODE_KIND_MAPPERS,
  escapeRe,
  findBlockSpan,
  toPascal,
  toSnake,
} from '../lib/v2/view-v2/_internal/node-mappers.mjs';
import {
  buildDomainModelDiagram,
  buildFieldLineageDiagram,
  buildSubdomainMapDiagram,
} from '../lib/v2/diagrams/_internal/lineage-and-subdomain.mjs';
import {
  renderEventFlowYamlSnippet,
  renderEventMatrixMarkdown,
  renderEventMatrixMermaid,
} from '../lib/v2/event-matrix/_internal/render.mjs';
import {
  renderBackTranslationDeltaMarkdownV2,
  renderBackTranslationHumanV2,
  renderBlindBackTranslationMarkdownV2,
  writeBackTranslationFiles,
} from '../lib/v2/back-translation/_internal/render.mjs';
import { renderSystemLineageMarkdown } from '../lib/v2/system-lineage/_internal/render.mjs';
import { appendTransportHarnesses } from '../lib/v2/test-emitter/connector-protocol-tck/_internal/harnesses.mjs';
import { buildStarterBindingYaml } from '../lib/v2/init-v2/_internal/starter-templates.mjs';

describe('OPT-C2 deep-module renderers & mappers fast unit tests', () => {
  it('covers view-v2/_internal/evidence chapters, checks, and evidence cards across all branches', () => {
    const nodes = [
      { id: 'beh:app1', kind: 'behavior', label: 'Submit Order', owner: ['sys', 'ctx', 'application'], description: 'app desc' },
      { id: 'beh:dom1', kind: 'behavior', label: 'Order.Create', owner: ['sys', 'ctx', 'domain'], description: 'dom desc' },
      { id: 'agg:Order', kind: 'aggregate', label: 'Order', owner: ['sys', 'ctx', 'domain'], description: 'agg' },
      { id: 'cmd:Order.Create', kind: 'command', label: 'Create', owner: ['sys', 'ctx', 'domain'], description: 'cmd' },
      { id: 'event:Order.Created', kind: 'event', label: 'Created', owner: ['sys', 'ctx', 'domain'], description: 'ev' },
      { id: 'vo:Money', kind: 'value-object', label: 'Money', owner: ['sys', 'ctx', 'domain'], description: 'vo' },
    ];
    const edges = [
      { from_id: 'beh:app1', to_id: 'agg:Order' },
      { from_id: 'agg:Order', to_id: 'cmd:Order.Create' },
      { from_id: 'agg:Order', to_id: 'event:Order.Created' },
      { from_id: 'beh:dom1', to_id: 'agg:Order' },
    ];

    const override = buildWorkshopChapters(nodes, edges, [{ id: 'custom', nodeIds: ['beh:app1', 'missing:id', 'beh:app1'] }]);
    assert.deepEqual(override[0].nodeIds, ['beh:app1']);

    const autoChapters = buildWorkshopChapters(nodes, edges, null);
    assert.equal(autoChapters.length, 3);
    assert.equal(autoChapters[0].kicker, 'CHAPTER 01 · APPLICATION');
    assert.equal(autoChapters[0].id, 'ch1-submit-order');
    assert.equal(autoChapters[0].title.includes('应用编排'), true);
    assert.equal(autoChapters[0].nodeIds.includes('cmd:Order.Create'), true);
    assert.equal(autoChapters[0].nodeIds.includes('event:Order.Created'), true);
    assert.equal(autoChapters[1].kicker, 'CHAPTER 02 · DOMAIN');
    assert.equal(autoChapters[1].title.includes('领域行为切片'), true);
    assert.equal(autoChapters[2].id, 'ch-structures-ports');
    assert.deepEqual(autoChapters[2].nodeIds, ['vo:Money']);

    const noRemaining = buildWorkshopChapters(nodes.slice(0, 5), edges, []);
    assert.equal(noRemaining.length, 2);

    const meta = { system: 'acme', context: 'billing', canonicalSha256: 'abc123' };
    const minimalChecks = buildWorkshopChecks(meta, null, nodes, edges);
    assert.equal(minimalChecks.length, 1);
    assert.match(minimalChecks[0].detail, /nodes=6, edges=4/u);

    const fullProv = {
      passed: true,
      manifestCheck: { passed: true, verifiedFiles: 5 },
      tsCheck: { passed: true, skipped: false, specFiles: ['a.ts'] },
      scalaCheck: { passed: true, skipped: false, suiteClasses: ['S1'], sbtRuntimeFilesCount: 3 },
      onionCheck: { passed: true, checkedCount: 12, violations: [] },
      mutationCheck: {
        enabled: true,
        passed: true,
        minKillRate: 90,
        ts: { skipped: false, killed: 8, total: 8, killRate: 100 },
        scala: { skipped: true },
      },
      provenanceCheck: {
        clozeSlots: [
          { file: 'handwritten/a.scala', unimplemented: false },
          { file: 'handwritten/b.scala', unimplemented: true },
        ],
      },
    };
    const checks = buildWorkshopChecks(meta, fullProv, nodes, edges);
    assert.equal(checks.length, 7);
    assert.equal(checks.find(c => c.id === 'scala-specs').detail.includes('sbtRuntimeFiles=3'), true);
    assert.equal(checks.find(c => c.id === 'mutation-gate').detail, 'ts=8/8 (100%), scala=skipped');
    assert.equal(checks.find(c => c.id === 'tasks-v2-slots').passed, false);
    assert.equal(checks.find(c => c.id === 'tasks-v2-slots').detail, '1/2 isolation-zone files implemented (pending=1)');

    const evPass = buildWorkshopEvidence({
      meta,
      provenanceJson: fullProv,
      blindReviewJson: { verdict: 'PASS', auditedSlots: [{ slotId: 'slot-a' }], antiHardcodingFindings: 0, blockingDefects: 0 },
      manifestJson: { files: ['f1', 'f2'] },
      dbCloze: [{ slot_id: 'slot-a' }, { slot_id: 'slot-b' }],
      dbCoverage: [{ path: 'a.scala' }],
      generatorList: ['scala-cqrs-play-service:2'],
    });
    assert.equal(evPass.map(e => e.id).join(','), 'v2-product-generator,v2-verify-gate,v2-mutation-gate,v2-tasks-queue,v2-coverage-audit,v2-blind-review');
    assert.equal(evPass[1].summary.includes('另含 3 份'), true);
    assert.equal(evPass[1].summary.includes('通过（12 文件 0 违规）'), true);
    assert.equal(evPass[2].summary.includes('TS 8/8 (100%)'), true);
    assert.equal(evPass[3].status, 'pending');
    assert.equal(evPass[3].label.includes('1/2'), true);
    assert.equal(evPass[5].status, 'passed');

    const failProv = {
      passed: false,
      onionCheck: { passed: false, violations: ['x'] },
      mutationCheck: { enabled: true, passed: false, scala: { skipped: false, killed: 1, total: 2, killRate: 50 } },
      provenanceCheck: { clozeSlots: [{ file: 'handwritten/a.scala', unimplemented: false }] },
    };
    const evFail = buildWorkshopEvidence({
      meta,
      provenanceJson: failProv,
      blindReviewJson: { verdict: 'FAIL', auditedSlots: [] },
      manifestJson: null,
      dbCloze: [],
      dbCoverage: [],
      generatorList: [],
    });
    assert.equal(evFail[0].status, 'failed');
    assert.equal(evFail[0].summary.includes('洋葱 DIP 审计 失败'), true);
    assert.equal(evFail[1].status, 'failed');
    assert.equal(evFail[1].summary.includes('Scala 1/2 (50%)'), true);
    assert.equal(evFail[2].status, 'passed');
    assert.equal(evFail[3].status, 'failed');

    const mutEmptyParts = buildWorkshopEvidence({
      meta,
      provenanceJson: { passed: true, mutationCheck: { enabled: true, passed: true } },
      blindReviewJson: null,
      manifestJson: null,
      dbCloze: [{ slot_id: 's1' }],
      dbCoverage: [],
      generatorList: [],
    });
    assert.equal(mutEmptyParts[1].summary.includes('已启用变异测试门禁'), true);
    assert.equal(mutEmptyParts[2].label.includes('0/1'), true);
  });

  it('covers view-v2/_internal/node-mappers for every node kind and span helper', () => {
    assert.equal(escapeRe('a.b(c)?[d]'), 'a\\.b\\(c\\)\\?\\[d\\]');
    assert.equal(toSnake('OrderStatusItem'), 'order_status_item');
    assert.equal(toPascal('order-item_status'), 'OrderItemStatus');

    const blockLines = [
      'header',
      '- name: Alpha',
      '  detail: x',
      '- name: Beta',
      '// @ProvenanceId(p1)',
      '[RULE-1]',
    ];
    assert.deepEqual(findBlockSpan(blockLines, l => l.includes('Alpha')), { startLine: 2, endLine: 3 });
    assert.deepEqual(findBlockSpan(blockLines, l => l.includes('Beta')), { startLine: 4, endLine: 4 });
    assert.equal(findBlockSpan(blockLines, l => l.includes('Nope')), null);

    const makeRec = text => ({ lines: text.split('\n') });
    const fileCache = new Map([
      ['truth/struct.yaml', makeRec('exactTypes:\n  - name: Money\nvalueObjects:\n  - name: Ack\n')],
      ['truth/bind.yaml', makeRec('effects:\n  - name: NotifyEffect\n    protocol: outbox\n  - story: SubmitOrder\n')],
      ['truth/order.ears', makeRec('slice Order.Create\n[AX-1] ALWAYS true\n[R1] IF ok THEN SHALL emit Created\n')],
      ['truth/submit.ears', makeRec('story SubmitOrder layer application\n[S1] WHEN Port.run\n')],
      ['gen/domain/values/Money.scala', makeRec('final case class Money(v: BigDecimal)\n')],
      ['gen/shared_value_objects.proto', makeRec('message MoneyPO {\n  string v = 1;\n}\n')],
      ['gen/readside/OrderSummaryProjector.scala', makeRec('class OrderSummaryProjector {}\n')],
      ['gen/interfaces/OrderPlayController.scala', makeRec('class OrderPlayController { // OrderPort.submit "Admin" OrderPort/submit }\n')],
      ['gen/domain/entities/OrderEntity.scala', makeRec('object OrderEntity {\n  case class Created()\n}\n')],
      ['gen/domain/entities/behaviors/OrderEventHandler.scala', makeRec('object OrderEventHandler {\n  case Created =>\n}\n')],
      ['gen/application/services/SubmitOrderPort.scala', makeRec('trait SubmitOrderPort {}\n')],
      ['gen/domain/invariants/OrderRules.scala', makeRec('object OrderRules { // AX-1 }\n')],
      ['gen/connectors/OrderPortConnectorPort.scala', makeRec('trait OrderPortConnectorPort { def checkLimit(x: Int): Boolean }\n')],
      ['gen/saga/CheckoutSagaModule.scala', makeRec('object CheckoutSagaModule {}\n')],
      ['gen/effects/NotifyEffectFace.scala', makeRec('trait NotifyEffectFace {}\n')],
      ['gen/tests/InterfacesHttpSpec.scala', makeRec('class InterfacesHttpSpec { // "Admin" OrderPort.submit }\n')],
      ['hw/OrderHandler.scala', makeRec('object OrderHandler { // order-summary-view "R1" AX-1 Created }\n')],
      ['hw/application/services/SubmitOrderImpl.scala', makeRec('final class SubmitOrderImpl {}\n')],
      ['hw/NotifyEffectPortImpl.scala', makeRec('final class NotifyEffectPortImpl {}\n')],
    ]);

    const ctx = {
      fileCache,
      yamlStructureFiles: ['truth/struct.yaml'],
      yamlBindingFiles: ['truth/bind.yaml'],
      scaffoldFiles: [...fileCache.keys()].filter(k => k.startsWith('gen/') && !k.includes('/tests/')),
      handwrittenFiles: [...fileCache.keys()].filter(k => k.startsWith('hw/')),
      testFiles: ['gen/tests/InterfacesHttpSpec.scala'],
      behaviorEarsMap: new Map([['Order.Create', 'truth/order.ears'], ['SubmitOrder', 'truth/submit.ears']]),
      clozeMap: new Map([['submit-order', { target: 'SubmitOrder' }]]),
      clozeIndex: new Map([['submit-order', [{ rel: 'hw/application/services/SubmitOrderImpl.scala', span: { startLine: 1, endLine: 1 } }]]]),
      knowledgeIndex: new Map([
        ['order-summary-view', [{ rel: 'hw/OrderHandler.scala', span: { startLine: 1, endLine: 1 } }]],
        ['R1', [{ rel: 'hw/OrderHandler.scala', span: { startLine: 1, endLine: 1 } }]],
        ['AX-1', [{ rel: 'gen/domain/invariants/OrderRules.scala', span: { startLine: 1, endLine: 1 } }]],
        ['UC-1', [{ rel: 'hw/OrderHandler.scala', span: { startLine: 1, endLine: 1 } }]],
      ]),
      specIndex: new Map([
        ['R1', [{ rel: 'gen/tests/InterfacesHttpSpec.scala', span: { startLine: 1, endLine: 1 } }]],
        ['HTTP_R1', [{ rel: 'gen/tests/InterfacesHttpSpec.scala', span: { startLine: 1, endLine: 1 } }]],
      ]),
      findInYamlFiles: (_files, sec, name) => ({ rel: 'truth/struct.yaml', span: { startLine: 1, endLine: 2 }, sec, name }),
      makeSource: (rel, label, pointer, span) => ({ rel, label, pointer, span }),
      makeLocation: (rel, id, span, opts) => ({ rel, id, span, opts }),
      dedupPushLoc: (locs, seen, loc) => {
        if (!loc) return;
        const k = `${loc.rel}:${loc.span?.startLine ?? 0}:${loc.opts?.sourceIdentity ?? ''}`;
        if (!seen.has(k)) { seen.add(k); locs.push(loc); }
      },
      addProvHits: (row, locs, seen, key) => {
        ctx.dedupPushLoc(locs, seen, { rel: 'prov', id: row.id, span: { startLine: 1, endLine: 1 }, opts: { sourceIdentity: key } });
      },
    };

    const runMapper = (row, payload = {}) => {
      const sources = [];
      const locations = [];
      const seenLoc = new Set();
      NODE_KIND_MAPPERS[row.kind](ctx, { row, sources, locations, seenLoc, payload });
      return { sources, locations };
    };

    const exactRes = runMapper({ id: 'exact:Money', kind: 'exact-type', name: 'Money' });
    assert.deepEqual(exactRes.sources.map(s => s.pointer), ['exactTypes/Money']);
    assert.deepEqual(exactRes.locations.map(l => l.rel), ['prov', 'gen/domain/values/Money.scala', 'gen/shared_value_objects.proto']);

    const voRes = runMapper({ id: 'vo:Money', kind: 'value-object', name: 'Money' });
    assert.deepEqual(voRes.sources.map(s => s.pointer), ['valueObjects/Money']);
    assert.deepEqual(voRes.locations.map(l => l.rel), ['prov', 'gen/domain/values/Money.scala', 'gen/shared_value_objects.proto']);

    const rmRes = runMapper({ id: 'rm:order-summary-view', kind: 'read-model', name: 'order-summary-view' });
    assert.deepEqual(rmRes.sources.map(s => s.pointer), ['readModels/order-summary-view']);
    assert.deepEqual(rmRes.locations.map(l => l.rel), ['prov', 'hw/OrderHandler.scala', 'gen/readside/OrderSummaryProjector.scala']);

    const portRes = runMapper({ id: 'port:OrderPort', kind: 'port', name: 'OrderPort' });
    assert.deepEqual(portRes.sources.map(s => s.pointer), ['ports/OrderPort']);
    assert.deepEqual(portRes.locations.map(l => l.rel), ['gen/interfaces/OrderPlayController.scala', 'gen/application/services/SubmitOrderPort.scala', 'gen/connectors/OrderPortConnectorPort.scala']);

    const aggRes = runMapper({ id: 'agg:Order', kind: 'aggregate', name: 'Order' });
    assert.deepEqual(aggRes.sources.map(s => s.pointer), ['aggregates/Order']);
    assert.deepEqual(aggRes.locations.map(l => l.rel), ['prov', 'gen/domain/entities/OrderEntity.scala', 'gen/domain/entities/behaviors/OrderEventHandler.scala', 'gen/domain/invariants/OrderRules.scala']);

    const cmdRes = runMapper({ id: 'cmd:Order.Create', kind: 'command', name: 'Order.Create' });
    assert.deepEqual(cmdRes.sources.map(s => s.pointer), ['commands/Order.Create']);
    assert.deepEqual(cmdRes.locations, []);

    const evRes = runMapper({ id: 'event:Order.Created', kind: 'event', name: 'Order.Created' });
    assert.deepEqual(evRes.sources.map(s => s.pointer), ['events/Order.Created']);
    assert.deepEqual(evRes.locations.map(l => l.rel), ['gen/domain/entities/OrderEntity.scala', 'gen/domain/entities/behaviors/OrderEventHandler.scala', 'hw/OrderHandler.scala']);

    const appBehRes = runMapper({ id: 'beh:SubmitOrder', kind: 'behavior', name: 'SubmitOrder', layer: 'application' });
    assert.deepEqual(appBehRes.sources.map(s => s.pointer), ['SubmitOrder', 'bindings/SubmitOrder']);
    assert.deepEqual(appBehRes.locations.map(l => l.rel), ['prov', 'prov', 'gen/application/services/SubmitOrderPort.scala', 'hw/application/services/SubmitOrderImpl.scala']);

    const domBehRes = runMapper({ id: 'beh:Order.Create', kind: 'behavior', name: 'Order.Create', layer: 'domain' });
    assert.deepEqual(domBehRes.sources.map(s => s.pointer), ['Order.Create']);
    assert.deepEqual(domBehRes.locations.map(l => l.rel), ['prov', 'gen/domain/entities/behaviors/OrderEventHandler.scala', 'gen/domain/invariants/OrderRules.scala']);

    const clozeRes = runMapper({ id: 'cloze:submit-order', kind: 'cloze-slot', name: 'submit-order' });
    assert.deepEqual(clozeRes.sources.map(s => s.pointer), ['SubmitOrder']);
    assert.deepEqual(clozeRes.locations.map(l => l.rel), ['hw/application/services/SubmitOrderImpl.scala']);

    const ruleRes = runMapper({ id: 'rule:Order.Create#R1', kind: 'rule', name: 'R1' });
    assert.deepEqual(ruleRes.sources.map(s => s.pointer), ['Order.Create#R1']);
    assert.deepEqual(ruleRes.locations.map(l => l.rel), ['prov', 'hw/OrderHandler.scala', 'gen/tests/InterfacesHttpSpec.scala', 'gen/tests/InterfacesHttpSpec.scala']);

    const roleRes = runMapper({ id: 'role:Admin', kind: 'role', name: 'Admin' });
    assert.deepEqual(roleRes.sources.map(s => s.pointer), ['roles/Admin']);
    assert.deepEqual(roleRes.locations.map(l => l.rel), ['gen/interfaces/OrderPlayController.scala', 'gen/tests/InterfacesHttpSpec.scala']);

    const authzRes = runMapper({ id: 'authz:OrderPort.submit', kind: 'authz-policy', name: 'OrderPort.submit' }, { port: 'OrderPort', operation: 'submit' });
    assert.deepEqual(authzRes.sources.map(s => s.pointer), ['ports/OrderPort/submit']);
    assert.deepEqual(authzRes.locations.map(l => l.rel), ['gen/interfaces/OrderPlayController.scala', 'gen/tests/InterfacesHttpSpec.scala']);
    const authzFallback = runMapper({ id: 'authz:OrderPort.submit', kind: 'authz-policy', name: 'OrderPort.submit' }, {});
    assert.deepEqual(authzFallback.sources.map(s => s.pointer), ['ports/OrderPort/submit']);

    const extRes = runMapper({ id: 'ext:OrderPort.checkLimit', kind: 'extern-contract', name: 'OrderPort.checkLimit' }, { ownerPort: 'OrderPort', name: 'checkLimit' });
    assert.deepEqual(extRes.sources.map(s => s.pointer), ['externContracts/checkLimit']);
    assert.deepEqual(extRes.locations.map(l => l.rel), ['gen/connectors/OrderPortConnectorPort.scala']);
    const extFallback = runMapper({ id: 'ext:OrderPort.checkLimit', kind: 'extern-contract', name: 'OrderPort.checkLimit' }, {});
    assert.deepEqual(extFallback.sources.map(s => s.pointer), ['externContracts/checkLimit']);

    const axRes = runMapper({ id: 'axiom:Order.Create#AX-1', kind: 'axiom', name: 'AX-1' }, { target: 'Order.Create', id: 'AX-1' });
    assert.deepEqual(axRes.sources.map(s => s.pointer), ['Order.Create#AX-1']);
    assert.deepEqual(axRes.locations.map(l => l.rel), ['prov', 'prov', 'gen/domain/invariants/OrderRules.scala', 'hw/OrderHandler.scala']);
    const axFallback = runMapper({ id: 'axiom:Order.Create#AX-1', kind: 'axiom', name: 'AX-1' }, {});
    assert.deepEqual(axFallback.sources.map(s => s.pointer), ['Order.Create#AX-1']);

    const foldRes = runMapper({ id: 'fold:Order.Created', kind: 'event-fold', name: 'Order.Created' }, { aggregate: 'Order', event: 'Created' });
    assert.deepEqual(foldRes.sources.map(s => s.pointer), ['events/Order.Created']);
    assert.deepEqual(foldRes.locations.map(l => l.rel), ['gen/domain/entities/behaviors/OrderEventHandler.scala']);
    const foldFallback = runMapper({ id: 'fold:Order.Created', kind: 'event-fold', name: 'Order.Created' }, {});
    assert.deepEqual(foldFallback.locations.map(l => l.rel), ['gen/domain/entities/behaviors/OrderEventHandler.scala']);

    const storyRes = runMapper({ id: 'story:SubmitOrder', kind: 'story', name: 'SubmitOrder' });
    assert.deepEqual(storyRes.sources.map(s => s.pointer), ['stories/SubmitOrder']);
    assert.deepEqual(storyRes.locations.map(l => l.rel), ['gen/application/services/SubmitOrderPort.scala', 'hw/application/services/SubmitOrderImpl.scala']);

    const sagaRes = runMapper({ id: 'saga:CheckoutSaga', kind: 'saga', name: 'CheckoutSaga' }, { story: 'Checkout' });
    assert.deepEqual(sagaRes.sources.map(s => s.pointer), ['saga/CheckoutSaga']);
    assert.deepEqual(sagaRes.locations.map(l => l.rel), ['gen/saga/CheckoutSagaModule.scala']);

    const pipeRes = runMapper({ id: 'pipe:Checkout', kind: 'pipeline', name: 'Checkout' }, {});
    assert.deepEqual(pipeRes.sources.map(s => s.pointer), ['pipeline/Checkout']);
    assert.deepEqual(pipeRes.locations.map(l => l.rel), ['gen/saga/CheckoutSagaModule.scala']);

    const effRes = runMapper({ id: 'eff:NotifyEffect', kind: 'effect', name: 'NotifyEffect' });
    assert.deepEqual(effRes.sources.map(s => s.pointer), ['effects/NotifyEffect']);
    assert.deepEqual(effRes.locations.map(l => l.rel), ['gen/effects/NotifyEffectFace.scala', 'hw/NotifyEffectPortImpl.scala']);

    const ucRes = runMapper({ id: 'uc:UC-1', kind: 'use-case', name: 'UC-1' });
    assert.deepEqual(ucRes.sources.map(s => s.pointer), ['useCases/UC-1']);
    assert.deepEqual(ucRes.locations.map(l => l.rel), ['hw/OrderHandler.scala']);
    assert.deepEqual(runMapper({ id: 'j:J1', kind: 'journey', name: 'J1' }).sources.map(s => s.pointer), ['journeys/J1']);
    assert.deepEqual(runMapper({ id: 'c:C1', kind: 'compliance', name: 'C1' }).sources.map(s => s.pointer), ['compliance/C1']);

    // Miss paths (findInYamlFiles returns null, missing knowledge/cloze/ears entries)
    const missCtx = { ...ctx, findInYamlFiles: () => null };
    const runMiss = (row, payload = {}) => {
      const sources = [];
      const locations = [];
      const seenLoc = new Set();
      NODE_KIND_MAPPERS[row.kind](missCtx, { row, sources, locations, seenLoc, payload });
      return { sources, locations };
    };
    assert.deepEqual(runMiss({ id: 'exact:None', kind: 'exact-type', name: 'None' }).sources, []);
    assert.deepEqual(runMiss({ id: 'rm:none', kind: 'read-model', name: 'none' }).sources, []);
    assert.deepEqual(runMiss({ id: 'port:None', kind: 'port', name: 'None' }).sources, []);
    assert.deepEqual(runMiss({ id: 'agg:None', kind: 'aggregate', name: 'None' }).sources, []);
    assert.deepEqual(runMiss({ id: 'cloze:missing', kind: 'cloze-slot', name: 'missing' }).sources, []);
    assert.deepEqual(runMiss({ id: 'rule:None#R0', kind: 'rule', name: 'R0' }).sources, []);
    assert.deepEqual(runMiss({ id: 'role:Ghost', kind: 'role', name: 'Ghost' }).sources, []);
    assert.deepEqual(runMiss({ id: 'authz:Ghost.op', kind: 'authz-policy', name: 'Ghost.op' }, {}).sources, []);
    assert.deepEqual(runMiss({ id: 'ext:Ghost.fn', kind: 'extern-contract', name: 'Ghost.fn' }, {}).sources, []);
    assert.deepEqual(runMiss({ id: 'axiom:Ghost#A0', kind: 'axiom', name: 'A0' }, {}).sources, []);
    assert.deepEqual(runMiss({ id: 'fold:Ghost.Ev', kind: 'event-fold', name: 'Ghost.Ev' }, {}).sources, []);
    assert.deepEqual(runMiss({ id: 'story:Ghost', kind: 'story', name: 'Ghost' }).sources, []);
    assert.deepEqual(runMiss({ id: 'saga:Ghost', kind: 'saga', name: 'Ghost' }, {}).sources, []);
    assert.deepEqual(runMiss({ id: 'eff:Ghost', kind: 'effect', name: 'Ghost' }).locations, []);
    assert.deepEqual(runMiss({ id: 'uc:Ghost', kind: 'use-case', name: 'Ghost' }).sources, []);
  });

  it('covers diagrams/_internal/lineage-and-subdomain field-lineage, subdomain-map, and domain-model builders', () => {
    const canonical = {
      system: 'acme',
      subdomain: 'orders',
      subdomainType: 'core',
      context: 'orders-ctx',
      structures: {
        exactTypes: [{ name: 'Money', form: 'decimal', scale: 2 }],
        valueObjects: [{ name: 'OrderReceipt', fields: [{ name: 'id', type: 'String' }] }],
        sagas: [{ name: 'OrderSaga', triggers: ['Created'] }],
        aggregates: [{
          name: 'Order',
          stateFields: [{ name: 'total', type: 'Money' }, { name: 'status', type: 'String' }],
          commands: [
            { name: 'Create', parameters: [{ name: 'amount', type: 'Money' }], produces: ['Created'] },
            { name: 'Cancel', parameters: [{ name: 'reason', type: 'String' }], produces: ['Cancelled'] },
          ],
          events: [
            { name: 'Created', fields: [{ name: 'amount', type: 'Money', sensitivity: 'pii' }] },
            { name: 'Cancelled', fields: [] },
          ],
          deadlines: [{ name: 'PayDeadline', stateField: 'status', triggerCommand: 'Cancel', graceWindow: '30m' }],
          relations: [{ target: 'billing.Invoice', cardinality: '1:N', meaning: 'bills' }],
        }],
        readModels: [{
          name: 'order-view',
          sourceAggregate: 'Order',
          visibleTo: ['Admin'],
          fields: [
            { name: 'amt', source: 'eventField:Created.amount', sensitivity: 'pii' },
            { name: 'st', source: 'stateField:status' },
            { name: 'xst', source: 'stateField:Order.total' },
          ],
        }],
      },
      eventFolds: [
        {
          aggregate: 'Order',
          event: 'Created',
          assignments: [
            { target: { segments: ['state', 'total'] }, value: { kind: 'arith', left: { segments: ['ev', 'amount'] }, right: { segments: ['state', 'total'] }, args: [{ field: 'fee' }] } },
            { target: { segments: ['state', 'total'] }, value: { kind: 'arith', left: { segments: ['ev', 'amount'] }, right: { segments: ['state', 'total'] }, args: [{ field: 'fee' }] } },
            { field: 'status', value: { kind: 'string', value: 'open' } },
            { target: { segments: [] }, value: { segments: ['directRef'] } },
          ],
        },
      ],
      lineage: { coverage: { pct: 100 }, waivers: [{ field: 'x' }] },
    };

    const fl = buildFieldLineageDiagram(canonical);
    assert.equal(fl.id, 'field-lineage');
    assert.match(fl.mermaid, /Event: Order\.Created \[PII\]/u);
    assert.match(fl.mermaid, /Event: Order\.Cancelled"\]/u);
    assert.equal(fl.mermaid.includes('Order.Cancelled [PII]'), false);
    assert.match(fl.mermaid, /cmd_Order_Create -->\|"amount"\| ev_Order_Created/u);
    assert.match(fl.mermaid, /cmd_Order_Cancel -->\|"1 params"\| ev_Order_Cancelled/u);
    assert.equal(fl.mermaid.includes('cmd_Order_Create -->|"amount"| ev_Order_Cancelled'), false);
    assert.match(fl.mermaid, /amount, fee -> total/u);
    assert.match(fl.mermaid, /fold -> status/u);
    assert.match(fl.mermaid, /directRef -> unknown/u);
    assert.match(fl.mermaid, /amount -> amt/u);
    assert.match(fl.mermaid, /st_Order_status -->\|"st"\| rm_order_view/u);
    assert.equal(fl.structured.nodes.find(n => n.id === 'ev_Order_Created').sensitivity, 'pii');
    assert.equal(fl.structured.nodes.find(n => n.id === 'ev_Order_Cancelled').sensitivity, null);

    // Also cover readModel with no sourceAggregate resolving dotted & bare event refs + secret/tokenized-pii
    const fl2 = buildFieldLineageDiagram({
      system: 'acme',
      context: 'ctx',
      structures: {
        aggregates: [{
          name: 'User',
          events: [
            { name: 'Saved', fields: [{ name: 's', sensitivity: 'secret' }] },
            { name: 'Tok', fields: [{ name: 't', sensitivity: 'tokenized-pii' }] },
          ],
          commands: [],
        }],
        readModels: [{
          name: 'u-view',
          fields: [
            { name: 'f1', source: 'eventField:Saved.s' },
            { name: 'f2', source: 'eventField:User.Tok.t' },
            { name: 'f3', source: 'eventField:Ghost.x' },
          ],
        }],
      },
      eventFolds: [],
    });
    assert.match(fl2.mermaid, /ev_User_Saved -->\|"s -> f1"\| rm_u_view/u);
    assert.match(fl2.mermaid, /ev_User_Tok -->\|"t -> f2"\| rm_u_view/u);
    assert.match(fl2.mermaid, /ev_Agg_Ghost -->\|"x -> f3"\| rm_u_view/u);
    assert.match(fl2.mermaid, /Event: User\.Saved \[PII\]/u);
    assert.match(fl2.mermaid, /Event: User\.Tok \[PII\]/u);

    const sysLin = {
      system: 'acme',
      passed: false,
      subdomains: ['orders', 'billing'],
      boundedContexts: [{ name: 'OrdersBC', subdomains: ['orders'] }],
      integrations: [{
        id: 'INT-1',
        upstreamSubdomain: 'orders',
        upstreamEvent: 'Created',
        downstreamSubdomain: 'billing',
        downstreamTarget: 'CreateInvoice',
        relation: 'U/D-ACL',
        boundaryKind: 'cross-bc',
        fieldMappings: [{ from: 'amount', to: 'billAmt' }],
      }],
      piiLeaks: [{ reason: 'UNMASKED_PII', path: 'orders.Created.amount -> billing' }],
      cycles: [],
      diagnostics: [{ severity: 'error', code: 'PII_LEAK', message: 'pii leaked' }],
    };
    const flSys = buildFieldLineageDiagram(canonical, sysLin);
    assert.match(flSys.mermaid, /SD_orders/u);
    assert.match(flSys.summary, /1 个 PII 泄露/u);
    assert.equal(flSys.structured.systemLineage.summary.subdomainCount, 2);

    const sdm = buildSubdomainMapDiagram(
      [canonical, { system: 'acme', subdomain: 'billing', subdomainType: 'supporting', context: 'billing-ctx' }],
      {
        boundedContexts: [{ name: 'OrdersBC', subdomains: ['orders'] }, { name: 'BillingBC', subdomains: ['billing'] }],
        integrations: [{ id: 'I1', from: { subdomain: 'orders', event: 'Created' }, to: { subdomain: 'billing', command: 'Bill' } }],
      },
    );
    assert.equal(sdm.id, 'subdomain-map');
    assert.match(sdm.cml, /CORE_DOMAIN/u);
    assert.match(sdm.cml, /SUPPORTING_DOMAIN/u);
    assert.match(sdm.cml, /OrdersBC \[U,OHS,PL\]->\[D,ACL\] BillingBC/u);
    const sdmEmpty = buildSubdomainMapDiagram([{ system: 'solo', context: 'core' }], { boundedContexts: [], integrations: [] });
    assert.equal(sdmEmpty.cml.includes('ContextMap soloContextMap'), false);
    assert.match(sdmEmpty.cml, /BoundedContext core implements core/u);

    const dm = buildDomainModelDiagram(canonical);
    assert.equal(dm.id, 'domain-model');
    assert.match(dm.mermaid, /<<Aggregate>>/u);
    assert.match(dm.mermaid, /<<DomainEvent>>/u);
    assert.match(dm.mermaid, /<<ValueObject>>/u);
    assert.match(dm.mermaid, /"1" --> "N" billing_Invoice : bills/u);
    assert.equal(dm.structured.nodes.find(n => n.id === 'event:Order.Created').detail, 'fields: amount:Money[pii]');
    assert.equal(dm.structured.nodes.find(n => n.id === 'event:Order.Cancelled').detail, 'fields: —');
    assert.equal(dm.structured.nodes.some(n => n.group === 'deadline' && n.detail.includes('30m')), true);
    assert.equal(dm.structured.nodes.some(n => n.group === 'supporting' && n.detail === 'cross-subdomain aggregate'), true);
    assert.equal(dm.structured.nodes.some(n => n.group === 'saga'), true);
    assert.equal(dm.structured.edges.some(e => e.label === '1:N · bills'), true);
    const dmMin = buildDomainModelDiagram({
      system: 'min',
      context: 'core',
      structures: {
        aggregates: [{ name: 'Blank', stateFields: [], commands: [{ name: 'Do', parameters: [] }], events: [], relations: [{ target: 'Other', cardinality: '1:1' }] }],
      },
    });
    assert.equal(dmMin.structured.nodes.find(n => n.id === 'agg:Blank').detail, 'state: —');
    assert.equal(dmMin.structured.nodes.find(n => n.id === 'cmd:Blank.Do').detail, 'params: —');
    assert.equal(dmMin.structured.edges.some(e => e.label === '1:1'), true);
    assert.match(dmMin.markdown, /# Domain Model \(min\/core\)/u);
  });

  it('covers event-matrix, back-translation, system-lineage, harnesses, and starter-templates renderers', () => {
    const matrix = {
      system: 'acme',
      subdomain: 'orders',
      sourceKind: 'declared',
      stats: { timelineCount: 2, eventCount: 3, pivotalCount: 1, hotspotCount: 2, openHotspotCount: 1, recoveredFromAggregates: 1 },
      timelines: [
        {
          id: 'tl-1',
          name: 'Intake: Primary',
          events: [
            { aggregate: 'Order', event: 'Created', sequence: 1, step: 1, pivotal: true, description: 'first: step' },
            { aggregate: '', event: 'Verified', sequence: 1, step: 2, pivotal: false, description: '' },
          ],
        },
        {
          id: 'tl-2',
          name: 'Settlement',
          events: [{ aggregate: 'Order', event: 'Settled', sequence: 2, step: 1, pivotal: false }],
        },
      ],
      cells: [
        { aggregate: 'Order', event: 'Created', timeline: 'Intake: Primary', sequence: 1, step: 1, pivotal: true, producerCommands: ['Create'], consumerReadModels: ['order-view'], consumerPolicies: ['AutoSettle'] },
        { aggregate: 'Order', event: 'Settled', timeline: 'Settlement', sequence: 2, step: 1, pivotal: false, producerCommands: [], consumerReadModels: [], consumerPolicies: [] },
      ],
      spaceLanes: [
        { name: 'Order', events: [{ event: 'Created', timeline: 'Intake: Primary', pivotal: true, producerCommands: ['Create'], consumerReadModels: ['order-view'], consumerPolicies: ['AutoSettle'] }] },
        { name: 'EmptyLane', events: [] },
      ],
      hotspots: [
        { id: 'HS-1', question: 'What if duplicate?', linkedEvents: ['Order.Created'], status: 'open', blocking: true, resolution: '' },
        { id: 'HS-2', question: 'Settled?', linkedEvents: ['Settled'], status: 'resolved', blocking: false, resolution: 'Yes' },
      ],
    };
    const yaml = renderEventFlowYamlSnippet(matrix);
    assert.match(yaml, /name: "Intake: Primary"/u);
    assert.match(yaml, /event: Order\.Created/u);
    assert.match(yaml, /event: Verified\n/u);
    assert.match(yaml, /pivotal: true/u);
    assert.equal((yaml.match(/pivotal: true/gu) ?? []).length, 1);
    assert.equal((yaml.match(/description:/gu) ?? []).length, 1);
    assert.equal((yaml.match(/blocking: true/gu) ?? []).length, 1);
    assert.match(yaml, /resolution: Yes/u);
    assert.match(yaml, /linkedEvents: \[Order\.Created\]/u);
    const emptyYaml = renderEventFlowYamlSnippet({});
    assert.equal(emptyYaml.includes('hotspots:'), false);
    const noLinkYaml = renderEventFlowYamlSnippet({ timelines: [{ id: null, name: 'T' }], hotspots: [{ id: 'H', question: 'Q', status: 'open', linkedEvents: [], blocking: false }] });
    assert.equal(noLinkYaml.includes('linkedEvents:'), false);
    assert.equal(noLinkYaml.includes('blocking: true'), false);
    assert.equal(noLinkYaml.includes('id: ""'), true);
    const mmd = renderEventMatrixMermaid(matrix);
    assert.match(mmd, /\(\("★ Order\.Created \(s1:1\)"\)\)/u);
    assert.match(mmd, /EV_0_1_1_Created --> EV_0_1_2_Verified/u);
    assert.match(mmd, /EV_0_1_2_Verified\["Verified \(s1:2\)"\]/u);
    assert.match(mmd, /EV_0_1_2_Verified -\.-> EV_1_2_1_Settled/u);
    assert.match(mmd, /HS_HS_1\{\{"⚠ What if duplicate\?"\}\}/u);
    assert.match(mmd, /HS_HS_1 -\.-> EV_0_1_1_Created/u);
    assert.match(mmd, /HS_HS_2\{\{"✓ Settled\?"\}\}/u);
    assert.match(mmd, /HS_HS_2 -\.-> EV_1_2_1_Settled/u);
    assert.equal(renderEventMatrixMermaid({}), 'flowchart LR');
    assert.equal(renderEventMatrixMermaid({ timelines: [{ id: null, name: 'T', events: [{ event: 'E', sequence: 1, step: 1 }] }], hotspots: [{ id: 'H', question: 'Q', status: 'open' }] }).includes('TL_0_n'), true);
    const md = renderEventMatrixMarkdown(matrix);
    assert.match(md, /Recovered from `aggregates\/\*\/notes\/`: \*\*1\*\*/u);
    assert.match(md, /★ \*\*Created\*\*<br\/>← Create<br\/>→ RM:order-view<br\/>⚡ AutoSettle/u);
    assert.match(md, /\| `HS-1` \| `open` \| YES \|/u);
    assert.match(md, /\| `HS-2` \| `resolved` \| no \|/u);
    const plainMd = renderEventMatrixMarkdown({
      system: 's', subdomain: 'd', sourceKind: 'x',
      timelines: [{ id: 't1', name: 'T1', events: [] }],
      spaceLanes: [{ name: 'L1', events: [{ event: 'Plain', timeline: 'T1', pivotal: false, producerCommands: [], consumerReadModels: [], consumerPolicies: [] }] }],
    });
    assert.match(plainMd, /\| \*\*Plain\*\* \|/u);
    assert.equal(plainMd.includes('★'), false);
    assert.equal(plainMd.includes('←'), false);
    assert.equal(plainMd.includes('## 3.'), false);
    assert.equal(renderEventMatrixMarkdown({ system: 's', subdomain: 'd', sourceKind: 'empty' }).includes('## 1.'), false);

    const cleanSysMd = renderSystemLineageMarkdown({
      system: 'clean',
      passed: true,
      subdomains: ['a'],
      integrations: [],
      piiLeaks: [],
      cycles: [],
      diagnostics: [],
    });
    assert.match(cleanSysMd, /\*\*Status\*\*: `PASS`/u);
    assert.equal(cleanSysMd.includes('## 2.'), false);
    assert.equal(cleanSysMd.includes('## 3.'), false);
    assert.equal(cleanSysMd.includes('## 4.'), false);

    const sysMd = renderSystemLineageMarkdown({
      system: 'acme',
      passed: false,
      subdomains: ['orders', 'billing', 'orphan'],
      boundedContexts: [{ name: 'Core-BC', subdomains: ['orders'] }],
      integrations: [
        { id: 'I1', upstreamSubdomain: 'orders', upstreamEvent: 'Created', downstreamSubdomain: 'billing', downstreamTarget: 'Bill', boundaryKind: 'cross-bc', fieldMappings: [{ from: 'a', to: 'b' }] },
        { id: 'I2', upstreamSubdomain: 'orders', upstreamEvent: 'Paid', downstreamSubdomain: 'orphan', downstreamTarget: 'Log', boundaryKind: 'same-bc', fieldMappings: [] },
      ],
      piiLeaks: [{ reason: 'TAINT', path: 'orders -> billing' }],
      cycles: [['orders', 'billing']],
      diagnostics: [{ severity: 'error', code: 'E1', message: 'boom' }],
    });
    assert.match(sysMd, /\*\*Status\*\*: `BLOCKED`/u);
    assert.match(sysMd, /1 cross-BC, 1 same-BC/u);
    assert.match(sysMd, /subgraph Core_BC/u);
    assert.match(sysMd, /sub_orphan\["Subdomain: orphan"\]/u);
    assert.match(sysMd, /a -> b/u);
    assert.match(sysMd, /\| — \|/u);
    assert.match(sysMd, /## 3\. Multi-Hop PII/u);
    assert.match(sysMd, /\*\*\[ERROR\] `E1`\*\*: boom/u);

    const packet = {
      schemaVersion: 'co-arising.back-translation/v1',
      meta: { system: 'acme', context: 'orders', canonicalSha256: '1234567890abcdef' },
      leakCheck: { passed: true },
      roles: [{ name: 'Admin', kind: 'human', description: 'Ops' }],
      journeys: [{ name: 'J1', goal: 'Complete purchase', stages: [{ name: 'S1', stories: ['Submit'] }] }],
      stories: [
        { name: 'Submit', implemented: true, status: 'active', role: 'Admin', goal: 'Submit', soThat: 'Done', routes: [{ method: 'POST', path: '/submit', authzMode: 'rbac' }] },
        { name: 'Cancel', implemented: false, status: 'deferred', routes: [] },
      ],
      domainCapabilities: [{
        aggregate: 'Order',
        stateFields: [{ name: 'status', type: 'String' }],
        invariants: ['AX-1'],
        commands: [
          { command: 'Create', implemented: true, ruleCount: 2, emittedEvents: ['Created'], postUpdatedFields: ['status'], rejectCodes: ['DUP'] },
          { command: 'Delete', implemented: false, ruleCount: 0, emittedEvents: [], postUpdatedFields: [], rejectCodes: [] },
        ],
      }],
      readModels: [{ name: 'order-view', visibleTo: ['Admin'], rowScope: 'self', fields: [{ name: 'id' }], httpRoutes: ['GET /orders'] }],
      automations: {
        policies: [{ name: 'P1', triggerEvents: ['Created'], dispatchedCommands: ['Notify'] }],
        pipelines: [{ name: 'Pipe1', steps: [{ command: 'StepA' }, { id: 'StepB' }] }],
      },
      externalDependencies: [{ name: 'bankCheck', transport: 'http', verificationTier: 'verified' }],
      compliance: { industry: 'finance', jurisdictions: ['CN'], erasureRequired: true, piiStrategy: 'tokenize' },
      exclusionsAndOpenItems: {
        unimplementedCommands: ['Delete'],
        unimplementedStories: ['Cancel'],
        unexposedReadModels: ['hidden-view'],
        openHotspots: [{ id: 'HS-1' }],
      },
    };
    const blindMd = renderBlindBackTranslationMarkdownV2(packet);
    assert.match(blindMd, /\*\*Goal\*\*: Complete purchase/u);
    assert.match(blindMd, /\*\*Event-Triggered Automations\*\*/u);
    assert.match(blindMd, /StepA → StepB/u);
    assert.match(blindMd, /External System Dependencies/u);
    assert.match(blindMd, /Unimplemented commands \(1\): Delete/u);
    assert.match(blindMd, /Unimplemented stories \(1\): Cancel/u);
    assert.match(blindMd, /Views without HTTP routes \(1\): hidden-view/u);
    assert.match(renderBackTranslationHumanV2(packet), /stories\s+: 1\/2 implemented/u);

    const delta = {
      schemaVersion: 'co-arising.back-translation-delta/v1',
      prdFile: 'prd.md',
      blindFile: 'blind.md',
      summary: { totalClauses: 12, likelyCovered: 0, coveragePct: 0, needsReview: 1, candidateMissing: 11 },
      candidateMissingClauses: Array.from({ length: 11 }, (_, idx) => ({
        id: `C${idx + 1}`,
        line: idx + 1,
        section: 'A|B',
        overlapRatio: 0.12,
        text: `Clause ${idx + 1} | pipe`,
      })),
      needsReviewClauses: [{ id: 'R1', line: 20, overlapRatio: 0.35, text: 'Partial', bestMatchExcerpt: 'Match | text' }],
    };
    const deltaMd = renderBackTranslationDeltaMarkdownV2(delta);
    assert.match(deltaMd, /8\.33%/u);
    assert.match(deltaMd, /91\.67%/u);
    assert.match(deltaMd, /12%/u);
    assert.match(deltaMd, /35%/u);
    assert.match(deltaMd, /A\\\|B/u);
    assert.match(deltaMd, /Match \\\| text/u);
    const deltaHuman = renderBackTranslationHumanV2(delta);
    assert.match(deltaHuman, /12%/u);
    assert.match(deltaHuman, /\.\.\. and 1 more candidate missing clauses/u);
    const emptyDeltaMd = renderBackTranslationDeltaMarkdownV2({
      schemaVersion: 'co-arising.back-translation-delta/v1',
      summary: { totalClauses: 0, likelyCovered: 0, coveragePct: 100, needsReview: 0, candidateMissing: 0 },
      candidateMissingClauses: [],
      needsReviewClauses: [],
    });
    assert.match(emptyDeltaMd, /\| 100% \|/u);
    assert.match(emptyDeltaMd, /No candidate missing clauses/u);
    const tenMissing = renderBackTranslationHumanV2({
      schemaVersion: 'co-arising.back-translation-delta/v1',
      summary: { totalClauses: 10, likelyCovered: 0, coveragePct: 0, needsReview: 0, candidateMissing: 10 },
      candidateMissingClauses: Array.from({ length: 10 }, (_, idx) => ({ id: `C${idx}`, line: idx + 1, overlapRatio: 0, text: 'x' })),
    });
    assert.equal(tenMissing.includes('... and'), false);
    const emptyAutoPacket = renderBlindBackTranslationMarkdownV2({
      ...packet,
      automations: { policies: [], pipelines: [] },
      externalDependencies: [],
    });
    assert.equal(emptyAutoPacket.includes('Event-Triggered Automations'), false);
    assert.equal(emptyAutoPacket.includes('Batch / Multi-Step Pipelines'), false);
    assert.equal(emptyAutoPacket.includes('External System Dependencies'), false);

    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-bt-'));
    try {
      const w1 = writeBackTranslationFiles(delta, { outJson: join(tmp, 'd.json'), outMd: join(tmp, 'd.md') });
      const w2 = writeBackTranslationFiles(packet, { outMd: join(tmp, 'p.md') });
      assert.equal(readFileSync(w1.outMd, 'utf8').includes('Delta Audit Worksheet'), true);
      assert.equal(readFileSync(w2.outMd, 'utf8').includes('Blind Reverse-PRD Draft'), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const hLines = [];
    appendTransportHarnesses(hLines, { hasHttp: true, hasSftp: true, hasMq: true });
    assert.equal(hLines.some(l => l.includes('withStubHttpServer')), true);
    assert.equal(hLines.some(l => l.includes('withEmbeddedSftpServer')), true);
    assert.equal(hLines.some(l => l.includes('withEmbeddedMqBroker')), true);
    const hEmpty = [];
    appendTransportHarnesses(hEmpty, { hasHttp: false, hasSftp: false, hasMq: false });
    assert.equal(hEmpty.length, 0);

    assert.match(buildStarterBindingYaml('sys', 'ctx', ['typescript']), /ARCH_DOMAIN_NO_HANDWRITTEN/u);
    assert.match(buildStarterBindingYaml('sys', 'ctx', ['scala']), /ARCH_DOMAIN_NO_PLAY_IMPORT/u);
  });
});
