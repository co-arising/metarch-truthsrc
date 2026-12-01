import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { emitV2ExecutableTests } from '../lib/v2/test-emitter/emit.mjs';
import { validateCounterpartyFixtureDrift } from '../lib/v2/mock-externs-v2.mjs';

function buildMqProject(mqYamlBlock) {
  const root = mkdtempSync(join(tmpdir(), 'truthsrc-issue7-mq-'));
  const structs = join(root, 'truth', 'structures');
  const behs = join(root, 'truth', 'behaviors');
  mkdirSync(structs, { recursive: true });
  mkdirSync(behs, { recursive: true });

  writeFileSync(join(structs, 'context.yaml'), `
system: demo
context: ledger
types:
  - name: EventId
    base: String
    constraints:
      minLength: 1
      maxLength: 64
ports:
  - name: SettlementBus
    kind: outbound
  - name: LedgerApi
    kind: inbound
    operations:
      - name: publishSettlement
        parameters:
          - eventId: EventId
          - accountId: String
aggregates:
  - name: Posting
    id: postingId
    aliases: [posting]
    stateFields:
      - name: postingId
        type: String
      - name: status
        type: String
        default: "PENDING"
        enum: [PENDING, PUBLISHED]
    commands:
      - name: MarkPublished
        parameters:
          - name: postingId
            type: String
    events:
      - name: PostingPublished
        payload:
          - name: postingId
            type: String
externContracts:
  - name: settlementEventPublished
    ownerPort: SettlementBus
    params:
      - eventId: EventId
      - accountId: String
    protocol:
      transport: mq
      endpoint:
        urlKey: mq.settlement.bootstrap
      wire:
        format: json
        envelope: [eventId, traceId]
        bodyFields: [accountId]
      outcomeMapping:
        - when: { field: ackStatus, eq: "ACKED" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: eventId
      timeout: 5s
      retries: { max: 3, backoff: exp }
      legacyAnchor: "SettlementProducer.java:42"
${mqYamlBlock}
stories:
  - name: PublishSettlementStory
    role: System
    goal: "Publish settlement event over MQ with at-least-once + DLQ guarantees"
    soThat: "Downstream clearing systems process events idempotently"
    coversUseCases: []
    pins: []
    responses: []
`, 'utf8');

  writeFileSync(join(behs, 'posting.domain.ears'), `
slice Posting.MarkPublished

rules:
  [POST_DONE] IF posting.status != "PENDING"
              WHEN MarkPublished
              THEN SHALL succeed-empty

  [POST_OK]   WHILE posting.status == "PENDING"
              WHEN MarkPublished
              SHALL emit PostingPublished
              post:
                posting.status' = "PUBLISHED"
`, 'utf8');

  writeFileSync(join(behs, 'publish-settlement.story.ears'), `
story PublishSettlementStory layer application

where:
  extern settlementEventPublished(eventId, accountId) as "Published to settlement MQ topic"

rules:
  [PUB_01] IF not settlementEventPublished(eventId, accountId)
           WHEN LedgerApi.publishSettlement
           THEN SHALL reject request with MQ_PUBLISH_FAILED

  [PUB_02] WHILE settlementEventPublished(eventId, accountId)
           WHEN LedgerApi.publishSettlement
           SHALL dispatch Posting.MarkPublished
`, 'utf8');

  return { root, structs, behs };
}

