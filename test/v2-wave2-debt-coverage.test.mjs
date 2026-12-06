import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileExecution } from '../lib/execution/compile.mjs';
import { renderScalaTypedSampleValue } from '../lib/v2/targets/scala-play/scala-domain.mjs';
import { renderCheckV2Human } from '../lib/v2/check-v2.mjs';
import { literalScalaExpr } from '../lib/v2/test-emitter/readside-projection-tck.mjs';
import { compileReadsideFoldExpr } from '../lib/v2/targets/scala-play/readside.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { extractScalarLiteralBounds } from '../lib/ears/smt-encoder.mjs';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const REQUIRED_SAGA_CAPABILITIES = [
  'durable-commit-decision',
  'durable-abort-decision',
  'typed-nonterminal-unknown',
  'safe-status-reattach',
  'receipt-reconciliation',
  'participant-idempotency-query',
  'pinned-definition-codec',
  'manual-evidence-authorization',
  'cancel-before-prepare-fencing',
  'durable-manifest',
];

const RECEIPT_IDENTITY = ['txid', 'definition-version', 'args-digest', 'participant', 'resource', 'step', 'phase'];
const OPERATION_IDENTITY = ['txid', 'definition-version', 'participant', 'resource', 'step', 'phase'];

function makePhaseBinding(port, commandName, eventName, outputs = []) {
  return {
    kind: 'command',
    port,
    commandMapper: `wallet.mappers.${commandName}`,
    confirmation: { kind: 'durable-receipt', eventRef: { aggregate: 'Wallet', name: eventName }, mapper: `wallet.mappers.${eventName}`, outputs },
    query: { mapper: `wallet.queries.${commandName}`, mode: 'read-only', identity: RECEIPT_IDENTITY, resultKinds: ['confirmed', 'not-executed', 'unknown'] },
    receipt: { mapper: `wallet.receipts.${commandName}`, version: 'r1', durable: true, identity: RECEIPT_IDENTITY, payloadCompatibility: 'exact', evidence: 'reservation-decision-effect-reconciliation' },
    idempotency: { mapper: `wallet.idempotency.${commandName}`, identity: OPERATION_IDENTITY, payloadConflict: 'reject', attemptIdentity: 'excluded' },
  };
}

