// Wave-3 Mutation Ratchet: surgical unit tests pushing Tier 1 core compiler files
// past 90% overall mutation kill rate (#16).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSmtContext } from '../lib/ears/smt-encoder.mjs';
import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import { synthesizeFirstHitWitnesses } from '../lib/v2/first-hit-witness.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';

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

test('smt-encoder Wave 3: kills outcome isEnum, recordMembers, quantifier-body string compare, post string enum, sum decimal scale, plainMap enum, cross-quantifier forall, enum sum skip, and record post assignment', () => {
  const spec = makeNormalizedSpec(
    [
      'slice Order.Wave3',
      'where:',
      '  extern extCheck(id) as "External check"',
      '  extern extOther(id) as "Second external check"',
      'rules:',
      '  [R1] WHILE extCheck(id).outcome == extOther(id).outcome and recA.code == "X" and recA == recB and recC.a == 1 and recC != recD and ltRec1.x == 1 and ltRec1 < ltRec2 and (forall k in keys: qMap[k] == "Q") and plainMap[k1] == typedStr and sum(decList) > 0.000 and count(bag.vals) > 0 and sum(bag.vals) >= 10 and (forall x in bag.vals: x >= 2) and (exists y in bag.vals: y <= 10) and (exists z in bag.enumVals: z == "E") and sum(bag.enumVals) >= 0 and count(bag.enumVals) > 0 and (forall e in bag.enumVals: e >= 1)',
      '       WHEN Wave3',
      '       SHALL emit Done',
      '       post:',
      '         postStrOnly\' = "HELLO"',
      '         stateRec\' = paramRec',
    ].join('\n'),
    {
      boundTypes: {
        typedStr: { kind: 'string' },
        decList: { kind: 'sequence', element: { kind: 'decimal', scale: 3 } },
        'bag.vals': { kind: 'sequence', element: { kind: 'int' } },
        'bag.enumVals': { kind: 'sequence', element: { kind: 'int' } },
        stateRec: { kind: 'record', fields: { a: { kind: 'int' }, b: { kind: 'int' } } },
        paramRec: { kind: 'record', fields: { a: { kind: 'int' } } },
      },
      externs: [{ name: 'extCheck' }, { name: 'extOther' }],
    },
  );

  // Register stateRec.a, stateRec.b, paramRec.a via a tiny extra axiom so encodeRecordPostAssignment has subInfo + partial rhsInfo (L1399)
  spec.rules[0].expandedGuard = {
    kind: 'binary',
    op: 'and',
    left: spec.rules[0].expandedGuard,
    right: {
      kind: 'binary',
      op: 'and',
      left: { kind: 'compare', op: '>=', left: { kind: 'member', object: { kind: 'var', name: 'stateRec' }, field: 'a' }, right: { kind: 'number', value: '0', scale: 0 } },
      right: {
        kind: 'binary',
        op: 'and',
        left: { kind: 'compare', op: '>=', left: { kind: 'member', object: { kind: 'var', name: 'stateRec' }, field: 'b' }, right: { kind: 'number', value: '0', scale: 0 } },
        right: { kind: 'compare', op: '>=', left: { kind: 'member', object: { kind: 'var', name: 'paramRec' }, field: 'a' }, right: { kind: 'number', value: '0', scale: 0 } },
      },
    },
  };

  const ctx = createSmtContext(spec);
  // L397: outcome extern projection isEnum === true (without comparing to a string literal!)
  assert.equal(ctx.externProjections.get('0::outcome')?.isEnum, true);
  // L450 & L597: untyped record equality expands member `code`, `!=` expands `a`, and `<` does NOT expand ltRec2.x
  const guardSmt = ctx.encodeExpr(spec.rules[0].expandedGuard);
  assert.match(guardSmt, /\(= v__recA_code v__recB_code\)/u);
  assert.match(guardSmt, /\(not \(= v__recC_a v__recD_a\)\)/u);
  assert.equal(ctx.vars.has('v__ltRec2_x'), false);
  // L636: quantifier-body string compare marks qMap.valIsEnum (skipped by propagateScalesAndEnums!)
  assert.equal(ctx.maps.get('qMap')?.valIsEnum, true);
  // L666: sum(decList) inherits decimal scale 3 from resolvedSymbols
  assert.equal(ctx.vars.get('v___agg_sum_decList_')?.scale, 3);
  // L886: post-only string literal assignment marks postStrOnly.isEnum === true
  assert.equal(ctx.vars.get('v__postStrOnly')?.isEnum, true);
  // L906: plainMap[k1] == typedStr marks plainMap.valIsEnum (depth 1, fields.length === 0)
  assert.equal(ctx.maps.get('plainMap')?.valIsEnum, true);

  // L1257: exact cross-quantifier forall implication
  const decls = ctx.emitDeclarations({ suffixes: [''], paramSuffixes: [''] }).join('\n');
  assert.match(decls, /\(assert \(=> \(and v___quant_forall__qel_1_bag_vals_ v___quant_exists__qel_2_bag_vals_\) \(>= v___qel_2 2\)\)\)/u);
  // L1282: enum quantifier z (qel_3) must NOT appear in cross-quantifier sum bound for bag.enumVals
  assert.doesNotMatch(decls, /\(\+ v___qel_3 \(/u);

  // L1399: encodeRecordPostAssignment emits matching field `a` and skips missing rhs field `b`
  const postSmt = ctx.encodePostTransition(spec.rules[0].post, '', '__next').join('\n');
  assert.match(postSmt, /\(= v__stateRec_a__next v__paramRec_a\)/u);
  assert.doesNotMatch(postSmt, /v__paramRec_b/u);

  // L289: multi-word aggregate `QuotaBucket` adds trailing camelCase word `bucket` to stateAliases (isState=true -> __next declared)
  const aliasSpec = makeNormalizedSpec(
    'slice QuotaBucket.Reserve\nrules:\n  [R1] WHILE bucket.total > 0 WHEN Reserve SHALL emit Done',
    { boundTypes: { 'bucket.total': { kind: 'int' } } },
  );
  const aliasCtx = createSmtContext(aliasSpec);
  assert.equal(aliasCtx.vars.get('v__bucket_total')?.isState, true);
  assert.match(aliasCtx.emitDeclarations({ suffixes: ['', '__next'], paramSuffixes: [''] }).join('\n'), /v__bucket_total__next/u);
});

test('first-hit-witness Wave 3: kills member key path, 1D map exact val, non-map membership, extern fallback name, realistic Int hint with Bool, sibling-only post-axiom, missing rule.post, and wildcard command grouping', () => {
  // 1. 1D map exact value WITHOUT `in` (L150), non-simple arith map key (L29), extern_0 fallback (L192), Bool + realistic Int hint (L487)
  const spec1 = makeNormalizedSpec(
    [
      'slice Vault.Wave3',
      'where:',
      '  extern rawGate(id) as "Raw external gate"',
      'rules:',
      '  [R1] WHILE vault.slots[req.key] == 5.00 and vault.arithMap[a + b] == 9 and rawGate(id).code == "OK" and flag == true and freeInt != 0 and freeInt <= 10',
      '       WHEN Wave3',
      '       SHALL emit Done',
    ].join('\n'),
    {
      boundTypes: {
        'vault.slots': { kind: 'map', key: { kind: 'string' }, value: { kind: 'decimal', scale: 2 } },
        'vault.arithMap': { kind: 'map', key: { kind: 'int' }, value: { kind: 'int' } },
        'req.key': { kind: 'string' },
        a: { kind: 'int' },
        b: { kind: 'int' },
        id: { kind: 'string' },
        flag: { kind: 'bool' },
        freeInt: { kind: 'int' },
      },
    },
  );
  // Drop BOTH spec1.externs[0].name AND AST externRef.name so L192 falls back to 'extern_0'
  spec1.externs = [{}];
  const clearExternRefName = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'extern-ref') delete node.name;
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(clearExternRefName);
      else if (v && typeof v === 'object') clearExternRefName(v);
    }
  };
  clearExternRefName(spec1.rules[0].expandedGuard);

  const res1 = synthesizeFirstHitWitnesses(spec1);
  assert.equal(res1.solverErrors.length, 0);
  const w1 = res1.byRuleId.get('R1')?.primary;
  assert.ok(w1);
  assert.equal(w1.mapEntries['vault.slots']['req.key'], '5.00');
  assert.equal(w1.mapEntries['vault.arithMap']['(+ v__a v__b)'], 9);
  assert.equal(w1.externs.extern_0?.code, 'OK');
  assert.ok(w1.scalars.freeInt > 0 && w1.scalars.freeInt <= 10, `expected positive realistic hint, got ${w1.scalars.freeInt}`);

  // 2. Zero local axioms + sibling-only invariant axiom + post: fold + another rule with post=undefined (L604, L613, L624, L736)
  const spec2 = makeNormalizedSpec(
    [
      'slice Cap.Step',
      'rules:',
      '  [R_STEP] WHILE cap.val == 4 and delta > 0',
      '           WHEN Step',
      '           SHALL emit Done',
      '           post:',
      '             cap.val\' = cap.val + delta',
      '  [R_NOPOST] WHILE cap.val == 0',
      '             WHEN Step',
      '             SHALL reject request with ZERO',
    ].join('\n'),
    {
      boundTypes: {
        'cap.val': { kind: 'int' },
        delta: { kind: 'int' },
      },
    },
  );
  const siblingAxioms = [
    { kind: 'invariant', id: 'NO_EXPR', expandedExpr: null },
    {
      kind: 'invariant',
      id: 'MAX_FIVE',
      expandedExpr: {
        kind: 'compare',
        op: '<=',
        left: { kind: 'member', object: { kind: 'var', name: 'cap' }, field: 'val' },
        right: { kind: 'number', value: '5', scale: 0 },
      },
    },
  ];
  const res2 = synthesizeFirstHitWitnesses(spec2, { extraInvariantAxioms: siblingAxioms });
  assert.equal(res2.solverErrors.length, 0);
  const w2 = res2.byRuleId.get('R_STEP')?.primary;
  assert.equal(w2.scalars['cap.val'], 4);
  assert.equal(w2.scalars.delta, 1);

  // L613: sibling axiom MAX_FIVE (cap.val <= 5) makes cap.val == 5 and delta >= 1 with post cap.val' = cap.val + delta UNSAT!
  const spec2Unsat = makeNormalizedSpec(
    [
      'slice Cap.Overflow',
      'rules:',
      '  [R_OVER] WHILE cap.val == 5 and delta >= 1',
      '           WHEN Overflow',
      '           SHALL emit Done',
      '           post:',
      '             cap.val\' = cap.val + delta',
    ].join('\n'),
    { boundTypes: { 'cap.val': { kind: 'int' }, delta: { kind: 'int' } } },
  );
  const res2Unsat = synthesizeFirstHitWitnesses(spec2Unsat, { extraInvariantAxioms: siblingAxioms });
  assert.equal(res2Unsat.byRuleId.has('R_OVER'), false);
  assert.equal(res2Unsat.shadowedRules.some((r) => r.ruleId === 'R_OVER'), true);

  // 3. Explicit '*' command vs undefined command share group '*' -> second is shadowed (L650)
  const spec3 = makeNormalizedSpec(
    [
      'slice Wild.Check',
      'rules:',
      '  [R_STAR] IF n == 1 THEN SHALL reject request with A',
      '  [R_UNDEF] IF n == 1 THEN SHALL reject request with B',
    ].join('\n'),
    { boundTypes: { n: { kind: 'int' } } },
  );
  spec3.rules[0].command = '*';
  delete spec3.rules[1].command;
  const res3 = synthesizeFirstHitWitnesses(spec3);
  assert.equal(res3.byRuleId.has('R_STAR'), true);
  assert.equal(res3.shadowedRules.some((r) => r.ruleId === 'R_UNDEF'), true);
});