describe('Issue #7: transport=mq schema, @cloze guidance, InMemoryMessageBroker & MQ Protocol TCK', () => {
  it('compiles transport=mq, emits MQ guidance comments, InMemoryMessageBroker TCK, and validates MQ fixture drift', () => {
    const validMq = `      mq:
        channel: "settlement.events.v1"
        channelKind: topic
        direction: produce
        ordering: partition-key
        partitionKeyField: accountId
        delivery: at-least-once
        ack: manual-after-commit
        dlq:
          channel: "settlement.events.v1.dlq"
          maxRedeliveries: 3
        outbox:
          tableKey: outbox.settlement
          aggregateIdField: accountId`;
    const { root, structs, behs } = buildMqProject(validMq);
    try {
      const compiled = compileCanonicalV2({ structuresDir: structs, specsPath: behs, checkBilingual: false });
      assert.equal(compiled.passed, true, `compile failed: ${JSON.stringify(compiled.diagnostics)}`);

      const ec = compiled.canonical.structures.externContracts.find(e => e.name === 'settlementEventPublished');
      assert.equal(ec.protocol.transport, 'mq');
      assert.equal(ec.protocol.mq.channel, 'settlement.events.v1');
      assert.equal(ec.protocol.mq.direction, 'produce');
      assert.equal(ec.protocol.mq.ordering, 'partition-key');
      assert.equal(ec.protocol.mq.partitionKeyField, 'accountId');
      assert.equal(ec.protocol.mq.delivery, 'at-least-once');
      assert.equal(ec.protocol.mq.dlq.channel, 'settlement.events.v1.dlq');
      assert.equal(ec.protocol.mq.dlq.maxRedeliveries, 3);
      assert.equal(ec.protocol.mq.outbox.tableKey, 'outbox.settlement');

      const outDir = join(root, 'out');
      generateScalaCqrsPlayServiceV2(compiled.canonical, {
        outDir,
        packageName: 'example.ledger',
        withScaffold: true,
      });
      const connImpl = readFileSync(
        join(outDir, 'handwritten/scala/example/ledger/infrastructure/connectors/SettlementBusConnectorImpl.scala'),
        'utf8',
      );
      assert.match(connImpl, /mq: channel=settlement\.events\.v1 \(topic\) direction=produce delivery=at-least-once ack=manual-after-commit ordering=partition-key partitionKey=accountId/);
      assert.match(connImpl, /mq\.dlq: channel=settlement\.events\.v1\.dlq maxRedeliveries=3/);
      assert.match(connImpl, /mq\.outbox: tableKey=outbox\.settlement aggregateId=accountId/);

      const emitRes = emitV2ExecutableTests(compiled.canonical, {
        outDir,
        targets: ['scala-cqrs-play-service-v2'],
        packageName: 'example.ledger',
      });
      const tckEntry = emitRes.emitted.find(e => e.kind === 'scala-connector-protocol-tck');
      assert.ok(tckEntry, 'must emit MQ connector protocol TCK');
      const tckText = readFileSync(tckEntry.file, 'utf8');
      assert.match(tckText, /class InMemoryMessageBroker/);
      assert.match(tckText, /1\/6 embedded InMemoryMessageBroker channel, ordering & DLQ contract/);
      assert.match(tckText, /2\/6 happy-path MQ channel \(settlement\.events\.v1\) & wire envelope contract/);
      assert.match(tckText, /3\/6 at-least-once redelivery idempotency/);
      assert.match(tckText, /4\/6 adversarial poison\/malformed payload must fail-closed/);
      assert.match(tckText, /5\/6 adversarial broker unreachable\/disconnect must fail-closed/);
      assert.match(tckText, /6\/6 adversarial unknown MQ ack\/outcome code must not fail-open/);

      // Validate MQ drift check PASS & FAIL
      const alignedDrift = validateCounterpartyFixtureDrift(compiled.canonical, {
        endpoints: [
          {
            extern: 'settlementEventPublished',
            transport: 'mq',
            channel: 'settlement.events.v1',
            responses: [{ name: 'acked', outcome: true, codeField: 'ackStatus', codeValue: 'ACKED' }],
          },
        ],
      });
      assert.equal(alignedDrift.passed, true);

      const channelDrift = validateCounterpartyFixtureDrift(compiled.canonical, {
        endpoints: [
          {
            extern: 'settlementEventPublished',
            transport: 'mq',
            channel: 'wrong.topic.v9',
            responses: [{ name: 'acked', outcome: true, codeField: 'ackStatus', codeValue: 'ACKED' }],
          },
        ],
      });
      assert.equal(channelDrift.passed, false);
      assert.ok(channelDrift.drifts.some(d => d.code === 'MOCK_FIXTURE_MQ_CHANNEL_DRIFT'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects missing mq block, invalid direction/delivery, missing dlq, and literal broker URLs', () => {
    const cases = [
      { label: 'missing mq block', block: '', expectedCode: 'V2_EXTERN_PROTOCOL_MISSING_MQ_BLOCK' },
      {
        label: 'invalid direction',
        block: `      mq:\n        channel: "t1"\n        direction: broadcast\n        delivery: at-most-once`,
        expectedCode: 'V2_EXTERN_PROTOCOL_INVALID_MQ_DIRECTION',
      },
      {
        label: 'invalid delivery',
        block: `      mq:\n        channel: "t1"\n        direction: produce\n        delivery: maybe-once`,
        expectedCode: 'V2_EXTERN_PROTOCOL_INVALID_MQ_DELIVERY',
      },
      {
        label: 'missing dlq for at-least-once',
        block: `      mq:\n        channel: "t1"\n        direction: consume\n        delivery: at-least-once`,
        expectedCode: 'V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ',
      },
      {
        label: 'literal broker URL in channel',
        block: `      mq:\n        channel: "kafka://prod-broker:9092/orders"\n        direction: produce\n        delivery: at-most-once`,
        expectedCode: 'V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT',
      },
    ];
    for (const c of cases) {
      const { root, structs, behs } = buildMqProject(c.block);
      try {
        const compiled = compileCanonicalV2({ structuresDir: structs, specsPath: behs, checkBilingual: false });
        assert.equal(compiled.passed, false, `expected compile failure for ${c.label}`);
        assert.ok(
          compiled.diagnostics.some(d => d.code === c.expectedCode),
          `expected ${c.expectedCode} for ${c.label}, got: ${JSON.stringify(compiled.diagnostics.map(d => d.code))}`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
