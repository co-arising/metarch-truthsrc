import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { emitV2ExecutableTests } from '../lib/v2/test-emitter/emit.mjs';
import {
  loadCounterpartyFixtures,
  startMockExternsServer,
  validateCounterpartyFixtureDrift,
} from '../lib/v2/mock-externs-v2.mjs';

function buildFixtureProject() {
  const root = mkdtempSync(join(tmpdir(), 'truthsrc-issue8-'));
  const structs = join(root, 'truth', 'structures');
  const behs = join(root, 'truth', 'behaviors');
  const fixturesDir = join(root, 'governance', 'counterparty-fixtures');
  mkdirSync(structs, { recursive: true });
  mkdirSync(behs, { recursive: true });
  mkdirSync(fixturesDir, { recursive: true });

  writeFileSync(join(structs, 'context.yaml'), `
system: demo
context: settlement
types:
  - name: CustomerId
    base: String
    constraints:
      minLength: 1
      maxLength: 32
ports:
  - name: BankGateway
    kind: outbound
  - name: SettlementPortal
    kind: inbound
    operations:
      - name: settle
        parameters:
          - customerId: CustomerId
aggregates:
  - name: Order
    id: orderId
    aliases: [order]
    stateFields:
      - name: orderId
        type: String
      - name: status
        type: String
        default: "NEW"
        enum: [NEW, DONE]
    commands:
      - name: CompleteOrder
        parameters:
          - name: orderId
            type: String
    events:
      - name: OrderCompleted
        payload:
          - name: orderId
            type: String
externContracts:
  - name: bankAccountVerified
    ownerPort: BankGateway
    params:
      - customerId: CustomerId
    protocol:
      transport: http
      endpoint:
        urlKey: bank.server.url
        method: POST
        serviceCode: "SVC001"
      wire:
        format: xml
        envelope: [serviceCode]
        bodyFields: [customerId]
      outcomeMapping:
        - when: { field: returnCode, eq: "000000" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: customerId
      timeout: 5s
      retries: { max: 1, backoff: fixed }
      legacyAnchor: "BankGatewayClient.java:20"
stories:
  - name: SettleOrder
    role: Operator
    goal: "Settle an order after verifying bank account"
    soThat: "Only verified accounts settle"
    coversUseCases: []
    pins: []
    responses: []
`, 'utf8');

  writeFileSync(join(behs, 'order.domain.ears'), `
slice Order.CompleteOrder

rules:
  [ORD_DONE] IF order.status != "NEW"
             WHEN CompleteOrder
             THEN SHALL succeed-empty

  [ORD_OK]   WHILE order.status == "NEW"
             WHEN CompleteOrder
             SHALL emit OrderCompleted
             post:
               order.status' = "DONE"
`, 'utf8');

  writeFileSync(join(behs, 'settle-order.story.ears'), `
story SettleOrder layer application

where:
  extern bankAccountVerified(customerId) as "Bank account verified via BankGateway"

rules:
  [SET_01] IF not bankAccountVerified(customerId)
           WHEN SettlementPortal.settle
           THEN SHALL reject request with BANK_REJECTED

  [SET_02] WHILE bankAccountVerified(customerId)
           WHEN SettlementPortal.settle
           SHALL dispatch Order.CompleteOrder
`, 'utf8');

  writeFileSync(join(fixturesDir, 'bank-gateway.yaml'), `
counterparty: MockBank
sourceDocRef: "counterparty-spec://mock-bank-v1"
endpoints:
  - extern: bankAccountVerified
    transport: http
    urlKey: bank.server.url
    method: POST
    contentType: "application/xml; charset=UTF-8"
    match:
      serviceCode: "SVC001"
      bodyContains: ["customerId"]
    responses:
      - name: primary-success
        status: 200
        outcome: true
        codeField: returnCode
        codeValue: "000000"
        body: "<Response><Head><returnCode>000000</returnCode></Head></Response>"
      - name: account-frozen
        status: 200
        outcome: false
        codeField: returnCode
        codeValue: "ERR_FROZEN"
        body: "<Response><Head><returnCode>ERR_FROZEN</returnCode></Head></Response>"
`, 'utf8');

  return { root, structs, behs, fixturesDir };
}