function buildAwaitChildExecutionFixtures() {
  const sagaRefText = fs.readFileSync(path.join(REPO_ROOT, 'skills/coarising_saga_monarch/references/saga_schema.md'), 'utf8');
  const monarchRefText = fs.readFileSync(path.join(REPO_ROOT, 'skills/coarising_saga_monarch/references/monarch_execution_schema.md'), 'utf8');
  const sagaDef = [...sagaRefText.matchAll(/```json\n([\s\S]*?)```/gu)]
    .map((m) => JSON.parse(m[1]))
    .find((o) => o.id === 'wallet-transfer-v1');
  const baseSagaPipeline = [...monarchRefText.matchAll(/```json\n([\s\S]*?)```/gu)]
    .map((m) => JSON.parse(m[1]))
    .find((o) => o.id === 'wallet-transfer-run');

  const parentPipeline = structuredClone(baseSagaPipeline);
  parentPipeline.execution.inputs.push({ id: 'stageOcc', type: 'OperationId', durability: 'start-record' });
  parentPipeline.execution.recovery.inputs.push('input:stageOcc');
  parentPipeline.steps[0].execution.outcomes.find((o) => o.kind === 'success').action = 'continue';
  parentPipeline.steps.push({
    id: 'await-settlement-child',
    name: 'Await settlement child pipeline',
    execution: {
      reads: [
        { slot: 'src', ref: 'input:operationId', type: 'OperationId' },
        { slot: 'occ', ref: 'input:stageOcc', type: 'OperationId' },
        { slot: 'amt', ref: 'input:amount', type: 'Money' },
      ],
      writes: [
        { id: 'childManifestId', slot: 'childManifestId', type: 'OperationId', durability: 'checkpoint' },
      ],
      outcomes: [
        { code: 'child-ok', kind: 'success', action: 'continue' },
        { code: 'child-rej', kind: 'business-rejection', action: 'stop' },
        { code: 'child-fail', kind: 'business-rejection', action: 'stop' },
        { code: 'child-rec', kind: 'infrastructure-failure', action: 'manual-recovery' },
        { code: 'child-unk', kind: 'unknown-effect', action: 'manual-recovery' },
      ],
      awaitChildRun: {
        childRun: {
          planRef: { pipelineId: 'settlement-child-plan' },
          identity: {
            derivation: 'durable-parent-step',
            source: { ref: 'input:operationId', type: 'OperationId' },
            stepId: 'await-settlement-child',
            stageOccurrence: { ref: 'input:stageOcc', type: 'OperationId' },
            conflict: 'reject-different-args',
          },
          payload: [
            { slot: 'amount', ref: 'input:amount', type: 'Money' },
          ],
          payloadCompatibility: 'exact',
        },
        start: 'durable-intent-before-start',
        completionMode: 'await-terminal',
        results: [
          { resultKind: 'succeeded', code: 'child-ok', outputs: [{ slot: 'childManifestId', ref: 'result:childManifestId', type: 'OperationId' }] },
          { resultKind: 'child-rejected', code: 'child-rej', outputs: [] },
          { resultKind: 'child-failed', code: 'child-fail', outputs: [] },
          { resultKind: 'recovery-required', code: 'child-rec', outputs: [] },
          { resultKind: 'outcome-unknown', code: 'child-unk', outputs: [] },
        ],
      },
    },
  });

  const childPlan = {
    id: 'settlement-child-plan',
    name: 'Settlement Child Plan',
    monarch: { stages: [{ id: 's1' }] },
    steps: [{ id: 's1', name: 'Stage 1' }],
  };

  const canonical = {
    schemaVersion: 'truthsrc/v1',
    workshop: 'w2-await-child-verification',
    valueObjects: [{ name: 'Money', fields: [{ name: 'amount', dataType: 'String' }, { name: 'currency', dataType: 'String' }] }],
    aggregates: [
      {
        name: 'Wallet',
        identifier: { name: 'walletId', dataType: 'WalletId' },
        commands: [
          { name: 'PrepareDebit', parameters: [{ name: 'walletId', dataType: 'WalletId' }, { name: 'txId', dataType: 'TxId' }, { name: 'amount', dataType: 'Money' }], produces: ['DebitPrepared'] },
          { name: 'CommitDebit', parameters: [{ name: 'walletId', dataType: 'WalletId' }, { name: 'holdId', dataType: 'HoldId' }], produces: ['DebitCommitted'] },
          { name: 'ReleaseDebit', parameters: [{ name: 'walletId', dataType: 'WalletId' }, { name: 'holdId', dataType: 'HoldId' }], produces: ['DebitReleased'] },
          { name: 'PrepareCredit', parameters: [{ name: 'walletId', dataType: 'WalletId' }, { name: 'txId', dataType: 'TxId' }, { name: 'amount', dataType: 'Money' }], produces: ['CreditPrepared'] },
          { name: 'CommitCredit', parameters: [{ name: 'walletId', dataType: 'WalletId' }, { name: 'holdId', dataType: 'HoldId' }], produces: ['CreditCommitted'] },
          { name: 'ReleaseCredit', parameters: [{ name: 'walletId', dataType: 'WalletId' }, { name: 'holdId', dataType: 'HoldId' }], produces: ['CreditReleased'] },
        ],
        events: [
          { name: 'DebitPrepared', payloads: [{ name: 'holdId', dataType: 'HoldId' }] },
          { name: 'DebitCommitted', payloads: [] },
          { name: 'DebitReleased', payloads: [] },
          { name: 'CreditPrepared', payloads: [{ name: 'holdId', dataType: 'HoldId' }] },
          { name: 'CreditCommitted', payloads: [] },
          { name: 'CreditReleased', payloads: [] },
        ],
      },
      {
        name: 'TransferOrder',
        identifier: { name: 'transferOrderId', dataType: 'OperationId' },
        commands: [
          {
            name: 'InitiateTransfer',
            parameters: [
              { name: 'operationId', dataType: 'OperationId', origin: 'BUSINESS_INPUT' },
              { name: 'fromWalletId', dataType: 'WalletId', origin: 'BUSINESS_INPUT' },
              { name: 'toWalletId', dataType: 'WalletId', origin: 'BUSINESS_INPUT' },
              { name: 'amount', dataType: 'Money', origin: 'BUSINESS_INPUT' },
            ],
            produces: [],
          },
        ],
        events: [
          { name: 'TransferSucceeded', payloads: [{ name: 'txid', dataType: 'TxId' }] },
          { name: 'TransferRejected', payloads: [{ name: 'txid', dataType: 'TxId' }] },
          { name: 'TransferCompensated', payloads: [{ name: 'txid', dataType: 'TxId' }] },
          { name: 'TransferRecoveryRequired', payloads: [{ name: 'txid', dataType: 'TxId' }] },
          { name: 'TransferOutcomeUnknown', payloads: [{ name: 'txid', dataType: 'TxId' }] },
        ],
      },
    ],
    sagas: [sagaDef],
    pipelines: [parentPipeline, childPlan],
  };

  const sagaBinding = {
    schemaVersion: 'truthsrc.saga-binding/v1',
    sagas: [
      {
        sagaId: 'wallet-transfer-v1',
        version: 'v1',
        module: 'wallet.saga.WalletTransferSaga',
        engine: {
          artifact: 'com.example:saga-core_2.13:0.2.1',
          apiMode: 'strict',
          entrypoint: 'com.example.saga.StrictSagaCoordinator',
          capabilities: { required: REQUIRED_SAGA_CAPABILITIES },
        },
        codec: { id: 'wallet-transfer-codec', version: 'c1', compatibleVersions: ['c1'], mapper: 'wallet.codecs.WalletTransferCodec' },
        types: [
          { id: 'TxId', canonicalType: 'TxId', implementation: 'wallet.model.TxId', kind: 'id', minLength: 1, maxLength: 128 },
          { id: 'OperationId', canonicalType: 'OperationId', implementation: 'wallet.model.OperationId', kind: 'id', minLength: 1, maxLength: 128 },
          { id: 'WalletId', canonicalType: 'WalletId', implementation: 'wallet.model.WalletId', kind: 'id', minLength: 1, maxLength: 128 },
          { id: 'HoldId', canonicalType: 'HoldId', implementation: 'wallet.model.HoldId', kind: 'id', minLength: 1, maxLength: 128 },
          { id: 'Money', canonicalType: 'Money', implementation: 'wallet.model.Money', kind: 'money', currency: 'ISO-4217', amountEncoding: 'decimal-string', scale: 2, precision: 18, codec: 'wallet.codecs.MoneyCodec' },
        ],
        participants: [
          { participantId: 'source-wallet', addressing: { resolver: 'wallet.addressing.WalletResolver', aggregate: 'Wallet', resourceType: 'WalletId', mode: 'exact-resource' } },
          { participantId: 'target-wallet', addressing: { resolver: 'wallet.addressing.WalletResolver', aggregate: 'Wallet', resourceType: 'WalletId', mode: 'exact-resource' } },
        ],
        steps: [
          {
            stepId: 'debit-source',
            phases: {
              prepare: makePhaseBinding('wallet.ports.WalletParticipant', 'PrepareDebit', 'DebitPrepared', [{ slot: 'holdId', ref: 'receipt:holdId', type: 'HoldId' }]),
              commit: makePhaseBinding('wallet.ports.WalletParticipant', 'CommitDebit', 'DebitCommitted'),
              compensate: makePhaseBinding('wallet.ports.WalletParticipant', 'ReleaseDebit', 'DebitReleased'),
            },
          },
          {
            stepId: 'credit-target',
            phases: {
              prepare: makePhaseBinding('wallet.ports.WalletParticipant', 'PrepareCredit', 'CreditPrepared', [{ slot: 'holdId', ref: 'receipt:holdId', type: 'HoldId' }]),
              commit: makePhaseBinding('wallet.ports.WalletParticipant', 'CommitCredit', 'CreditCommitted'),
              compensate: makePhaseBinding('wallet.ports.WalletParticipant', 'ReleaseCredit', 'CreditReleased'),
            },
          },
        ],
        triggerMappers: [{ triggerId: 'start-transfer', argsMapper: 'wallet.triggers.InitiateTransferArgs', idempotencyMapper: 'wallet.triggers.InitiateTransferIdempotency' }],
        completionMappers: [
          { kind: 'succeeded', mapper: 'wallet.completions.TransferSucceeded' },
          { kind: 'rejected-before-effects', mapper: 'wallet.completions.TransferRejected' },
          { kind: 'compensated', mapper: 'wallet.completions.TransferCompensated' },
          { kind: 'recovery-required', mapper: 'wallet.completions.TransferRecoveryRequired' },
          { kind: 'outcome-unknown', mapper: 'wallet.completions.TransferOutcomeUnknown' },
        ],
      },
    ],
  };

  const execBinding = {
    schemaVersion: 'truthsrc.execution-binding/v1',
    sagaBindings: sagaBinding,
    pipelines: [
      {
        pipelineId: 'wallet-transfer-run',
        engine: 'monarch-persistence/0.2.1',
        module: 'wallet.execution.WalletTransferRun',
        codec: { id: 'wallet-run-codec', version: 'c1', compatibleVersions: ['c1'] },
        types: [
          { id: 'TxId', implementation: 'wallet.model.TxId' },
          { id: 'OperationId', implementation: 'wallet.model.OperationId' },
          { id: 'WalletId', implementation: 'wallet.model.WalletId' },
          { id: 'Money', implementation: 'wallet.model.Money' },
        ],
        ports: [],
        invocations: [
          {
            stepId: 'run-transfer',
            ref: { sagaId: 'wallet-transfer-v1', version: 'v1' },
            adapter: 'wallet.execution.WalletTransferSagaAdapter',
            runtime: { artifact: 'com.example:saga-core_2.13:0.2.1', apiMode: 'strict', entrypoint: 'com.example.saga.StrictSagaCoordinator' },
            argsCodec: { id: 'wallet-transfer-codec', version: 'c1', mapper: 'wallet.codecs.WalletTransferCodec' },
            resultCodec: { id: 'wallet-transfer-result-codec', version: 'c1', mapper: 'wallet.codecs.WalletTransferResultCodec' },
            transactionIdentity: { mapper: 'wallet.execution.WalletTransferIdentityMapper', derivation: 'durable-source-stage', payloadCompatibility: 'exact' },
          },
        ],
        childRuns: [
          {
            stepId: 'await-settlement-child',
            planRef: { pipelineId: 'settlement-child-plan' },
            runtime: { artifact: 'com.example:monarch-child-runtime_2.13:1.0.0', apiMode: 'strict' },
            journal: { pidPrefix: 'settlement-child-' },
          },
        ],
      },
    ],
  };

  return { canonical, execBinding };
}

