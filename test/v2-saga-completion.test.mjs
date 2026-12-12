// Saga completion probes (Barry 2026-12-11 15:50 "动手改", 15:55/15:56 refinements):
// generic TxContext lineage, SagaDefinition generation (H-22), strict
// PhasePort adapter, reconciliation projection derived from participant
// metadata. Expected events are REFERENCES to aggregate-defined events
// (single source of truth, never a second event definition); reconcileOn
// selects the subset the reconciliation handler consumes; explicit handler
// binding is an explicit override, never silent.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { emitV1OrchestrationSuite } from '../lib/v2/targets/scala-play/orchestration.mjs';
import { emitV1BlockD } from '../lib/v2/targets/scala-play/block-d-bootstrap.mjs';
import { emitV1BlockC } from '../lib/v2/targets/scala-play/block-c-persistence.mjs';
import { scalaStrictCodegenPlugin } from '../lib/v2/targets/scala-play/scala-domain.mjs';

function project(mutate = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-completion-'));
  fs.mkdirSync(path.join(dir, 'structures'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'behaviors/domain'), { recursive: true });
  const model = {
    sagaExtra: '',
    prepareExpects: '[TransferOutReserved]',
    prepareReconcileOn: '',
    reserveParams: '          - transactionId: String\n          - counterparty: String\n          - amount: Int\n          - orderRef: String\n',
    reconciliation: `    reconciliation:\n      columns:\n        - { name: amount, from: amount }\n        - { name: orderRef, from: orderRef }\n        - { name: counterparty, from: counterparty }\n`,
    reserveProduces: '[TransferOutReserved]',
    extraEvents: '',
    reserveEmit: 'TransferOutReserved',
    reserveSlice: null,
    reservationsOutType: 'Map[String, TransferOut]',
    reservationsInType: 'Map[String, RecordIncoming]',
    reservationSlotOut: 'reservation: transferOut',
    recoveryLine: '',
    resilienceLine: '    resilience: { timeoutPerAttemptSeconds: 5 }\n',
    errorRulesLine: '',
  };
  mutate(model);
  fs.writeFileSync(path.join(dir, 'structures/model.yaml'), `
system: transfer
context: account
valueObjects:
  - name: TransferOut
    fields:
      - counterparty: String
      - amount: Int
      - orderRef: String
  - name: RecordIncoming
    fields:
      - counterparty: String
      - amount: Int
      - orderRef: String
  - name: MoneyTransferArgs
    fields:
      - fromAccount: String
      - toAccount: String
      - amount: Int
      - orderRef: String
aggregates:
  - name: Account
    aliases: [account, state]
    stateFields:
      - name: balance
        type: Int
        default: 1000
      - name: transferOut
        type: ${model.reservationsOutType}
      - name: transferIn
        type: ${model.reservationsInType}
    commands:
      - name: ReserveTransferOut
        parameters:
${model.reserveParams}        produces: ${model.reserveProduces}
      - name: CommitTransferOut
        parameters:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
        produces: [TransferOutCommitted]
      - name: ReleaseTransferOut
        parameters:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
        produces: [TransferOutReleased]
      - name: RecordIncomingTransfer
        parameters:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
        produces: [TransferInRecorded]
      - name: CommitTransferIn
        parameters:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
        produces: [TransferInCommitted]
      - name: CancelIncomingTransfer
        parameters:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
        produces: [TransferInCancelled]
    events:
      - name: TransferOutReserved
        fields:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
      - name: TransferOutCommitted
        fields:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
      - name: TransferOutReleased
        fields:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
      - name: TransferInRecorded
        fields:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
      - name: TransferInCommitted
        fields:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
      - name: TransferInCancelled
        fields:
          - transactionId: String
          - counterparty: String
          - amount: Int
          - orderRef: String
${model.extraEvents}sagas:
  - name: moneyTransfer
    version: 1
    args: MoneyTransferArgs
    participants:
      - name: transferOut
        aggregate: Account
        context: TransferOut
        ${model.reservationSlotOut}
        direction: out
        entity: fromAccount
        contextFrom: { counterparty: toAccount }
        prepare: { command: ReserveTransferOut, expects: ${model.prepareExpects}${model.prepareReconcileOn} }
        confirm: { command: CommitTransferOut, expects: [TransferOutCommitted] }
        cancel: { command: ReleaseTransferOut, expects: [TransferOutReleased] }
      - name: transferIn
        aggregate: Account
        context: RecordIncoming
        reservation: transferIn
        direction: in
        entity: toAccount
        contextFrom: { counterparty: fromAccount }
        prepare: { command: RecordIncomingTransfer, expects: [TransferInRecorded] }
        confirm: { command: CommitTransferIn, expects: [TransferInCommitted] }
        cancel: { command: CancelIncomingTransfer, expects: [TransferInCancelled] }
    preCheck:
      - positive: amount
      - distinct: [fromAccount, toAccount]
    onResult: TransferCompleted
${model.recoveryLine}${model.resilienceLine}${model.errorRulesLine}${model.reconciliation}${model.sagaExtra}`);
  const slice = (aggCmd, event, post) => `
slice Account.${aggCmd}
rules:
  [BAD_AMOUNT] IF amount <= 0 THEN SHALL reject request with BAD_AMOUNT
  [OK] WHILE amount > 0
        WHEN ${aggCmd}
        SHALL emit ${event}
        post:
${post}`;
  const slices = {
    'reserve.ears': model.reserveSlice ?? slice('ReserveTransferOut', model.reserveEmit,
      "          account.transferOut'[transactionId] = reservation\n          account.balance' = account.balance - amount\n"),
    'commit-out.ears': slice('CommitTransferOut', 'TransferOutCommitted',
      "          account.transferOut'[transactionId] = reservation\n"),
    'release-out.ears': slice('ReleaseTransferOut', 'TransferOutReleased',
      "          account.transferOut'[transactionId] = reservation\n          account.balance' = account.balance + amount\n"),
    'record-in.ears': slice('RecordIncomingTransfer', 'TransferInRecorded',
      "          account.transferIn'[transactionId] = reservation\n"),
    'commit-in.ears': slice('CommitTransferIn', 'TransferInCommitted',
      "          account.transferIn'[transactionId] = reservation\n          account.balance' = account.balance + amount\n"),
    'cancel-in.ears': slice('CancelIncomingTransfer', 'TransferInCancelled',
      "          account.transferIn'[transactionId] = reservation\n"),
  };
  for (const [name, content] of Object.entries(slices)) {
    fs.writeFileSync(path.join(dir, 'behaviors/domain', name), content);
  }
  return dir;
}

