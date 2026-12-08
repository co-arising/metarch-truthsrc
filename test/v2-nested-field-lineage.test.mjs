import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import {
  buildCompletenessReportV2,
  renderCompletenessHumanV2,
  renderCompletenessMarkdownV2,
} from '../lib/v2/completeness.mjs';
import { emitSignoffDocs } from '../lib/v2/signoff.mjs';
import {
  buildNestedStateLeafIndex,
  collectDeepExprPaths,
  markNestedPathAccess,
} from '../lib/v2/lineage/_internal/nested-field-lineage.mjs';

function makeProject(structYaml, earFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-nested-lineage-'));
  const sDir = join(dir, 'structures');
  const bDir = join(dir, 'behaviors');
  mkdirSync(sDir, { recursive: true });
  mkdirSync(bDir, { recursive: true });
  writeFileSync(join(sDir, 'domain.struct.yaml'), structYaml, 'utf8');
  for (const [name, content] of Object.entries(earFiles)) {
    const outPath = join(bDir, name);
    mkdirSync(join(outPath, '..'), { recursive: true });
    writeFileSync(outPath, content, 'utf8');
  }
  return dir;
}

test('Nested Record State Fields: isolates sibling dead / write-only / unwritten / active sub-fields and surfaces them in strict-lineage, completeness-v2, and signoff', () => {
  const yaml = `
system: billing
context: core
valueObjects:
  - name: AuditMeta
    fields:
      - version: Int = 0
      - lastReason: String = ""
      - createdBy: String = ""
      - maxRetries: Int = 3
aggregates:
  - name: Invoice
    aliases: [inv, state]
    stateFields:
      - status: String = "open"
      - meta: AuditMeta
    commands:
      - name: CancelInvoice
        parameters:
          - reason: String
        produces: [InvoiceCancelled]
    events:
      - name: InvoiceCancelled
        fields:
          - reason: String
readModels:
  - name: invoice-audit-view
    sourceAggregate: Invoice
    sourceEvents: [InvoiceCancelled]
    visibleTo: [Ops]
    fields:
      - name: invoiceId
        type: String
        source: aggregateIdentity
      - name: status
        type: String
        source: stateField:Invoice.status
`;
  const ears = `
slice Invoice.CancelInvoice
rules:
  [C1] WHILE inv.status != "open" or inv.meta.version >= inv.meta.maxRetries
       WHEN CancelInvoice
       SHALL reject request with BLOCKED
  [C2] WHILE inv.status == "open" and inv.meta.version < inv.meta.maxRetries
       WHEN CancelInvoice
       SHALL transition inv.status -> "cancelled"
         AND emit InvoiceCancelled
       post:
         inv.meta.version' = inv.meta.version + 1
         inv.meta.lastReason' = reason
`;
  const dir = makeProject(yaml, { 'cancel.ears': ears });
  try {
    const warnRes = compileCanonicalV2({
      structuresDir: join(dir, 'structures'),
      specsPath: join(dir, 'behaviors'),
      checkGaps: false,
      strictLineage: false,
    });
    assert.equal(warnRes.passed, true, JSON.stringify(warnRes.diagnostics, null, 2));
    const cov = warnRes.canonical.lineage.coverage;
    // Top-level state field Invoice.meta is read & written, so top-level dead/writeOnly/unwritten stay empty
    assert.deepEqual(cov.deadStateFields, []);
    assert.deepEqual(cov.writeOnlyStateFields, []);
    assert.deepEqual(cov.unwrittenStateFields, []);
    // Nested leaf level precisely catches sibling gaps!
    assert.deepEqual(cov.deadNestedStateFields, ['Invoice.meta.createdBy']);
    assert.deepEqual(cov.writeOnlyNestedStateFields, ['Invoice.meta.lastReason']);
    assert.deepEqual(cov.unwrittenNestedStateFields, ['Invoice.meta.maxRetries']);

    // strictLineage=true turns nested state field gaps into blocking errors
    const strictRes = compileCanonicalV2({
      structuresDir: join(dir, 'structures'),
      specsPath: join(dir, 'behaviors'),
      checkGaps: false,
      strictLineage: true,
    });
    assert.equal(strictRes.passed, false);
    const errMsgs = strictRes.diagnostics.filter(d => d.severity === 'error').map(d => d.message);
    assert.ok(errMsgs.some(m => m.includes('Invoice.meta.createdBy')), JSON.stringify(errMsgs));
    assert.ok(errMsgs.some(m => m.includes('Invoice.meta.lastReason')), JSON.stringify(errMsgs));
    assert.ok(errMsgs.some(m => m.includes('Invoice.meta.maxRetries')), JSON.stringify(errMsgs));

    // completeness-v2 surfaces nestedStateFields matrix, summary, gaps, markdown, and human output
    const report = buildCompletenessReportV2(warnRes.canonical);
    assert.equal(report.summary.nestedStateFields.total, 4);
    assert.equal(report.summary.nestedStateFields.active, 1);
    assert.equal(report.summary.nestedStateFields.dead, 1);
    assert.equal(report.summary.nestedStateFields.writeOnly, 1);
    assert.equal(report.summary.nestedStateFields.unwritten, 1);
    assert.equal(report.matrices.nestedStateFields.length, 4);
    assert.ok(report.gaps.some(g => g.category === 'nested-state-field' && g.severity === 'gap' && g.target === 'Invoice.meta.createdBy'));
    assert.ok(report.gaps.some(g => g.category === 'nested-state-field' && g.severity === 'warning' && g.target === 'Invoice.meta.lastReason'));

    const md = renderCompletenessMarkdownV2(report);
    assert.match(md, /Nested State Fields \(VO\/Record Leaves\)/u);
    assert.match(md, /## 5b\. Nested Record \/ VO State Field Matrix/u);
    assert.match(md, /Invoice\.meta\.createdBy/u);

    const human = renderCompletenessHumanV2(report);
    assert.match(human, /nestedState : 1\/4 active\/waived/u);

    // signoff/lineage.md includes nested state field coverage rows
    const signoffDir = join(dir, 'signoff');
    emitSignoffDocs(warnRes.canonical, signoffDir);
    const lineageMd = readFileSync(join(signoffDir, 'lineage.md'), 'utf8');
    assert.match(lineageMd, /Dead Nested State Fields \(VO\/Record\) \| 1 \| Invoice\.meta\.createdBy/u);
    assert.match(lineageMd, /Write-Only Nested State Fields \(VO\/Record\) \| 1 \| Invoice\.meta\.lastReason/u);
    assert.match(lineageMd, /Unwritten Nested State Fields \(VO\/Record\) \| 1 \| Invoice\.meta\.maxRetries/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Nested Record State Fields: VO field waivers, root blanket waiver warning, dot-path stateField: & source: state.<f>.<subf> close gaps cleanly', () => {
  const yaml = `
system: billing
context: core
valueObjects:
  - name: AuditMeta
    fields:
      - version: Int = 0
      - name: lastReason
        type: String
        default: ""
        waiveLineage: audit-log
      - name: configLimit
        type: Int
        default: 5
        waiveLineage: immutable-config
      - exportedTag: String = ""
  - name: BlanketBlob
    fields:
      - a: String = ""
      - b: String = ""
      - c: String = ""
aggregates:
  - name: Invoice
    aliases: [inv, state]
    stateFields:
      - status: String = "open"
      - meta: AuditMeta
      - name: legacyBlob
        type: BlanketBlob
        waiveLineage: audit-log
    commands:
      - name: UpdateInvoice
        parameters:
          - reason: String
          - tag: String
        produces: [InvoiceUpdated]
    events:
      - name: InvoiceUpdated
        fields:
          - reason: String
          - tag: String
          - name: snapshotVersion
            type: Int
            source: state.meta.version
            waiveLineage: audit-only
readModels:
  - name: invoice-view
    sourceAggregate: Invoice
    sourceEvents: [InvoiceUpdated]
    visibleTo: [Ops]
    fields:
      - name: invoiceId
        type: String
        source: aggregateIdentity
      - name: exportedTag
        type: String
        source: stateField:Invoice.meta.exportedTag
      - name: status
        type: String
        source: stateField:status
`;
  const ears = `
slice Invoice.UpdateInvoice
rules:
  [U1] WHILE inv.status == "open" and inv.meta.version < inv.meta.configLimit
       WHEN UpdateInvoice
       SHALL transition inv.status -> "updated"
         AND emit InvoiceUpdated
       post:
         inv.meta.version' = inv.meta.version + 1
         inv.meta.lastReason' = reason
         inv.meta.exportedTag' = tag
`;
  const dir = makeProject(yaml, { 'update.ears': ears });
  try {
    const res = compileCanonicalV2({
      structuresDir: join(dir, 'structures'),
      specsPath: join(dir, 'behaviors'),
      checkGaps: false,
      strictLineage: true,
    });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
    const cov = res.canonical.lineage.coverage;
    assert.deepEqual(cov.deadNestedStateFields, []);
    assert.deepEqual(cov.writeOnlyNestedStateFields, []);
    assert.deepEqual(cov.unwrittenNestedStateFields, []);
    // Root-level waiver masking >=3 dead nested sub-fields triggers V2_LINEAGE_BLANKET_WAIVER warning
    assert.ok(
      res.diagnostics.some(d => d.code === 'V2_LINEAGE_BLANKET_WAIVER' && d.message.includes('Invoice.legacyBlob')),
      JSON.stringify(res.diagnostics),
    );
    const report = buildCompletenessReportV2(res.canonical);
    assert.equal(report.summary.nestedStateFields.dead, 0);
    assert.equal(report.summary.nestedStateFields.writeOnly, 0);
    assert.equal(report.summary.nestedStateFields.unwritten, 0);
    assert.ok(report.summary.nestedStateFields.waived >= 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Whole-object propagation, Optional[Record], deep nesting, cycle guard, and unit-decimal atomic exemption produce zero false positives', () => {
  const yaml = `
system: ledger
context: core
exactTypes:
  - name: Money
    form: unit-decimal
    scale: 2
    unitField: currency
    amountField: amount
valueObjects:
  - name: InnerDetail
    fields:
      - code: String = ""
      - label: String = ""
  - name: OuterEnvelope
    fields:
      - inner: InnerDetail
      - count: Int = 0
aggregates:
  - name: Account
    aliases: [acc, state]
    stateFields:
      - balance: Money
      - envelope: Optional[OuterEnvelope]
    commands:
      - name: SyncEnvelope
        parameters:
          - incoming: OuterEnvelope
          - delta: Money
        produces: [EnvelopeSynced]
    events:
      - name: EnvelopeSynced
        fields:
          - incoming: OuterEnvelope
          - delta: Money
readModels:
  - name: account-view
    sourceAggregate: Account
    sourceEvents: [EnvelopeSynced]
    visibleTo: [Ops]
    fields:
      - name: accountId
        type: String
        source: aggregateIdentity
      - name: envelope
        type: Optional[OuterEnvelope]
        source: stateField:Account.envelope
`;
  const ears = `
slice Account.SyncEnvelope
rules:
  [S1] WHILE acc.balance.amount >= 0
       WHEN SyncEnvelope
       SHALL emit EnvelopeSynced
       post:
         acc.balance.amount' = acc.balance.amount + delta.amount
         acc.envelope' = incoming
`;
  const dir = makeProject(yaml, { 'sync.ears': ears });
  try {
    const res = compileCanonicalV2({
      structuresDir: join(dir, 'structures'),
      specsPath: join(dir, 'behaviors'),
      checkGaps: false,
      strictLineage: true,
    });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
    const cov = res.canonical.lineage.coverage;
    assert.deepEqual(cov.deadNestedStateFields, []);
    assert.deepEqual(cov.writeOnlyNestedStateFields, []);
    assert.deepEqual(cov.unwrittenNestedStateFields, []);
    assert.deepEqual(cov.unconsumedNestedEventFields, []);
    // Verify Money (unit-decimal) was NOT split into nested state fields
    const idx = buildNestedStateLeafIndex(res.canonical.structures.aggregates, res.canonical.structures.valueObjects);
    const leafKeys = (idx.leavesByAgg.get('Account') ?? []).map(l => l.key);
    assert.ok(!leafKeys.some(k => k.startsWith('Account.balance.')), `unit-decimal must stay atomic: ${leafKeys}`);
    assert.ok(leafKeys.includes('Account.envelope.inner.code'));
    assert.ok(leafKeys.includes('Account.envelope.inner.label'));
    assert.ok(leafKeys.includes('Account.envelope.count'));

    // Cycle protection on self-referential record resolvedType
    const cyclicNode = { kind: 'record', typeName: 'CyclicNode', fields: { label: { kind: 'string' } } };
    cyclicNode.fields.next = { kind: 'optional', element: cyclicNode };
    const cyclicIdx = buildNestedStateLeafIndex([{
      name: 'Graph',
      stateFields: [{ name: 'root', resolvedType: cyclicNode }],
    }], []);
    const cyclicKeys = (cyclicIdx.leavesByAgg.get('Graph') ?? []).map(l => l.key);
    assert.deepEqual(cyclicKeys, ['Graph.root.label', 'Graph.root.next']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Collection-embedded VO fields: quantifier binding tracks exact element sub-fields while len() does not falsely mark sub-fields read; map index tracks value sub-fields', () => {
  const yaml = `
system: warehouse
context: core
valueObjects:
  - name: LineItem
    fields:
      - sku: String = ""
      - qty: Int = 0
  - name: SlotEntry
    fields:
      - status: String = "free"
      - note: String = ""
aggregates:
  - name: Order
    aliases: [ord, state]
    stateFields:
      - items: Seq[LineItem] = []
      - slots: Map[String, SlotEntry] = []
    commands:
      - name: ReplaceState
        parameters:
          - newItems: Seq[LineItem]
          - slotKey: String
          - entry: SlotEntry
        produces: [StateReplaced]
    events:
      - name: StateReplaced
        fields:
          - newItems: Seq[LineItem]
          - slotKey: String
          - entry: SlotEntry
`;
  const ears = `
slice Order.ReplaceState
rules:
  [R1] WHILE len(ord.items) >= 0 and (forall it in ord.items: it.qty >= 0) and ord.slots[slotKey].status != "locked"
       WHEN ReplaceState
       SHALL emit StateReplaced
       post:
         ord.items' = newItems
         ord.slots'[slotKey] = entry
`;
  const dir = makeProject(yaml, { 'replace.ears': ears });
  try {
    const res = compileCanonicalV2({
      structuresDir: join(dir, 'structures'),
      specsPath: join(dir, 'behaviors'),
      checkGaps: false,
      strictLineage: false,
    });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
    const cov = res.canonical.lineage.coverage;
    // ord.items[].qty is read via quantifier & written via whole assignment -> active
    // ord.items[].sku is written via whole assignment, NOT read (len() is metaOnly!) -> write-only
    // ord.slots{}.status is read via ord.slots[slotKey].status & written via ord.slots[slotKey]' = entry -> active
    // ord.slots{}.note is written via whole map value assignment, never read -> write-only
    assert.deepEqual(cov.writeOnlyNestedStateFields, ['Order.items[].sku', 'Order.slots{}.note']);
    assert.deepEqual(cov.deadNestedStateFields, []);
    assert.deepEqual(cov.unwrittenNestedStateFields, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Nested Event Record Fields: catches unconsumed sub-fields in post:/readModel and propagates whole-object consumption via dispatch/eventField:', () => {
  const yaml = `
system: crm
context: core
valueObjects:
  - name: ContactInfo
    fields:
      - email: String = ""
      - phone: String = ""
aggregates:
  - name: Customer
    aliases: [cust, state]
    stateFields:
      - primaryEmail: String = ""
    commands:
      - name: RegisterCustomer
        parameters:
          - contact: ContactInfo
        produces: [CustomerRegistered]
    events:
      - name: CustomerRegistered
        fields:
          - contact: ContactInfo
readModels:
  - name: customer-email-view
    sourceAggregate: Customer
    sourceEvents: [CustomerRegistered]
    visibleTo: [Ops]
    fields:
      - name: customerId
        type: String
        source: aggregateIdentity
      - name: email
        type: String
        source: eventField:CustomerRegistered.contact.email
`;
  const ears = `
slice Customer.RegisterCustomer
rules:
  [C1] WHILE cust.primaryEmail == ""
       WHEN RegisterCustomer
       SHALL emit CustomerRegistered
       post:
         cust.primaryEmail' = contact.email
`;
  const dir = makeProject(yaml, { 'register.ears': ears });
  try {
    const res = compileCanonicalV2({
      structuresDir: join(dir, 'structures'),
      specsPath: join(dir, 'behaviors'),
      checkGaps: false,
      strictLineage: false,
    });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
    const cov = res.canonical.lineage.coverage;
    assert.deepEqual(cov.unconsumedEventFields, []);
    assert.deepEqual(cov.unconsumedNestedEventFields, ['Customer.CustomerRegistered.contact.phone']);
    const report = buildCompletenessReportV2(res.canonical);
    assert.ok(report.gaps.some(g => g.category === 'nested-event-field' && g.target === 'Customer.CustomerRegistered.contact.phone'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Now verify whole-object readModel consumption (eventField:CustomerRegistered.contact) marks all nested leaves consumed
  const yamlWhole = yaml.replace(
    `      - name: email
        type: String
        source: eventField:CustomerRegistered.contact.email`,
    `      - name: contact
        type: ContactInfo
        source: eventField:CustomerRegistered.contact`,
  );
  const dir2 = makeProject(yamlWhole, { 'register.ears': ears });
  try {
    const res2 = compileCanonicalV2({
      structuresDir: join(dir2, 'structures'),
      specsPath: join(dir2, 'behaviors'),
      checkGaps: false,
      strictLineage: true,
    });
    assert.equal(res2.passed, true, JSON.stringify(res2.diagnostics, null, 2));
    assert.deepEqual(res2.canonical.lineage.coverage.unconsumedNestedEventFields, []);
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('Unit: collectDeepExprPaths and markNestedPathAccess edge cases (null expr, nested call/binary/quantifier fallback, list index ambiguity)', () => {
  assert.deepEqual(collectDeepExprPaths(null), []);
  // Member on non-var call expression falls back to recursing into object
  const paths = collectDeepExprPaths({
    kind: 'member',
    field: 'x',
    object: { kind: 'call', callee: 'customFn', args: [{ kind: 'var', name: 'a' }] },
  });
  assert.deepEqual(paths, [{ chain: ['a'], metaOnly: false }]);

  // Quantifier over non-path collection expression still traverses collection & ignores unbound var
  const qPaths = collectDeepExprPaths({
    kind: 'quantifier',
    variable: 'it',
    collection: { kind: 'call', callee: 'mkList', args: [{ kind: 'var', name: 'src' }] },
    body: {
      kind: 'binary',
      left: { kind: 'member', object: { kind: 'var', name: 'it' }, field: 'v' },
      right: { kind: 'var', name: 'limit' },
    },
  });
  assert.deepEqual(qPaths, [
    { chain: ['src'], metaOnly: true },
    { chain: ['limit'], metaOnly: false },
  ]);

  // List index `{}` matches `[]` leaves cleanly
  const idx = buildNestedStateLeafIndex([{
    name: 'Bag',
    stateFields: [{
      name: 'items',
      resolvedType: {
        kind: 'list',
        element: { kind: 'record', typeName: 'Item', fields: { id: { kind: 'string' }, qty: { kind: 'int' } } },
      },
    }],
  }], []);
  const sink = new Set();
  markNestedPathAccess('Bag', ['items', '{}', 'qty'], idx, sink);
  assert.deepEqual([...sink], ['Bag.items[].qty']);
  markNestedPathAccess('Bag', ['items', '{}'], idx, sink);
  assert.deepEqual([...sink].sort(), ['Bag.items[].id', 'Bag.items[].qty']);
  markNestedPathAccess('Bag', [], idx, sink);
  assert.equal(sink.size, 2);
});

test('Reverse Dead-Input & Typed Extern Output Lineage: catches unused command/port params, unused extern record fields, and surfaces them + unbound dispatches in completeness-v2 & signoff', () => {
  const yaml = `
system: checkout
context: core
valueObjects:
  - name: RiskQuote
    fields:
      - approved: Bool = true
      - score: Int = 0
      - name: traceTag
        type: String
        default: ""
        waiveLineage: audit-only
      - unusedDebugCode: String = ""
  - name: SubmitAck
    fields:
      - accepted: Bool = true
aggregates:
  - name: Cart
    aliases: [cart, state]
    stateFields:
      - status: String = "open"
      - riskScore: Int = 0
    commands:
      - name: Checkout
        parameters:
          - score: Int
          - ghostCmdParam: String
          - name: transientMemo
            type: String
            waiveLineage: transient-input
          - missingFromTrigger: String
        produces: [CheckedOut]
    events:
      - name: CheckedOut
        fields:
          - score: Int
          - name: missingFromTrigger
            type: String
            waiveLineage: audit-only
externContracts:
  - name: quoteRisk
    params:
      - cartId: String
    returns: RiskQuote
ports:
  - name: CheckoutPortal
    operations:
      - name: submit
        parameters:
          - cartId: String
          - ghostPortParam: String
          - name: legacyClientVer
            type: String
            waiveLineage: external-compat
        returns: SubmitAck
stories:
  - name: CheckoutStory
    entryPort: CheckoutPortal
    entryOperation: submit
    callerContract:
      idempotencyKey: "(cartId)"
`;
  const domEars = `
slice Cart.Checkout
rules:
  [D1] WHILE cart.status == "open" and cart.riskScore >= 0
       WHEN Checkout
       SHALL transition cart.status -> "done"
         AND emit CheckedOut
       post:
         cart.riskScore' = score
`;
  const appEars = `
story CheckoutStory layer application
where:
  extern quoteRisk(cartId) as "risk quote"
rules:
  [A1] WHILE quoteRisk(cartId).approved
       WHEN CheckoutPortal.submit
       SHALL dispatch Cart.Checkout
`;
  const dir = makeProject(yaml, {
    'domain/checkout.ears': domEars,
    'application/checkout.story.ears': appEars,
  });
  try {
    const res = compileCanonicalV2({
      structuresDir: join(dir, 'structures'),
      specsPath: join(dir, 'behaviors'),
      checkGaps: false,
      strictLineage: false,
    });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
    const cov = res.canonical.lineage.coverage;
    assert.deepEqual(cov.unusedCommandParameters, ['Cart.Checkout.ghostCmdParam']);
    assert.deepEqual(cov.unusedPortParameters, ['CheckoutPortal.submit.ghostPortParam']);
    assert.deepEqual(cov.unusedExternOutputs, ['quoteRisk.unusedDebugCode']);

    // Verified waivers recorded for transientMemo, legacyClientVer, and traceTag
    const waivedTargets = new Set(res.canonical.lineage.waivers.map(w => `${w.kind}:${w.target}`));
    assert.ok(waivedTargets.has('command-param:Cart.Checkout.transientMemo'));
    assert.ok(waivedTargets.has('port-param:CheckoutPortal.submit.legacyClientVer'));
    assert.ok(waivedTargets.has('extern-output:quoteRisk.traceTag'));

    // completeness-v2 summarizes all 4 field-level input/extern/dispatch gaps
    const report = buildCompletenessReportV2(res.canonical);
    assert.equal(report.summary.inputAndDispatchLineage.unusedCommandParameters, 1);
    assert.equal(report.summary.inputAndDispatchLineage.unusedPortParameters, 1);
    assert.equal(report.summary.inputAndDispatchLineage.unusedExternOutputs, 1);
    assert.ok(report.summary.inputAndDispatchLineage.unboundDispatchParams >= 1);
    assert.ok(report.summary.inputAndDispatchLineage.total >= 4);
    assert.ok(report.gaps.some(g => g.category === 'command-param' && g.target === 'Cart.Checkout.ghostCmdParam'));
    assert.ok(report.gaps.some(g => g.category === 'port-param' && g.target === 'CheckoutPortal.submit.ghostPortParam'));
    assert.ok(report.gaps.some(g => g.category === 'extern-output' && g.target === 'quoteRisk.unusedDebugCode'));
    assert.ok(report.gaps.some(g => g.category === 'dispatch-param' && g.target === 'CheckoutStory[A1]->Cart.Checkout.missingFromTrigger'));

    const md = renderCompletenessMarkdownV2(report);
    assert.match(md, /Input \/ Extern \/ Dispatch Field Gaps \| \d+ items/u);
    const human = renderCompletenessHumanV2(report);
    assert.match(human, /inputFields : \d+ gap\(s\)/u);

    const signoffDir = join(dir, 'signoff');
    emitSignoffDocs(res.canonical, signoffDir);
    const lineageMd = readFileSync(join(signoffDir, 'lineage.md'), 'utf8');
    assert.match(lineageMd, /Unused Command Input Parameters \| 1 \| Cart\.Checkout\.ghostCmdParam/u);
    assert.match(lineageMd, /Unused Port Input Parameters \| 1 \| CheckoutPortal\.submit\.ghostPortParam/u);
    assert.match(lineageMd, /Unused Typed Extern Output Fields \| 1 \| quoteRisk\.unusedDebugCode/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