test('compileExecution validates awaitChildRun happy path and all fail-closed invariants', () => {
  const { canonical, execBinding } = buildAwaitChildExecutionFixtures();
  const okRes = compileExecution(canonical, execBinding);
  assert.deepEqual(okRes.diagnostics, [], `expected clean awaitChildRun compile: ${JSON.stringify(okRes.diagnostics, null, 2)}`);

  // Negative 1: missing childRun binding + wrong planRef + bad stepId + unused read + bad result outputs + bad outcome kind
  const badCanonical = structuredClone(canonical);
  const badBinding = structuredClone(execBinding);
  badBinding.pipelines[0].childRuns = [];
  const step = badCanonical.pipelines[0].steps[1];
  step.execution.reads.push({ slot: 'unusedSlot', ref: 'input:fromWalletId', type: 'WalletId' });
  step.execution.awaitChildRun.childRun.planRef.pipelineId = 'nonexistent-plan';
  step.execution.awaitChildRun.childRun.identity.stepId = 'wrong-step';
  step.execution.awaitChildRun.results[1].outputs = [{ slot: 'childManifestId', ref: 'result:childManifestId', type: 'OperationId' }];
  step.execution.awaitChildRun.results[0].outputs = [];
  step.execution.outcomes.find((o) => o.code === 'child-rej').kind = 'success';
  const badRes = compileExecution(badCanonical, badBinding);
  const codes = new Set(badRes.diagnostics.map((d) => d.code));
  assert.ok(codes.has('EXECUTION_AWAIT_BINDING_MISSING'));
  assert.ok(codes.has('EXECUTION_AWAIT_PLAN_MISSING'));
  assert.ok(codes.has('EXECUTION_AWAIT_IDENTITY_OPEN'));
  assert.ok(codes.has('EXECUTION_AWAIT_READ_UNUSED'));
  assert.ok(codes.has('EXECUTION_AWAIT_RESULT_KIND'));
  assert.ok(codes.has('EXECUTION_AWAIT_RESULT_OUTPUT'));

  // Negative 2: child binding pinning wrong plan + missing preceding invokeSaga + step-write payload source
  const bad2Canonical = structuredClone(canonical);
  const bad2Binding = structuredClone(execBinding);
  bad2Binding.pipelines[0].childRuns[0].planRef.pipelineId = 'other-plan';
  bad2Canonical.pipelines[0].steps[0].execution.outcomes.find((o) => o.kind === 'success').action = 'stop';
  bad2Canonical.pipelines[0].steps[1].execution.reads.push({
    slot: 'fromStep',
    ref: 'step:run-transfer:txid',
    type: 'TxId',
  });
  bad2Canonical.pipelines[0].steps[1].execution.awaitChildRun.childRun.payload = [
    { slot: 'txid', ref: 'step:run-transfer:txid', type: 'TxId' },
  ];
  const bad2Res = compileExecution(bad2Canonical, bad2Binding);
  const codes2 = new Set(bad2Res.diagnostics.map((d) => d.code));
  assert.ok(codes2.has('EXECUTION_AWAIT_PLAN_MISSING'));
  assert.ok(codes2.has('EXECUTION_AWAIT_PRECEDES'));
  assert.ok(codes2.has('EXECUTION_AWAIT_SOURCE'));
});