function compile(dir, bindingsDir = null) {
  return compileCanonicalV2({
    structuresDir: path.join(dir, 'structures'),
    specsPath: path.join(dir, 'behaviors'),
    ...(bindingsDir ? { bindingsPath: bindingsDir } : {}),
    strictLineage: false,
  });
}
const codes = res => res.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
function withProject(mutate, fn) {
  const dir = project(mutate);
  try { return fn(compile(dir)); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('saga completion: metadata gates', () => {
  test('expected event that does not exist on aggregate fails compile (reference, not redefinition)', () => {
    withProject(m => { m.prepareExpects = '[TransferOutImagined]'; }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_EXPECTED_EVENT_UNKNOWN'), codes(res).join(','));
    });
  });

  test('expected event that is not a product of the phase command fails compile', () => {
    withProject(m => { m.prepareExpects = '[TransferOutCommitted]'; }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_EXPECTED_EVENT_MISMATCH'), codes(res).join(','));
    });
  });

  test('reconcileOn outside expects fails compile', () => {
    withProject(m => { m.prepareReconcileOn = ', reconcileOn: [TransferOutCommitted]'; }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_RECONCILE_ON_INVALID'), codes(res).join(','));
    });
  });

  test('phase command missing a context payload field fails lineage gate', () => {
    withProject(m => {
      m.reserveParams = '          - transactionId: String\n          - amount: Int\n          - orderRef: String\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE'), codes(res).join(','));
    });
  });

  test('reconciliation column from a field that exists on no reconciled event fails compile', () => {
    withProject(m => {
      m.reconciliation = '    reconciliation:\n      columns:\n        - { name: fee, from: feeAmount }\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_RECONCILIATION_COLUMN_UNKNOWN'), codes(res).join(','));
    });
  });

  test('explicit reconciliation binding without a named handler fails compile (never silent)', () => {
    withProject(m => {
      m.reconciliation = '    reconciliation:\n      binding: explicit\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_RECONCILIATION_BINDING_INVALID'), codes(res).join(','));
    });
  });

  test('reservations declared with non-payload value type fails compile (truth/canonical/generated alignment)', () => {
    withProject(m => { m.reservationsOutType = 'Map[String, Int]'; }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_RESERVATION_TYPE_MISMATCH'), codes(res).join(','));
    });
  });

  test('old zone slot declaration fails loudly with rename guidance (no dual read)', () => {
    withProject(m => { m.reservationSlotOut = 'zone: transferOut'; }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_ZONE_RENAMED'), codes(res).join(','));
    });
  });

  test('valid complete declaration: canonical carries context/reservation/entity/expects/reconcileOn', () => {
    withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      const saga = res.canonical.structures.sagas.find(s => s.name === 'moneyTransfer');
      const out = saga.participants[0];
      assert.equal(out.context, 'TransferOut');
      assert.equal(out.reservation, 'transferOut');
      assert.equal(out.entity, 'fromAccount');
      assert.equal(out.direction, 'out');
      assert.deepEqual(out.prepare.expects, ['TransferOutReserved']);
      assert.deepEqual(out.prepare.reconcileOn, ['TransferOutReserved']);
      assert.deepEqual(saga.reconciliation.columns.map(c => c.name), ['amount', 'orderRef', 'counterparty']);
      const agg = res.canonical.structures.aggregates.find(a => a.name === 'Account');
      const reservationsField = agg.stateFields.find(f => f.name === 'transferOut');
      assert.equal(reservationsField.resolvedType.kind, 'map');
      assert.equal(reservationsField.resolvedType.value.typeName, 'TransferOut',
        'truth reservations declaration must align with generated Map[String, TransferOut]');
    });
  });
});

