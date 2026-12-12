// Wave-2 Mutation Ratchet: targeted fast unit tests closing remaining survivors
// in smt-encoder.mjs, first-hit-witness.mjs, structure-loader.mjs, and onion-routes.mjs (#16).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSmtContext,
  extractScalarLiteralBounds,
} from '../lib/ears/smt-encoder.mjs';
import { buildVerificationScripts } from '../lib/ears/smt-verification.mjs';
import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import { synthesizeFirstHitWitnesses } from '../lib/v2/first-hit-witness.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { deriveStateApiRoutes } from '../lib/v2/codegen/onion-routes.mjs';

function makeNormalizedSpec(earsText, { boundTypes = {}, externs = [] } = {}) {
  const norm = normalizeEars(parseEars(earsText));
  norm.resolvedSymbols = new Map(
    Object.entries(boundTypes).map(([k, type]) => [`sym::${k}`, { type }]),
  );
  if (externs.length > 0) {
    const extByName = new Map(externs.map((e) => [e.name, e]));
    norm.externs = (norm.externs ?? []).map((e) => ({ ...e, ...(extByName.get(e.name) ?? {}) }));
  }
  return norm;
}

test('onion-routes Wave 2: kills remaining segment-only collision and undefined aggName mutants', () => {
  const routes = deriveStateApiRoutes({
    structures: {
      stateApi: { enabled: true },
      aggregates: [
        { name: 'OrderItem' }, // methodName=orderItem, routeSegment=order-item
        { name: 'Order_ItemAggregate' }, // stripped=Order_Item -> methodName=order_Item (unique!), routeSegment=order-item (collides!)
        { name: undefined },
      ],
    },
  });
  assert.equal(routes[0].routeSegment, 'order-item');
  assert.equal(routes[1].routeSegment, 'order-item-aggregate');
  assert.equal(routes[2].routeSegment, '');
});

