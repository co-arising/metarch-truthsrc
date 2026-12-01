# MQ / Event-Stream Protocol Schema & TCK Reference (Issue #7)

## 1. MQ `externContracts[].protocol` Schema

```yaml
externContracts:
  - name: settlementEventPublished
    ownerPort: SettlementBus
    params:
      - eventId: EventId
      - accountId: String
    protocol:
      description: "Publish settlement clearing event to downstream Kafka/MQ topic with partition-key ordering and DLQ."
      transport: mq
      endpoint:
        urlKey: mq.settlement.bootstrap   # Config key ONLY (never literal kafka:// or amqp:// URL)
      wire:
        format: json                      # json | xml | avro | protobuf
        envelope: [eventId, traceId]
        bodyFields: [accountId]
      mq:
        channel: "settlement.events.v1"   # Logical topic/queue/stream name (never a URL)
        channelKind: topic                # topic | queue | stream (default: topic)
        direction: produce                # produce | consume | request-reply (required)
        ordering: partition-key           # partition-key | fifo | none (default: none)
        partitionKeyField: accountId      # Optional key field checked by MQ TCK
        delivery: at-least-once           # at-least-once | at-most-once | exactly-once-outbox (required)
        ack: manual-after-commit          # manual-after-commit | auto | broker-confirm
        dlq:                              # REQUIRED when direction=consume OR delivery=at-least-once
          channel: "settlement.events.v1.dlq"
          maxRedeliveries: 3              # Integer >= 1
        outbox:                           # Optional transactional outbox linkage
          tableKey: outbox.settlement
          aggregateIdField: accountId
        inbox:                            # Optional idempotent consumer dedup linkage
          dedupKeyField: eventId
          ttl: 7d
      outcomeMapping:
        - when: { field: ackStatus, eq: "ACKED" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: eventId
      timeout: 5s
      retries: { max: 3, backoff: exp }
      counterpartyDocRef: "counterparty-spec://clearing-mq-v1#settlement-events"
```

## 2. Compiler Validation Codes (`compile-v2`)

| Error Code | Trigger |
| :--- | :--- |
| `V2_EXTERN_PROTOCOL_MISSING_MQ_BLOCK` | `transport: mq` without `protocol.mq` or without `mq.channel` |
| `V2_EXTERN_PROTOCOL_INVALID_MQ_DIRECTION` | `mq.direction` not in `produce \| consume \| request-reply` |
| `V2_EXTERN_PROTOCOL_INVALID_MQ_DELIVERY` | `mq.delivery` not in `at-least-once \| at-most-once \| exactly-once-outbox` |
| `V2_EXTERN_PROTOCOL_MISSING_MQ_DLQ` | `direction: consume` or `delivery: at-least-once` missing `mq.dlq.{channel, maxRedeliveries >= 1}` |
| `V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT` | Literal broker URL (`kafka://`, `amqp://`, `@`) in `endpoint.urlKey` or `mq.channel` |

## 3. Embedded Zero-Dependency `InMemoryMessageBroker` & 6-Case MQ Protocol TCK

When `emit-tests-v2` emits `<Port>ConnectorProtocolTckSpec.scala` for any `transport: mq` contract, it embeds a zero-dependency pure-Scala `InMemoryMessageBroker` (no Docker, no Kafka/RabbitMQ containers) and locks 6 adversarial & functional tests:

1. **1/6 Embedded Broker Contract**: partition-key FIFO ordering + poison message dead-letter routing into `mq.dlq.channel` after `maxRedeliveries` nacks.
2. **2/6 Happy-Path Channel & Wire Contract**: invokes `<Port>ConnectorImpl.<op>` against the embedded broker (`urlKey`, `mq.channel`, `mq.dlq.channel` published via `sys.props`), verifies `true` and captured `wire.envelope`, `wire.bodyFields`, `idempotencyKey`, and `partitionKeyField`.
3. **3/6 At-Least-Once Redelivery Idempotency**: invokes `<op>` twice with identical arguments and asserts idempotent success.
4. **4/6 Adversarial Poison / Malformed Payload**: injects broken wire payload and asserts fail-closed (`false` or failed `Future`).
5. **5/6 Adversarial Broker Unreachable / Disconnect**: points `urlKey` to unreachable loopback port and asserts fail-closed.
6. **6/6 Adversarial Unknown Ack / Outcome Code**: returns `ERR_MQ_UNKNOWN_9999` and asserts fail-closed (never fail-open).

## 4. Counterparty MQ Fixture Drift Check

`mock-externs-v2 --validate-drift` also cross-checks `transport: mq` fixtures (`channel` and `outcomeMapping` ack codes) against `canonical-v2.json` (`MOCK_FIXTURE_MQ_CHANNEL_DRIFT`, `MOCK_FIXTURE_SUCCESS_CODE_UNMAPPED`).