test('structure-loader Wave 3: kills contextParams, bindPrincipal, resource ownerField, entitlements, stateApi shape, waiveLineage object, excludeBindings, numeric promotion, top-level hotspots, ambiguous implicit events, readModel visibleTo, story dispose, useCase command, and MQ DLQ', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-loader-w3-'));
  try {
    // Binding directory to test excludeBindings default=false vs true (L647)
    fs.mkdirSync(path.join(tmpDir, 'bindings'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'bindings/extra.yaml'),
      [
        'roles:',
        '  - name: BindingRole',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'flow.yaml'),
      [
        'kind: event-flow',
        'hotspots:',
        '  - id: TOP_HS',
        '    question: Top-level hotspot',
        '    linkedEvents: [Created]',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, 'flow2.yaml'),
      'kind: event-flow\ntimelines: []\n',
      'utf8',
    );

    fs.writeFileSync(
      path.join(tmpDir, 'main.yaml'),
      [
        'system: wave3',
        'context: core',
        'roles:',
        '  - name: Admin',
        'stateApi:',
        '  authz:',
        '    mode: static-roles',
        '    allowedRoles: [Admin]',
        'aggregates:',
        '  - name: Order',
        '    stateFields:',
        '      - name: auditNote',
        '        type: String',
        '        waiveLineage:',
        '          reason: audit-log',
        '          ref: AUD-1',
        '          note: retained',
        '      - name: badWaive',
        '        type: String',
        '        waiveLineage: [invalid]',
        '    commands:',
        '      - name: CreateA',
        '        parameters:',
        '          - qty: Int',
        '        produces: [Created, SharedEv]',
        '      - name: CreateB',
        '        parameters:',
        '          - qty: String',
        '        produces: [SharedEv]',
        '    events:',
        '      - name: Created',
        '        fields:',
        '          - qty: Int',
        '          - price: Decimal(2)',
        '      - name: SharedEv',
        'readModels:',
        '  - name: PromoView',
        '    sourceEvents: [Order.Created]',
        '    visibleTo: [Admin, GhostViewer]',
        '    fields:',
        '      - name: decQty',
        '        type: Decimal(2)',
        '        source: eventField:Order.Created.qty',
        '      - name: label',
        '        type: String',
        '        source: derived:calc',
        '        examples:',
        '          - event: Order.Created',
        '            eventFields: [notAnObject]',
        '            expect: "ok"',
        'ports:',
        '  - name: OrderPort',
        '    operations:',
        '      - name: inspect',
        '        parameters:',
        '          - orderId: String',
        '          - userId: String',
        '        returns: PromoView',
        '        authz:',
        '          mode: resource-policy',
        '          contextParams:',
        '            - orderId',
        '            - "acct: param.orderId"',
        '            - { name: org, from: header.x-org }',
        '          bindPrincipal:',
        '            - { param: userId, from: "" }',
        '          resource:',
        '            type: Order',
        '            ownerField: missingOwner',
        '          requiresEntitlement:',
        '            - { code: view, source: Order }',
        '            - { code: ghost, source: MissingSource }',
        '      - name: crossSubdomain',
        '        authz:',
        '          mode: resource-policy',
        '          resource:',
        '            type: OtherCtx.Order',
        '            ownerField: anyOwner',
        'stories:',
        '  - name: PlaceOrder',
        '    dispose:',
        '      permanentOn: [ERR_PERM]',
        '      message: permanently disposed',
        '  - name: SimpleStory',
        'pipelines:',
        '  - id: PL1',
        '    name: OrderPipe',
        '    steps:',
        '      - id: PS1',
        '        command: Order.MissingCmd',
        '      - id: PS2',
        'useCases:',
        '  - id: UC1',
        '    name: Steps',
        '    steps:',
        '      - id: S1',
        '        aggregate: Order',
        '        command: CreateA',
        '      - id: S2',
        '        aggregate: Order',
        'externContracts:',
        '  - name: mqZeroRedeliv',
        '    protocol:',
        '      transport: mq',
        '      mq:',
        '        channel: orders.v1',
        '        direction: consume',
        '        delivery: at-least-once',
        '        dlq:',
        '          channel: orders.dlq',
        '          maxRedeliveries: 0',
      ].join('\n'),
      'utf8',
    );

    // Default excludeBindings=false loads extra.binding.yaml (BindingRole present!) (L647)
    const withBindings = loadV2Structures(tmpDir);
    assert.equal(withBindings.structures.roles.some((r) => r.name === 'BindingRole'), true);
    const withoutBindings = loadV2Structures(tmpDir, { excludeBindings: true });
    assert.equal(withoutBindings.structures.roles.some((r) => r.name === 'BindingRole'), false);

    const codes = new Set(withBindings.diagnostics.map((d) => d.code));
    // L2358: subdomain falls back to context ('core'), NOT 'default'
    assert.equal(withBindings.subdomain, 'core');
    // L530: valid stateApi.authz preserved
    assert.equal(withBindings.structures.stateApi?.authz?.mode, 'static-roles');
    // L584: object waiveLineage preserved; array waiveLineage rejected
    assert.equal(withBindings.structures.aggregates[0].stateFields[0].waiveLineage?.reason, 'audit-log');
    assert.equal(codes.has('V2_INVALID_LINEAGE_WAIVER'), true);
    // L120: contextParams string & object forms normalized
    const inspectOp = withBindings.structures.ports[0].operations[0];
    assert.deepEqual(inspectOp.authz.contextParams, [
      { name: 'orderId', from: 'param.orderId' },
      { name: 'acct', from: 'param.orderId' },
      { name: 'org', from: 'header.x-org' },
    ]);
    // L164: bindPrincipal with param truthy & from empty is dropped and reports invalid entry
    assert.equal(withBindings.diagnostics.some((d) => /invalid authz\.bindPrincipal entry/u.test(d.message)), true);
    assert.equal(inspectOp.authz.bindPrincipal?.length ?? 0, 0);
    // L206: local aggregate missing ownerField errors; cross-subdomain does NOT error on anyOwner
    assert.equal(codes.has('V2_AUTHZ_UNKNOWN_RESOURCE_FIELD'), true);
    assert.equal(withBindings.diagnostics.some((d) => /anyOwner/u.test(d.message)), false);
    // L244: local missing entitlement source errors; existing Order does NOT
    assert.equal(codes.has('V2_AUTHZ_UNKNOWN_ENTITLEMENT_SOURCE'), true);
    assert.equal(withBindings.diagnostics.some((d) => /"view"/u.test(d.message)), false);
    // L1007: Int -> Decimal(2) via eventField: rejected when allowNumericPromotion: false
    assert.equal(codes.has('V2_READMODEL_FIELD_TYPE_MISMATCH'), true);
    assert.equal(withBindings.diagnostics.some((d) => /decQty/u.test(d.message)), true);
    // L1232 & L2029: top-level hotspots collected and unqualified Created resolved to Order.Created
    const topHs = withBindings.structures.eventFlow.hotspots.find((h) => h.id === 'TOP_HS');
    assert.deepEqual(topHs?.linkedEvents, ['Order.Created']);
    // L1462: ambiguous implicit event fields across CreateA/CreateB
    assert.equal(codes.has('V2_AMBIGUOUS_IMPLICIT_EVENT_FIELDS'), true);
    // L1565: array eventFields ignored
    assert.equal(Object.hasOwn(withBindings.structures.readModels[0].fields[1].examples[0], 'eventFields'), false);
    // L1638: readModel visibleTo GhostViewer rejected
    assert.equal(withBindings.diagnostics.some((d) => /GhostViewer/u.test(d.message)), true);
    // L1725: story dispose object normalized, missing dispose omitted/null
    const placeStory = withBindings.structures.stories.find((s) => s.name === 'PlaceOrder');
    const simpleStory = withBindings.structures.stories.find((s) => s.name === 'SimpleStory');
    assert.deepEqual(placeStory.dispose, { permanentOn: ['ERR_PERM'], message: 'permanently disposed' });
    assert.equal(simpleStory.dispose ?? null, null);
    // L1829: pipeline step command validated and preserved vs omitted
    assert.equal(codes.has('V2_PIPELINE_UNKNOWN_REFERENCE'), true);
    assert.equal(withBindings.structures.pipelines[0].steps[0].command, 'Order.MissingCmd');
    assert.equal(Object.hasOwn(withBindings.structures.pipelines[0].steps[1], 'command'), false);
    // L2532: MQ consume with non-empty dlq.channel but maxRedeliveries=0 still emits V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ
    assert.equal(codes.has('V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ'), true);

    // L443: stateApi.authz as non-object string triggers V2_STATE_API "must be an object"
    const badAuthzDir = path.join(tmpDir, 'bad-authz');
    fs.mkdirSync(badAuthzDir, { recursive: true });
    fs.writeFileSync(
      path.join(badAuthzDir, 'a.yaml'),
      'stateApi:\n  authz: "bad-string"\naggregates:\n  - name: A\n',
      'utf8',
    );
    const badAuthz = loadV2Structures(badAuthzDir);
    assert.equal(badAuthz.diagnostics.some((d) => d.code === 'V2_STATE_API' && /must be an object/u.test(d.message)), true);
    assert.equal(badAuthz.structures.stateApi?.authz, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