test('smt-encoder Wave 2: kills minBigIntOpt, untyped enum/map propagation, scale-up, quantifiers, post-optional, and decodeModel survivors', () => {
  // L71: minBigIntOpt(5n, null) === 5n (hi on left, null hi on right)
  const hiLeftAnd = {
    kind: 'binary',
    op: 'and',
    left: { kind: 'compare', op: '<=', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '5', scale: 0 } },
    right: { kind: 'compare', op: '>=', left: { kind: 'var', name: 'x' }, right: { kind: 'number', value: '1', scale: 0 } },
  };
  assert.deepEqual(extractScalarLiteralBounds(hiLeftAnd, 'x', 0), { lo: 1n, hi: 5n });

  // Untyped spec: kills L523, L547, L564, L636, L646, L740, L849, L866, L886, L906, L923, L957, L981, L1058, L1443, L1501, L1548
  const untyped = makeNormalizedSpec(
    [
      'slice Untyped.Run',
      'where:',
      '  extern extFee(id) as "External fee lookup"',
      'rules:',
      '  [R1] WHILE b != c and a in {"X", "Y"} and b == a and grid2[k1][k2] == "RED" and items[k1].tag == a and optUntyped == none and optSet != none and optClr != none and decMap[k1] + 0.005 > 0.000 and s1 * s2 <= 10.000 and s1 + s2 <= 10.00 and y + 1 > 0 and extFee(id).fee + 0.005 > 0.000 and extFee(id).tier == "GOLD" and host(fnWithArg, s1) >= 0.0 and host(fnNoArg) >= 0',
      '       WHEN Run',
      '       SHALL emit Done',
      '       post:',
      '         strMap\'[k1] = "V"',
      '         intMap\'[k1] = 7',
      '         copyStr\' = a',
      '         copyInt\' = 3',
      '         optSet.v\' = "hi"',
      '         optClr\' = none',
      '  [R2] WHILE y == 0',
      '       WHEN Run',
      '       SHALL NOT succeed-empty',
    ].join('\n'),
    {
      boundTypes: {
        decMap: { kind: 'map', key: { kind: 'string' }, value: { kind: 'decimal', scale: 2 } },
        s1: { kind: 'decimal', scale: 1 },
        s2: { kind: 'decimal', scale: 2 },
        optSet: { kind: 'optional', element: { kind: 'record', fields: { v: { kind: 'string' } } } },
        optClr: { kind: 'optional', element: { kind: 'string' } },
      },
      externs: [
        {
          name: 'extFee',
          returns: {
            kind: 'record',
            fields: {
              tier: { kind: 'string', enumValues: ['GOLD', 'SILVER'] },
              fee: { kind: 'decimal', scale: 2 },
            },
          },
        },
      ],
    },
  );
  // Drop spec.externs[0].name to test L423 fallback to proj.externRef.name
  const ctxU = createSmtContext(untyped);

  assert.equal(ctxU.vars.get('v__a')?.isEnum, true);
  assert.equal(ctxU.vars.get('v__b')?.isEnum, true);
  assert.equal(ctxU.vars.get('v__copyStr')?.isEnum, true);
  assert.equal(ctxU.vars.get('v__copyInt')?.isEnum, false);
  assert.equal(ctxU.maps.get('grid2')?.byDepth.get(2)?.valIsEnum, true);
  assert.equal(ctxU.maps.get('items')?.subfields.get('tag')?.isEnum, true);
  assert.equal(ctxU.maps.get('strMap')?.valIsEnum, true);
  assert.equal(ctxU.maps.get('intMap')?.valIsEnum, false);
  assert.equal(ctxU.externProjections.get('0::tier')?.isEnum, true);
  assert.equal(ctxU.vars.get('v__y')?.scale, 0);

  const declsU = ctxU.emitDeclarations().join('\n');
  assert.match(declsU, /\(declare-const v__optUntyped___present Bool\)/u);

  const guardU = ctxU.encodeExpr(untyped.rules[0].expandedGuard);
  // s1 (scale 1) * s2 (scale 2) == scale 3 (L866), s1 + s2 -> scale 2 (L923)
  assert.match(guardU, /\(<= \(\* v__s1 v__s2\) 100000\)/u);
  assert.match(guardU, /\(<= \(\+ v__s1 v__s2\) 1000\)/u);
  // Direct encodeExpr with higher targetScale forces applyScaleUp pow10(targetScale - curScale) (L849, L981, L1012)
  const decMapUp = ctxU.encodeExpr({
    kind: 'compare',
    op: '==',
    left: { kind: 'index', collection: { kind: 'var', name: 'decMap' }, index: { kind: 'var', name: 'k1' } },
    right: { kind: 'number', value: '0.00005', scale: 5 },
  });
  assert.match(decMapUp, /\(\* \(select m__decMap__val v__k1\) 100\)/u);
  const extFeeUp = ctxU.encodeExpr({
    kind: 'compare',
    op: '==',
    left: { kind: 'member', object: { kind: 'extern-ref', index: 0, name: 'extFee', args: [{ kind: 'var', name: 'id' }] }, field: 'fee' },
    right: { kind: 'number', value: '0.00005', scale: 5 },
  });
  assert.match(extFeeUp, /\(\* \(ext__0__p_fee v__id\) 100\)/u);
  // host with arg vs no arg (L1058)
  const hostArgSmt = ctxU.encodeExpr({ kind: 'host', name: 'fnWithArg', args: [{ kind: 'var', name: 's1' }] });
  const hostNoArgSmt = ctxU.encodeExpr({ kind: 'host', name: 'fnNoArg', args: [] });
  assert.match(hostArgSmt, /v___host_fnWithArg_var_s1__/u);
  assert.match(hostNoArgSmt, /v___host_fnNoArg_/u);
  assert.notEqual(hostArgSmt, hostNoArgSmt);

  // Post transition sets optSet.__present__next = true and optClr.__present__next = false
  const postLines = ctxU.encodePostTransition(untyped.rules[0].post, '', '__next').join('\n');
  assert.match(postLines, /\(= v__optSet___present__next true\)/u);
  assert.match(postLines, /\(= v__optClr___present__next false\)/u);

  // decodeModel boolean string 'true' vs 'false'
  const decodedBool = ctxU.decodeModel({ v__optUntyped___present: 'true' });
  assert.equal(decodedBool['optUntyped.__present'], true);
  const decodedBoolFalse = ctxU.decodeModel({ v__optUntyped___present: 'false' });
  assert.equal(decodedBoolFalse['optUntyped.__present'], false);

  // SHALL NOT succeed-empty must NOT conflict with SHALL emit Done
  const scriptsU = buildVerificationScripts(untyped);
  assert.equal(scriptsU.jobs.filter((j) => j.kind === 'conflict').length, 0);

  // Fallback extern name when spec.externs entry has no name (L423)
  const noExtNameSpec = makeNormalizedSpec(
    [
      'slice ExtFallback.Go',
      'where:',
      '  extern rawExt(id) as "Raw ext"',
      'rules:',
      '  [R1] WHILE rawExt(id).code == "OK" WHEN Go SHALL emit Done',
    ].join('\n'),
  );
  noExtNameSpec.externs = [{}];
  const ctxExt = createSmtContext(noExtNameSpec);
  assert.equal(ctxExt.externProjections.get('0::code')?.extName, 'rawExt');
});