describe('Issue #8: OuterAdapterWiringTckSpec & Standalone mock-externs-v2', () => {
  it('emits locked OuterAdapterWiringTckSpec.scala with real Guice HandwrittenBindingsModule wiring checks', () => {
    const { root, structs, behs } = buildFixtureProject();
    try {
      const compiled = compileCanonicalV2({ structuresDir: structs, specsPath: behs, checkBilingual: false });
      assert.equal(compiled.passed, true, `compile failed: ${JSON.stringify(compiled.diagnostics)}`);

      const outDir = join(root, 'out');
      const emitRes = emitV2ExecutableTests(compiled.canonical, {
        outDir,
        targets: ['scala-cqrs-play-service-v2'],
        packageName: 'example.settlement',
      });
      const wiringEntry = emitRes.emitted.find(e => e.kind === 'scala-outer-adapter-wiring-tck');
      assert.ok(wiringEntry, 'must emit scala-outer-adapter-wiring-tck');
      const specText = readFileSync(wiringEntry.file, 'utf8');
      assert.match(specText, /new HandwrittenBindingsModule\(\)/);
      assert.match(specText, /outbound\.isInstanceOf\[ConnectorBackedOutboundConnectors\]/);
      assert.match(specText, /classOf\[SettleOrderExternPorts\]/);
      assert.match(specText, /externs\.bankAccountVerified\(/);
      assert.match(specText, /HTTP 500 fails closed \(false\)/);
      assert.doesNotMatch(specText, /ActorSystem|ClusterSharding/, 'outer-adapter wiring TCK must not depend on Akka runtime');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('validates counterparty fixture drift (PASS on aligned, FAIL on response code or urlKey drift)', () => {
    const { root, structs, behs, fixturesDir } = buildFixtureProject();
    try {
      const compiled = compileCanonicalV2({ structuresDir: structs, specsPath: behs, checkBilingual: false });
      assert.equal(compiled.passed, true, `compile failed: ${JSON.stringify(compiled.diagnostics)}`);

      const loaded = loadCounterpartyFixtures(fixturesDir);
      const report = validateCounterpartyFixtureDrift(compiled.canonical, loaded);
      assert.equal(report.passed, true, `expected 0 drift, got: ${JSON.stringify(report.drifts)}`);
      assert.equal(report.matchedCount, 1);

      const drifted = {
        ...loaded,
        endpoints: [
          {
            ...loaded.endpoints[0],
            urlKey: 'wrong.server.url',
            responses: [
              { name: 'bad-ok', status: 200, outcome: true, codeField: 'returnCode', codeValue: '999999', body: '<ok/>' },
            ],
          },
        ],
      };
      const driftRes = validateCounterpartyFixtureDrift(compiled.canonical, drifted);
      assert.equal(driftRes.passed, false);
      assert.ok(driftRes.drifts.some(d => d.code === 'MOCK_FIXTURE_URLKEY_DRIFT'));
      assert.ok(driftRes.drifts.some(d => d.code === 'MOCK_FIXTURE_SUCCESS_CODE_UNMAPPED'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs standalone mock-externs-v2 HTTP server with scenario switching, request capture, and fault injection', async () => {
    const { root, structs, behs, fixturesDir } = buildFixtureProject();
    let srv = null;
    try {
      const compiled = compileCanonicalV2({ structuresDir: structs, specsPath: behs, checkBilingual: false });
      assert.equal(compiled.passed, true);
      srv = await startMockExternsServer({
        canonicalV2: compiled.canonical,
        fixturesPath: fixturesDir,
        host: '127.0.0.1',
        port: 0,
      });
      assert.equal(srv.mode, 'counterparty-fixtures');
      assert.ok(srv.urlOverrides['bank.server.url']);

      const healthRes = await fetch(`${srv.baseUrl}/__truthsrc/health`);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.driftPassed, true);

      const okRes = await fetch(srv.urlOverrides['bank.server.url'], {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml' },
        body: '<Request><serviceCode>SVC001</serviceCode><customerId>C-1</customerId></Request>',
      });
      assert.equal(okRes.status, 200);
      assert.match(await okRes.text(), /000000/);

      const negRes = await fetch(srv.urlOverrides['bank.server.url'], {
        method: 'POST',
        headers: {
          'Content-Type': 'application/xml',
          'X-Truthsrc-Mock-Scenario': 'account-frozen',
        },
        body: '<Request><serviceCode>SVC001</serviceCode><customerId>C-2</customerId></Request>',
      });
      assert.equal(negRes.status, 200);
      assert.match(await negRes.text(), /ERR_FROZEN/);

      const faultRes = await fetch(`${srv.urlOverrides['bank.server.url']}?fault=http-500`, {
        method: 'POST',
        body: '<Request><serviceCode>SVC001</serviceCode><customerId>C-3</customerId></Request>',
      });
      assert.equal(faultRes.status, 500);

      const reqLogRes = await fetch(`${srv.baseUrl}/__truthsrc/requests`);
      const reqLog = await reqLogRes.json();
      assert.equal(reqLog.count, 3);
      assert.equal(reqLog.requests[0].matchedExtern, 'bankAccountVerified');
    } finally {
      if (srv) await srv.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
