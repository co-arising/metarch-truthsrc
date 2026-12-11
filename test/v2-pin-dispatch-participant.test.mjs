// Pin/dispatch participant probes (Barry model 2026-12-11):
// pin lives on participant side, not in saga. Participant pins
// (transactionId + command) as a Requested event into its own ledger
// before dispatch; duplicate transactionId -> AlreadyApplied;
// dispatch is the side effect after pin lands; unbound executor fails fast.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { emitV1OrchestrationSuite } from '../lib/v2/targets/scala-play/orchestration.mjs';

function canonical() {
  return {
    system: 'demo', context: 'core',
    structures: {
      aggregates: [], stories: [], effects: [],
      pipelines: [{
        name: 'purchasePipeline', trigger: 'PurchasePipelineTriggered',
        stages: [{ id: 'generateRequestFile', target: 'PurchaseBatchExecution.StartRequestFileGeneration' }],
      }],
    },
  };
}

describe('pin/dispatch participant emission', () => {
  const { files } = emitV1OrchestrationSuite(canonical(), { packageName: 'com.example.appssv' });
  const participant = files['app/com/example/appssv/application/process/PurchasePipelineParticipant.scala'];
  const ledger = files['app/com/example/appssv/infrastructure/persistence/SagaPinLedgerJdbc.scala'];
  const shared = files['app/com/example/appssv/application/process/SagaPinDispatch.scala'];

  test('participant file emitted with pin-before-dispatch entry points', () => {
    assert.ok(participant, 'PurchasePipelineParticipant.scala missing');
    assert.ok(shared, 'SagaPinDispatch.scala missing');
    assert.match(shared, /sealed trait Phase/);
    assert.match(shared, /case object TryPhase/);
    assert.match(shared, /Requested/);
    assert.match(shared, /AlreadyApplied/);
    assert.match(participant, /def tryPhase/);
    assert.match(participant, /def confirm/);
    assert.match(participant, /def cancel/);
    // pin must be invoked before dispatch in the entry path
    const pinIdx = shared.indexOf('ledger.pin');
    const dispatchIdx = shared.indexOf('executor.dispatch');
    assert.ok(pinIdx >= 0 && dispatchIdx > pinIdx, 'pin must precede dispatch');
  });

  test('unbound executor fails fast, no in-memory fallback', () => {
    assert.ok(shared);
    assert.match(shared, /executor == null/);
    assert.match(shared, /Left\(/);
    assert.doesNotMatch(shared, /InMemory|LinkedHashMap|mutable\.Map/);
  });

  test('persistent JDBC ledger emitted with unique idempotency key', () => {
    assert.ok(ledger, 'SagaPinLedgerJdbc.scala missing');
    assert.match(ledger, /saga_pin_ledger/);
    assert.match(ledger, /PRIMARY KEY|UNIQUE/);
    assert.match(ledger, /transaction_id/);
    assert.match(ledger, /pending|resume/);
  });

  test('resume pending pins after crash without re-pinning', () => {
    assert.ok(shared);
    assert.match(shared, /resumePending/);
    assert.match(shared, /markDispatched/);
  });
});