describe('saga completion: generation', () => {
  function generated(mutate = () => {}) {
    return withProject(mutate, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      return emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }).files;
    });
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];

  test('strict DSL declaration generated; legacy double-write and shadow module gone', () => {
    const files = generated();
    const def = find(files, 'MoneyTransferSagaDefinition.scala');
    assert.ok(def, Object.keys(files).join('\n'));
    // One strict DSL declaration (scheme C), command construction once.
    assert.match(def, /StrictSaga\.builder\[MoneyTransferArgs, AccountRepository\]/);
    assert.match(def, /StrictSagaStep\.builder\[MoneyTransferArgs, AccountRepository\]\(\s*"transferOut", participantId = "transferOut", resource = _\.fromAccount\)/);
    assert.equal((def.match(/ReserveTransferOut\(context = TxContext\[TransferOut\]/g) ?? []).length, 1,
      'command construction exactly once');
    assert.match(def, /\.preCheck\(args => Either\.cond\(args\.amount > 0/);
    assert.match(def, /CoordinatorEntityKey/);
    assert.match(def, /strict-saga\|moneyTransfer\|/);
    assert.match(def, /TxContext\[TransferOut\]/);
    // Legacy view deleted: no definition/register/errorRules/mapReply,
    // no ParticipantPorts boilerplate, no shadow module.
    assert.doesNotMatch(def, /SagaStep\.builder\[iMadzError/);
    assert.doesNotMatch(def, /def register|SagaRegistry|withErrorRules|ResiliencePolicy|SagaBusinessEvent/);
    assert.equal(find(files, 'MoneyTransferParticipantPorts.scala'), undefined,
      'ParticipantPorts anonymous PhasePort boilerplate must not be emitted');
    assert.equal(find(files, 'MoneyTransferSagaModule.scala'), undefined,
      'string-fold shadow module must not be emitted for a participant saga');
    // onResult moved to the completion surface, not silently dropped.
    const face = find(files, 'MoneyTransferInvocationFace.scala');
    assert.match(face, /final case class TransferCompleted\(args: MoneyTransferArgs\)/);
    assert.match(face, /result: Option\[TransferCompleted\]/);
  });

  test('strict phase declaration: receipt helper + reservation query slots, no terminal reservation', () => {
    const files = generated();
    const def = find(files, 'MoneyTransferSagaDefinition.scala');
    assert.match(def, /\.prepare\(StrictPhase\.prepare\(/);
    assert.doesNotMatch(def, /phase = Phase\./, 'phase stated once, by the builder slot');
    assert.doesNotMatch(def, /StrictPhase\.ask/, 'no seven-type-parameter ask in generated code');
    assert.match(def, /receipt = MoneyTransferReceipts\.TransferOutPrepareReceiptHelper/);
    assert.match(def, /QueryTransferOutReservation\(txId, replyTo\)/);
    assert.match(def, /reservationQuery = transferOutReservationQuery/);
    assert.match(def, /receiptHelper\.fromEvents\(aggregateId\(request\.args\)\)\(events\)/);
    assert.doesNotMatch(def, /GetState/, 'query must not pull whole aggregate state');
    assert.doesNotMatch(def, /zone|Zone/, 'no zone wording in generated declaration (reservation language)');
    assert.doesNotMatch(def, /reservationName/, 'no reservationName parameter (set identity is the query function)');
  });

  test('reconciliation handler subscription set derived from reconcileOn declaration', () => {
    const files = generated();
    const rec = find(files, 'MoneyTransferReconciliation.scala');
    assert.ok(rec, Object.keys(files).join('\n'));
    for (const ev of ['TransferOutReserved', 'TransferOutCommitted', 'TransferOutReleased',
      'TransferInRecorded', 'TransferInCommitted', 'TransferInCancelled']) {
      assert.ok(rec.includes(`"${ev}"`), `subscribedEvents missing ${ev}`);
    }
    assert.match(rec, /PRIMARY KEY \(transaction_id, participant_role, phase\)/);
    assert.match(rec, /amount/);
    assert.match(rec, /orderRef/);
  });

  test('reconcileOn subset: command produces two events, handler subscribes only the reconciled one', () => {
    const files = generated(m => {
      m.reserveProduces = '[TransferOutReserved, TransferOutAuditLogged]';
      m.extraEvents = `      - name: TransferOutAuditLogged\n        fields:\n          - transactionId: String\n          - counterparty: String\n          - amount: Int\n          - orderRef: String\n`;
      m.reserveSlice = `
slice Account.ReserveTransferOut
rules:
  [BAD_AMOUNT] IF amount <= 0 THEN SHALL reject request with BAD_AMOUNT
  [SMALL] WHILE amount > 0 and amount <= 10000
        WHEN ReserveTransferOut
        SHALL emit TransferOutReserved
        post:
          account.transferOut'[transactionId] = reservation
          account.balance' = account.balance - amount
  [LARGE] WHILE amount > 10000
        WHEN ReserveTransferOut
        SHALL emit TransferOutAuditLogged
        post:
          account.transferOut'[transactionId] = reservation
          account.balance' = account.balance - amount
`;
      m.prepareExpects = '[TransferOutReserved, TransferOutAuditLogged]';
      m.prepareReconcileOn = ', reconcileOn: [TransferOutReserved]';
    });
    const rec = find(files, 'MoneyTransferReconciliation.scala');
    assert.ok(rec.includes('"TransferOutReserved"'));
    assert.ok(!rec.includes('TransferOutAuditLogged'),
      'non-reconciled expected event must not enter the reconciliation handler');
  });

  test('explicit binding override: derived handler not emitted, override is explicit in generated code', () => {
    const files = generated(m => {
      m.reconciliation = '    reconciliation:\n      binding: explicit\n      handler: example.transfer.handwritten.MoneyTransferReconciliationHandler\n';
    });
    const rec = find(files, 'MoneyTransferReconciliation.scala');
    assert.ok(rec, Object.keys(files).join('\n'));
    assert.match(rec, /explicit/);
    assert.match(rec, /MoneyTransferReconciliationHandler/);
    assert.doesNotMatch(rec, /def onEvent/);
  });
});

describe('saga completion: TxContext only at protocol boundary (Barry 2026-12-11 17:25 + 18:28)', () => {
  function generated(mutate = () => {}) {
    return withProject(mutate, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      const files = {
        ...emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }).files,
        ...emitV1BlockC(res.canonical, { packageName: 'example.transfer' }).files,
      };
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-gen-'));
      try {
        scalaStrictCodegenPlugin.generate(res.canonical, { outDir, packageName: 'example.transfer' });
        const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
          e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
        for (const f of walk(outDir)) files[f] = fs.readFileSync(f, 'utf8');
      } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
      return files;
    });
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];

  test('command carries TxContext whole; event/state are domain types without TxContext', () => {
    const files = generated();
    const protocol = find(files, 'AccountProtocol.scala');
    assert.match(protocol, /final case class ReserveTransferOut\(\s*context: TxContext\[TransferOut\]/);
    assert.match(protocol, /final case class RecordIncomingTransfer\(\s*context: TxContext\[RecordIncoming\]/);
    assert.doesNotMatch(protocol, /ReserveTransferOut\(\s*transactionId: String/);
    const entity = find(files, 'AccountEntity.scala');
    assert.match(entity, /transferOut: Map\[String, TransferOut\]/);
    assert.match(entity, /transferIn: Map\[String, RecordIncoming\]/);
    assert.match(entity, /final case class TransferOutReserved\(transactionId: String, reservation: TransferOut\)/);
    assert.match(entity, /final case class TransferInRecorded\(transactionId: String, reservation: RecordIncoming\)/);
    assert.doesNotMatch(entity, /TxContext/, 'domain entity must not depend on saga TxContext');
  });

  test('SagaDefinition passes context whole; no context.payload unpacking', () => {
    const files = generated();
    for (const suffix of ['MoneyTransferSagaDefinition.scala']) {
      const src = find(files, suffix);
      assert.ok(src, suffix);
      assert.doesNotMatch(src, /context\.payload\./, `${suffix} unpacks TxContext into flat command fields`);
      assert.doesNotMatch(src, /transactionId = context\.transactionId/, suffix);
      assert.match(src, /ReserveTransferOut\(context = TxContext\[TransferOut\]\(/, suffix);
    }
  });

  test('fold stores reservation in reservations on prepare and removes it on confirm/cancel', () => {
    const files = generated();
    const handler = find(files, 'AccountEventHandler.scala');
    assert.ok(handler, Object.keys(files).join('\n'));
    assert.match(handler, /transferOut = state\.transferOut\.updated\(event\.transactionId, event\.reservation\)/);
    assert.match(handler, /transferOut = state\.transferOut - event\.transactionId/);
    assert.match(handler, /balance = \(state\.balance - event\.reservation\.amount\)/);
    assert.doesNotMatch(handler, /TxContext/, 'domain fold must not depend on saga TxContext');
  });

  test('decide params are domain-shaped; boundary converts context; reconciliation reads reservation', () => {
    const files = generated();
    const params = find(files, 'AccountRuleParams.scala');
    assert.match(params, /final case class ReserveTransferOutParams\(transactionId: String, reservation: TransferOut\)/);
    assert.doesNotMatch(params, /TxContext/, 'domain params must not depend on saga TxContext');
    const helpers = find(files, 'AccountCommandHelpers.scala');
    assert.ok(helpers, Object.keys(files).join('\n'));
    assert.match(helpers, /ReserveTransferOutParams\(command\.context\.transactionId, command\.context\.payload\)/);
    const rules = find(files, 'AccountRules.scala');
    assert.match(rules, /TransferOutReserved\(p\.transactionId, p\.reservation\)/);
    assert.match(rules, /state\.transferOut\.contains\(p\.transactionId\)/); // AlreadyApplied guard kept
    // L2 unified guard (Barry 2026-12-12): all six participant phase
    // commands guarded at decide entry; prepare polarity is
    // reservation-held, confirm/cancel polarity is reservation-absent
    // (duplicate commit must not credit twice, duplicate compensate
    // must not release twice), reason unified, semantics commented.
    assert.equal(rules.split('PARTICIPANT_TXID_ALREADY_APPLIED').length - 1, 6,
      'every participant phase command carries the AlreadyApplied guard');
    assert.equal(rules.split('!(state.transferOut.contains(p.transactionId))').length - 1, 2);
    assert.equal(rules.split('!(state.transferIn.contains(p.transactionId))').length - 1, 2);
    assert.match(rules, /participant prepare idempotency: reservation already held/);
    assert.match(rules, /participant confirm idempotency: no reservation held/);
    assert.match(rules, /participant cancel idempotency: no reservation held/);
    assert.match(rules, /only sends confirm after a confirmed prepare/);
    assert.match(rules, /no terminal set/);
    assert.match(rules, /e\.reservation\.counterparty/); // postconditions read domain event
    assert.doesNotMatch(rules, /TxContext/, 'domain rules must not depend on saga TxContext');
    const rec = find(files, 'MoneyTransferReconciliation.scala');
    assert.match(rec, /transactionId = e\.transactionId/);
    assert.match(rec, /amount = e\.reservation\.amount/);
  });

  test('proto: event PO stays flat, state reservations is map of payload PO, no TxContext PO', () => {
    const files = generated();
    const proto = Object.entries(files).filter(([k]) => k.endsWith('.proto')).map(([, v]) => v).join('\n');
    assert.match(proto, /map<string, TransferOutPO> transferOut/);
    assert.match(proto, /map<string, RecordIncomingPO> transferIn/);
    assert.doesNotMatch(proto, /TxContextPO/);
    const conv = find(files, 'AccountProtoConverters.scala');
    assert.match(conv, /amount = value\.reservation\.amount/);
    assert.match(conv, /TransferOutReserved\(transactionId = value\.transactionId, reservation = decodeTransferOutPO/);
    assert.doesNotMatch(conv, /TxContext/, 'persistence converters map domain types, not saga TxContext');
  });
});

describe('saga completion: exactlyOnce reconciliation runtime + bootstrap assembly (Barry 2026-12-11 21:00)', () => {
  function generated(mutate = () => {}) {
    return withProject(mutate, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      return emitV1BlockD(res.canonical, { packageName: 'example.transfer' }).files;
    });
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];

  test('reconciliation handler wired into JdbcProjection.exactlyOnce runtime', () => {
    const files = generated();
    const proj = find(files, 'MoneyTransferReconciliationProjection.scala');
    assert.ok(proj, Object.keys(files).join('\n'));
    assert.match(proj, /JdbcProjection\.exactlyOnce\(/);
    assert.match(proj, /extends JdbcHandler\[EventEnvelope\[Any\], ScalikeJdbcProjectionSession\]/);
    assert.match(proj, /MoneyTransferReconciliation\.onEvent\(/);
    assert.match(proj, /repository\.upsertTx\(session, entry\)/);
    assert.match(proj, /EventSourcedProvider\.eventsByTag/);
    // projection session emitted even with no readModel/policy suite
    assert.ok(find(files, 'ScalikeJdbcProjectionSession.scala'), 'projection session must be emitted for saga reconciliation');
    assert.ok(find(files, 'TxSession.scala'), 'TxSession must be emitted for saga reconciliation');
  });

  test('reconciliation repository impl: idempotent upsert on composite PK through TxSession', () => {
    const files = generated();
    const impl = find(files, 'MoneyTransferReconciliationRepositoryImpl.scala');
    assert.ok(impl, Object.keys(files).join('\n'));
    assert.match(impl, /def upsertTx\(tx: TxSession, entry: MoneyTransferReconciliation\.Entry\)/);
    assert.match(impl, /ON CONFLICT \(transaction_id, participant_role, phase\) DO UPDATE/);
    assert.match(impl, /tx\.withTxConnection/);
    assert.doesNotMatch(impl, /DB\.localTx/, 'no self-opened transaction outside the projection session');
    // scalikejdbc DBSession(conn) is an auto-commit session: building it
    // flips the projection connection back to autoCommit=true, breaking
    // exactly-once atomicity (verified by ReconciliationProbe against
    // embedded PostgreSQL: commit() failed, rows/offset auto-committed).
    assert.match(impl, /ScalikeJdbcProjectionSession\.dbSession\(conn\)/);
    assert.doesNotMatch(impl, /DBSession\(conn\)/);
    assert.match(impl, /def byTransaction/);
  });

  test('saga bootstrap sharding-inits strict coordinator and starts reconciliation projection daemon', () => {
    const files = generated();
    const boot = find(files, 'MoneyTransferSagaBootstrap.scala');
    assert.ok(boot, Object.keys(files).join('\n'));
    assert.match(boot, /sharding\.init\(Entity\(MoneyTransferSagaDefinition\.CoordinatorEntityKey\)/);
    assert.match(boot, /StrictSagaCoordinator\(MoneyTransferSagaDefinition\.persistenceId\(entityContext\.entityId\), definition, authorizer\)/);
    // Bootstrap depends on the ReconcileAuthorizer trait (qualified per
    // saga), not the final handwritten cloze class, so an approving
    // implementation can be injected in probes/ops wiring.
    assert.match(boot, /@Named\("MoneyTransfer"\) authorizer: ReconcileAuthorizer/);
    assert.doesNotMatch(boot, /authorizer: MoneyTransferReconcileAuthorizer/);
    assert.doesNotMatch(boot, /\.register\b|strictDefinition/);
    assert.match(boot, /ShardedDaemonProcess/);
    assert.match(boot, /MoneyTransferReconciliationProjection\.createProjection/);
    assert.match(boot, /AccountAggregate\.tags/);
    assert.match(boot, /DomainEventDecoder\.decode/);
  });

  test('Guice bindings: saga bootstrap eager, reconciliation view/repository bound, strict definition provided', () => {
    const files = generated();
    const mod = find(files, 'GeneratedBindingsModule.scala');
    assert.ok(mod);
    assert.match(mod, /bind\(classOf\[MoneyTransferSagaBootstrap\]\)\.asEagerSingleton\(\)/);
    assert.match(mod, /bind\(classOf\[MoneyTransferReconciliationRepository\]\)\.to\(classOf\[MoneyTransferReconciliationRepositoryImpl\]\)/);
    assert.match(mod, /bind\(classOf\[MoneyTransferReconciliationView\]\)\.to\(classOf\[MoneyTransferReconciliationRepositoryImpl\]\)/);
    assert.match(mod, /StrictSagaDefinition\[MoneyTransferArgs\]/);
    assert.match(mod, /bind\(classOf\[MoneyTransferInvocationFace\.Client\]\)\.to\(classOf\[MoneyTransferSagaClient\]\)/);
    assert.match(mod, /bind\(classOf\[ReconcileAuthorizer\]\)\.annotatedWith\(Names\.named\("MoneyTransfer"\)\)\.to\(classOf\[MoneyTransferReconcileAuthorizer\]\)/);
    assert.match(mod, /MoneyTransferSagaDefinition\.definition\(accountRepository\)/);
  });

  test('explicit binding: saga still assembled, derived runtime not emitted', () => {
    const files = generated(m => {
      m.reconciliation = '    reconciliation:\n      binding: explicit\n      handler: example.transfer.handwritten.MoneyTransferReconciliationHandler\n';
    });
    const boot = find(files, 'MoneyTransferSagaBootstrap.scala');
    assert.ok(boot, 'explicit-binding saga must still be assembled');
    assert.match(boot, /sharding\.init\(Entity\(MoneyTransferSagaDefinition\.CoordinatorEntityKey\)/);
    assert.equal(find(files, 'MoneyTransferReconciliationProjection.scala'), undefined,
      'explicit binding owns its handler; derived exactlyOnce runtime must not be emitted');
    assert.equal(find(files, 'MoneyTransferReconciliationRepositoryImpl.scala'), undefined);
  });
});

describe('conditional emission: api/snapshot only with HTTP declaration (Barry 2026-12-11 21:09)', () => {
  function generated(mutateCanonical = () => {}) {
    return withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      mutateCanonical(res.canonical);
      const out = emitV1BlockD(res.canonical, { packageName: 'example.transfer' });
      return { files: out.files, handwrittenFiles: out.handwrittenFiles };
    });
  }
  const has = (files, suffix) => Object.keys(files).some(k => k.endsWith(suffix));
  const API_FILES = [
    'infrastructure/api/ServerSnapshotProvider.scala',
    'infrastructure/api/AggregateBackedServerSnapshotProvider.scala',
    'infrastructure/api/AuthEndpointDsl.scala',
    'infrastructure/api/CommandDsl.scala',
    'interfaces/api/ApiDto.scala',
    'controllers/HealthController.scala',
    'controllers/HttpContract.scala',
  ];

  test('no API/controller/snapshot declaration: api suite not emitted, no cloze slot, no binding', () => {
    const { files, handwrittenFiles } = generated();
    for (const suffix of API_FILES) {
      assert.equal(has(files, suffix), false, `${suffix} emitted without HTTP declaration`);
    }
    assert.equal(has(handwrittenFiles, 'infrastructure/api/ServerSnapshotProviderImpl.scala'), false,
      'snapshot cloze slot emitted without HTTP declaration');
    const mod = Object.entries(files).find(([k]) => k.endsWith('GeneratedBindingsModule.scala'))[1];
    assert.doesNotMatch(mod, /ServerSnapshotProvider/, 'dangling snapshot binding without HTTP declaration');
    const routes = files['conf/routes'];
    assert.ok(routes, 'conf/routes still emitted');
    assert.doesNotMatch(routes, /HealthController/, 'health route without declaration');
    // saga + projection unaffected
    assert.ok(has(files, 'MoneyTransferSagaDefinition.scala'));
    assert.ok(has(files, 'MoneyTransferReconciliationProjection.scala'));
    assert.ok(has(files, 'MoneyTransferSagaBootstrap.scala'));
  });

  test('declared HTTP surface (stateApi opt-in): api suite still emitted', () => {
    const { files, handwrittenFiles } = generated(c => { c.structures.stateApi = { enabled: true }; });
    for (const suffix of API_FILES) {
      assert.ok(has(files, suffix), `${suffix} missing despite HTTP declaration`);
    }
    assert.ok(has(handwrittenFiles, 'infrastructure/api/ServerSnapshotProviderImpl.scala'));
    const mod = Object.entries(files).find(([k]) => k.endsWith('GeneratedBindingsModule.scala'))[1];
    assert.match(mod, /bind\(classOf\[ServerSnapshotProvider\]\)/);
    assert.match(files['conf/routes'], /HealthController/);
  });
});

describe('sql dialect: bindings config, default postgresql (Barry 2026-12-11 21:39, H-08)', () => {
  function generatedWithDialect(dialect) {
    const dir = project();
    try {
      let bindingsDir = null;
      if (dialect !== null) {
        bindingsDir = path.join(dir, 'bindings');
        fs.mkdirSync(bindingsDir, { recursive: true });
        fs.writeFileSync(path.join(bindingsDir, 'runtime.yaml'),
          `schemaVersion: co-arising.runtime-binding/v2\nsqlDialect: ${dialect}\n`);
      }
      const res = compile(dir, bindingsDir);
      return { res, files: res.passed ? emitV1BlockD(res.canonical, { packageName: 'example.transfer' }).files : {} };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];

  test('no bindings declaration: default postgresql everywhere', () => {
    const { res, files } = generatedWithDialect(null);
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
    const impl = find(files, 'MoneyTransferReconciliationRepositoryImpl.scala');
    assert.match(impl, /ON CONFLICT \(transaction_id, participant_role, phase\) DO UPDATE/);
    assert.doesNotMatch(impl, /pending Barry|H-08.*pending/);
    assert.match(files['conf/service.conf'], /org\.postgresql\.Driver/);
    assert.match(files['conf/projection.conf'], /dialect = postgres-dialect/);
    assert.doesNotMatch(files['conf/service.conf'] + files['conf/projection.conf'], /mysql/i);
    assert.match(files['build.sbt'], /postgresql/);
    assert.doesNotMatch(files['build.sbt'], /mysql-connector/);
  });

  test('bindings sqlDialect: mysql switches SQL, conf and build dep', () => {
    const { res, files } = generatedWithDialect('mysql');
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
    assert.equal(res.canonical.runtime?.sqlDialect, 'mysql');
    const impl = find(files, 'MoneyTransferReconciliationRepositoryImpl.scala');
    assert.match(impl, /ON DUPLICATE KEY UPDATE/);
    assert.doesNotMatch(impl, /ON CONFLICT|EXCLUDED\./);
    assert.match(files['conf/service.conf'], /com\.mysql\.cj\.jdbc\.Driver/);
    assert.match(files['conf/projection.conf'], /dialect = mysql-dialect/);
    assert.match(files['build.sbt'], /mysql-connector/);
    assert.doesNotMatch(files['build.sbt'], /"org\.postgresql"/);
  });

  test('invalid sqlDialect in bindings fails compile (fail-closed)', () => {
    const { res } = generatedWithDialect('oracle');
    assert.equal(res.passed, false);
    assert.ok(codes(res).includes('V2_RUNTIME_INVALID_SQL_DIALECT'), codes(res).join(','));
  });

  test('invalid sqlDialect in canonical fails generation (fail-closed)', () => {
    const dir = project();
    try {
      const res = compile(dir);
      assert.equal(res.passed, true);
      res.canonical.runtime = { sqlDialect: 'oracle' };
      assert.throws(() => emitV1BlockD(res.canonical, { packageName: 'example.transfer' }), /sqlDialect/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});


describe('saga timeout: bindings config, truth declaration wins (Barry 2026-12-11 late)', () => {
  function generatedWithTimeout({ binding = null, mutate = () => {} } = {}) {
    const dir = project(mutate);
    try {
      let bindingsDir = null;
      if (binding !== null) {
        bindingsDir = path.join(dir, 'bindings');
        fs.mkdirSync(bindingsDir, { recursive: true });
        fs.writeFileSync(path.join(bindingsDir, 'runtime.yaml'),
          `schemaVersion: co-arising.runtime-binding/v2\nsagaTimeoutSeconds: ${binding}\n`);
      }
      const res = compile(dir, bindingsDir);
      const files = res.passed ? {
        ...emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }).files,
        ...emitV1BlockD(res.canonical, { packageName: 'example.transfer' }).files,
      } : {};
      return { res, files };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];
  const noTruthTimeout = m => { m.resilienceLine = ''; };

  test('no declaration anywhere: default 5 seconds in definition and client', () => {
    const { res, files } = generatedWithTimeout({ mutate: noTruthTimeout });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
    assert.match(find(files, 'MoneyTransferSagaDefinition.scala'), /Timeout\(5\.seconds\)/);
    assert.match(find(files, 'MoneyTransferSagaClient.scala'), /Timeout\(5\.seconds\)/);
  });

  test('bindings sagaTimeoutSeconds applies when truth is silent', () => {
    const { res, files } = generatedWithTimeout({ binding: 9, mutate: noTruthTimeout });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
    assert.equal(res.canonical.runtime?.sagaTimeoutSeconds, 9);
    assert.match(find(files, 'MoneyTransferSagaDefinition.scala'), /Timeout\(9\.seconds\)/);
    assert.match(find(files, 'MoneyTransferSagaDefinition.scala'), /timeout = 9\.seconds/);
    assert.match(find(files, 'MoneyTransferSagaClient.scala'), /Timeout\(9\.seconds\)/);
    assert.doesNotMatch(find(files, 'MoneyTransferSagaDefinition.scala'), /Timeout\(5\.seconds\)/);
  });

  test('truth resilience.timeoutPerAttemptSeconds wins over bindings', () => {
    const { res, files } = generatedWithTimeout({
      binding: 9,
      mutate: m => { m.resilienceLine = '    resilience: { timeoutPerAttemptSeconds: 7 }\n'; },
    });
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
    assert.match(find(files, 'MoneyTransferSagaDefinition.scala'), /Timeout\(7\.seconds\)/);
    assert.match(find(files, 'MoneyTransferSagaClient.scala'), /Timeout\(7\.seconds\)/);
  });

  test('invalid sagaTimeoutSeconds in bindings fails compile (fail-closed)', () => {
    for (const bad of ['0', '-3', 'abc']) {
      const { res } = generatedWithTimeout({ binding: bad, mutate: noTruthTimeout });
      assert.equal(res.passed, false, `binding ${bad} accepted`);
      assert.ok(codes(res).includes('V2_RUNTIME_INVALID_SAGA_TIMEOUT'), codes(res).join(','));
    }
  });

  test('invalid sagaTimeoutSeconds in canonical fails generation (fail-closed)', () => {
    const dir = project(noTruthTimeout);
    try {
      const res = compile(dir);
      assert.equal(res.passed, true);
      res.canonical.runtime = { sagaTimeoutSeconds: -1 };
      assert.throws(() => emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }),
        /sagaTimeoutSeconds/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('saga completion: strict DSL query slot; receipt paradigm (Barry 2026-12-11 late)', () => {
  function generated() {
    return withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      return {
        ...emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }).files,
        ...emitV1BlockC(res.canonical, { packageName: 'example.transfer' }).files,
      };
    });
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];
  const count = (src, re) => (src.match(re) ?? []).length;

  test('query: reservation slot per phase, dedicated command, polarity in library, no GetState', () => {
    const files = generated();
    const def = find(files, 'MoneyTransferSagaDefinition.scala');
    assert.ok(def, Object.keys(files).join('\n'));
    // Six phase declarations, each with its reservation query slot; polarity
    // itself lives in saga-core StrictReservation, not in generated copies.
    assert.equal(count(def, /reservationQuery =/g), 6, def);
    assert.doesNotMatch(def, /GetState/, 'query must not pull whole aggregate state');
    assert.doesNotMatch(def, /zone|Zone/, 'no zone wording in generated declaration (reservation language)');
    assert.doesNotMatch(def, /reservationName/, 'no reservationName parameter (set identity is the query function)');
    assert.match(def, /AccountProtocol\.QueryTransferOutReservation\(txId, replyTo\)/);
    assert.match(def, /AccountProtocol\.QueryTransferInReservation\(txId, replyTo\)/);
    assert.match(def, /reservationQuery = transferOutReservationQuery/);
    assert.match(def, /reservationQuery = transferInReservationQuery/);
    assert.equal(find(files, 'MoneyTransferParticipantPorts.scala'), undefined);
    // Dedicated protocol commands + read-only handler.
    const protocol = find(files, 'AccountProtocol.scala');
    assert.match(protocol, /final case class QueryTransferOutReservation\(transactionId: String, replyTo: ActorRef\[Option\[TransferOut\]\]\) extends Command/);
    assert.match(protocol, /final case class QueryTransferInReservation\(transactionId: String, replyTo: ActorRef\[Option\[RecordIncoming\]\]\) extends Command/);
    const behaviors = find(files, 'AccountBehaviors.scala');
    assert.ok(behaviors, Object.keys(files).join('\n'));
    assert.match(behaviors, /case QueryTransferOutReservation\(transactionId, replyTo\) =>\s*\n\s*Effect\.reply\(replyTo\)\(state\.transferOut\.get\(transactionId\)\)/);
    assert.match(behaviors, /case QueryTransferInReservation\(transactionId, replyTo\) =>\s*\n\s*Effect\.reply\(replyTo\)\(state\.transferIn\.get\(transactionId\)\)/);
  });

  test('receipt paradigm: per-phase typed receipts, ReceiptHelpers fromEvents/fromConfirmation, per-phase pins', () => {
    // Barry 2026-12-11 late: receipt is persisted evidence with two
    // sources — the events a command caused (execute, full info) or
    // after-the-fact confirmation (AlreadyApplied/query, may carry
    // less). events => receipt is an explicit paradigm (like command
    // helper), not hidden in mapReply; the confirmation path must not
    // drag the execute path down to a transactionId string.
    const files = generated();
    const ports = find(files, 'MoneyTransferSagaDefinition.scala');
    const receipts = find(files, 'MoneyTransferReceipts.scala');
    assert.ok(receipts, Object.keys(files).join('\n'));
    // Typed per-role/phase receipt types, fields from reconciliation
    // business columns + transactionId + aggregateId, Option-wrapped
    // so confirmation can honestly carry less.
    for (const t of ['TransferOutPrepareReceipt', 'TransferOutConfirmReceipt', 'TransferOutCancelReceipt',
      'TransferInPrepareReceipt', 'TransferInConfirmReceipt', 'TransferInCancelReceipt']) {
      assert.match(receipts, new RegExp(`final case class ${t}\\(`), t);
      assert.match(receipts, new RegExp(`object ${t}Helper`), t);
    }
    assert.match(receipts, /amount: Option\[Long\]/);
    assert.match(receipts, /orderRef: Option\[String\]/);
    assert.match(receipts, /aggregateId: String/);
    // Paradigm functions: fromEvents picks the declared event by type;
    // fromConfirmation builds the same type from reservation/confirmation info.
    assert.equal(count(receipts, /override def fromEvents\(aggregateId: String\): Vector\[AccountEntity\.Event\] => Option\[/g), 6, receipts);
    assert.equal(count(receipts, /override def fromConfirmation\(/g), 6, receipts);
    assert.equal(count(receipts, /extends ReceiptHelper\[AccountEntity\.Event, /g), 6, receipts);
    assert.match(receipts, /case e: AccountEntity\.TransferOutReserved => e/);
    assert.doesNotMatch(receipts + ports, /getClass\.getSimpleName/, 'no stringly event-name validation');
    assert.doesNotMatch(ports, /subsetOf/, 'no subset string validation');
    // Per-phase pins, no shared String codec.
    assert.match(receipts, /CodecPin\("money_transfer-transfer-out-prepare-receipt", 1\)/);
    assert.match(receipts, /CodecPin\("money_transfer-transfer-in-cancel-receipt", 1\)/);
    assert.doesNotMatch(ports + receipts, /PayloadCodec\[String\]/);
    assert.doesNotMatch(ports, /ConfirmedReceipt\(request\.identity, transactionId\)/);
    // DSL declaration wires typed receipts; AlreadyApplied and query go
    // through fromConfirmation, execute through fromEvents.
    assert.match(ports, /receipt = MoneyTransferReceipts\.TransferOutPrepareReceiptHelper/);
    assert.match(ports, /receiptHelper\.fromEvents\(aggregateId\(request\.args\)\)\(events\)/);
    assert.match(ports, /receiptHelper\.fromConfirmation\(\s*request\.identity\.transaction\.transactionId, aggregateId\(request\.args\), None\)/);
    assert.match(ports, /fromConfirmation/);
  });

  test('receipt fields declaration narrows the receipt; unknown field fails compile', () => {
    const narrowed = withProject(model => {
      model.prepareExpects = '[TransferOutReserved], receipt: { fields: [amount] }';
    }, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      return emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }).files;
    });
    const receipts = find(narrowed, 'MoneyTransferReceipts.scala');
    const prepare = receipts.slice(receipts.indexOf('TransferOutPrepareReceipt('),
      receipts.indexOf('TransferOutConfirmReceipt('));
    assert.match(prepare, /amount: Option\[Long\]/);
    assert.doesNotMatch(prepare, /orderRef/, 'declared receipt fields narrow exposure');
    const bad = withProject(model => {
      model.prepareExpects = '[TransferOutReserved], receipt: { fields: [nope] }';
    }, res => res);
    assert.equal(bad.passed, false);
    assert.ok(codes(bad).includes('V2_SAGA_RECEIPT_FIELD_UNKNOWN'), codes(bad).join(','));
  });
});

describe('saga completion: strict wiring + entry face (scheme C, Barry 2026-12-11 23:49)', () => {
  function generated() {
    return withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      const orch = emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' });
      return { files: orch.files, handwrittenFiles: orch.handwrittenFiles };
    });
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];

  test('InvocationFace retyped: start outcome + status polling + identity, no Future[String]', () => {
    const { files } = generated();
    const face = find(files, 'MoneyTransferInvocationFace.scala');
    assert.ok(face, Object.keys(files).join('\n'));
    assert.match(face, /final case class StartRequest\(transactionId: String, args: MoneyTransferArgs\)/);
    assert.match(face, /sealed trait StartOutcome/);
    assert.match(face, /final case class Accepted\(identity: TransactionIdentity\)/);
    assert.match(face, /final case class Denied\(reason: String\)/);
    assert.match(face, /case object Conflicting/);
    assert.match(face, /def start\(req: StartRequest\): Future\[StartOutcome\]/);
    assert.match(face, /def status\(transactionId: String\): Future\[SagaStatus\]/);
    assert.match(face, /def reconcile\(identity: TransactionIdentity, authorization: String,/);
    assert.doesNotMatch(face, /Future\[String\]/);
  });

  test('SagaClient asks coordinator Start/GetStatus/Reconcile; onResult on completion surface', () => {
    const { files } = generated();
    const client = find(files, 'MoneyTransferSagaClient.scala');
    assert.ok(client, Object.keys(files).join('\n'));
    assert.match(client, /extends MoneyTransferInvocationFace\.Client/);
    assert.match(client, /StrictSagaCoordinator\.Start\(req\.transactionId, definition\.argsCodec\.encode\(req\.args\), replyTo\)/);
    assert.match(client, /StrictSagaCoordinator\.GetStatus\(replyTo\)/);
    assert.match(client, /StrictSagaCoordinator\.Reconcile\(identity, authorization, maxInteractions, replyTo\)/);
    assert.match(client, /CoordinatorEntityKey/);
    assert.match(client, /StrictStatus\.Succeeded/);
    assert.match(client, /TransferCompleted/);
  });

  test('ReconcileAuthorizer handwritten cloze defaults to deny (fail-closed)', () => {
    const { handwrittenFiles } = generated();
    const auth = find(handwrittenFiles, 'MoneyTransferReconcileAuthorizer.scala');
    assert.ok(auth, Object.keys(handwrittenFiles).join('\n'));
    assert.match(auth, /extends ReconcileAuthorizer/);
    assert.match(auth, /Left\("reconcile not authorized/);
    assert.match(auth, /@cloze:start\(reconcile-authorizer\)/);
  });
});

describe('saga completion: strict DSL declaration slimming (Barry 2026-12-12)', () => {
  function generated() {
    return withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      return emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }).files;
    });
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];
  const count = (src, re) => (src.match(re) ?? []).length;

  test('declaration is wiring only: phase once, no type-parameter list, named functions beside it', () => {
    const def = find(generated(), 'MoneyTransferSagaDefinition.scala');
    assert.ok(def);
    // Phase stated once (builder slot + same-named entry), never repeated.
    assert.doesNotMatch(def, /phase = Phase\./);
    assert.doesNotMatch(def, /StrictPhase\.ask/);
    assert.equal(count(def, /StrictPhase\.prepare\(/g), 2, def);
    assert.equal(count(def, /StrictPhase\.commit\(/g), 2, def);
    assert.equal(count(def, /StrictPhase\.compensate\(/g), 2, def);
    // Declaration segment (definition method) shrinks hard: was 172 lines
    // with 24-line inline phases; wiring-only must land well under 100.
    const lines = def.split('\n');
    const start = lines.findIndex(l => l.includes('def definition('));
    const end = lines.findIndex(l => l.includes('.build(accountRepository)'));
    assert.ok(start >= 0 && end > start, def);
    const declLines = end - start + 1;
    assert.ok(declLines < 100, `declaration segment ${declLines} lines, expected < 100 (was 172)`);
    // Named functions beside the declaration: per-role ref/reservationQuery shared
    // across the three phases, per-phase command constructors, one generic
    // mapReply helper for the aggregate (not six inline copies).
    for (const fn of ['transferOutRef', 'transferInRef', 'transferOutReservationQuery', 'transferInReservationQuery',
      'reserveTransferOut', 'commitTransferOut', 'releaseTransferOut',
      'recordIncomingTransfer', 'commitTransferIn', 'cancelIncomingTransfer']) {
      assert.match(def, new RegExp(`private def ${fn}\\(`), fn);
    }
    assert.match(def, /private def mapAccountReply\[R, Reservation\]\(/);
    assert.equal(count(def, /mapAccountReply\(/g), 6, 'six wiring calls; definition is the generic helper above');
    assert.equal(count(def, /case AccountProtocol\.Accepted/g), 2,
      'reply matching lives once in the generic helper, not per phase');
    assert.equal(count(def, /ref = transferOutRef/g), 3, 'role ref shared by three phases');
    assert.equal(count(def, /reservationQuery = transferOutReservationQuery/g), 3, 'role reservationQuery shared by three phases');
    // Semantics unchanged, now in the helper: AlreadyApplied ->
    // fromConfirmation, missing expected event -> Unknown, Refused -> Rejected.
    assert.match(def, /case AccountProtocol\.Accepted\(_, Disposition\.AlreadyApplied\)/);
    assert.match(def, /case None => Unknown\(request\.identity,/);
    assert.match(def, /case AccountProtocol\.Refused\(error\) =>\s*\n\s*Rejected\(request\.identity,/);
    // Timeout binding value in both places: reservation query ask + phase timeout.
    assert.equal(count(def, /timeout = 5\.seconds/g), 6, def);
    assert.equal(count(def, /Timeout\(5\.seconds\)/g), 2, 'one per role reservationQuery');
  });
});

describe("精品例子盘点: conditional emission residue + explicit defaults (Barry 2026-12-12)", () => {
  function generated(mutateCanonical = () => {}) {
    return withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      mutateCanonical(res.canonical);
      const out = emitV1BlockD(res.canonical, { packageName: "example.transfer" });
      return { files: out.files, handwrittenFiles: out.handwrittenFiles, canonical: res.canonical };
    });
  }
  const has = (files, suffix) => Object.keys(files).some(k => k.endsWith(suffix));
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];

  test("no application behaviors/externs/HTTP: connectors suite, EndpointAuthz, service contract/loader not emitted", () => {
    const { files } = generated();
    for (const suffix of [
      "application/connectors/OutboundConnectors.scala",
      "infrastructure/connectors/AggregateCommandDispatcher.scala",
      "infrastructure/connectors/DefaultOutboundConnectors.scala",
      "infrastructure/connectors/ConnectorBackedOutboundConnectors.scala",
      "infrastructure/persistence/InMemoryStore.scala",
      "application/authz/EndpointAuthz.scala",
      "infrastructure/bootstrap/AccountServiceContract.scala",
      "infrastructure/bootstrap/AccountServiceLoader.scala",
    ]) {
      assert.equal(has(files, suffix), false, `${suffix} emitted without declaration`);
    }
    const mod = find(files, "GeneratedBindingsModule.scala");
    assert.doesNotMatch(mod, /OutboundConnectors|InMemoryStore/, "dangling connectors binding");
    const boot = find(files, "ApplicationBootstrap.scala");
    assert.ok(boot, "ApplicationBootstrap still emitted (aggregate init)");
    assert.doesNotMatch(boot, /ServiceContract|HealthEndpoint|def load\(/, "synthesized health composition without HTTP declaration");
    // saga/projection/bootstrap core unaffected; offset DDL is wired, not dead
    assert.ok(has(files, "MoneyTransferSagaDefinition.scala"));
    assert.ok(has(files, "infrastructure/persistence/ProjectionOffsetStoreSchema.scala"));
    const repo = find(files, "MoneyTransferReconciliationRepositoryImpl.scala");
    assert.match(repo, /ProjectionOffsetStoreSchema\.AllDdl/, "offset-store DDL executed by ensureSchema");
  });

  test("declared HTTP surface (stateApi): EndpointAuthz emitted; no story endpoints, no service contract/loader", () => {
    const { files } = generated(c => { c.structures.stateApi = { enabled: true }; });
    assert.ok(has(files, "application/authz/EndpointAuthz.scala"));
    // Service contract/loader composition is driven by story-route
    // endpoints; stateApi alone declares none, so it stays absent.
    // (Story-route projects such as appssv keep both; verified by
    // appssv regeneration diff.)
    assert.equal(has(files, "infrastructure/bootstrap/AccountServiceContract.scala"), false);
    assert.equal(has(files, "infrastructure/bootstrap/AccountServiceLoader.scala"), false);
  });

  test("saga defaults carry provenance in generated code (version, receipt pin)", () => {
    const { files } = generated();
    const def = find(files, "MoneyTransferSagaDefinition.scala");
    assert.match(def, /Declared in truth sagas\.moneyTransfer: version 1/);
    assert.match(def, /recovery: verified/, "recovery mode surfaced in generated code");
    const receipts = find(files, "MoneyTransferReceipts.scala");
    assert.match(receipts, /receipt codec pin version|pin version.*receipt/i);
  });
});

describe('two recovery modes: recovery slot + retry wiring (Barry 2026-12-12)', () => {
  const retryMode = m => {
    m.recoveryLine = '    recovery: retry\n';
    m.resilienceLine = '    resilience: { maxRetries: 5, timeoutPerAttemptSeconds: 5, backoff: { fixedSeconds: 2 } }\n';
    m.errorRulesLine = '    errorRules: { nonRetryable: [BAD_AMOUNT] }\n';
  };
  function generated(mutate = () => {}) {
    return withProject(mutate, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      const orch = emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' });
      const blockC = emitV1BlockC(res.canonical, { packageName: 'example.transfer' });
      const blockD = emitV1BlockD(res.canonical, { packageName: 'example.transfer' });
      return {
        canonical: res.canonical,
        files: { ...orch.files, ...blockC.files, ...blockD.files },
        handwrittenFiles: { ...(orch.handwrittenFiles ?? {}), ...(blockD.handwrittenFiles ?? {}) },
      };
    });
  }
  const find = (files, suffix) => Object.entries(files).find(([k]) => k.endsWith(suffix))?.[1];
  const has = (files, suffix) => Object.keys(files).some(k => k.endsWith(suffix));

  test('recovery slot: absent defaults to verified in canonical; explicit retry carried', () => {
    withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      const saga = res.canonical.structures.sagas.find(x => x.name === 'moneyTransfer');
      assert.equal(saga.recovery, 'verified', 'verified is the conservative default');
      assert.deepEqual(saga.resilience, { timeoutPerAttemptSeconds: 5 });
      assert.equal(saga.errorRules, undefined, 'no retry-only slots in verified canonical');
    });
    withProject(retryMode, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      const saga = res.canonical.structures.sagas.find(x => x.name === 'moneyTransfer');
      assert.equal(saga.recovery, 'retry');
      assert.equal(saga.resilience.maxRetries, 5);
      assert.deepEqual(saga.resilience.backoff, { fixedSeconds: 2 });
      assert.deepEqual(saga.errorRules, { nonRetryable: ['BAD_AMOUNT'] });
    });
  });

  test('invalid recovery value fails compile', () => {
    withProject(m => { m.recoveryLine = '    recovery: sometimes\n'; }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_RECOVERY_MODE_INVALID'), codes(res).join(','));
    });
  });

  test('verified mode declaring retry-only resilience/errorRules fails compile with guidance', () => {
    for (const mutate of [
      m => { m.resilienceLine = '    resilience: { maxRetries: 5, timeoutPerAttemptSeconds: 5 }\n'; },
      m => { m.resilienceLine = '    resilience: { timeoutPerAttemptSeconds: 5, recovery: retryIfOngoing }\n'; },
      m => { m.resilienceLine = '    resilience: { timeoutPerAttemptSeconds: 5, backoff: { fixedSeconds: 1 } }\n'; },
      m => { m.errorRulesLine = '    errorRules: { nonRetryable: [BAD_AMOUNT] }\n'; },
    ]) {
      withProject(mutate, res => {
        assert.equal(res.passed, false, 'verified mode accepted a retry-only declaration');
        assert.ok(codes(res).includes('V2_SAGA_RESILIENCE_MODE_MISMATCH'), codes(res).join(','));
        const msg = res.diagnostics.find(d => d.code === 'V2_SAGA_RESILIENCE_MODE_MISMATCH')?.message ?? '';
        assert.match(msg, /recovery: retry/, 'guidance names the retry mode slot');
      });
    }
  });

  test('retry mode without resilience declaration: defaults explicit in canonical (SAGA_DEFAULTS)', () => {
    withProject(m => {
      m.recoveryLine = '    recovery: retry\n';
      m.resilienceLine = '';
    }, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
      const saga = res.canonical.structures.sagas.find(x => x.name === 'moneyTransfer');
      assert.equal(saga.resilience.maxRetries, 3);
      assert.deepEqual(saga.resilience.backoff, { fixedSeconds: 1 });
      assert.equal(saga.resilience.timeoutPerAttemptSeconds, undefined,
        'timeout absence preserved: binding chain applies at emission');
    });
  });

  test('retry mode: exponential backoff declaration maps; invalid backoff fails compile', () => {
    const { files } = generated(m => {
      retryMode(m);
      m.resilienceLine = '    resilience: { maxRetries: 4, backoff: { exponential: { initialSeconds: 1, factor: 2, maxSeconds: 30 } } }\n';
    });
    assert.match(find(files, 'MoneyTransferSagaDefinition.scala'),
      /RetryBackoff\.Exponential\(1\.seconds, 2, 30\.seconds\)/);
    withProject(m => {
      retryMode(m);
      m.resilienceLine = '    resilience: { backoff: { fixedSeconds: 0 } }\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_BACKOFF_INVALID'), codes(res).join(','));
    });
  });

  test('retry mode generation: RetrySagaDefinition wiring, no receipts/query/authorizer', () => {
    const { files, handwrittenFiles } = generated(retryMode);
    const def = find(files, 'MoneyTransferSagaDefinition.scala');
    assert.ok(def, Object.keys(files).join('\n'));
    assert.match(def, /RetrySagaDefinition\(/);
    assert.match(def, /RetryParticipant\(stepId = "transferOut", participantId = "transferOut", resource = _\.fromAccount/);
    assert.match(def, /RetryPolicy\(maxRetries = 5, backoff = RetryBackoff\.Fixed\(2\.seconds\), attemptTimeout = 5\.seconds\)/);
    assert.match(def, /RetryPhasePort\(request =>/);
    assert.match(def, /request\.identity\.transactionId/, 'stable identity is the idempotency key');
    assert.match(def, /Disposition\.AlreadyApplied\) => RetryOutcome\.Confirmed/,
      'AlreadyApplied guard answers Confirmed');
    assert.match(def, /Set\("BAD_AMOUNT"\)\.contains\(error\.code\)/,
      'errorRules.nonRetryable classifies in mapReply');
    assert.match(def, /RetryOutcome\.Rejected/);
    assert.match(def, /RetryOutcome\.Unknown/);
    assert.match(def, /retry-saga\|moneyTransfer\|/);
    assert.doesNotMatch(def, /StrictSaga|ReceiptHelper|reservationQuery|QueryTransferOutReservation/);
    assert.equal(has(files, 'MoneyTransferReceipts.scala'), false, 'no Receipts file in retry mode');
    const protocol = find(files, 'AccountProtocol.scala');
    assert.doesNotMatch(protocol, /QueryTransferOutReservation|QueryTransferInReservation/,
      'no verification command in retry mode');
    assert.equal(has(handwrittenFiles, 'MoneyTransferReconcileAuthorizer.scala'), false,
      'no authorizer cloze in retry mode');
    const face = find(files, 'MoneyTransferInvocationFace.scala');
    assert.match(face, /RetryStatus/);
    assert.match(face, /RetryTransactionIdentity/);
    assert.doesNotMatch(face, /def reconcile|TransactionIdentity[^)]*authorization/);
    const client = find(files, 'MoneyTransferSagaClient.scala');
    assert.match(client, /RetrySagaCoordinator\.Start/);
    assert.match(client, /RetrySagaCoordinator\.GetStatus/);
    assert.doesNotMatch(client, /Reconcile/);
    // Admin surface (Barry 2026-12-12, legacy manual-fix/single-step):
    // commit/compensate budget exhaustion suspends for an operator,
    // fixStep marks the stuck step logically succeeded, retryPhase /
    // resolveSuspended re-drive after the external fix, singleStep
    // start pauses before each step and proceed advances one step.
    assert.match(face, /StartRequest\(transactionId: String, args: MoneyTransferArgs, singleStep: Boolean = false\)/);
    assert.match(face, /def fixStep\(transactionId: String, stepId: String, phase: Phase\): Future\[StartOutcome\]/);
    assert.match(face, /def retryPhase\(transactionId: String\): Future\[StartOutcome\]/);
    assert.match(face, /def resolveSuspended\(transactionId: String\): Future\[StartOutcome\]/);
    assert.match(face, /def proceed\(transactionId: String\): Future\[StartOutcome\]/);
    assert.match(face, /suspendedStep: Option\[String\]/);
    assert.match(face, /suspendedPhase: Option\[Phase\]/);
    assert.match(face, /paused: Boolean/);
    assert.match(client, /RetrySagaCoordinator\.FixStep/);
    assert.match(client, /RetrySagaCoordinator\.RetryPhase/);
    assert.match(client, /RetrySagaCoordinator\.Proceed/);
    assert.match(client, /req\.singleStep/);
    assert.doesNotMatch(def, /must-succeed and keep retrying past maxRetries/);
    assert.match(def, /Suspended/);
    const boot = find(files, 'MoneyTransferSagaBootstrap.scala');
    assert.match(boot, /RetrySagaCoordinator\(MoneyTransferSagaDefinition\.persistenceId\(entityContext\.entityId\), definition\)/);
    assert.doesNotMatch(boot, /authorizer/i);
    const mod = find(files, 'GeneratedBindingsModule.scala');
    assert.match(mod, /RetrySagaDefinition\[MoneyTransferArgs\]/);
    assert.doesNotMatch(mod, /ReconcileAuthorizer/);
    // Reconciliation projection is mode-independent (event-sourced evidence).
    assert.ok(has(files, 'MoneyTransferReconciliation.scala'));
  });

  test('retry mode declaring receipt fields fails compile (no receipt in retry mode)', () => {
    withProject(m => {
      retryMode(m);
      m.sagaExtra = '';
      m.prepareExpects = '[TransferOutReserved], receipt: { fields: [amount] }';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_RECEIPT_MODE_MISMATCH'), codes(res).join(','));
    });
  });

  test('verified mode unchanged: receipts, verification command, authorizer still emitted', () => {
    const { files, handwrittenFiles } = generated();
    assert.ok(has(files, 'MoneyTransferReceipts.scala'));
    assert.match(find(files, 'AccountProtocol.scala'), /QueryTransferOutReservation/);
    assert.ok(has(handwrittenFiles, 'MoneyTransferReconcileAuthorizer.scala'));
    assert.match(find(files, 'MoneyTransferSagaDefinition.scala'), /StrictSaga\.builder/);
  });
});