test('renderScalaTypedSampleValue covers scalars, optional, sequence, map, unit-decimal/scalar exacts, VOs, and fallbacks', () => {
  const nominalIdx = {
    exactByName: new Map([
      ['Money', { name: 'Money', form: 'unit-decimal', amountField: 'amount', unitField: 'currency', units: ['USD'] }],
      ['Rate', { name: 'Rate', form: 'decimal', amountField: 'value' }],
    ]),
    voByName: new Map([
      ['LineItem', {
        name: 'LineItem',
        fields: [
          { name: 'sku', resolvedType: { kind: 'string' } },
          { name: 'qty', resolvedType: { kind: 'int' } },
        ],
      }],
    ]),
  };
  const pkg = 'example.demo';

  assert.equal(renderScalaTypedSampleValue(null, null, nominalIdx, pkg, 'x'), '"sample-x"');
  assert.equal(renderScalaTypedSampleValue(42.9, { kind: 'int' }, nominalIdx, pkg), '42L');
  assert.equal(renderScalaTypedSampleValue(undefined, { kind: 'int' }, nominalIdx, pkg), '100L');
  assert.equal(renderScalaTypedSampleValue(undefined, { kind: 'bool' }, nominalIdx, pkg), 'true');
  assert.equal(renderScalaTypedSampleValue(false, { kind: 'bool' }, nominalIdx, pkg), 'false');
  assert.equal(renderScalaTypedSampleValue('hi', { kind: 'string' }, nominalIdx, pkg), '"hi"');
  assert.equal(renderScalaTypedSampleValue('', { kind: 'string', enumValues: ['ACTIVE'] }, nominalIdx, pkg), '"ACTIVE"');
  assert.equal(renderScalaTypedSampleValue('', { kind: 'string' }, nominalIdx, pkg, 'tag'), '"sample-tag"');
  assert.equal(renderScalaTypedSampleValue('12.34', { kind: 'decimal' }, nominalIdx, pkg), 'BigDecimal("12.34")');
  assert.equal(renderScalaTypedSampleValue(null, { kind: 'decimal' }, nominalIdx, pkg), 'BigDecimal("100.00")');
  assert.equal(renderScalaTypedSampleValue(null, { kind: 'optional', element: { kind: 'int' } }, nominalIdx, pkg), 'None');
  assert.equal(renderScalaTypedSampleValue(7, { kind: 'optional', element: { kind: 'int' } }, nominalIdx, pkg), 'Some(7L)');
  assert.equal(renderScalaTypedSampleValue([], { kind: 'sequence', element: { kind: 'int' } }, nominalIdx, pkg), 'Vector.empty[Long]');
  assert.equal(renderScalaTypedSampleValue([1, 2], { kind: 'sequence', element: { kind: 'int' } }, nominalIdx, pkg), 'Vector(1L, 2L)');
  assert.equal(renderScalaTypedSampleValue({}, { kind: 'map', value: { kind: 'int' } }, nominalIdx, pkg), 'Map.empty[String, Long]');
  assert.equal(renderScalaTypedSampleValue({ a: 3 }, { kind: 'map', value: { kind: 'int' } }, nominalIdx, pkg), 'Map("a" -> 3L)');
  assert.ok(renderScalaTypedSampleValue({ amount: '9.50', currency: 'EUR' }, { kind: 'record', typeName: 'Money' }, nominalIdx, pkg).includes('BigDecimal("9.50"), "EUR"'));
  assert.ok(renderScalaTypedSampleValue('5.00', { kind: 'record', typeName: 'Money' }, nominalIdx, pkg).includes('BigDecimal("5.00"), "USD"'));
  assert.ok(renderScalaTypedSampleValue({ value: '0.25' }, { kind: 'record', typeName: 'Rate' }, nominalIdx, pkg).includes('Rate.create(BigDecimal("0.25"))'));
  assert.ok(renderScalaTypedSampleValue({ sku: 'A1', qty: 3 }, { kind: 'record', typeName: 'LineItem' }, nominalIdx, pkg).includes('LineItem("A1", 3L)'));
  assert.equal(renderScalaTypedSampleValue({}, { kind: 'record', typeName: 'UnknownRec' }, nominalIdx, pkg), 'Map.empty[String, Any]');
  assert.equal(renderScalaTypedSampleValue('raw', { kind: 'other' }, nominalIdx, pkg), '"raw"');
});