test('smt-encoder Wave 2: kills enum-kind record compare, quantifier/sum/count coupling, and membership cardinality survivors', () => {
  const qSpec = makeNormalizedSpec(
    [
      'slice Bag.Check',
      'rules:',
      '  [R1] WHILE bag.rec1 == bag.rec2 and bag.rec1 < bag.rec2 and count(bag.vals) > 0 and sum(bag.vals) >= 10 and (forall x in bag.vals: x >= 2) and (exists y in bag.vals: y <= 10) and bag.items is not empty and len(bag.items) >= 0 and k in bag.lookup and len(bag.lookup) >= 1',
      '       WHEN Check',
      '       SHALL emit Done',
    ].join('\n'),
    {
      boundTypes: {
        'bag.rec1': { kind: 'record', fields: { kind: { kind: 'enum', enumValues: ['A', 'B'] } } },
        'bag.rec2': { kind: 'record', fields: { kind: { kind: 'enum', enumValues: ['A', 'B'] } } },
        'bag.vals': { kind: 'sequence', element: { kind: 'int' } },
        'bag.items': { kind: 'sequence', element: { kind: 'int' } },
        'bag.lookup': { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } },
      },
    },
  );

  const ctx = createSmtContext(qSpec);
  // count(bag.vals) already exists -> must NOT synthesize redundant @agg(len:bag.vals) (L837)
  assert.equal(ctx.vars.has('v___agg_len_bag_vals_'), false);
  // enum field kind registered as enum (L582)
  assert.equal(ctx.vars.get('v__bag_rec1_kind')?.isEnum, true);

  const decls = ctx.emitDeclarations({ suffixes: ['', '__next'], paramSuffixes: ['_p1'] }).join('\n');
  // Cross-quantifier forall and exists axioms (L1257, L1309)
  assert.match(decls, /\(assert \(=> \(and v___quant_forall/u);
  assert.match(decls, /\(assert \(=> \(and \(not v___quant_exists/u);
  // Universal sum bound & cross-quantifier sum bound (L1282, L1297, L1332)
  assert.match(decls, /\(>= v___agg_sum_bag_vals__p1 \(\* 2 v___agg_count_bag_vals__p1\)\)/u);
  assert.match(decls, /\(\+ v___qel_1_p1 \(\* 2 \(- v___agg_count_bag_vals__p1 1\)\)\)/u);
  // Membership cardinality axiom uses paramSuffix when lenInfo.isState is false (L1353)
  assert.match(decls, /\(assert \(=> \(select m__bag_lookup__present v__k_p1\) \(>= v___agg_len_bag_lookup__p1 1\)\)\)/u);

  // bag.items is not empty encodes via (not (= v___agg_len_bag_items_ 0)) (L1137)
  const guardSmt = ctx.encodeExpr(qSpec.rules[0].expandedGuard);
  assert.match(guardSmt, /\(not \(= v___agg_len_bag_items_ 0\)\)/u);
});

test('first-hit-witness Wave 2: kills negative/zero decimal, 2D map, map subfield, nested extern, enum fallback, secondary, and post-axiom survivors', () => {
  const spec = makeNormalizedSpec(
    [
      'slice Vault.Audit',
      'where:',
      '  extern extGate(id) as "External gate"',
      'axioms:',
      '  [AX_BAL] ALWAYS vault.balance >= 0.00',
      'rules:',
      '  [R_MAIN] WHILE delta <= -2.50 and zeroAmt == 0.00 and vault.tier != "PRO" and vault.grid[k][k2] == 42 and vault.items[k].qty == 7 and vault.items[k].note == "HI" and extGate(id).meta.tier == "A" and count >= 1 and count <= 10 and vault.balance == 4.00 and stepDelta > 0.00',
      '           WHEN Audit',
      '           SHALL emit Updated',
      '           post:',
      '             vault.balance\' = vault.balance + stepDelta',
      '  [R_RANGE] WHILE count >= 1 and count <= 10',
      '            WHEN Range',
      '            SHALL emit Done',
      '  [R_PINNED] WHILE pinned == 5',
      '             WHEN Pin',
      '             SHALL emit Done',
      '  [R_NO_CMD] IF fault == true THEN SHALL reject request with FAULT',
    ].join('\n'),
    {
      boundTypes: {
        'vault.balance': { kind: 'decimal', scale: 2 },
        'vault.tier': { kind: 'string' },
        'vault.grid': { kind: 'map', key: { kind: 'string' }, value: { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } } },
        'vault.items': { kind: 'map', key: { kind: 'string' }, value: { kind: 'record', fields: { qty: { kind: 'int' }, note: { kind: 'string' } } } },
        id: { kind: 'string' },
        delta: { kind: 'decimal', scale: 2 },
        zeroAmt: { kind: 'decimal', scale: 2 },
        stepDelta: { kind: 'decimal', scale: 2 },
        count: { kind: 'int' },
        pinned: { kind: 'int' },
        fault: { kind: 'bool' },
        k: { kind: 'string' },
        k2: { kind: 'string' },
      },
      externs: [
        {
          name: 'extGate',
          returns: {
            kind: 'record',
            fields: {
              meta: { kind: 'record', fields: { tier: { kind: 'string', enumValues: ['A', 'B'] } } },
            },
          },
        },
      ],
    },
  );

  // Include invalid/non-invariant entries + real upper cap invariant (vault.balance <= 5.00)
  const extraInvariantAxioms = [
    null,
    { kind: 'non-invariant', expandedExpr: null },
    {
      kind: 'invariant',
      id: 'AX_UPPER',
      expandedExpr: {
        kind: 'compare',
        op: '<=',
        left: { kind: 'member', object: { kind: 'var', name: 'vault' }, field: 'balance' },
        right: { kind: 'number', value: '5.00', scale: 2 },
      },
    },
  ];

  const res = synthesizeFirstHitWitnesses(spec, { extraInvariantAxioms });
  assert.equal(res.solverErrors.length, 0);

  const mainEntry = res.byRuleId.get('R_MAIN');
  assert.ok(mainEntry);
  const w = mainEntry.primary;
  // Negative & zero decimal formatting (L34, L39, L95)
  assert.equal(w.scalars.zeroAmt, '0.00');
  assert.ok(String(w.scalars.delta).startsWith('-'), `expected negative delta, got ${w.scalars.delta}`);
  assert.ok(Number(w.scalars.delta) <= -2.5);
  // Enum inequality fallback produces id_... not __OTHER__ (L309)
  assert.notEqual(w.scalars['vault.tier'], 'PRO');
  assert.notEqual(w.scalars['vault.tier'], '__OTHER__');
  assert.match(String(w.scalars['vault.tier']), /^id_\d+$/u);
  // 2D nested map decoded value (L126, L150, L332, L334)
  const gridOuter = Object.values(w.mapEntries['vault.grid'] ?? {})[0];
  assert.ok(gridOuter && typeof gridOuter === 'object');
  assert.equal(Object.values(gridOuter)[0], 42);
  // Map subfield decoded record (L387, L417)
  const itemRec = Object.values(w.mapEntries['vault.items'] ?? {})[0];
  assert.equal(itemRec.qty, 7);
  assert.equal(itemRec.note, 'HI');
  // Nested extern field (L324)
  assert.equal(w.externs.extGate.fields.meta.tier, 'A');
  // Post-step sibling invariant forces 4.00 + stepDelta <= 5.00 -> stepDelta <= 1.00 (L604, L613, L624, L736)
  assert.ok(Number(w.scalars.stepDelta) > 0 && Number(w.scalars.stepDelta) <= 1.0, `stepDelta=${w.scalars.stepDelta}`);
  // Secondary witness exists and differs from primary on range rule (L343, L696)
  const rangeEntry = res.byRuleId.get('R_RANGE');
  assert.ok(rangeEntry?.secondary !== null);
  assert.notEqual(rangeEntry.secondary.scalars.count, rangeEntry.primary.scalars.count);

  // Pinned single-var spec has no distinct secondary witness (L696)
  const soloPin = makeNormalizedSpec('slice Solo.Pin\nrules:\n  [R_PIN] WHILE pinned == 5 WHEN Pin SHALL emit Done', {
    boundTypes: { pinned: { kind: 'int' } },
  });
  const soloRes = synthesizeFirstHitWitnesses(soloPin);
  assert.equal(soloRes.byRuleId.get('R_PIN')?.primary?.scalars?.pinned, 5);
  assert.equal(soloRes.byRuleId.get('R_PIN')?.secondary, null);
  // Commandless rule still synthesized cleanly under '*' (L650)
  assert.equal(res.byRuleId.get('R_NO_CMD')?.primary?.scalars?.fault, true);
});

test('structure-loader Wave 2: kills concise false, enums, eventFolds, outbox, eventFlow, prdRequirements, and protocol positive/negative gates', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-loader-w2-'));
  try {
    // Fixture 1: Clean valid file verifying positive branches (no spurious errors on valid declarations!)
    const validDir = path.join(tmpDir, 'valid');
    fs.mkdirSync(validDir, { recursive: true });
    fs.writeFileSync(
      path.join(validDir, 'valid.yaml'),
      [
        'system: clean',
        'context: orders',
        'roles:',
        '  - name: Admin',
        'stateApi:',
        '  authz:',
        '    mode: resource-policy',
        '    resource:',
        '      type: Order',
        '      idFrom: param.id',
        'aggregates:',
        '  - name: Order',
        '    stateFields:',
        '      - active: Bool = false',
        '      - name: status',
        '        type: String',
        '        enum: [NEW, DONE]',
        '    commands:',
        '      - name: Place',
        '        parameters:',
        '          - id: String',
        '        produces: [Placed]',
        '      - name: Ship',
        '        parameters:',
        '          - id: String',
        '        produces: [Shipped]',
        '    events:',
        '      - name: Placed',
        '        fields:',
        '          - id: String',
        '      - name: Shipped',
        '        fields:',
        '          - id: String',
        '    deadlines:',
        '      - name: AutoClose',
        '        after: "1h"',
        '        stateField: status',
        '        triggerCommand: Place',
        'readModels:',
        '  - name: OrderView',
        '    sourceEvents: [Order.Placed]',
        '    fields:',
        '      - name: id',
        '        type: String',
        '        from: Order.Placed.id',
        '      - name: label',
        '        type: String',
        '        from: derived:computeLabel',
        '        examples:',
        '          - event: Order.Placed',
        '            eventFields:',
        '              id: "ord-1"',
        '            expect: "ORD-1"',
        'ports:',
        '  - name: OrderPort',
        '    operations:',
        '      - name: getOrder',
        '        parameters:',
        '          - userId: String',
        '        returns: OrderView',
        '        authz:',
        '          mode: static-roles',
        '          allowedRoles: [Admin]',
        '          bindPrincipal:',
        '            - { param: userId, from: principal.id }',
        'useCases:',
        '  - id: UC1',
        '    name: ReadOrder',
        '    steps:',
        '      - id: S1',
        '        actor: Admin',
        '        aggregate: Order',
        '        readsView: OrderView',
        '        command: Place',
        'eventFlow:',
        '  timelines:',
        '    - id: TL1',
        '      name: Happy',
        '      description: Main timeline',
        '      events: [Order.Placed, Order.Shipped]',
        '    - id: TL2',
        '      name: Bare',
        '      events: []',
        '  hotspots:',
        '    - id: HS1',
        '      question: Check',
        '      linkedEvents: [Order.Placed]',
        'prdRequirements:',
        '  sourceDoc: docs/prd.md',
        '  items:',
        '    - id: PRD-1',
        '      summary: Place orders',
        '      lineRange: [1, 10]',
        'externContracts:',
        '  - name: mqConsume',
        '    protocol:',
        '      transport: mq',
        '      description: Consume order events',
        '      legacyAnchor: mq-orders-v1',
        '      endpoint: { urlKey: mq.orders.url }',
        '      mq:',
        '        channel: orders.in.v1',
        '        direction: consume',
        '        delivery: at-least-once',
        '        dlq:',
        '          channel: orders.dlq',
        '          maxRedeliveries: 3',
        '        outbox:',
        '          tableKey: outbox_tbl',
        '          aggregateIdField: aggId',
        '  - name: httpGood',
        '    protocol:',
        '      transport: http',
        '      description: Health probe',
        '      legacyAnchor: http-ping-v1',
        '      endpoint: { urlKey: http.ping.url, method: GET, path: "/v1/ok" }',
        '      retries: { max: 3 }',
        '      outcomeMapping:',
        '        - when: { field: status, eq: 200 }',
        '          result: ok',
        '        - when: { default: true }',
        '          result: unknown',
      ].join('\n'),
      'utf8',
    );

    const valid = loadV2Structures(validDir, { strictExternProtocol: true });
    const validErrs = valid.diagnostics.filter((d) => d.severity === 'error');
    assert.deepEqual(validErrs, [], `unexpected errors on valid fixture: ${JSON.stringify(validErrs)}`);
    // Concise Bool = false (L832) and enum attachment (L868)
    assert.equal(valid.structures.aggregates[0].stateFields[0].defaultValue, false);
    assert.deepEqual(valid.structures.aggregates[0].stateFields[1].resolvedType.enumValues, ['NEW', 'DONE']);
    // Roles present (L2281), timeline description conditional (L2105), prd lineRange (L2213)
    assert.equal(valid.structures.roles.length, 1);
    assert.equal(valid.structures.eventFlow.timelines[0].description, 'Main timeline');
    assert.equal(Object.hasOwn(valid.structures.eventFlow.timelines[1], 'description'), false);
    assert.deepEqual(valid.structures.prdRequirements.items[0].lineRange, [1, 10]);
    // ReadModel derived example eventFields preserved (L1565)
    assert.deepEqual(valid.structures.readModels[0].fields[1].examples[0].eventFields, { id: 'ord-1' });
    // MQ outbox preserved (L2593), HTTP retries & outcomeMapping.when preserved (L2469, L2651)
    const mqExt = valid.structures.externContracts.find((e) => e.name === 'mqConsume');
    assert.deepEqual(mqExt.protocol.mq.outbox, { tableKey: 'outbox_tbl', aggregateIdField: 'aggId' });
    const httpExt = valid.structures.externContracts.find((e) => e.name === 'httpGood');
    assert.equal(httpExt.protocol.retries.max, 3);
    assert.deepEqual(httpExt.protocol.outcomeMapping[0].when, { field: 'status', eq: '200' });

    // Fixture 2: Targeted negative validation branches (L443, L967, L1007, L1184, L2075, L2281, L2358, L2513, L2532, L2556, L2651)
    const badDir = path.join(tmpDir, 'bad');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(
      path.join(badDir, 'bad.yaml'),
      [
        'writeAuthority: postgres-outbox',
        'outboxTopic: "bad topic!"',
        'stateApi:',
        '  authz: []',
        'aggregates:',
        '  - name: Order',
        '    stateFields:',
        '      - id: String',
        '    commands:',
        '      - name: Place',
        '        parameters:',
        '          - id: String',
        '        produces: [Placed]',
        '    events:',
        '      - name: Placed',
        '        fields:',
        '          - id: String',
        'readModels:',
        '  - name: BadView',
        '    sourceEvents: [Order.Placed]',
        '    fields:',
        '      - name: count',
        '        type: Int',
        '        source: Order.Placed.id',
        '      - name: tag',
        '        type: String',
        '        source: derived:calcTag',
        '        examples:',
        '          - event: Order.Placed',
        '            given:',
        '              ghostField: "x"',
        '            expect: "y"',
        'eventFlow:',
        '  hotspots:',
        '    - id: HS_BAD',
        '      question: Ghost',
        '      linkedEvents: [Order.NoSuchEvent]',
        'externContracts:',
        '  - name: badSftp',
        '    protocol:',
        '      transport: sftp',
        '      sftp:',
        '        op: list',
        '  - name: badMq',
        '    protocol:',
        '      transport: mq',
        '      mq:',
        '        channel: "amqp://host/q"',
        '        direction: consume',
        '        delivery: at-least-once',
        '        dlq:',
        '          channel: ""',
        '          maxRedeliveries: 0',
        '  - name: badRetryHttp',
        '    protocol:',
        '      transport: http',
        '      endpoint: { method: GET, path: "/v1/x" }',
        '      retries: invalid',
      ].join('\n'),
      'utf8',
    );

    const bad = loadV2Structures(badDir, { strictExternProtocol: true });
    const badCodes = new Set(bad.diagnostics.map((d) => d.code));
    assert.equal(bad.subdomain, 'default');
    assert.equal(Object.hasOwn(bad.structures, 'roles'), false);
    assert.equal(badCodes.has('V2_STATE_API'), true);
    assert.equal(badCodes.has('V2_OUTBOX_TOPIC_INVALID') || bad.diagnostics.some((d) => /outboxTopic/u.test(d.message)), true);
    assert.equal(badCodes.has('V2_EVENTFLOW_UNKNOWN_EVENT'), true);
    assert.equal(badCodes.has('V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ'), true);
    assert.equal(bad.diagnostics.some((d) => /ghostField/u.test(d.message)), true);
    assert.equal(bad.diagnostics.some((d) => /count|type|incompatible|String|Int/iu.test(d.message)), true);
    assert.equal(bad.diagnostics.some((d) => /remotePath/u.test(d.message)), true);
    assert.equal(bad.diagnostics.some((d) => /amqp|broker|URL|channel/iu.test(d.message)), true);
    assert.equal(bad.structures.externContracts.find((e) => e.name === 'badRetryHttp')?.protocol?.retries, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
