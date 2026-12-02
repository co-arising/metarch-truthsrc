import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { emitV2ExecutableTests } from '../lib/v2/test-emitter/emit.mjs';
import { renderStrictExternParamSig } from '../lib/v2/targets/scala-play/scala-domain.mjs';

function buildFixtureProject() {
  const root = mkdtempSync(join(tmpdir(), 'truthsrc-issue5-'));
  const structs = join(root, 'truth', 'structures');
  const behs = join(root, 'truth', 'behaviors');
  mkdirSync(structs, { recursive: true });
  mkdirSync(behs, { recursive: true });

  writeFileSync(join(structs, 'context.yaml'), `
system: demo
context: billing
types:
  - name: CustomerId
    base: String
    constraints:
      minLength: 1
      maxLength: 32
ports:
  - name: RiskGateway
    kind: outbound
  - name: BillingPortal
    kind: inbound
    operations:
      - name: submit
        parameters:
          - customerId: CustomerId
          - checkDate: Int
aggregates:
  - name: Invoice
    id: invoiceId
    aliases: [invoice]
    stateFields:
      - name: invoiceId
        type: String
      - name: status
        type: String
        default: "OPEN"
        enum: [OPEN, PAID]
    commands:
      - name: PayInvoice
        parameters:
          - name: invoiceId
            type: String
    events:
      - name: InvoicePaid
        payload:
          - name: invoiceId
            type: String
externContracts:
  - name: customerVerified
    ownerPort: RiskGateway
    params:
      - customerId: CustomerId
      - checkDate: Int
    protocol:
      transport: http
      endpoint:
        urlKey: risk.server.url
        method: POST
      wire:
        format: json
        envelope: []
        bodyFields: [customerId, checkDate]
      outcomeMapping:
        - when: { field: success, eq: "1" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: customerId
      timeout: 5s
      retries: { max: 1, backoff: fixed }
      legacyAnchor: "RiskClient.java:10"
stories:
  - name: PayInvoiceStory
    role: Customer
    goal: "Pay an open invoice after risk check"
    soThat: "Only verified customers settle invoices"
    coversUseCases: []
    pins: []
    responses: []
`, 'utf8');

  writeFileSync(join(behs, 'invoice.domain.ears'), `
slice Invoice.PayInvoice

rules:
  [PAY_ALREADY_PAID] IF invoice.status != "OPEN"
                     WHEN PayInvoice
                     THEN SHALL succeed-empty

  [PAY_OK]           WHILE invoice.status == "OPEN"
                     WHEN PayInvoice
                     SHALL emit InvoicePaid
                     post:
                       invoice.status' = "PAID"
`, 'utf8');

  writeFileSync(join(behs, 'pay-invoice.story.ears'), `
story PayInvoiceStory layer application

where:
  extern customerVerified(customerId, checkDate) as "Customer verified against RiskGateway"

rules:
  [RISK_01] IF not customerVerified(customerId, checkDate)
            WHEN BillingPortal.submit
            THEN SHALL reject request with RISK_DENIED

  [RISK_02] WHILE customerVerified(customerId, checkDate)
            WHEN BillingPortal.submit
            SHALL dispatch Invoice.PayInvoice
`, 'utf8');

  return { root, structs, behs };
}

describe('Issue #5: Typed ExternPorts & OutboundConnectors from externContracts', () => {
  it('emits exact Scala param types for declared externContracts and @warning Any fallback for undeclared externs', () => {
    const { root, structs, behs } = buildFixtureProject();
    try {
      const compiled = compileCanonicalV2({
        structuresDir: structs,
        specsPath: behs,
        checkBilingual: false,
      });
      assert.equal(compiled.passed, true, `compile failed: ${JSON.stringify(compiled.diagnostics)}`);

      // Verify fallback warning helper when an extern has no matching contract
      const fallbackSig = renderStrictExternParamSig(
        { name: 'unmappedGuard', params: ['customerId'] },
        compiled.canonical,
        'example.billing',
      );
      assert.equal(fallbackSig.hasFallback, true);
      assert.deepEqual(fallbackSig.fallbackParams, ['customerId']);
      assert.equal(fallbackSig.signature, 'customerId: Any');

      const outDir = join(root, 'out');
      generateScalaCqrsPlayServiceV2(compiled.canonical, {
        outDir,
        packageName: 'example.billing',
        withScaffold: true,
      });
      const emitRes = emitV2ExecutableTests(compiled.canonical, {
        outDir,
        targets: ['scala-cqrs-play-service-v2'],
        packageName: 'example.billing',
      });

      const externPortsFile = readFileSync(
        join(outDir, 'generated-scaffold/scala/example/billing/application/services/PayInvoiceStoryPort.scala'),
        'utf8',
      );
      assert.match(externPortsFile, /def customerVerified\(customerId: String, checkDate: Long\): Boolean/);
      assert.doesNotMatch(externPortsFile, /def customerVerified\([^)]*Any/, 'declared extern params must have concrete Scala types');

      const connBackedFile = readFileSync(
        join(outDir, 'generated-scaffold/scala/example/billing/infrastructure/connectors/ConnectorBackedOutboundConnectors.scala'),
        'utf8',
      );
      assert.match(
        connBackedFile,
        /override def customerVerified\(customerId: String, checkDate: Long\): Boolean = Try\(Await\.result\(riskGatewayConnector\.customerVerified\(customerId, checkDate\), externTimeout\)\)\.getOrElse\(false\)/,
      );
      assert.doesNotMatch(
        connBackedFile,
        /riskGatewayConnector\.customerVerified\(toStr\(/,
        'matched typed params should pass directly without Any->toStr/toLongVal casts',
      );

      const defaultConnFile = readFileSync(
        join(outDir, 'generated-scaffold/scala/example/billing/infrastructure/connectors/DefaultOutboundConnectors.scala'),
        'utf8',
      );
      assert.match(defaultConnFile, /override def customerVerified\(customerId: String, checkDate: Long\): Boolean/);

      const appSpecEntry = emitRes.emitted.find(e => e.kind === 'scala-strict-scalatest' && e.target === 'PayInvoiceStory');
      assert.ok(appSpecEntry, 'must emit PayInvoiceStory strict application spec');
      const appSpecFile = readFileSync(appSpecEntry.file, 'utf8');
      assert.match(appSpecFile, /override def customerVerified\(customerId: String, checkDate: Long\): Boolean/);

      const httpSpecEntry = emitRes.emitted.find(e => e.kind === 'scala-strict-interfaces-http');
      assert.ok(httpSpecEntry, 'must emit strict interfaces HTTP spec');
      const httpSpecFile = readFileSync(httpSpecEntry.file, 'utf8');
      assert.match(httpSpecFile, /override def customerVerified\(customerId: String, checkDate: Long\): Boolean/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