test('renderCheckV2Human covers pass, brownfield pass, and compile/verify/coverage failure summaries', () => {
  const bfPass = renderCheckV2Human({
    passed: true,
    brownfieldMode: true,
    targets: ['scala'],
    strict: false,
    compile: { skipped: true },
    verify: {
      onionCheck: { checkedCount: 5, violations: [] },
      testabilityCheck: { violations: [] },
    },
    coverage: null,
  });
  assert.ok(bfPass.includes('brownfield'));
  assert.ok(bfPass.includes('SKIPPED (no coverage manifest configured)'));

  const compileFail = renderCheckV2Human({
    passed: false,
    failedStage: 'compile',
    compile: { diagnostics: [{ severity: 'error', code: 'V2_ERR', message: 'boom' }] },
  });
  assert.ok(compileFail.includes('[ERROR] V2_ERR: boom'));

  const verifyFail = renderCheckV2Human({
    passed: false,
    failedStage: 'verify',
    verify: {
      manifestCheck: { passed: false, errors: ['manifest tampered'] },
      tsCheck: { passed: false, failedSpecIds: [], exitCode: 2 },
      scalaCheck: { passed: false, stage: 'compile', reason: 'scalac error', guidance: 'check imports' },
      provenanceCheck: { passed: false, errors: ['stale provenance'] },
      onionCheck: { passed: false, violations: [{ message: 'onion breach' }] },
      testabilityCheck: { passed: false, violations: [{ message: 'static clock' }] },
      coverageCheck: { passed: false, errors: ['cov < 80%'] },
      mutationCheck: { passed: false, errors: ['1 mutant survived'] },
    },
  });
  for (const tag of ['[MANIFEST]', '[TS]', '[SCALA]', 'guidance:', '[PROVENANCE]', '[ONION]', '[TESTABILITY]', '[COVERAGE]', '[MUTATION]']) {
    assert.ok(verifyFail.includes(tag), `missing ${tag} in:\n${verifyFail}`);
  }

  const covFail = renderCheckV2Human({
    passed: false,
    failedStage: 'coverage',
    coverage: { diagnostics: [{ code: 'V2_COV_UNCLASSIFIED', file: 'Foo.scala', message: 'unclassified' }] },
  });
  assert.ok(covFail.includes('[V2_COV_UNCLASSIFIED] Foo.scala: unclassified'));
});

