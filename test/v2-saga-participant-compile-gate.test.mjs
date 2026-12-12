// Saga participant compile gate (Barry model 2026-12-11, converged):
// No participant runtime template. The participant is a cluster-sharding
// aggregate entity; pin/dispatch live inside the aggregate and need no
// separate expression: command -> event persisted is the pin (not
// persisted = command never received), event fold into state is the
// dispatch. Every phase decide checks state for the txId (L2,
// Barry 2026-12-12): prepare present -> AlreadyApplied, confirm/cancel
// absent -> AlreadyApplied; otherwise the business event
// (TransferOutRequested, not a
// generic Requested). One aggregate may play several participant roles
// (transfer-out / transfer-in) with flat parallel commands; the saga
// declaration wires participant -> prepare/confirm/cancel commands in
// metadata. Compile gate: participant commands must carry a
// transactionId slot, and the fold must record the txId into state
// (the reservations, e.g. transferOut[transactionId]); missing either is a
// compile failure.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { scalaStrictCodegenPlugin } from '../lib/v2/targets/scala-play/scala-domain.mjs';

function project({ txSlot = true, foldTx = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-participant-gate-'));
  fs.mkdirSync(path.join(dir, 'structures'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'behaviors/domain'), { recursive: true });
  const txParam = txSlot ? '          - transactionId: String\n' : '';
  fs.writeFileSync(path.join(dir, 'structures/model.yaml'), `
system: transfer
context: account
aggregates:
  - name: Account
    aliases: [account, state]
    stateFields:
      - name: balance
        type: Int
        default: 1000
      - name: transferOut
        type: Map[String, Int]
      - name: transferIn
        type: Map[String, Int]
    commands:
      - name: ReserveTransferOut
        parameters:
${txParam}          - amount: Int
        produces: [TransferOutRequested]
      - name: CommitTransferOut
        parameters:
          - transactionId: String
          - amount: Int
        produces: [TransferOutCommitted]
      - name: CancelTransferOut
        parameters:
          - transactionId: String
          - amount: Int
        produces: [TransferOutCancelled]
      - name: RecordIncomingTransfer
        parameters:
          - transactionId: String
          - amount: Int
        produces: [TransferInRecorded]
    events:
      - name: TransferOutRequested
        fields:
          - transactionId: String
          - amount: Int
      - name: TransferOutCommitted
        fields:
          - transactionId: String
          - amount: Int
      - name: TransferOutCancelled
        fields:
          - transactionId: String
          - amount: Int
      - name: TransferInRecorded
        fields:
          - transactionId: String
          - amount: Int
sagas:
  - name: transferSaga
    participants:
      - name: transferOut
        aggregate: Account
        prepare: ReserveTransferOut
        confirm: CommitTransferOut
        cancel: CancelTransferOut
      - name: transferIn
        aggregate: Account
        prepare: RecordIncomingTransfer
`);
  const reservePost = foldTx
    ? "        post:\n          account.transferOut'[transactionId] = amount\n"
    : "        post:\n          account.balance' = account.balance - amount\n";
  const slices = {
    'reserve.ears': `
slice Account.ReserveTransferOut
rules:
  [BAD_AMOUNT] IF amount <= 0 THEN SHALL reject request with BAD_AMOUNT
  [OK] WHILE amount > 0
        WHEN ReserveTransferOut
        SHALL emit TransferOutRequested
${reservePost}`,
    'commit.ears': `
slice Account.CommitTransferOut
rules:
  [BAD_AMOUNT] IF amount <= 0 THEN SHALL reject request with BAD_AMOUNT
  [OK] WHILE amount > 0
        WHEN CommitTransferOut
        SHALL emit TransferOutCommitted
        post:
          account.transferOut'[transactionId] = amount
          account.balance' = account.balance - amount
`,
    'cancel.ears': `
slice Account.CancelTransferOut
rules:
  [BAD_AMOUNT] IF amount <= 0 THEN SHALL reject request with BAD_AMOUNT
  [OK] WHILE amount > 0
        WHEN CancelTransferOut
        SHALL emit TransferOutCancelled
        post:
          account.transferOut'[transactionId] = amount
`,
    'incoming.ears': `
slice Account.RecordIncomingTransfer
rules:
  [BAD_AMOUNT] IF amount <= 0 THEN SHALL reject request with BAD_AMOUNT
  [OK] WHILE amount > 0
        WHEN RecordIncomingTransfer
        SHALL emit TransferInRecorded
        post:
          account.transferIn'[transactionId] = amount
`,
  };
  for (const [name, content] of Object.entries(slices)) {
    fs.writeFileSync(path.join(dir, 'behaviors/domain', name), content);
  }
  return dir;
}

function compile(dir) {
  return compileCanonicalV2({
    structuresDir: path.join(dir, 'structures'),
    specsPath: path.join(dir, 'behaviors'),
    strictLineage: false,
  });
}

function errorCodes(res) {
  return res.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
}

describe('saga participant compile gate', () => {
  test('participant prepare command without transactionId slot fails compile', () => {
    const dir = project({ txSlot: false });
    try {
      const res = compile(dir);
      assert.equal(res.passed, false, JSON.stringify(res.diagnostics));
      assert.ok(errorCodes(res).includes('V2_SAGA_PARTICIPANT_TXID_SLOT_MISSING'),
        `expected txId slot gate, got ${errorCodes(res)}`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('fold that does not record txId into state fails compile', () => {
    const dir = project({ foldTx: false });
    try {
      const res = compile(dir);
      assert.equal(res.passed, false, JSON.stringify(res.diagnostics));
      assert.ok(errorCodes(res).includes('V2_SAGA_PARTICIPANT_TXID_NOT_FOLDED'),
        `expected fold gate, got ${errorCodes(res)}`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('valid declaration compiles; participants normalized in canonical', () => {
    const dir = project();
    try {
      const res = compile(dir);
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
      const saga = res.canonical.structures.sagas.find(s => s.name === 'transferSaga');
      assert.ok(saga, 'transferSaga missing');
      assert.deepEqual(
        saga.participants.map(p => [p.name, p.aggregate, p.prepare.command, p.confirm?.command ?? null, p.cancel?.command ?? null]),
        [
          ['transferOut', 'Account', 'ReserveTransferOut', 'CommitTransferOut', 'CancelTransferOut'],
          ['transferIn', 'Account', 'RecordIncomingTransfer', null, null],
        ],
      );
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('generated aggregate rule: duplicate prepare (txId in state reservations) -> AlreadyApplied before emit', () => {
    const dir = project();
    try {
      const res = compile(dir);
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-participant-gen-'));
      scalaStrictCodegenPlugin.generate(res.canonical, { outDir, packageName: 'example.transfer' });
      const rulesPath = path.join(outDir, 'generated-scaffold/scala/example/transfer/domain/invariants/AccountRules.scala');
      const found = fs.existsSync(rulesPath) ? [rulesPath] : [];
      assert.ok(found.length > 0, 'AccountRules.scala not generated');
      const rules = fs.readFileSync(rulesPath, 'utf8');
      // Coordinator re-try of prepare: state reservations already holds the txId,
      // so the generated decide answers AlreadyApplied and emits nothing;
      // the business event is emitted only on the first prepare.
      const guardIdx = rules.indexOf('state.transferOut.contains(p.transactionId)');
      assert.ok(guardIdx >= 0, `reservations guard missing:\n${rules}`);
      const alreadyIdx = rules.indexOf('Decision.AlreadyApplied', guardIdx);
      const emitIdx = rules.indexOf('TransferOutRequested(', guardIdx);
      assert.ok(alreadyIdx > guardIdx, 'AlreadyApplied must follow reservations guard');
      assert.ok(emitIdx > alreadyIdx, 'business event emit must come after AlreadyApplied branch');
      assert.ok(rules.includes('state.transferIn.contains(p.transactionId)'),
        'transfer-in role guard missing (same aggregate, second participant role)');
      // L2 unified guard (Barry 2026-12-12): every participant phase
      // decide entry is guarded. Prepare: reservation held ->
      // AlreadyApplied. Confirm/cancel: reservation absent ->
      // AlreadyApplied, settle/release nothing (the coordinator only
      // sends them after a confirmed prepare, so absence means the
      // phase already closed; no terminal set is kept).
      assert.equal(rules.split('state.transferOut.contains(p.transactionId)').length - 1, 3,
        'transferOut guard must appear on prepare, confirm and cancel');
      assert.equal(rules.split('!(state.transferOut.contains(p.transactionId))').length - 1, 2,
        'confirm/cancel guard polarity is reservation-absent');
      assert.match(rules, /participant confirm idempotency: no reservation held/);
      assert.match(rules, /participant cancel idempotency: no reservation held/);
      assert.match(rules, /no terminal set/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('cloze/host participant phase command: guard runs before handwritten code', () => {
    const dir = project();
    try {
      const res = compile(dir);
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
      // Same declaration, but the confirm slice is L2 cloze: decide
      // delegates to hosts (handwritten), so the generated guard must
      // sit in front of that call, not inside the cloze.
      const canonical = structuredClone(res.canonical);
      const commit = canonical.behaviors.find(b => b.target === 'Account.CommitTransferOut');
      commit.theory = { ...commit.theory, codegenChannel: 'cloze-tdd' };
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-participant-gen-'));
      scalaStrictCodegenPlugin.generate(canonical, { outDir, packageName: 'example.transfer' });
      const rules = fs.readFileSync(
        path.join(outDir, 'generated-scaffold/scala/example/transfer/domain/invariants/AccountRules.scala'), 'utf8');
      const guardIdx = rules.indexOf('!(state.transferOut.contains(p.transactionId))');
      const hostIdx = rules.indexOf('hosts.commitTransferOut(state, p)');
      assert.ok(guardIdx >= 0, `confirm guard missing on cloze path:\n${rules}`);
      assert.ok(hostIdx > guardIdx, 'handwritten cloze must run after the guard');
      assert.ok(rules.indexOf('PARTICIPANT_TXID_ALREADY_APPLIED', guardIdx) < hostIdx);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('multi-branch aggregate rule also prepends AlreadyApplied reservations check', () => {
    const dir = project();
    try {
      fs.writeFileSync(path.join(dir, 'behaviors/domain/reserve.ears'), `
slice Account.ReserveTransferOut
rules:
  [OK] WHILE amount > 0 and amount <= 10000
        WHEN ReserveTransferOut
        SHALL emit TransferOutRequested
        post:
          account.transferOut'[transactionId] = amount
  [TOO_BIG] IF amount > 10000 THEN SHALL reject request with TOO_BIG
  [BAD_AMOUNT] IF amount <= 0 THEN SHALL reject request with BAD_AMOUNT
`);
      const res = compile(dir);
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 2));
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-participant-gen-'));
      scalaStrictCodegenPlugin.generate(res.canonical, { outDir, packageName: 'example.transfer' });
      const rules = fs.readFileSync(
        path.join(outDir, 'generated-scaffold/scala/example/transfer/domain/invariants/AccountRules.scala'), 'utf8');
      const guardIdx = rules.indexOf('state.transferOut.contains(p.transactionId)');
      assert.ok(guardIdx >= 0, `reservations guard missing:\n${rules}`);
      assert.ok(rules.indexOf('PARTICIPANT_TXID_ALREADY_APPLIED', guardIdx) > guardIdx);
      assert.ok(rules.indexOf('TransferOutRequested(', guardIdx) > guardIdx);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