test('literalScalaExpr and compileReadsideFoldExpr cover all AST nodes and exact/optional coercions', () => {
  const nominalIdx = {
    exactByName: new Map([
      ['Money', { name: 'Money', form: 'unit-decimal', units: ['CNY'] }],
      ['Rate', { name: 'Rate', form: 'decimal' }],
    ]),
    voByName: new Map(),
  };

  // literalScalaExpr
  assert.equal(literalScalaExpr(null, { kind: 'optional', element: { kind: 'string' } }, nominalIdx), 'None');
  assert.equal(literalScalaExpr(undefined, { kind: 'int' }, nominalIdx), '42L');
  assert.equal(literalScalaExpr('raw', null, nominalIdx), '"raw"');
  assert.equal(literalScalaExpr('None', { kind: 'optional', element: { kind: 'int' } }, nominalIdx), 'None');
  assert.equal(literalScalaExpr('42', { kind: 'optional', element: { kind: 'int' } }, nominalIdx), 'Some(42L)');
  assert.equal(literalScalaExpr('abc', { kind: 'string' }, nominalIdx), '"abc"');
  assert.equal(literalScalaExpr(false, { kind: 'bool' }, nominalIdx), 'false');
  assert.equal(literalScalaExpr('TRUE', { kind: 'bool' }, nominalIdx), 'true');
  assert.equal(literalScalaExpr('12.00', { kind: 'int' }, nominalIdx), '12L');
  assert.equal(literalScalaExpr('12.50', { kind: 'decimal' }, nominalIdx), 'BigDecimal("12.50")');
  assert.equal(literalScalaExpr([1, 2], { kind: 'sequence', element: { kind: 'int' } }, nominalIdx), 'Vector(1L, 2L)');
  assert.equal(literalScalaExpr('not-array', { kind: 'sequence', element: { kind: 'int' } }, nominalIdx), 'Vector(42L)');
  assert.equal(literalScalaExpr('10.00|USD', { kind: 'record', typeName: 'Money' }, nominalIdx), 'Money.create(BigDecimal("10.00"), "USD").toOption.get');
  assert.equal(literalScalaExpr('0.05', { kind: 'record', typeName: 'Rate' }, nominalIdx), 'Rate.create(BigDecimal("0.05")).toOption.get');
  assert.equal(literalScalaExpr('x', { kind: 'record', typeName: 'Other' }, nominalIdx), '"sample_v"');
  assert.equal(literalScalaExpr('x', { kind: 'weird' }, nominalIdx), '"x"');

  // compileReadsideFoldExpr
  const foldCtx = {
    evFields: [
      { name: 'amt', resolvedType: { kind: 'int' } },
      { name: 'optNote', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
      { name: 'items', resolvedType: { kind: 'sequence', element: { kind: 'decimal' } } },
    ],
    rmFieldByStateField: new Map([
      ['total', { name: 'totalAmount', resolvedType: { kind: 'decimal' } }],
    ]),
    baseExpr: 'cur',
    nominalIdx,
  };

  assert.equal(compileReadsideFoldExpr(null, foldCtx), null);
  assert.equal(compileReadsideFoldExpr({ kind: 'none' }, { ...foldCtx, targetType: { kind: 'optional', element: { kind: 'string' } } }), 'None');
  assert.equal(compileReadsideFoldExpr({ kind: 'string', value: 'ok' }, { ...foldCtx, targetType: { kind: 'optional', element: { kind: 'string' } } }), 'Some("ok")');
  assert.equal(compileReadsideFoldExpr({ kind: 'boolean', value: true }, { ...foldCtx, targetType: { kind: 'bool' } }), 'true');
  assert.equal(compileReadsideFoldExpr({ kind: 'literal', value: 's' }, foldCtx), '"s"');
  assert.equal(compileReadsideFoldExpr({ kind: 'literal', value: false }, foldCtx), 'false');
  assert.equal(compileReadsideFoldExpr({ kind: 'literal', value: 5 }, { ...foldCtx, targetType: { kind: 'decimal' } }), 'BigDecimal("5")');
  assert.equal(compileReadsideFoldExpr({ kind: 'literal', value: 5 }, { ...foldCtx, targetType: { kind: 'int' } }), '5L');
  assert.equal(compileReadsideFoldExpr({ kind: 'literal', value: {} }, foldCtx), null);
  assert.equal(compileReadsideFoldExpr({ kind: 'number', value: '3.50', scale: 2 }, foldCtx), 'BigDecimal("3.50")');
  assert.equal(compileReadsideFoldExpr({ kind: 'number', value: '7.0' }, foldCtx), '7L');
  assert.equal(compileReadsideFoldExpr({ kind: 'var', name: 'optNote' }, { ...foldCtx, targetType: { kind: 'string' } }), 'e.optNote.getOrElse("")');
  assert.equal(compileReadsideFoldExpr({ kind: 'var', name: 'missing' }, foldCtx), null);
  assert.equal(compileReadsideFoldExpr({ kind: 'member', field: 'missing' }, foldCtx), null);
  assert.equal(compileReadsideFoldExpr({ kind: 'neg', argument: { kind: 'var', name: 'amt' } }, foldCtx), '(-(e.amt))');
  assert.equal(
    compileReadsideFoldExpr(
      { kind: 'arith', op: '+', left: { kind: 'member', field: 'total' }, right: { kind: 'var', name: 'amt' } },
      { ...foldCtx, targetType: { kind: 'decimal' } },
    ),
    '(cur.totalAmount + BigDecimal(e.amt))',
  );
  assert.equal(
    compileReadsideFoldExpr({ kind: 'call', name: 'len', args: [{ kind: 'var', name: 'items' }] }, foldCtx),
    'e.items.size.toLong',
  );
  assert.ok(
    compileReadsideFoldExpr({ kind: 'call', name: 'sum', args: [{ kind: 'var', name: 'items' }] }, foldCtx).includes('foldLeft(BigDecimal("0.00"))'),
  );
  assert.equal(compileReadsideFoldExpr({ kind: 'call', name: 'unknownFn', args: [] }, foldCtx), null);
  assert.equal(compileReadsideFoldExpr({ kind: 'weird' }, foldCtx), null);
});

test('validateReadModelLineage reports every readModel lineage error code cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-w2-rm-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'model.yaml'),
      `system: rmlineage
context: core
aggregates:
  - name: Account
    aliases: [a]
    stateFields:
      - balance: Int = 0
    commands:
      - name: Credit
        parameters:
          - amount: Int
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - amount: Int
readModels:
  - name: BrokenView
    sourceAggregate: GhostAgg
    sourceEvents: [GhostEvent, Account.Credited]
    fields:
      - name: id
        type: String
        source: aggregateIdentity
      - name: badDerived
        type: Int
        source: derived
        examples:
          - event: NoSuchEv
            given: { ghostGiven: 1 }
          - event: Account.Credited
            eventFields: { ghostEvField: 5 }
            expect: 10
      - name: badEvSyntax
        type: Int
        source: "eventField:OnlyOnePart"
      - name: badEvMissing
        type: Int
        source: "eventField:NoSuchEv.amount"
      - name: badEvField
        type: Int
        source: "eventField:Account.Credited.missingField"
      - name: badEvType
        type: String
        source: "eventField:Account.Credited.amount"
      - name: badStateSyntax
        type: Int
        source: "stateField:a.b.c"
      - name: badStateAgg
        type: Int
        source: "stateField:balance"
      - name: badStateField
        type: Int
        source: "stateField:Account.missingState"
      - name: badStateType
        type: String
        source: "stateField:Account.balance"
      - name: badSourceKind
        type: String
        source: "mystery:foo"
`,
      'utf8',
    );

    const loaded = loadV2Structures(tmpDir);
    const codes = new Set(loaded.diagnostics.map((d) => d.code));
    for (const expected of [
      'V2_READMODEL_UNKNOWN_SOURCE_AGGREGATE',
      'V2_READMODEL_UNKNOWN_SOURCE_EVENT',
      'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT',
      'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_EVENT_FIELD',
      'V2_READMODEL_DERIVED_EXAMPLE_UNKNOWN_GIVEN_FIELD',
      'V2_READMODEL_DERIVED_EXAMPLE_MISSING_EXPECT',
      'V2_READMODEL_INVALID_SOURCE',
      'V2_READMODEL_UNKNOWN_SOURCE_FIELD',
      'V2_READMODEL_FIELD_TYPE_MISMATCH',
    ]) {
      assert.ok(codes.has(expected), `expected ${expected} in ${JSON.stringify([...codes])}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractScalarLiteralBounds and SMT encoder map-subfield + quantifier/sum coupling axioms', () => {
  const v = { kind: 'var', name: 'x' };
  const num = (value) => ({ kind: 'number', value: String(value), scale: 0 });
  assert.deepEqual(extractScalarLiteralBounds(null, 'x', 0), { lo: null, hi: null });
  assert.deepEqual(extractScalarLiteralBounds({ kind: 'compare', op: '>=', left: v, right: num(5) }, 'x', 0), { lo: 5n, hi: null });
  assert.deepEqual(extractScalarLiteralBounds({ kind: 'compare', op: '>', left: v, right: num(5) }, 'x', 0), { lo: 6n, hi: null });
  assert.deepEqual(extractScalarLiteralBounds({ kind: 'compare', op: '<=', left: v, right: num(9) }, 'x', 0), { lo: null, hi: 9n });
  assert.deepEqual(extractScalarLiteralBounds({ kind: 'compare', op: '<', left: v, right: num(9) }, 'x', 0), { lo: null, hi: 8n });
  assert.deepEqual(extractScalarLiteralBounds({ kind: 'compare', op: '==', left: num(7), right: v }, 'x', 0), { lo: 7n, hi: 7n });
  assert.deepEqual(extractScalarLiteralBounds({ kind: 'compare', op: '!=', left: v, right: num(7) }, 'x', 0), { lo: null, hi: null });
  assert.deepEqual(
    extractScalarLiteralBounds({ kind: 'not', argument: { kind: 'compare', op: '<', left: v, right: num(10) } }, 'x', 0),
    { lo: 10n, hi: null },
  );
  assert.deepEqual(
    extractScalarLiteralBounds(
      {
        kind: 'binary',
        op: 'and',
        left: { kind: 'compare', op: '>=', left: v, right: num(2) },
        right: { kind: 'compare', op: '<=', left: v, right: num(8) },
      },
      'x',
      0,
    ),
    { lo: 2n, hi: 8n },
  );
  assert.deepEqual(
    extractScalarLiteralBounds(
      {
        kind: 'not',
        argument: {
          kind: 'binary',
          op: 'or',
          left: { kind: 'compare', op: '<', left: v, right: num(3) },
          right: { kind: 'compare', op: '>', left: v, right: num(6) },
        },
      },
      'x',
      0,
    ),
    { lo: 3n, hi: 6n },
  );
  assert.deepEqual(
    extractScalarLiteralBounds(
      {
        kind: 'in',
        element: v,
        target: { kind: 'interval', min: num(1), max: num(10), leftInclusive: false, rightInclusive: false },
      },
      'x',
      0,
    ),
    { lo: 2n, hi: 9n },
  );

  // Full compileCanonicalV2 exercising map subfields + quantifier/sum/len/membership coupling in Z3
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-w2-smt-'));
  try {
    const structDir = path.join(tmpDir, 'structures');
    const domDir = path.join(tmpDir, 'behaviors', 'domain');
    fs.mkdirSync(structDir, { recursive: true });
    fs.mkdirSync(domDir, { recursive: true });
    fs.writeFileSync(
      path.join(structDir, 'model.yaml'),
      `system: smtw2
context: core
valueObjects:
  - name: Entry
    fields:
      - amount: Int
      - status: String
      - active: Bool
aggregates:
  - name: Ledger
    aliases: [l, state]
    stateFields:
      - entries: Map[String, Entry]
      - scores: Seq[Int]
      - tags: Map[String, String]
    commands:
      - name: CheckEntry
        parameters:
          - key: String
        produces: [EntryChecked]
      - name: CheckScores
        parameters: []
        produces: [ScoresChecked]
    events:
      - name: EntryChecked
        fields:
          - key: String
      - name: ScoresChecked
        fields: []
    ruleRefs:
      R_BAD: "invalid entry"
`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(domDir, 'ledger.ears'),
      `slice Ledger.CheckEntry
rules:
  [R_BAD] IF key not in l.entries OR l.entries[key].status != "OPEN" OR l.entries[key].amount <= 0 OR not l.entries[key].active THEN SHALL reject request with R_BAD
  [R_OK]  WHILE key in l.entries AND l.entries[key].status == "OPEN" AND l.entries[key].amount > 0 AND l.entries[key].active WHEN CheckEntry SHALL emit EntryChecked
`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(domDir, 'scores.ears'),
      `slice Ledger.CheckScores
rules:
  [R_BAD] IF len(l.scores) == 0 OR sum(l.scores) <= 0 OR not (forall s in l.scores: (s >= 1 AND s <= 100)) OR not (exists t in l.scores: (t >= 50)) THEN SHALL reject request with R_BAD
  [R_OK]  WHILE len(l.scores) > 0 AND sum(l.scores) > 0 AND (forall s in l.scores: (s >= 1 AND s <= 100)) AND (exists t in l.scores: (t >= 50)) WHEN CheckScores SHALL emit ScoresChecked
`,
      'utf8',
    );
    const compiled = compileCanonicalV2({
      structuresDir: structDir,
      specsPath: domDir,
      solver: 'z3',
      checkGaps: true,
      checkBilingual: false,
    });
    assert.equal(compiled.passed, true, JSON.stringify(compiled.diagnostics));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
