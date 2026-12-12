// Saga template-group mutation killers (hardening/saga-mut-c): full-text
// goldens for the verified-rich and retry-rich declarations, full-text
// sha256 goldens for the minimal/explicit/bare/ghost declaration matrix,
// plus exact helper matrices. Targets: saga-definition, saga-entry-face,
// saga-receipts, saga-reconciliation-runtime, saga-retry-definition,
// saga-wiring-shared, participant-context (lib/v2/targets/scala-play/).
// Golden regeneration: emit the variants below and re-record; any diff is
// a generated-code change that must be reviewed line by line.
// Equivalent mutant (1): saga-receipts.mjs:59 `p.contextVo?.fields ?? []`
// — payload only feeds resolveSagaFieldPath, which itself defaults
// nullish fields to [], so dropping the fallback changes no output.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  emitParticipantSaga, participantSagas, participantSagaSpecs,
} from '../lib/v2/targets/scala-play/saga-definition.mjs';
import { authorizerClozeFile, sagaBindingLines } from '../lib/v2/targets/scala-play/saga-entry-face.mjs';
import { receiptEventName, receiptHelperName, receiptTypeName } from '../lib/v2/targets/scala-play/saga-receipts.mjs';
import '../lib/v2/targets/scala-play/saga-reconciliation-runtime.mjs';
import '../lib/v2/targets/scala-play/saga-retry-definition.mjs';
import {
  SAGA_PHASES, commandExpr, commandFnNames, nestedRecordFormats, payloadExpr,
  preCheckExprs, preCheckLambda, snake,
} from '../lib/v2/targets/scala-play/saga-wiring-shared.mjs';
import {
  dispatchContextArg, generateAllCommandRuleParams, participantEventSlots,
  participantParamsDecl, participantParamsSpec, participantReservationFoldEntry,
  reservationTypeTree,
} from '../lib/v2/targets/scala-play/participant-context.mjs';

// ---- shared fixtures -------------------------------------------------------
const S = { kind: 'string' }, I = { kind: 'int' }, B = { kind: 'bool' };
const D4 = { kind: 'decimal', scale: 4 }, D0 = { kind: 'decimal' };
const addrT = { kind: 'record', typeName: 'Address', fields: { city: S, zip: S } };
const recipT = { kind: 'record', typeName: 'Recipient', fields: { name: S, address: addrT } };
const f = (name, resolvedType) => ({ name, resolvedType });
const vo = (name, fields) => ({ name, fields });
const RP = {
  commonPackage: 'com.acme.common',
  strictSagaPackage: 'com.acme.saga.strict',
  retrySagaPackage: 'com.acme.saga.retry',
};
const PKG = 'com.acme.transfer';
const PKG_DIR = 'com/acme/transfer';

function baseValueObjects() {
  return [
    vo('Address', [f('city', S), f('zip', S)]),
    vo('Recipient', [f('name', S), f('address', addrT)]),
    vo('MoneyTransferArgs', [f('fromAccount', S), f('toAccount', S), f('amount', I), f('recipient', recipT)]),
    vo('TransferOut', [f('counterparty', S), f('amount', I), f('recipient', recipT), f('fee', D4), f('flagged', B), f('note', S)]),
    vo('RecordIncoming', [f('counterparty', S), f('amount', I), f('recipient', recipT), f('fee', D4), f('flagged', B), f('note', S)]),
    vo('AuditTrail', [f('amount', I), f('note', S)]),
    vo('SimpleArgs', [f('accountId', S), f('amount', I)]),
    vo('SimpleCtx', [f('amount', I), f('note', S)]),
  ];
}
function canonicalWith(saga, extra = {}) {
  return {
    structures: {
      aggregates: [{ name: 'Account' }, { name: 'Ledger' }, { name: 'Audit' }],
      valueObjects: baseValueObjects(),
      sagas: [saga],
    },
    ...extra,
  };
}
function richSaga(over = {}) {
  return {
    name: 'moneyTransfer', version: 3, args: 'MoneyTransferArgs', onResult: 'TransferCompleted',
    preCheck: [{ positive: 'amount' }, { distinct: ['fromAccount', 'toAccount'] }],
    resilience: { timeoutPerAttemptSeconds: 7 },
    reconciliation: {
      binding: 'derived',
      columns: [
        { name: 'amount', from: 'amount', resolvedType: I },
        { name: 'feeAmount', from: 'fee', resolvedType: D4 },
        { name: 'ratio', from: 'amount', resolvedType: D0 },
        { name: 'flagged', from: 'flagged', resolvedType: B },
        { name: 'recipientName', from: 'recipient.name', resolvedType: S },
        { name: 'txRef', from: 'transactionId', resolvedType: S },
        { name: 'amountAgain', from: 'amount', resolvedType: I },
        { name: 'missingNote', from: 'missingField', resolvedType: S },
        { name: 'valueDate', from: 'note', resolvedType: { kind: 'instant' } },
        { name: 'memo', from: 'note', resolvedType: { kind: 'date' } },
      ],
    },
    participants: [
      {
        name: 'transferOut', aggregate: 'Account', context: 'TransferOut', reservation: 'transferOut',
        direction: 'out', entity: 'fromAccount', contextFrom: { counterparty: 'toAccount' },
        prepare: {
          command: 'ReserveTransferOut', expects: ['TransferOutReserved', 'TransferOutAudited'],
          reconcileOn: ['TransferOutReserved'],
          receiptFields: ['recipient', 'recipient.address.city', 'amount'],
        },
        confirm: { command: 'CommitTransferOut', expects: ['TransferOutCommitted'], reconcileOn: ['TransferOutCommitted'] },
        cancel: { command: 'ReleaseTransferOut', expects: ['TransferOutReleased', 'TransferOutAuditClosed'], receiptFields: [] },
      },
      {
        name: 'transferIn', aggregate: 'Ledger', context: 'RecordIncoming', reservation: 'transferIn',
        direction: 'in', entity: 'toAccount', contextFrom: { counterparty: 'fromAccount' },
        prepare: {
          command: 'ReserveTransferOut', expects: ['TransferInRecorded'],
          reconcileOn: ['TransferInRecorded', 'TransferOutReserved'], receiptFields: null,
        },
        confirm: { command: 'CommitTransferIn', expects: ['TransferInCommitted', 'TransferInAudited'], reconcileOn: ['ExternalAuditEvent'] },
        cancel: { command: 'CancelIncomingTransfer', expects: ['TransferInCancelled'], reconcileOn: ['TransferInCancelled'] },
      },
      {
        name: 'auditTrail', aggregate: 'Audit', context: 'AuditTrail', reservation: 'auditTrail',
        direction: 'out', entity: 'fromAccount',
        prepare: { command: 'RecordAuditTrail', expects: ['AuditTrailRecorded'], reconcileOn: ['AuditTrailRecorded'] },
        confirm: { command: 'ConfirmAuditTrail', expects: ['AuditTrailConfirmed'] },
        cancel: { command: 'CancelAuditTrail', expects: ['AuditTrailCancelled'], reconcileOn: [] },
      },
    ],
    ...over,
  };
}
function simpleParticipant(over = {}) {
  return {
    name: 'debit', aggregate: 'Account', context: 'SimpleCtx', reservation: 'debit',
    direction: 'out', entity: 'accountId',
    prepare: { command: 'DebitAccount', expects: ['AccountDebited'] },
    confirm: { command: 'ConfirmDebit', expects: ['DebitConfirmed'] },
    cancel: { command: 'CancelDebit', expects: ['DebitCancelled'] },
    ...over,
  };
}
function emitVariant(saga, canonical, { handwritten = true } = {}) {
  const files = {}, handwrittenFiles = {};
  const ret = emitParticipantSaga({
    saga, canonicalV2: canonical, packageName: PKG, pkgDir: PKG_DIR,
    docId: 'doc-1', rp: RP, files,
    ...(handwritten ? { handwrittenFiles } : {}),
  });
  return { ret, files, handwrittenFiles };
}

// A: verified, derived, rich (3 aggregates, nested records, declared +
// default + empty receipt fields, duplicate command name, onResult).
const sagaA = richSaga();
const variantA = emitVariant(sagaA, canonicalWith(sagaA));
// D: retry, derived, rich (exponential backoff, nonRetryable, 3 preChecks).
const sagaD = richSaga({
  recovery: 'retry',
  errorRules: { nonRetryable: ['INSUFFICIENT_FUNDS', 'ACCOUNT_FROZEN'] },
  preCheck: [{ positive: 'amount' }, { positive: 'fee' }, { distinct: ['fromAccount', 'toAccount'] }],
  resilience: {
    maxRetries: 5, timeoutPerAttemptSeconds: 9,
    backoff: { exponential: { initialSeconds: 2, factor: 3, maxSeconds: 60 } },
  },
});
const variantD = emitVariant(sagaD, canonicalWith(sagaD));
// B: verified minimal (1 participant, no onResult/preCheck/reconciliation/
// resilience; default timeout + postgresql).
const sagaB = {
  name: 'simpleTransfer', version: 1, args: 'SimpleArgs',
  participants: [simpleParticipant()],
};
const variantB = emitVariant(sagaB, canonicalWith(sagaB));
// C: verified explicit, two participants on the SAME aggregate, no
// handwritten sink, runtime timeout declared.
const sagaC = {
  name: 'holdFunds', version: 2, args: 'SimpleArgs',
  preCheck: [{ positive: 'amount' }],
  reconciliation: {
    binding: 'explicit', handler: 'com.acme.HandwrittenRecon',
    columns: [{ name: 'amount', from: 'amount', resolvedType: I }],
  },
  participants: [
    simpleParticipant(),
    simpleParticipant({
      name: 'creditHold', reservation: 'creditHold', direction: 'in',
      prepare: { command: 'PlaceCreditHold', expects: ['CreditHoldPlaced'], reconcileOn: ['CreditHoldPlaced'] },
      confirm: { command: 'ConfirmCreditHold', expects: ['CreditHoldConfirmed'] },
      cancel: { command: 'ReleaseCreditHold', expects: ['CreditHoldReleased'] },
    }),
  ],
};
const variantC = emitVariant(sagaC, canonicalWith(sagaC, { runtime: { sagaTimeoutSeconds: 13, sqlDialect: 'mysql' } }), { handwritten: false });
// E: retry explicit, fixed backoff, empty nonRetryable, mysql + runtime
// timeout, no handwritten sink, no onResult/preCheck.
const sagaE = {
  name: 'simpleTransfer', version: 1, args: 'SimpleArgs', recovery: 'retry',
  errorRules: { nonRetryable: [] },
  resilience: { maxRetries: 3, backoff: { fixedSeconds: 4 } },
  reconciliation: { binding: 'explicit', handler: 'com.acme.HandwrittenRecon', columns: [] },
  participants: [simpleParticipant()],
};
const variantE = emitVariant(sagaE, canonicalWith(sagaE, { runtime: { sagaTimeoutSeconds: 11, sqlDialect: 'mysql' } }), { handwritten: false });
// F: retry bare (no resilience, errorRules without nonRetryable, a phase
// without expects, args VO absent, derived with no columns declared).
const sagaF = {
  name: 'ghostTransfer', version: 1, args: 'GhostArgs', recovery: 'retry',
  errorRules: {},
  reconciliation: { binding: 'derived' },
  participants: [simpleParticipant({
    prepare: { command: 'DebitAccount' },
  })],
};
const variantF = emitVariant(sagaF, canonicalWith(sagaF));
// G: verified ghost (args + context VOs absent, structures without
// aggregates/valueObjects keys, derived column unresolvable in receipt).
const sagaG = {
  name: 'ghostVerified', version: 1, args: 'GhostArgs',
  reconciliation: { binding: 'derived', columns: [{ name: 'amount', from: 'amount', resolvedType: I }] },
  participants: [simpleParticipant({ context: 'GhostCtx' })],
};
const variantG = emitVariant(sagaG, { structures: { sagas: [sagaG] } });

// ---- recorded goldens (see header) ---------------------------------------
const GOLDEN_A = {
 "files": {
  "app/com/acme/transfer/application/process/MoneyTransferSagaDefinition.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.process",
   "",
   "import akka.actor.typed.{ActorRef, Scheduler}",
   "import akka.cluster.sharding.typed.scaladsl.{EntityRef, EntityTypeKey}",
   "import akka.persistence.typed.PersistenceId",
   "import akka.util.Timeout",
   "import com.acme.common.{Disposition, TxContext}",
   "import com.acme.saga.strict.{CodecPin, ConfirmedReceipt, OperationRequest, PayloadCodec, PhaseOutcome, ReceiptHelper, Rejected, StrictPhase, StrictSaga, StrictSagaCoordinator, StrictSagaDefinition, StrictSagaStep, Unknown}",
   "import com.acme.transfer.application.aggregates.AccountProtocol",
   "import com.acme.transfer.application.aggregates.AuditProtocol",
   "import com.acme.transfer.application.aggregates.LedgerProtocol",
   "import com.acme.transfer.application.aggregates.repository.AccountRepository",
   "import com.acme.transfer.application.aggregates.repository.AuditRepository",
   "import com.acme.transfer.application.aggregates.repository.LedgerRepository",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import com.acme.transfer.domain.entities.AccountEntity",
   "import com.acme.transfer.domain.entities.AuditEntity",
   "import com.acme.transfer.domain.entities.LedgerEntity",
   "import com.acme.transfer.domain.values.Address",
   "import com.acme.transfer.domain.values.AuditTrail",
   "import com.acme.transfer.domain.values.Recipient",
   "import com.acme.transfer.domain.values.RecordIncoming",
   "import com.acme.transfer.domain.values.TransferOut",
   "import com.google.protobuf.ByteString",
   "import play.api.libs.json.{Format, Json}",
   "import scala.concurrent.duration._",
   "import scala.concurrent.{ExecutionContext, Future}",
   "import scala.util.Try",
   "",
   "/** [generated] Strict saga declaration for sagas.moneyTransfer (scheme C):",
   "  * one DSL declaration builds the StrictSagaDefinition the strict",
   "  * coordinator runs. The participant is the aggregate entity itself;",
   "  * the adapter only wires entity asks into the saga framework and",
   "  * answers query via the aggregate dedicated reservation verification",
   "  * command (polarity owned by the library, no terminal reservation).",
   "  * Receipts are built by MoneyTransferReceipts helpers (fromEvents on",
   "  * execute, fromConfirmation on AlreadyApplied/query). preCheck is",
   "  * enforced by the coordinator before Started is persisted. The",
   "  * declaration is wiring only; command construction, reply mapping",
   "  * and reservation queries are the named functions below it.",
   "  * Do not hand-edit; change the truth. */",
   "object MoneyTransferSagaDefinition {",
   "",
   "  /** Coordinator entity type: one entity per transactionId. */",
   "  val CoordinatorEntityKey: EntityTypeKey[StrictSagaCoordinator.Command] =",
   "    EntityTypeKey[StrictSagaCoordinator.Command](\"strict-saga-moneyTransfer\")",
   "",
   "  /** Strict persistence namespace \u2014 never an existing legacy journal. */",
   "  def persistenceId(transactionId: String): PersistenceId =",
   "    PersistenceId.ofUniqueId(s\"strict-saga|moneyTransfer|$transactionId\")",
   "",
   "  // Nested record formats for the args codec, innermost first:",
   "  // Json.format[Args] resolves each nested record through these.",
   "  private implicit val addressFormat: Format[Address] = Json.format[Address]",
   "  private implicit val recipientFormat: Format[Recipient] = Json.format[Recipient]",
   "",
   "  private implicit val argsFormat: Format[MoneyTransferArgs] = Json.format[MoneyTransferArgs]",
   "",
   "  val argsCodec: PayloadCodec[MoneyTransferArgs] = new PayloadCodec[MoneyTransferArgs] {",
   "    def pin: CodecPin = CodecPin(\"money_transfer-args\", 3)",
   "    def encode(value: MoneyTransferArgs): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "    def decode(bytes: ByteString): Try[MoneyTransferArgs] = Try(Json.parse(bytes.toStringUtf8).as[MoneyTransferArgs])",
   "  }",
   "",
   "  /** Declared in truth sagas.moneyTransfer: version 3 (canonical",
   "    * default 1 when undeclared), recovery: verified (the default when",
   "    * undeclared \u2014 conservative: participants are own aggregates whose",
   "    * reservation state can be queried after the fact). Retry-only",
   "    * declarations (resilience.maxRetries/backoff/recovery, errorRules)",
   "    * are compile errors in this mode, never silently dropped; the",
   "    * shared timeout is consumed below. */",
   "  def definition(accountRepository: AccountRepository, ledgerRepository: LedgerRepository, auditRepository: AuditRepository)",
   "      (implicit ec: ExecutionContext, scheduler: Scheduler): StrictSagaDefinition[MoneyTransferArgs] =",
   "    StrictSaga.builder[MoneyTransferArgs, (AccountRepository, LedgerRepository, AuditRepository)](",
   "      name = \"moneyTransfer\",",
   "      version = 3,",
   "      definitionDigest = \"sha256:44de158a4f70e11cac48480e47ebbba0dc3428b3c79aef9e25e4d815cd64d7b3\",",
   "      argsCodec = argsCodec)",
   "      .preCheck(args => Either.cond(args.amount > 0, args, \"amount must be positive\")",
   "        .flatMap(_ => Either.cond(args.fromAccount != args.toAccount, args, \"fromAccount and toAccount must differ\")))",
   "      .step(StrictSagaStep.builder[MoneyTransferArgs, (AccountRepository, LedgerRepository, AuditRepository)](",
   "          \"transferOut\", participantId = \"transferOut\", resource = _.fromAccount)",
   "        .prepare(StrictPhase.prepare(",
   "          ref = transferOutRef,",
   "          command = transferOutReserveTransferOut,",
   "          mapReply = mapAccountReply(",
   "            MoneyTransferReceipts.TransferOutPrepareReceiptHelper, transferOutAggregateId, \"TransferOutReserved\"),",
   "          receipt = MoneyTransferReceipts.TransferOutPrepareReceiptHelper,",
   "          reservationQuery = transferOutReservationQuery,",
   "          ",
   "          aggregateId = transferOutAggregateId,",
   "          timeout = 7.seconds))",
   "        .commit(StrictPhase.commit(",
   "          ref = transferOutRef,",
   "          command = commitTransferOut,",
   "          mapReply = mapAccountReply(",
   "            MoneyTransferReceipts.TransferOutConfirmReceiptHelper, transferOutAggregateId, \"TransferOutCommitted\"),",
   "          receipt = MoneyTransferReceipts.TransferOutConfirmReceiptHelper,",
   "          reservationQuery = transferOutReservationQuery,",
   "          ",
   "          aggregateId = transferOutAggregateId,",
   "          timeout = 7.seconds))",
   "        .compensate(StrictPhase.compensate(",
   "          ref = transferOutRef,",
   "          command = releaseTransferOut,",
   "          mapReply = mapAccountReply(",
   "            MoneyTransferReceipts.TransferOutCancelReceiptHelper, transferOutAggregateId, \"TransferOutReleased\"),",
   "          receipt = MoneyTransferReceipts.TransferOutCancelReceiptHelper,",
   "          reservationQuery = transferOutReservationQuery,",
   "          ",
   "          aggregateId = transferOutAggregateId,",
   "          timeout = 7.seconds))",
   "        )",
   "      .step(StrictSagaStep.builder[MoneyTransferArgs, (AccountRepository, LedgerRepository, AuditRepository)](",
   "          \"transferIn\", participantId = \"transferIn\", resource = _.toAccount)",
   "        .prepare(StrictPhase.prepare(",
   "          ref = transferInRef,",
   "          command = transferInReserveTransferOut,",
   "          mapReply = mapLedgerReply(",
   "            MoneyTransferReceipts.TransferInPrepareReceiptHelper, transferInAggregateId, \"TransferInRecorded\"),",
   "          receipt = MoneyTransferReceipts.TransferInPrepareReceiptHelper,",
   "          reservationQuery = transferInReservationQuery,",
   "          ",
   "          aggregateId = transferInAggregateId,",
   "          timeout = 7.seconds))",
   "        .commit(StrictPhase.commit(",
   "          ref = transferInRef,",
   "          command = commitTransferIn,",
   "          mapReply = mapLedgerReply(",
   "            MoneyTransferReceipts.TransferInConfirmReceiptHelper, transferInAggregateId, \"ExternalAuditEvent\"),",
   "          receipt = MoneyTransferReceipts.TransferInConfirmReceiptHelper,",
   "          reservationQuery = transferInReservationQuery,",
   "          ",
   "          aggregateId = transferInAggregateId,",
   "          timeout = 7.seconds))",
   "        .compensate(StrictPhase.compensate(",
   "          ref = transferInRef,",
   "          command = cancelIncomingTransfer,",
   "          mapReply = mapLedgerReply(",
   "            MoneyTransferReceipts.TransferInCancelReceiptHelper, transferInAggregateId, \"TransferInCancelled\"),",
   "          receipt = MoneyTransferReceipts.TransferInCancelReceiptHelper,",
   "          reservationQuery = transferInReservationQuery,",
   "          ",
   "          aggregateId = transferInAggregateId,",
   "          timeout = 7.seconds))",
   "        )",
   "      .step(StrictSagaStep.builder[MoneyTransferArgs, (AccountRepository, LedgerRepository, AuditRepository)](",
   "          \"auditTrail\", participantId = \"auditTrail\", resource = _.fromAccount)",
   "        .prepare(StrictPhase.prepare(",
   "          ref = auditTrailRef,",
   "          command = recordAuditTrail,",
   "          mapReply = mapAuditReply(",
   "            MoneyTransferReceipts.AuditTrailPrepareReceiptHelper, auditTrailAggregateId, \"AuditTrailRecorded\"),",
   "          receipt = MoneyTransferReceipts.AuditTrailPrepareReceiptHelper,",
   "          reservationQuery = auditTrailReservationQuery,",
   "          ",
   "          aggregateId = auditTrailAggregateId,",
   "          timeout = 7.seconds))",
   "        .commit(StrictPhase.commit(",
   "          ref = auditTrailRef,",
   "          command = confirmAuditTrail,",
   "          mapReply = mapAuditReply(",
   "            MoneyTransferReceipts.AuditTrailConfirmReceiptHelper, auditTrailAggregateId, \"AuditTrailConfirmed\"),",
   "          receipt = MoneyTransferReceipts.AuditTrailConfirmReceiptHelper,",
   "          reservationQuery = auditTrailReservationQuery,",
   "          ",
   "          aggregateId = auditTrailAggregateId,",
   "          timeout = 7.seconds))",
   "        .compensate(StrictPhase.compensate(",
   "          ref = auditTrailRef,",
   "          command = cancelAuditTrail,",
   "          mapReply = mapAuditReply(",
   "            MoneyTransferReceipts.AuditTrailCancelReceiptHelper, auditTrailAggregateId, \"AuditTrailCancelled\"),",
   "          receipt = MoneyTransferReceipts.AuditTrailCancelReceiptHelper,",
   "          reservationQuery = auditTrailReservationQuery,",
   "          ",
   "          aggregateId = auditTrailAggregateId,",
   "          timeout = 7.seconds))",
   "        )",
   "      .build((accountRepository, ledgerRepository, auditRepository))",
   "",
   "  // ---- wiring functions: the declaration above only references",
   "  // these; command construction, reply mapping and the reservation",
   "  // query live here, named, once each. ----",
   "",
   "  private def transferOutRef(repositories: (AccountRepository, LedgerRepository, AuditRepository), args: MoneyTransferArgs): EntityRef[AccountProtocol.Command] =",
   "    repositories._1.entityRefFor(args.fromAccount)",
   "",
   "  private def transferOutAggregateId(args: MoneyTransferArgs): String = args.fromAccount",
   "",
   "  private def transferOutReservationQuery(repositories: (AccountRepository, LedgerRepository, AuditRepository), args: MoneyTransferArgs, txId: String): Future[Option[TransferOut]] =",
   "    transferOutRef(repositories, args)",
   "      .ask[Option[TransferOut]](replyTo => AccountProtocol.QueryTransferOutReservation(txId, replyTo))(Timeout(7.seconds))",
   "",
   "  private def transferOutReserveTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AccountProtocol.Reply]): AccountProtocol.Command =",
   "    AccountProtocol.ReserveTransferOut(context = TxContext[TransferOut](txId, TransferOut(counterparty = args.toAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def commitTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AccountProtocol.Reply]): AccountProtocol.Command =",
   "    AccountProtocol.CommitTransferOut(context = TxContext[TransferOut](txId, TransferOut(counterparty = args.toAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def releaseTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AccountProtocol.Reply]): AccountProtocol.Command =",
   "    AccountProtocol.ReleaseTransferOut(context = TxContext[TransferOut](txId, TransferOut(counterparty = args.toAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def transferInRef(repositories: (AccountRepository, LedgerRepository, AuditRepository), args: MoneyTransferArgs): EntityRef[LedgerProtocol.Command] =",
   "    repositories._2.entityRefFor(args.toAccount)",
   "",
   "  private def transferInAggregateId(args: MoneyTransferArgs): String = args.toAccount",
   "",
   "  private def transferInReservationQuery(repositories: (AccountRepository, LedgerRepository, AuditRepository), args: MoneyTransferArgs, txId: String): Future[Option[RecordIncoming]] =",
   "    transferInRef(repositories, args)",
   "      .ask[Option[RecordIncoming]](replyTo => LedgerProtocol.QueryTransferInReservation(txId, replyTo))(Timeout(7.seconds))",
   "",
   "  private def transferInReserveTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[LedgerProtocol.Reply]): LedgerProtocol.Command =",
   "    LedgerProtocol.ReserveTransferOut(context = TxContext[RecordIncoming](txId, RecordIncoming(counterparty = args.fromAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def commitTransferIn(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[LedgerProtocol.Reply]): LedgerProtocol.Command =",
   "    LedgerProtocol.CommitTransferIn(context = TxContext[RecordIncoming](txId, RecordIncoming(counterparty = args.fromAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def cancelIncomingTransfer(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[LedgerProtocol.Reply]): LedgerProtocol.Command =",
   "    LedgerProtocol.CancelIncomingTransfer(context = TxContext[RecordIncoming](txId, RecordIncoming(counterparty = args.fromAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def auditTrailRef(repositories: (AccountRepository, LedgerRepository, AuditRepository), args: MoneyTransferArgs): EntityRef[AuditProtocol.Command] =",
   "    repositories._3.entityRefFor(args.fromAccount)",
   "",
   "  private def auditTrailAggregateId(args: MoneyTransferArgs): String = args.fromAccount",
   "",
   "  private def auditTrailReservationQuery(repositories: (AccountRepository, LedgerRepository, AuditRepository), args: MoneyTransferArgs, txId: String): Future[Option[AuditTrail]] =",
   "    auditTrailRef(repositories, args)",
   "      .ask[Option[AuditTrail]](replyTo => AuditProtocol.QueryAuditTrailReservation(txId, replyTo))(Timeout(7.seconds))",
   "",
   "  private def recordAuditTrail(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AuditProtocol.Reply]): AuditProtocol.Command =",
   "    AuditProtocol.RecordAuditTrail(context = TxContext[AuditTrail](txId, AuditTrail(amount = args.amount, note = args.note)), replyTo = replyTo)",
   "",
   "  private def confirmAuditTrail(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AuditProtocol.Reply]): AuditProtocol.Command =",
   "    AuditProtocol.ConfirmAuditTrail(context = TxContext[AuditTrail](txId, AuditTrail(amount = args.amount, note = args.note)), replyTo = replyTo)",
   "",
   "  private def cancelAuditTrail(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AuditProtocol.Reply]): AuditProtocol.Command =",
   "    AuditProtocol.CancelAuditTrail(context = TxContext[AuditTrail](txId, AuditTrail(amount = args.amount, note = args.note)), replyTo = replyTo)",
   "",
   "  /** Reply mapping for Account participants, shared by every",
   "    * phase: AlreadyApplied confirms from confirmation (the",
   "    * event-building scene is gone, receipt honestly poorer); an",
   "    * Accepted reply must actually carry the expected event, else",
   "    * Unknown \u2014 never fabricate a receipt; Refused is Rejected. */",
   "  private def mapAccountReply[R, Reservation](",
   "      receiptHelper: ReceiptHelper[AccountEntity.Event, Reservation, R],",
   "      aggregateId: MoneyTransferArgs => String,",
   "      expectedEvent: String): (OperationRequest[MoneyTransferArgs], AccountProtocol.Reply) => PhaseOutcome[R] =",
   "    (request, reply) => reply match {",
   "      case AccountProtocol.Accepted(_, Disposition.AlreadyApplied) =>",
   "        ConfirmedReceipt(request.identity, receiptHelper.fromConfirmation(",
   "          request.identity.transaction.transactionId, aggregateId(request.args), None))",
   "      case AccountProtocol.Accepted(events, _) =>",
   "        receiptHelper.fromEvents(aggregateId(request.args))(events) match {",
   "          case Some(receipt) => ConfirmedReceipt(request.identity, receipt)",
   "          case None => Unknown(request.identity,",
   "            s\"expected event $expectedEvent not present in aggregate reply\")",
   "        }",
   "      case AccountProtocol.Refused(error) =>",
   "        Rejected(request.identity, s\"${error.code}: ${error.message}\")",
   "    }",
   "",
   "  /** Reply mapping for Ledger participants, shared by every",
   "    * phase: AlreadyApplied confirms from confirmation (the",
   "    * event-building scene is gone, receipt honestly poorer); an",
   "    * Accepted reply must actually carry the expected event, else",
   "    * Unknown \u2014 never fabricate a receipt; Refused is Rejected. */",
   "  private def mapLedgerReply[R, Reservation](",
   "      receiptHelper: ReceiptHelper[LedgerEntity.Event, Reservation, R],",
   "      aggregateId: MoneyTransferArgs => String,",
   "      expectedEvent: String): (OperationRequest[MoneyTransferArgs], LedgerProtocol.Reply) => PhaseOutcome[R] =",
   "    (request, reply) => reply match {",
   "      case LedgerProtocol.Accepted(_, Disposition.AlreadyApplied) =>",
   "        ConfirmedReceipt(request.identity, receiptHelper.fromConfirmation(",
   "          request.identity.transaction.transactionId, aggregateId(request.args), None))",
   "      case LedgerProtocol.Accepted(events, _) =>",
   "        receiptHelper.fromEvents(aggregateId(request.args))(events) match {",
   "          case Some(receipt) => ConfirmedReceipt(request.identity, receipt)",
   "          case None => Unknown(request.identity,",
   "            s\"expected event $expectedEvent not present in aggregate reply\")",
   "        }",
   "      case LedgerProtocol.Refused(error) =>",
   "        Rejected(request.identity, s\"${error.code}: ${error.message}\")",
   "    }",
   "",
   "  /** Reply mapping for Audit participants, shared by every",
   "    * phase: AlreadyApplied confirms from confirmation (the",
   "    * event-building scene is gone, receipt honestly poorer); an",
   "    * Accepted reply must actually carry the expected event, else",
   "    * Unknown \u2014 never fabricate a receipt; Refused is Rejected. */",
   "  private def mapAuditReply[R, Reservation](",
   "      receiptHelper: ReceiptHelper[AuditEntity.Event, Reservation, R],",
   "      aggregateId: MoneyTransferArgs => String,",
   "      expectedEvent: String): (OperationRequest[MoneyTransferArgs], AuditProtocol.Reply) => PhaseOutcome[R] =",
   "    (request, reply) => reply match {",
   "      case AuditProtocol.Accepted(_, Disposition.AlreadyApplied) =>",
   "        ConfirmedReceipt(request.identity, receiptHelper.fromConfirmation(",
   "          request.identity.transaction.transactionId, aggregateId(request.args), None))",
   "      case AuditProtocol.Accepted(events, _) =>",
   "        receiptHelper.fromEvents(aggregateId(request.args))(events) match {",
   "          case Some(receipt) => ConfirmedReceipt(request.identity, receipt)",
   "          case None => Unknown(request.identity,",
   "            s\"expected event $expectedEvent not present in aggregate reply\")",
   "        }",
   "      case AuditProtocol.Refused(error) =>",
   "        Rejected(request.identity, s\"${error.code}: ${error.message}\")",
   "    }",
   "",
   "}",
   ""
  ],
  "app/com/acme/transfer/application/process/MoneyTransferReceipts.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.process",
   "",
   "import com.acme.saga.strict.{CodecPin, PayloadCodec, ReceiptHelper}",
   "import com.acme.transfer.domain.entities.AccountEntity",
   "import com.acme.transfer.domain.entities.AuditEntity",
   "import com.acme.transfer.domain.entities.LedgerEntity",
   "import com.acme.transfer.domain.values.Address",
   "import com.acme.transfer.domain.values.AuditTrail",
   "import com.acme.transfer.domain.values.Recipient",
   "import com.acme.transfer.domain.values.RecordIncoming",
   "import com.acme.transfer.domain.values.TransferOut",
   "import com.google.protobuf.ByteString",
   "import play.api.libs.json.{Format, Json}",
   "import scala.util.Try",
   "",
   "/** [generated] Receipt paradigm for sagas.moneyTransfer: per role/phase",
   "  * typed receipts with explicit events => receipt conversion",
   "  * (fromEvents: Vector[Event] => Option[Receipt]) and",
   "  * after-the-fact confirmation (fromConfirmation). The participant",
   "  * depends on the aggregate Protocol whose Reply already carries",
   "  * Vector[Event], so it sees the Event; the codec lives at this",
   "  * participant level: Event => Receipt => ByteString, persisting",
   "  * into the coordinator journal only. Cross-machine Reply travels",
   "  * Akka cluster serialization (proto serializer) \u2014 a separate",
   "  * segment, never mixed with the receipt codec. The aggregate",
   "  * does not expose the raw event beyond the declared receipt",
   "  * fields. Do not hand-edit; change the truth. */",
   "object MoneyTransferReceipts {",
   "",
   "  // Nested record formats for the receipt codecs, innermost",
   "  // first: a receipt field taken whole (recipient) resolves",
   "  // through these; leaf-path fields need no format.",
   "  private implicit val addressFormat: Format[Address] = Json.format[Address]",
   "  private implicit val recipientFormat: Format[Recipient] = Json.format[Recipient]",
   "",
   "  /** Receipt for transferOut prepare: persisted evidence of the",
   "    * TransferOutReserved fact, converted \u2014 never the raw event. Business",
   "    * fields are the declared receipt.fields narrowing.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class TransferOutPrepareReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    recipient: Option[Recipient],",
   "    recipientAddressCity: Option[String],",
   "    amount: Option[Long]",
   "  )",
   "",
   "  object TransferOutPrepareReceiptHelper extends ReceiptHelper[AccountEntity.Event, TransferOut, TransferOutPrepareReceipt] {",
   "    val EventType: String = \"TransferOutReserved\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[AccountEntity.Event] => Option[TransferOutPrepareReceipt] = events => {",
   "      val presentTransferOutReserved = events.collect { case e: AccountEntity.TransferOutReserved => e }",
   "      val presentTransferOutAudited = events.collect { case e: AccountEntity.TransferOutAudited => e }",
   "      if (presentTransferOutReserved.isEmpty || presentTransferOutAudited.isEmpty) None",
   "      else Some(TransferOutPrepareReceipt(",
   "        transactionId = presentTransferOutReserved.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        recipient = Some(presentTransferOutReserved.head.reservation.recipient),",
   "        recipientAddressCity = Some(presentTransferOutReserved.head.reservation.recipient.address.city),",
   "        amount = Some(presentTransferOutReserved.head.reservation.amount)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[TransferOut]): TransferOutPrepareReceipt =",
   "      TransferOutPrepareReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        recipient = reservation.map(_.recipient),",
   "        recipientAddressCity = reservation.map(_.recipient.address.city),",
   "        amount = reservation.map(_.amount)",
   "      )",
   "",
   "    private implicit val format: Format[TransferOutPrepareReceipt] = Json.format[TransferOutPrepareReceipt]",
   "",
   "    override val codec: PayloadCodec[TransferOutPrepareReceipt] = new PayloadCodec[TransferOutPrepareReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-transfer-out-prepare-receipt\", 1)",
   "      def encode(value: TransferOutPrepareReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[TransferOutPrepareReceipt] = Try(Json.parse(bytes.toStringUtf8).as[TransferOutPrepareReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for transferOut confirm: persisted evidence of the",
   "    * TransferOutCommitted fact, converted \u2014 never the raw event. Business",
   "    * fields default to the reconciliation business columns;",
   "    * declare receipt: { fields: [...] } in the truth to narrow.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class TransferOutConfirmReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    amount: Option[Long],",
   "    fee: Option[BigDecimal],",
   "    flagged: Option[Boolean],",
   "    recipientName: Option[String],",
   "    note: Option[String]",
   "  )",
   "",
   "  object TransferOutConfirmReceiptHelper extends ReceiptHelper[AccountEntity.Event, TransferOut, TransferOutConfirmReceipt] {",
   "    val EventType: String = \"TransferOutCommitted\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[AccountEntity.Event] => Option[TransferOutConfirmReceipt] = events => {",
   "      val presentTransferOutCommitted = events.collect { case e: AccountEntity.TransferOutCommitted => e }",
   "      if (presentTransferOutCommitted.isEmpty) None",
   "      else Some(TransferOutConfirmReceipt(",
   "        transactionId = presentTransferOutCommitted.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        amount = Some(presentTransferOutCommitted.head.reservation.amount),",
   "        fee = Some(presentTransferOutCommitted.head.reservation.fee),",
   "        flagged = Some(presentTransferOutCommitted.head.reservation.flagged),",
   "        recipientName = Some(presentTransferOutCommitted.head.reservation.recipient.name),",
   "        note = Some(presentTransferOutCommitted.head.reservation.note)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[TransferOut]): TransferOutConfirmReceipt =",
   "      TransferOutConfirmReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        amount = reservation.map(_.amount),",
   "        fee = reservation.map(_.fee),",
   "        flagged = reservation.map(_.flagged),",
   "        recipientName = reservation.map(_.recipient.name),",
   "        note = reservation.map(_.note)",
   "      )",
   "",
   "    private implicit val format: Format[TransferOutConfirmReceipt] = Json.format[TransferOutConfirmReceipt]",
   "",
   "    override val codec: PayloadCodec[TransferOutConfirmReceipt] = new PayloadCodec[TransferOutConfirmReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-transfer-out-confirm-receipt\", 1)",
   "      def encode(value: TransferOutConfirmReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[TransferOutConfirmReceipt] = Try(Json.parse(bytes.toStringUtf8).as[TransferOutConfirmReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for transferOut cancel: persisted evidence of the",
   "    * TransferOutReleased fact, converted \u2014 never the raw event. Business",
   "    * fields are the declared receipt.fields narrowing.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class TransferOutCancelReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String",
   "  )",
   "",
   "  object TransferOutCancelReceiptHelper extends ReceiptHelper[AccountEntity.Event, TransferOut, TransferOutCancelReceipt] {",
   "    val EventType: String = \"TransferOutReleased\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[AccountEntity.Event] => Option[TransferOutCancelReceipt] = events => {",
   "      val presentTransferOutReleased = events.collect { case e: AccountEntity.TransferOutReleased => e }",
   "      val presentTransferOutAuditClosed = events.collect { case e: AccountEntity.TransferOutAuditClosed => e }",
   "      if (presentTransferOutReleased.isEmpty || presentTransferOutAuditClosed.isEmpty) None",
   "      else Some(TransferOutCancelReceipt(",
   "        transactionId = presentTransferOutReleased.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\"",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[TransferOut]): TransferOutCancelReceipt =",
   "      TransferOutCancelReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\"",
   "      )",
   "",
   "    private implicit val format: Format[TransferOutCancelReceipt] = Json.format[TransferOutCancelReceipt]",
   "",
   "    override val codec: PayloadCodec[TransferOutCancelReceipt] = new PayloadCodec[TransferOutCancelReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-transfer-out-cancel-receipt\", 1)",
   "      def encode(value: TransferOutCancelReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[TransferOutCancelReceipt] = Try(Json.parse(bytes.toStringUtf8).as[TransferOutCancelReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for transferIn prepare: persisted evidence of the",
   "    * TransferInRecorded fact, converted \u2014 never the raw event. Business",
   "    * fields default to the reconciliation business columns;",
   "    * declare receipt: { fields: [...] } in the truth to narrow.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class TransferInPrepareReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    amount: Option[Long],",
   "    fee: Option[BigDecimal],",
   "    flagged: Option[Boolean],",
   "    recipientName: Option[String],",
   "    note: Option[String]",
   "  )",
   "",
   "  object TransferInPrepareReceiptHelper extends ReceiptHelper[LedgerEntity.Event, RecordIncoming, TransferInPrepareReceipt] {",
   "    val EventType: String = \"TransferInRecorded\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[LedgerEntity.Event] => Option[TransferInPrepareReceipt] = events => {",
   "      val presentTransferInRecorded = events.collect { case e: LedgerEntity.TransferInRecorded => e }",
   "      if (presentTransferInRecorded.isEmpty) None",
   "      else Some(TransferInPrepareReceipt(",
   "        transactionId = presentTransferInRecorded.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        amount = Some(presentTransferInRecorded.head.reservation.amount),",
   "        fee = Some(presentTransferInRecorded.head.reservation.fee),",
   "        flagged = Some(presentTransferInRecorded.head.reservation.flagged),",
   "        recipientName = Some(presentTransferInRecorded.head.reservation.recipient.name),",
   "        note = Some(presentTransferInRecorded.head.reservation.note)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[RecordIncoming]): TransferInPrepareReceipt =",
   "      TransferInPrepareReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        amount = reservation.map(_.amount),",
   "        fee = reservation.map(_.fee),",
   "        flagged = reservation.map(_.flagged),",
   "        recipientName = reservation.map(_.recipient.name),",
   "        note = reservation.map(_.note)",
   "      )",
   "",
   "    private implicit val format: Format[TransferInPrepareReceipt] = Json.format[TransferInPrepareReceipt]",
   "",
   "    override val codec: PayloadCodec[TransferInPrepareReceipt] = new PayloadCodec[TransferInPrepareReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-transfer-in-prepare-receipt\", 1)",
   "      def encode(value: TransferInPrepareReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[TransferInPrepareReceipt] = Try(Json.parse(bytes.toStringUtf8).as[TransferInPrepareReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for transferIn confirm: persisted evidence of the",
   "    * ExternalAuditEvent fact, converted \u2014 never the raw event. Business",
   "    * fields default to the reconciliation business columns;",
   "    * declare receipt: { fields: [...] } in the truth to narrow.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class TransferInConfirmReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    amount: Option[Long],",
   "    fee: Option[BigDecimal],",
   "    flagged: Option[Boolean],",
   "    recipientName: Option[String],",
   "    note: Option[String]",
   "  )",
   "",
   "  object TransferInConfirmReceiptHelper extends ReceiptHelper[LedgerEntity.Event, RecordIncoming, TransferInConfirmReceipt] {",
   "    val EventType: String = \"ExternalAuditEvent\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[LedgerEntity.Event] => Option[TransferInConfirmReceipt] = events => {",
   "      val presentTransferInCommitted = events.collect { case e: LedgerEntity.TransferInCommitted => e }",
   "      val presentTransferInAudited = events.collect { case e: LedgerEntity.TransferInAudited => e }",
   "      if (presentTransferInCommitted.isEmpty || presentTransferInAudited.isEmpty) None",
   "      else Some(TransferInConfirmReceipt(",
   "        transactionId = presentTransferInCommitted.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        amount = Some(presentTransferInCommitted.head.reservation.amount),",
   "        fee = Some(presentTransferInCommitted.head.reservation.fee),",
   "        flagged = Some(presentTransferInCommitted.head.reservation.flagged),",
   "        recipientName = Some(presentTransferInCommitted.head.reservation.recipient.name),",
   "        note = Some(presentTransferInCommitted.head.reservation.note)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[RecordIncoming]): TransferInConfirmReceipt =",
   "      TransferInConfirmReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        amount = reservation.map(_.amount),",
   "        fee = reservation.map(_.fee),",
   "        flagged = reservation.map(_.flagged),",
   "        recipientName = reservation.map(_.recipient.name),",
   "        note = reservation.map(_.note)",
   "      )",
   "",
   "    private implicit val format: Format[TransferInConfirmReceipt] = Json.format[TransferInConfirmReceipt]",
   "",
   "    override val codec: PayloadCodec[TransferInConfirmReceipt] = new PayloadCodec[TransferInConfirmReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-transfer-in-confirm-receipt\", 1)",
   "      def encode(value: TransferInConfirmReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[TransferInConfirmReceipt] = Try(Json.parse(bytes.toStringUtf8).as[TransferInConfirmReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for transferIn cancel: persisted evidence of the",
   "    * TransferInCancelled fact, converted \u2014 never the raw event. Business",
   "    * fields default to the reconciliation business columns;",
   "    * declare receipt: { fields: [...] } in the truth to narrow.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class TransferInCancelReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    amount: Option[Long],",
   "    fee: Option[BigDecimal],",
   "    flagged: Option[Boolean],",
   "    recipientName: Option[String],",
   "    note: Option[String]",
   "  )",
   "",
   "  object TransferInCancelReceiptHelper extends ReceiptHelper[LedgerEntity.Event, RecordIncoming, TransferInCancelReceipt] {",
   "    val EventType: String = \"TransferInCancelled\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[LedgerEntity.Event] => Option[TransferInCancelReceipt] = events => {",
   "      val presentTransferInCancelled = events.collect { case e: LedgerEntity.TransferInCancelled => e }",
   "      if (presentTransferInCancelled.isEmpty) None",
   "      else Some(TransferInCancelReceipt(",
   "        transactionId = presentTransferInCancelled.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        amount = Some(presentTransferInCancelled.head.reservation.amount),",
   "        fee = Some(presentTransferInCancelled.head.reservation.fee),",
   "        flagged = Some(presentTransferInCancelled.head.reservation.flagged),",
   "        recipientName = Some(presentTransferInCancelled.head.reservation.recipient.name),",
   "        note = Some(presentTransferInCancelled.head.reservation.note)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[RecordIncoming]): TransferInCancelReceipt =",
   "      TransferInCancelReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        amount = reservation.map(_.amount),",
   "        fee = reservation.map(_.fee),",
   "        flagged = reservation.map(_.flagged),",
   "        recipientName = reservation.map(_.recipient.name),",
   "        note = reservation.map(_.note)",
   "      )",
   "",
   "    private implicit val format: Format[TransferInCancelReceipt] = Json.format[TransferInCancelReceipt]",
   "",
   "    override val codec: PayloadCodec[TransferInCancelReceipt] = new PayloadCodec[TransferInCancelReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-transfer-in-cancel-receipt\", 1)",
   "      def encode(value: TransferInCancelReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[TransferInCancelReceipt] = Try(Json.parse(bytes.toStringUtf8).as[TransferInCancelReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for auditTrail prepare: persisted evidence of the",
   "    * AuditTrailRecorded fact, converted \u2014 never the raw event. Business",
   "    * fields default to the reconciliation business columns;",
   "    * declare receipt: { fields: [...] } in the truth to narrow.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class AuditTrailPrepareReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    amount: Option[Long],",
   "    note: Option[String]",
   "  )",
   "",
   "  object AuditTrailPrepareReceiptHelper extends ReceiptHelper[AuditEntity.Event, AuditTrail, AuditTrailPrepareReceipt] {",
   "    val EventType: String = \"AuditTrailRecorded\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[AuditEntity.Event] => Option[AuditTrailPrepareReceipt] = events => {",
   "      val presentAuditTrailRecorded = events.collect { case e: AuditEntity.AuditTrailRecorded => e }",
   "      if (presentAuditTrailRecorded.isEmpty) None",
   "      else Some(AuditTrailPrepareReceipt(",
   "        transactionId = presentAuditTrailRecorded.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        amount = Some(presentAuditTrailRecorded.head.reservation.amount),",
   "        note = Some(presentAuditTrailRecorded.head.reservation.note)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[AuditTrail]): AuditTrailPrepareReceipt =",
   "      AuditTrailPrepareReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        amount = reservation.map(_.amount),",
   "        note = reservation.map(_.note)",
   "      )",
   "",
   "    private implicit val format: Format[AuditTrailPrepareReceipt] = Json.format[AuditTrailPrepareReceipt]",
   "",
   "    override val codec: PayloadCodec[AuditTrailPrepareReceipt] = new PayloadCodec[AuditTrailPrepareReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-audit-trail-prepare-receipt\", 1)",
   "      def encode(value: AuditTrailPrepareReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[AuditTrailPrepareReceipt] = Try(Json.parse(bytes.toStringUtf8).as[AuditTrailPrepareReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for auditTrail confirm: persisted evidence of the",
   "    * AuditTrailConfirmed fact, converted \u2014 never the raw event. Business",
   "    * fields default to the reconciliation business columns;",
   "    * declare receipt: { fields: [...] } in the truth to narrow.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class AuditTrailConfirmReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    amount: Option[Long],",
   "    note: Option[String]",
   "  )",
   "",
   "  object AuditTrailConfirmReceiptHelper extends ReceiptHelper[AuditEntity.Event, AuditTrail, AuditTrailConfirmReceipt] {",
   "    val EventType: String = \"AuditTrailConfirmed\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[AuditEntity.Event] => Option[AuditTrailConfirmReceipt] = events => {",
   "      val presentAuditTrailConfirmed = events.collect { case e: AuditEntity.AuditTrailConfirmed => e }",
   "      if (presentAuditTrailConfirmed.isEmpty) None",
   "      else Some(AuditTrailConfirmReceipt(",
   "        transactionId = presentAuditTrailConfirmed.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        amount = Some(presentAuditTrailConfirmed.head.reservation.amount),",
   "        note = Some(presentAuditTrailConfirmed.head.reservation.note)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[AuditTrail]): AuditTrailConfirmReceipt =",
   "      AuditTrailConfirmReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        amount = reservation.map(_.amount),",
   "        note = reservation.map(_.note)",
   "      )",
   "",
   "    private implicit val format: Format[AuditTrailConfirmReceipt] = Json.format[AuditTrailConfirmReceipt]",
   "",
   "    override val codec: PayloadCodec[AuditTrailConfirmReceipt] = new PayloadCodec[AuditTrailConfirmReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-audit-trail-confirm-receipt\", 1)",
   "      def encode(value: AuditTrailConfirmReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[AuditTrailConfirmReceipt] = Try(Json.parse(bytes.toStringUtf8).as[AuditTrailConfirmReceipt])",
   "    }",
   "  }",
   "",
   "  /** Receipt for auditTrail cancel: persisted evidence of the",
   "    * AuditTrailCancelled fact, converted \u2014 never the raw event. Business",
   "    * fields default to the reconciliation business columns;",
   "    * declare receipt: { fields: [...] } in the truth to narrow.",
   "    * Option-wrapped: after-the-fact confirmation may honestly",
   "    * carry less than the execute path; same type either way. */",
   "  final case class AuditTrailCancelReceipt(",
   "    transactionId: String,",
   "    aggregateId: String,",
   "    eventType: String,",
   "    source: String,",
   "    amount: Option[Long],",
   "    note: Option[String]",
   "  )",
   "",
   "  object AuditTrailCancelReceiptHelper extends ReceiptHelper[AuditEntity.Event, AuditTrail, AuditTrailCancelReceipt] {",
   "    val EventType: String = \"AuditTrailCancelled\"",
   "",
   "    /** Execute path: every declared expected event must actually",
   "      * be present (matched by type); the receipt is converted",
   "      * from the reconciled event. Missing event = None, the",
   "      * caller answers Unknown \u2014 never fabricate a receipt. */",
   "    override def fromEvents(aggregateId: String): Vector[AuditEntity.Event] => Option[AuditTrailCancelReceipt] = events => {",
   "      val presentAuditTrailCancelled = events.collect { case e: AuditEntity.AuditTrailCancelled => e }",
   "      if (presentAuditTrailCancelled.isEmpty) None",
   "      else Some(AuditTrailCancelReceipt(",
   "        transactionId = presentAuditTrailCancelled.head.transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"events\",",
   "        amount = Some(presentAuditTrailCancelled.head.reservation.amount),",
   "        note = Some(presentAuditTrailCancelled.head.reservation.note)",
   "      ))",
   "    }",
   "",
   "    /** After-the-fact confirmation (AlreadyApplied / query): the",
   "      * event-building scene is gone. The reservation reservation, when",
   "      * still present, supplies the business fields; once the reservation",
   "      * entry is closed they are honestly absent (None). */",
   "    override def fromConfirmation(transactionId: String, aggregateId: String,",
   "        reservation: Option[AuditTrail]): AuditTrailCancelReceipt =",
   "      AuditTrailCancelReceipt(",
   "        transactionId = transactionId,",
   "        aggregateId = aggregateId,",
   "        eventType = EventType,",
   "        source = \"confirmation\",",
   "        amount = reservation.map(_.amount),",
   "        note = reservation.map(_.note)",
   "      )",
   "",
   "    private implicit val format: Format[AuditTrailCancelReceipt] = Json.format[AuditTrailCancelReceipt]",
   "",
   "    override val codec: PayloadCodec[AuditTrailCancelReceipt] = new PayloadCodec[AuditTrailCancelReceipt] {",
   "      // receipt codec pin version 1: first receipt shape; bump only with a receipt field change",
   "      def pin: CodecPin = CodecPin(\"money_transfer-audit-trail-cancel-receipt\", 1)",
   "      def encode(value: AuditTrailCancelReceipt): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "      def decode(bytes: ByteString): Try[AuditTrailCancelReceipt] = Try(Json.parse(bytes.toStringUtf8).as[AuditTrailCancelReceipt])",
   "    }",
   "  }",
   "}",
   ""
  ],
  "app/com/acme/transfer/application/process/MoneyTransferInvocationFace.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.process",
   "",
   "import com.acme.saga.strict.{StrictStatus, TransactionIdentity}",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import scala.concurrent.Future",
   "",
   "/** Entry face for the MoneyTransfer saga: start by typed args, never a",
   "  * stringly payload map. start only confirms the transaction is",
   "  * durably started; completion is observed by polling status",
   "  * (strict has no terminal Future). The identity is exposed so ops",
   "  * can authorize Reconcile recovery. */",
   "object MoneyTransferInvocationFace {",
   "  final case class StartRequest(transactionId: String, args: MoneyTransferArgs)",
   "",
   "  sealed trait StartOutcome",
   "  object StartOutcome {",
   "    final case class Accepted(identity: TransactionIdentity) extends StartOutcome",
   "    final case class Denied(reason: String) extends StartOutcome",
   "    case object Conflicting extends StartOutcome",
   "  }",
   "",
   "  /** Completion business event (truth onResult), carried on the",
   "    * status surface once the saga has Succeeded. */",
   "  final case class TransferCompleted(args: MoneyTransferArgs)",
   "",
   "  final case class SagaStatus(",
   "    status: StrictStatus,",
   "    identity: Option[TransactionIdentity],",
   "    result: Option[TransferCompleted])",
   "",
   "  trait Client {",
   "    def start(req: StartRequest): Future[StartOutcome]",
   "    def status(transactionId: String): Future[SagaStatus]",
   "    def reconcile(identity: TransactionIdentity, authorization: String,",
   "                  maxInteractions: Int): Future[StartOutcome]",
   "  }",
   "}",
   ""
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/MoneyTransferSagaClient.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.infrastructure.bootstrap",
   "",
   "import akka.actor.typed.scaladsl.adapter._",
   "import akka.cluster.sharding.typed.scaladsl.ClusterSharding",
   "import akka.util.Timeout",
   "import javax.inject.{Inject, Singleton}",
   "import scala.concurrent.{ExecutionContext, Future}",
   "import scala.concurrent.duration._",
   "import com.acme.transfer.application.process.MoneyTransferInvocationFace",
   "import com.acme.transfer.application.process.MoneyTransferInvocationFace.{SagaStatus, StartOutcome, StartRequest}",
   "import com.acme.transfer.application.process.MoneyTransferSagaDefinition",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import com.acme.saga.strict.{StrictSagaCoordinator, StrictSagaDefinition, StrictStatus, TransactionIdentity}",
   "",
   "/** [generated] MoneyTransfer entry client: asks the strict coordinator",
   "  * entity. start encodes args with the definition argsCodec and",
   "  * returns the durable-start outcome; status polls GetStatus and",
   "  * carries the onResult business event once Succeeded. */",
   "@Singleton",
   "final class MoneyTransferSagaClient @Inject()(",
   "  classicSystem: akka.actor.ActorSystem,",
   "  definition: StrictSagaDefinition[MoneyTransferArgs]",
   ") extends MoneyTransferInvocationFace.Client {",
   "  private implicit val ec: ExecutionContext = classicSystem.dispatcher",
   "  private implicit val timeout: Timeout = Timeout(7.seconds)",
   "  private val sharding = ClusterSharding(classicSystem.toTyped)",
   "",
   "  private def entityRef(transactionId: String) =",
   "    sharding.entityRefFor(MoneyTransferSagaDefinition.CoordinatorEntityKey, transactionId)",
   "",
   "  private def outcome(reply: StrictSagaCoordinator.Reply): StartOutcome = reply match {",
   "    case StrictSagaCoordinator.Status(state) =>",
   "      state.identity match {",
   "        case Some(identity) => StartOutcome.Accepted(identity)",
   "        case None => StartOutcome.Denied(\"coordinator has no started transaction\")",
   "      }",
   "    case StrictSagaCoordinator.Denied(reason) => StartOutcome.Denied(reason)",
   "    case StrictSagaCoordinator.ConflictingIdentity => StartOutcome.Conflicting",
   "  }",
   "",
   "  override def start(req: StartRequest): Future[StartOutcome] =",
   "    entityRef(req.transactionId)",
   "      .ask[StrictSagaCoordinator.Reply](replyTo =>",
   "        StrictSagaCoordinator.Start(req.transactionId, definition.argsCodec.encode(req.args), replyTo))",
   "      .map(outcome)",
   "",
   "  override def status(transactionId: String): Future[SagaStatus] =",
   "    entityRef(transactionId)",
   "      .ask[StrictSagaCoordinator.Reply](replyTo => StrictSagaCoordinator.GetStatus(replyTo))",
   "      .flatMap {",
   "        case StrictSagaCoordinator.Status(state) =>",
   "          val result =",
   "            if (state.status == StrictStatus.Succeeded)",
   "              definition.argsCodec.decode(state.argsBytes).toOption.map(MoneyTransferInvocationFace.TransferCompleted)",
   "            else None",
   "          Future.successful(SagaStatus(state.status, state.identity, result))",
   "        case StrictSagaCoordinator.Denied(reason) =>",
   "          Future.failed(new IllegalStateException(s\"status denied: $reason\"))",
   "        case StrictSagaCoordinator.ConflictingIdentity =>",
   "          Future.failed(new IllegalStateException(\"status identity conflict\"))",
   "      }",
   "",
   "  override def reconcile(identity: TransactionIdentity, authorization: String,",
   "                         maxInteractions: Int): Future[StartOutcome] =",
   "    entityRef(identity.transactionId)",
   "      .ask[StrictSagaCoordinator.Reply](replyTo =>",
   "        StrictSagaCoordinator.Reconcile(identity, authorization, maxInteractions, replyTo))",
   "      .map(outcome)",
   "}",
   ""
  ],
  "app/com/acme/transfer/application/projection/MoneyTransferReconciliation.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.projection",
   "",
   "import com.acme.transfer.application.projection.TxSession",
   "import com.acme.transfer.domain.entities.AccountEntity",
   "import com.acme.transfer.domain.entities.AuditEntity",
   "import com.acme.transfer.domain.entities.LedgerEntity",
   "import java.time.Instant",
   "import scala.concurrent.Future",
   "",
   "/** [generated] Reconciliation read model for sagas.moneyTransfer.",
   "  * Fixed columns are framework-owned; business columns are declared",
   "  * mappings from event/context fields in the truth metadata. The",
   "  * composite primary key (transactionId, participantRole, phase)",
   "  * makes handler replay an idempotent upsert. Reconcile against the",
   "  * saga process record by transactionId: this side is what actually",
   "  * happened, the process record is where the flow got to. */",
   "object MoneyTransferReconciliation {",
   "",
   "  final case class Entry(",
   "    transactionId: String,",
   "    saga: String,",
   "    participantRole: String,",
   "    aggregateId: String,",
   "    phase: String,",
   "    eventType: String,",
   "    direction: String,",
   "    occurredAt: Instant,",
   "    status: String,",
   "    amount: Long,",
   "    feeAmount: BigDecimal,",
   "    ratio: BigDecimal,",
   "    flagged: Boolean,",
   "    recipientName: String,",
   "    txRef: String,",
   "    amountAgain: Long,",
   "    missingNote: String,",
   "    valueDate: String,",
   "    memo: String",
   "  )",
   "",
   "  val TableName: String = \"money_transfer_reconciliation\"",
   "",
   "  val CreateTableSql: String =",
   "    \"\"\"CREATE TABLE IF NOT EXISTS money_transfer_reconciliation (",
   "          transaction_id VARCHAR(128) NOT NULL,",
   "          saga VARCHAR(128) NOT NULL,",
   "          participant_role VARCHAR(128) NOT NULL,",
   "          aggregate_id VARCHAR(128) NOT NULL,",
   "          phase VARCHAR(32) NOT NULL,",
   "          event_type VARCHAR(128) NOT NULL,",
   "          direction VARCHAR(8) NOT NULL,",
   "          occurred_at TIMESTAMP NOT NULL,",
   "          status VARCHAR(32) NOT NULL,",
   "          amount BIGINT NOT NULL,",
   "          fee_amount DECIMAL(38, 4) NOT NULL,",
   "          ratio DECIMAL(38, 2) NOT NULL,",
   "          flagged BOOLEAN NOT NULL,",
   "          recipient_name VARCHAR(512) NOT NULL,",
   "          tx_ref VARCHAR(512) NOT NULL,",
   "          amount_again BIGINT NOT NULL,",
   "          missing_note VARCHAR(512) NOT NULL,",
   "          value_date VARCHAR(512) NOT NULL,",
   "          memo VARCHAR(512) NOT NULL",
   "      , PRIMARY KEY (transaction_id, participant_role, phase)",
   "    )\"\"\".stripMargin",
   "",
   "  /** Events this reconciliation consumes, derived from participant",
   "    * reconcileOn metadata (never a second hand-written list). */",
   "  val SubscribedEvents: Set[String] = Set(\"AuditTrailRecorded\", \"ExternalAuditEvent\", \"TransferInCancelled\", \"TransferInRecorded\", \"TransferOutCommitted\", \"TransferOutReserved\")",
   "",
   "  val Binding: String = \"derived\"",
   "",
   "  /** Consumes exactly the reconcileOn events declared for Account",
   "    * participants; other aggregate events are not subscribed. */",
   "  def onEvent(aggregateId: String, event: AccountEntity.Event, occurredAt: Instant): Seq[Entry] =",
   "    event match {",
   "      case e: AccountEntity.TransferOutReserved => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferOut\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"TransferOutReserved\",",
   "        direction = \"out\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: AccountEntity.TransferOutCommitted => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferOut\",",
   "        aggregateId = aggregateId,",
   "        phase = \"confirm\",",
   "        eventType = \"TransferOutCommitted\",",
   "        direction = \"out\",",
   "        occurredAt = occurredAt,",
   "        status = \"confirmed\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case _ => Nil // not a reconciled event for this saga",
   "    }",
   "",
   "  /** Consumes exactly the reconcileOn events declared for Ledger",
   "    * participants; other aggregate events are not subscribed. */",
   "  def onEvent(aggregateId: String, event: LedgerEntity.Event, occurredAt: Instant): Seq[Entry] =",
   "    event match {",
   "      case e: LedgerEntity.TransferInRecorded => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"TransferInRecorded\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: LedgerEntity.TransferOutReserved => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"TransferOutReserved\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: LedgerEntity.ExternalAuditEvent => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"confirm\",",
   "        eventType = \"ExternalAuditEvent\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"confirmed\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: LedgerEntity.TransferInCancelled => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"cancel\",",
   "        eventType = \"TransferInCancelled\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"cancelled\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case _ => Nil // not a reconciled event for this saga",
   "    }",
   "",
   "  /** Consumes exactly the reconcileOn events declared for Audit",
   "    * participants; other aggregate events are not subscribed. */",
   "  def onEvent(aggregateId: String, event: AuditEntity.Event, occurredAt: Instant): Seq[Entry] =",
   "    event match {",
   "      case e: AuditEntity.AuditTrailRecorded => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"auditTrail\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"AuditTrailRecorded\",",
   "        direction = \"out\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case _ => Nil // not a reconciled event for this saga",
   "    }",
   "",
   "}",
   "",
   "/** Read side of the MoneyTransfer reconciliation view. */",
   "trait MoneyTransferReconciliationView {",
   "  def entries(from: Instant, to: Instant): Future[Seq[MoneyTransferReconciliation.Entry]]",
   "  def byTransaction(transactionId: String): Future[Seq[MoneyTransferReconciliation.Entry]]",
   "}",
   "",
   "/** Write side: only through the projection TxSession, so the",
   "  * reconciliation row and the projection offset commit in one",
   "  * transaction (exactly-once). No self-opened transaction path. */",
   "trait MoneyTransferReconciliationRepository extends MoneyTransferReconciliationView {",
   "  def upsertTx(tx: TxSession, entry: MoneyTransferReconciliation.Entry): Unit",
   "  def ensureSchema(): Unit",
   "}",
   ""
  ],
  "app/com/acme/transfer/application/projection/MoneyTransferReconciliationProjection.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.projection",
   "",
   "import akka.actor.typed.ActorSystem",
   "import akka.persistence.query.Offset",
   "import akka.projection.ProjectionId",
   "import akka.projection.eventsourced.EventEnvelope",
   "import akka.projection.eventsourced.scaladsl.EventSourcedProvider",
   "import akka.projection.jdbc.scaladsl.{JdbcHandler, JdbcProjection}",
   "import akka.projection.scaladsl.{ExactlyOnceProjection, SourceProvider}",
   "import com.acme.transfer.application.projection.ScalikeJdbcProjectionSession",
   "import com.acme.transfer.domain.entities.AccountEntity",
   "import com.acme.transfer.domain.entities.AuditEntity",
   "import com.acme.transfer.domain.entities.LedgerEntity",
   "import java.time.Instant",
   "",
   "/** [generated] Exactly-once handler for the MoneyTransfer reconciliation",
   "  * projection. Consumes exactly the reconcileOn events declared in",
   "  * the truth metadata (see SubscribedEvents); writes go through the",
   "  * projection session so offset + row commit atomically. */",
   "final class MoneyTransferReconciliationProjectionHandler(",
   "  repository: MoneyTransferReconciliationRepository,",
   "  eventDecoder: Any => Any = identity",
   ") extends JdbcHandler[EventEnvelope[Any], ScalikeJdbcProjectionSession] {",
   "  override def process(session: ScalikeJdbcProjectionSession, envelope: EventEnvelope[Any]): Unit = {",
   "    val aggregateId = envelope.persistenceId.split(\"\\\\|\", 2).lastOption.getOrElse(envelope.persistenceId)",
   "    val occurredAt = Instant.ofEpochMilli(envelope.timestamp)",
   "    val entries = eventDecoder(envelope.event) match {",
   "      case e: AccountEntity.Event =>",
   "        MoneyTransferReconciliation.onEvent(aggregateId, e, occurredAt)",
   "      case e: LedgerEntity.Event =>",
   "        MoneyTransferReconciliation.onEvent(aggregateId, e, occurredAt)",
   "      case e: AuditEntity.Event =>",
   "        MoneyTransferReconciliation.onEvent(aggregateId, e, occurredAt)",
   "      case _ => Seq.empty // outside the reconcileOn subscription set",
   "    }",
   "    entries.foreach(entry => repository.upsertTx(session, entry))",
   "  }",
   "}",
   "",
   "object MoneyTransferReconciliationProjection {",
   "  val ProjectionName: String = \"money_transfer-reconciliation\"",
   "",
   "  def sourceProvider(",
   "    system: ActorSystem[Nothing],",
   "    readJournalPluginId: String,",
   "    tag: String",
   "  ): SourceProvider[Offset, EventEnvelope[Any]] =",
   "    EventSourcedProvider.eventsByTag[Any](system, readJournalPluginId, tag)",
   "",
   "  def projectionId(tag: String): ProjectionId =",
   "    ProjectionId(ProjectionName, tag)",
   "",
   "  def createProjection(",
   "    system: ActorSystem[Nothing],",
   "    readJournalPluginId: String,",
   "    tag: String,",
   "    repository: MoneyTransferReconciliationRepository,",
   "    sessionFactory: () => ScalikeJdbcProjectionSession,",
   "    eventDecoder: Any => Any = identity",
   "  ): ExactlyOnceProjection[Offset, EventEnvelope[Any]] =",
   "    JdbcProjection.exactlyOnce(",
   "      projectionId = projectionId(tag),",
   "      sourceProvider = sourceProvider(system, readJournalPluginId, tag),",
   "      sessionFactory = sessionFactory,",
   "      handler = () => new MoneyTransferReconciliationProjectionHandler(repository, eventDecoder)",
   "    )(system)",
   "}",
   ""
  ],
  "app/com/acme/transfer/infrastructure/repositories/projection/MoneyTransferReconciliationRepositoryImpl.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.infrastructure.repositories.projection",
   "",
   "import java.sql.Timestamp",
   "import java.time.Instant",
   "import javax.inject.{Inject, Singleton}",
   "import com.acme.transfer.application.projection.{MoneyTransferReconciliation, MoneyTransferReconciliationRepository, ScalikeJdbcProjectionSession, TxSession}",
   "import com.acme.transfer.infrastructure.persistence.ProjectionOffsetStoreSchema",
   "import scalikejdbc._",
   "import scala.concurrent.{ExecutionContext, Future}",
   "",
   "/** [generated] JDBC reconciliation store for sagas.moneyTransfer.",
   "  * Upsert SQL dialect: postgresql (bindings runtime.sqlDialect,",
   "  * default postgresql; H-08). */",
   "@Singleton",
   "final class MoneyTransferReconciliationRepositoryImpl @Inject()(implicit ec: ExecutionContext)",
   "    extends MoneyTransferReconciliationRepository {",
   "",
   "  private def fromResultSet(rs: WrappedResultSet): MoneyTransferReconciliation.Entry =",
   "    MoneyTransferReconciliation.Entry(",
   "      transactionId = rs.string(\"transaction_id\"),",
   "      saga = rs.string(\"saga\"),",
   "      participantRole = rs.string(\"participant_role\"),",
   "      aggregateId = rs.string(\"aggregate_id\"),",
   "      phase = rs.string(\"phase\"),",
   "      eventType = rs.string(\"event_type\"),",
   "      direction = rs.string(\"direction\"),",
   "      occurredAt = rs.timestamp(\"occurred_at\").toInstant,",
   "      status = rs.string(\"status\"),",
   "      amount = rs.long(\"amount\"),",
   "      feeAmount = rs.bigDecimal(\"fee_amount\"),",
   "      ratio = rs.bigDecimal(\"ratio\"),",
   "      flagged = rs.boolean(\"flagged\"),",
   "      recipientName = rs.string(\"recipient_name\"),",
   "      txRef = rs.string(\"tx_ref\"),",
   "      amountAgain = rs.long(\"amount_again\"),",
   "      missingNote = rs.string(\"missing_note\"),",
   "      valueDate = rs.timestamp(\"value_date\").toInstant,",
   "      memo = rs.string(\"memo\")",
   "    )",
   "",
   "  /** Creates the reconciliation table and the Akka Projection",
   "    * offset-store tables the exactlyOnce runtime commits through;",
   "    * both DDL sets are idempotent (IF NOT EXISTS). */",
   "  override def ensureSchema(): Unit =",
   "    DB.autoCommit { implicit session =>",
   "      ProjectionOffsetStoreSchema.AllDdl.foreach(ddl => SQL(ddl).execute().apply())",
   "      SQL(MoneyTransferReconciliation.CreateTableSql).execute().apply()",
   "      ()",
   "    }",
   "",
   "  override def upsertTx(tx: TxSession, entry: MoneyTransferReconciliation.Entry): Unit =",
   "    tx.withTxConnection { conn =>",
   "      implicit val session: DBSession = ScalikeJdbcProjectionSession.dbSession(conn)",
   "      sql\"\"\"|INSERT INTO money_transfer_reconciliation (transaction_id, saga, participant_role, aggregate_id, phase, event_type, direction, occurred_at, status, amount, fee_amount, ratio, flagged, recipient_name, tx_ref, amount_again, missing_note, value_date, memo)",
   "            |VALUES (${entry.transactionId}, ${entry.saga}, ${entry.participantRole}, ${entry.aggregateId}, ${entry.phase}, ${entry.eventType}, ${entry.direction}, ${Timestamp.from(entry.occurredAt)}, ${entry.status}, ${entry.amount}, ${entry.feeAmount}, ${entry.ratio}, ${entry.flagged}, ${entry.recipientName}, ${entry.txRef}, ${entry.amountAgain}, ${entry.missingNote}, ${Timestamp.from(entry.valueDate)}, ${entry.memo})",
   "            |ON CONFLICT (transaction_id, participant_role, phase) DO UPDATE SET saga = EXCLUDED.saga, aggregate_id = EXCLUDED.aggregate_id, event_type = EXCLUDED.event_type, direction = EXCLUDED.direction, occurred_at = EXCLUDED.occurred_at, status = EXCLUDED.status, amount = EXCLUDED.amount, fee_amount = EXCLUDED.fee_amount, ratio = EXCLUDED.ratio, flagged = EXCLUDED.flagged, recipient_name = EXCLUDED.recipient_name, tx_ref = EXCLUDED.tx_ref, amount_again = EXCLUDED.amount_again, missing_note = EXCLUDED.missing_note, value_date = EXCLUDED.value_date, memo = EXCLUDED.memo\"\"\".stripMargin.update().apply()",
   "      ()",
   "    }",
   "",
   "  override def entries(from: Instant, to: Instant): Future[Seq[MoneyTransferReconciliation.Entry]] = Future {",
   "    DB.autoCommit { implicit session =>",
   "      sql\"SELECT transaction_id, saga, participant_role, aggregate_id, phase, event_type, direction, occurred_at, status, amount, fee_amount, ratio, flagged, recipient_name, tx_ref, amount_again, missing_note, value_date, memo FROM money_transfer_reconciliation WHERE occurred_at >= ${Timestamp.from(from)} AND occurred_at < ${Timestamp.from(to)} ORDER BY occurred_at\"",
   "        .map(fromResultSet)",
   "        .list()",
   "        .apply()",
   "    }",
   "  }",
   "",
   "  override def byTransaction(transactionId: String): Future[Seq[MoneyTransferReconciliation.Entry]] = Future {",
   "    DB.autoCommit { implicit session =>",
   "      sql\"SELECT transaction_id, saga, participant_role, aggregate_id, phase, event_type, direction, occurred_at, status, amount, fee_amount, ratio, flagged, recipient_name, tx_ref, amount_again, missing_note, value_date, memo FROM money_transfer_reconciliation WHERE transaction_id = $transactionId ORDER BY occurred_at\"",
   "        .map(fromResultSet)",
   "        .list()",
   "        .apply()",
   "    }",
   "  }",
   "}",
   ""
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/MoneyTransferSagaBootstrap.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.infrastructure.bootstrap",
   "",
   "import akka.actor.typed.ActorSystem",
   "import akka.actor.typed.scaladsl.adapter._",
   "import akka.cluster.sharding.typed.scaladsl.ShardedDaemonProcess",
   "import akka.cluster.sharding.typed.scaladsl.{ClusterSharding, Entity}",
   "import akka.projection.ProjectionBehavior",
   "import com.acme.saga.strict.{ReconcileAuthorizer, StrictSagaCoordinator, StrictSagaDefinition}",
   "import com.acme.transfer.application.aggregates.AccountAggregate",
   "import com.acme.transfer.application.aggregates.AuditAggregate",
   "import com.acme.transfer.application.aggregates.LedgerAggregate",
   "import com.acme.transfer.application.process.MoneyTransferSagaDefinition",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import com.acme.transfer.application.projection.{MoneyTransferReconciliationProjection, MoneyTransferReconciliationRepository, ScalikeJdbcProjectionSession}",
   "import com.acme.transfer.infrastructure.persistence.DomainEventDecoder",
   "import javax.inject.{Inject, Named, Singleton}",
   "",
   "/** [generated] Assembly for sagas.moneyTransfer: strict coordinator",
   "  * entity sharding init (definition + authorizer injected) plus the",
   "  * exactly-once reconciliation projection.",
   "  * Mounted as a Guice eager singleton by GeneratedBindingsModule. */",
   "@Singleton",
   "final class MoneyTransferSagaBootstrap @Inject()(",
   "  classicSystem: akka.actor.ActorSystem,",
   "  definition: StrictSagaDefinition[MoneyTransferArgs],",
   "  @Named(\"MoneyTransfer\") authorizer: ReconcileAuthorizer,",
   "  reconciliationRepository: MoneyTransferReconciliationRepository",
   ") {",
   "  private implicit val system: ActorSystem[Nothing] = classicSystem.toTyped",
   "  private val sharding = ClusterSharding(system)",
   "",
   "  // One coordinator entity per transactionId, strict persistence",
   "  // namespace. Recovery is inert: unresolved transactions resume",
   "  // only via authorized Reconcile.",
   "  sharding.init(Entity(MoneyTransferSagaDefinition.CoordinatorEntityKey) { entityContext =>",
   "    StrictSagaCoordinator(MoneyTransferSagaDefinition.persistenceId(entityContext.entityId), definition, authorizer)",
   "  })",
   "",
   "  private val readJournalPluginId =",
   "    classicSystem.settings.config.getString(\"akka.persistence.query.journal.id\")",
   "  private val tags: Vector[String] = AccountAggregate.tags ++ LedgerAggregate.tags ++ AuditAggregate.tags",
   "  if (tags.nonEmpty && readJournalPluginId.nonEmpty && readJournalPluginId != \"disabled\") {",
   "    reconciliationRepository.ensureSchema()",
   "    ShardedDaemonProcess(system).init[ProjectionBehavior.Command](",
   "      name = MoneyTransferReconciliationProjection.ProjectionName,",
   "      numberOfInstances = tags.size,",
   "      behaviorFactory = idx =>",
   "        ProjectionBehavior(",
   "          MoneyTransferReconciliationProjection.createProjection(system, readJournalPluginId, tags(idx), reconciliationRepository, () => new ScalikeJdbcProjectionSession(), DomainEventDecoder.decode)",
   "        ),",
   "      stopMessage = ProjectionBehavior.Stop",
   "    )",
   "  }",
   "}",
   ""
  ]
 },
 "handwrittenFiles": {
  "handwritten/scala/com/acme/transfer/infrastructure/bootstrap/MoneyTransferReconcileAuthorizer.scala": [
   "package com.acme.transfer.infrastructure.bootstrap",
   "",
   "import com.acme.saga.strict.{ReconcileAuthorizer, TransactionIdentity}",
   "",
   "/** Handwritten slot: who may authorize Reconcile recovery for the",
   "  * MoneyTransfer saga. Generated once, never overwritten. The default",
   "  * denies every reconciliation (fail-closed): strict recovery is an",
   "  * ops action, not an automatic behavior. Implement token checking",
   "  * here (synchronous, no I/O) and return Right(principal) to allow",
   "  * bounded recovery; the principal is journaled. */",
   "final class MoneyTransferReconcileAuthorizer extends ReconcileAuthorizer {",
   "  // @cloze:start(reconcile-authorizer)",
   "  override def authorize(identity: TransactionIdentity,",
   "                         token: String): Either[String, String] =",
   "    Left(\"reconcile not authorized: implement MoneyTransferReconcileAuthorizer\")",
   "  // @cloze:end(reconcile-authorizer)",
   "}",
   ""
  ]
 }
};
const GOLDEN_D = {
 "files": {
  "app/com/acme/transfer/application/process/MoneyTransferSagaDefinition.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.process",
   "",
   "import akka.actor.typed.ActorRef",
   "import akka.cluster.sharding.typed.scaladsl.{EntityRef, EntityTypeKey}",
   "import akka.persistence.typed.PersistenceId",
   "import akka.util.Timeout",
   "import com.acme.common.{Disposition, TxContext}",
   "import com.acme.saga.retry.{RetryBackoff, RetryOutcome, RetryParticipant, RetryPhasePort, RetryPolicy, RetrySagaCoordinator, RetrySagaDefinition}",
   "import com.acme.saga.strict.{CodecPin, PayloadCodec}",
   "import com.acme.transfer.application.aggregates.AccountProtocol",
   "import com.acme.transfer.application.aggregates.AuditProtocol",
   "import com.acme.transfer.application.aggregates.LedgerProtocol",
   "import com.acme.transfer.application.aggregates.repository.AccountRepository",
   "import com.acme.transfer.application.aggregates.repository.AuditRepository",
   "import com.acme.transfer.application.aggregates.repository.LedgerRepository",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import com.acme.transfer.domain.entities.AccountEntity",
   "import com.acme.transfer.domain.entities.AuditEntity",
   "import com.acme.transfer.domain.entities.LedgerEntity",
   "import com.acme.transfer.domain.values.Address",
   "import com.acme.transfer.domain.values.AuditTrail",
   "import com.acme.transfer.domain.values.Recipient",
   "import com.acme.transfer.domain.values.RecordIncoming",
   "import com.acme.transfer.domain.values.TransferOut",
   "import com.google.protobuf.ByteString",
   "import play.api.libs.json.{Format, Json}",
   "import scala.concurrent.ExecutionContext",
   "import scala.concurrent.duration._",
   "import scala.util.Try",
   "",
   "/** [generated] Retry saga declaration for sagas.moneyTransfer",
   "  * (recovery: retry): the coordinator never verifies \u2014 on an",
   "  * unknown outcome it retries under the declared policy and the",
   "  * participant AlreadyApplied guard, keyed by the stable operation",
   "  * identity, applies the effect at most once. No receipt codec, no",
   "  * reservation query, no authorizer in this mode. Terminal prepare",
   "  * failure compensates in reverse order; commit/compensate retry",
   "  * under the same maxRetries budget and suspend for an operator",
   "  * (Suspended + fixStep/retryPhase) when it is exhausted \u2014",
   "  * must-succeed is conditional on the machine being able to.",
   "  * singleStep start pauses before every step; proceed advances",
   "  * one step. preCheck is",
   "  * enforced before Started is persisted. The declaration is wiring",
   "  * only; command construction, reply classification and port",
   "  * assembly are the named functions below it.",
   "  * Do not hand-edit; change the truth. */",
   "object MoneyTransferSagaDefinition {",
   "",
   "  /** Coordinator entity type: one entity per transactionId. */",
   "  val CoordinatorEntityKey: EntityTypeKey[RetrySagaCoordinator.Command] =",
   "    EntityTypeKey[RetrySagaCoordinator.Command](\"retry-saga-moneyTransfer\")",
   "",
   "  /** Retry persistence namespace \u2014 never a strict or legacy journal. */",
   "  def persistenceId(transactionId: String): PersistenceId =",
   "    PersistenceId.ofUniqueId(s\"retry-saga|moneyTransfer|$transactionId\")",
   "",
   "  // Nested record formats for the args codec, innermost first:",
   "  // Json.format[Args] resolves each nested record through these.",
   "  private implicit val addressFormat: Format[Address] = Json.format[Address]",
   "  private implicit val recipientFormat: Format[Recipient] = Json.format[Recipient]",
   "",
   "  private implicit val argsFormat: Format[MoneyTransferArgs] = Json.format[MoneyTransferArgs]",
   "",
   "  val argsCodec: PayloadCodec[MoneyTransferArgs] = new PayloadCodec[MoneyTransferArgs] {",
   "    def pin: CodecPin = CodecPin(\"money_transfer-args\", 3)",
   "    def encode(value: MoneyTransferArgs): ByteString = ByteString.copyFromUtf8(Json.stringify(Json.toJson(value)))",
   "    def decode(bytes: ByteString): Try[MoneyTransferArgs] = Try(Json.parse(bytes.toStringUtf8).as[MoneyTransferArgs])",
   "  }",
   "",
   "  /** Declared in truth sagas.moneyTransfer: version 3, recovery: retry.",
   "    * Policy numbers are the truth resilience declaration (canonical",
   "    * SAGA_DEFAULTS when undeclared: maxRetries 3, backoff fixed 1s);",
   "    * attemptTimeout follows the shared timeout chain (truth",
   "    * resilience.timeoutPerAttemptSeconds > bindings",
   "    * sagaTimeoutSeconds > generator default). */",
   "  def definition(accountRepository: AccountRepository, ledgerRepository: LedgerRepository, auditRepository: AuditRepository)",
   "      (implicit ec: ExecutionContext): RetrySagaDefinition[MoneyTransferArgs] =",
   "    RetrySagaDefinition(",
   "      name = \"moneyTransfer\",",
   "      version = 3,",
   "      argsCodec = argsCodec,",
   "      participants = _ => Vector(",
   "        RetryParticipant(stepId = \"transferOut\", participantId = \"transferOut\", resource = _.fromAccount,",
   "          prepare = transferOutPreparePort(accountRepository),",
   "          commit = transferOutCommitPort(accountRepository),",
   "          compensate = transferOutCompensatePort(accountRepository)),",
   "        RetryParticipant(stepId = \"transferIn\", participantId = \"transferIn\", resource = _.toAccount,",
   "          prepare = transferInPreparePort(ledgerRepository),",
   "          commit = transferInCommitPort(ledgerRepository),",
   "          compensate = transferInCompensatePort(ledgerRepository)),",
   "        RetryParticipant(stepId = \"auditTrail\", participantId = \"auditTrail\", resource = _.fromAccount,",
   "          prepare = auditTrailPreparePort(auditRepository),",
   "          commit = auditTrailCommitPort(auditRepository),",
   "          compensate = auditTrailCompensatePort(auditRepository))),",
   "      policy = RetryPolicy(maxRetries = 5, backoff = RetryBackoff.Exponential(2.seconds, 3, 60.seconds), attemptTimeout = 9.seconds),",
   "      preCheck = args => Either.cond(args.amount > 0, args, \"amount must be positive\")",
   "        .flatMap(_ => Either.cond(args.fee > 0, args, \"fee must be positive\"))",
   "        .flatMap(_ => Either.cond(args.fromAccount != args.toAccount, args, \"fromAccount and toAccount must differ\")))",
   "",
   "  // ---- wiring functions: the declaration above only references",
   "  // these; command construction, reply classification and port",
   "  // assembly live here, named, once each. ----",
   "",
   "  private def transferOutRef(repository: AccountRepository, args: MoneyTransferArgs): EntityRef[AccountProtocol.Command] =",
   "    repository.entityRefFor(args.fromAccount)",
   "",
   "  private def transferOutReserveTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AccountProtocol.Reply]): AccountProtocol.Command =",
   "    AccountProtocol.ReserveTransferOut(context = TxContext[TransferOut](txId, TransferOut(counterparty = args.toAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def commitTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AccountProtocol.Reply]): AccountProtocol.Command =",
   "    AccountProtocol.CommitTransferOut(context = TxContext[TransferOut](txId, TransferOut(counterparty = args.toAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def releaseTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AccountProtocol.Reply]): AccountProtocol.Command =",
   "    AccountProtocol.ReleaseTransferOut(context = TxContext[TransferOut](txId, TransferOut(counterparty = args.toAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def transferInRef(repository: LedgerRepository, args: MoneyTransferArgs): EntityRef[LedgerProtocol.Command] =",
   "    repository.entityRefFor(args.toAccount)",
   "",
   "  private def transferInReserveTransferOut(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[LedgerProtocol.Reply]): LedgerProtocol.Command =",
   "    LedgerProtocol.ReserveTransferOut(context = TxContext[RecordIncoming](txId, RecordIncoming(counterparty = args.fromAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def commitTransferIn(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[LedgerProtocol.Reply]): LedgerProtocol.Command =",
   "    LedgerProtocol.CommitTransferIn(context = TxContext[RecordIncoming](txId, RecordIncoming(counterparty = args.fromAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def cancelIncomingTransfer(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[LedgerProtocol.Reply]): LedgerProtocol.Command =",
   "    LedgerProtocol.CancelIncomingTransfer(context = TxContext[RecordIncoming](txId, RecordIncoming(counterparty = args.fromAccount, amount = args.amount, recipient = args.recipient, fee = args.fee, flagged = args.flagged, note = args.note)), replyTo = replyTo)",
   "",
   "  private def auditTrailRef(repository: AuditRepository, args: MoneyTransferArgs): EntityRef[AuditProtocol.Command] =",
   "    repository.entityRefFor(args.fromAccount)",
   "",
   "  private def recordAuditTrail(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AuditProtocol.Reply]): AuditProtocol.Command =",
   "    AuditProtocol.RecordAuditTrail(context = TxContext[AuditTrail](txId, AuditTrail(amount = args.amount, note = args.note)), replyTo = replyTo)",
   "",
   "  private def confirmAuditTrail(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AuditProtocol.Reply]): AuditProtocol.Command =",
   "    AuditProtocol.ConfirmAuditTrail(context = TxContext[AuditTrail](txId, AuditTrail(amount = args.amount, note = args.note)), replyTo = replyTo)",
   "",
   "  private def cancelAuditTrail(args: MoneyTransferArgs, txId: String, replyTo: ActorRef[AuditProtocol.Reply]): AuditProtocol.Command =",
   "    AuditProtocol.CancelAuditTrail(context = TxContext[AuditTrail](txId, AuditTrail(amount = args.amount, note = args.note)), replyTo = replyTo)",
   "",
   "  /** Reply classification for Account participants, shared by",
   "    * every phase: AlreadyApplied (the idempotency guard saw this",
   "    * transactionId before) confirms \u2014 the effect already applied",
   "    * exactly once; an Accepted reply must carry the expected event,",
   "    * else Unknown; Refused is Rejected only for the declared",
   "    * nonRetryable codes, Unknown (retry) for everything else. */",
   "  private def mapAccountReply(expected: Vector[AccountEntity.Event] => Boolean)",
   "      (reply: AccountProtocol.Reply): RetryOutcome = reply match {",
   "    case AccountProtocol.Accepted(_, Disposition.AlreadyApplied) => RetryOutcome.Confirmed",
   "    case AccountProtocol.Accepted(events, _) =>",
   "      if (expected(events)) RetryOutcome.Confirmed",
   "      else RetryOutcome.Unknown(\"expected event not present in aggregate reply\")",
   "    case AccountProtocol.Refused(error) =>",
   "      if (Set(\"INSUFFICIENT_FUNDS\", \"ACCOUNT_FROZEN\").contains(error.code))",
   "        RetryOutcome.Rejected(s\"${error.code}: ${error.message}\")",
   "      else RetryOutcome.Unknown(s\"${error.code}: ${error.message}\")",
   "  }",
   "",
   "  /** Reply classification for Ledger participants, shared by",
   "    * every phase: AlreadyApplied (the idempotency guard saw this",
   "    * transactionId before) confirms \u2014 the effect already applied",
   "    * exactly once; an Accepted reply must carry the expected event,",
   "    * else Unknown; Refused is Rejected only for the declared",
   "    * nonRetryable codes, Unknown (retry) for everything else. */",
   "  private def mapLedgerReply(expected: Vector[LedgerEntity.Event] => Boolean)",
   "      (reply: LedgerProtocol.Reply): RetryOutcome = reply match {",
   "    case LedgerProtocol.Accepted(_, Disposition.AlreadyApplied) => RetryOutcome.Confirmed",
   "    case LedgerProtocol.Accepted(events, _) =>",
   "      if (expected(events)) RetryOutcome.Confirmed",
   "      else RetryOutcome.Unknown(\"expected event not present in aggregate reply\")",
   "    case LedgerProtocol.Refused(error) =>",
   "      if (Set(\"INSUFFICIENT_FUNDS\", \"ACCOUNT_FROZEN\").contains(error.code))",
   "        RetryOutcome.Rejected(s\"${error.code}: ${error.message}\")",
   "      else RetryOutcome.Unknown(s\"${error.code}: ${error.message}\")",
   "  }",
   "",
   "  /** Reply classification for Audit participants, shared by",
   "    * every phase: AlreadyApplied (the idempotency guard saw this",
   "    * transactionId before) confirms \u2014 the effect already applied",
   "    * exactly once; an Accepted reply must carry the expected event,",
   "    * else Unknown; Refused is Rejected only for the declared",
   "    * nonRetryable codes, Unknown (retry) for everything else. */",
   "  private def mapAuditReply(expected: Vector[AuditEntity.Event] => Boolean)",
   "      (reply: AuditProtocol.Reply): RetryOutcome = reply match {",
   "    case AuditProtocol.Accepted(_, Disposition.AlreadyApplied) => RetryOutcome.Confirmed",
   "    case AuditProtocol.Accepted(events, _) =>",
   "      if (expected(events)) RetryOutcome.Confirmed",
   "      else RetryOutcome.Unknown(\"expected event not present in aggregate reply\")",
   "    case AuditProtocol.Refused(error) =>",
   "      if (Set(\"INSUFFICIENT_FUNDS\", \"ACCOUNT_FROZEN\").contains(error.code))",
   "        RetryOutcome.Rejected(s\"${error.code}: ${error.message}\")",
   "      else RetryOutcome.Unknown(s\"${error.code}: ${error.message}\")",
   "  }",
   "",
   "  private def transferOutPreparePort(repository: AccountRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      transferOutRef(repository, request.args)",
   "        .ask[AccountProtocol.Reply](replyTo =>",
   "          transferOutReserveTransferOut(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapAccountReply(events => events.exists { case _: AccountEntity.TransferOutReserved => true; case _ => false } && events.exists { case _: AccountEntity.TransferOutAudited => true; case _ => false })))",
   "",
   "  private def transferOutCommitPort(repository: AccountRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      transferOutRef(repository, request.args)",
   "        .ask[AccountProtocol.Reply](replyTo =>",
   "          commitTransferOut(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapAccountReply(events => events.exists { case _: AccountEntity.TransferOutCommitted => true; case _ => false })))",
   "",
   "  private def transferOutCompensatePort(repository: AccountRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      transferOutRef(repository, request.args)",
   "        .ask[AccountProtocol.Reply](replyTo =>",
   "          releaseTransferOut(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapAccountReply(events => events.exists { case _: AccountEntity.TransferOutReleased => true; case _ => false } && events.exists { case _: AccountEntity.TransferOutAuditClosed => true; case _ => false })))",
   "",
   "  private def transferInPreparePort(repository: LedgerRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      transferInRef(repository, request.args)",
   "        .ask[LedgerProtocol.Reply](replyTo =>",
   "          transferInReserveTransferOut(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapLedgerReply(events => events.exists { case _: LedgerEntity.TransferInRecorded => true; case _ => false })))",
   "",
   "  private def transferInCommitPort(repository: LedgerRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      transferInRef(repository, request.args)",
   "        .ask[LedgerProtocol.Reply](replyTo =>",
   "          commitTransferIn(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapLedgerReply(events => events.exists { case _: LedgerEntity.TransferInCommitted => true; case _ => false } && events.exists { case _: LedgerEntity.TransferInAudited => true; case _ => false })))",
   "",
   "  private def transferInCompensatePort(repository: LedgerRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      transferInRef(repository, request.args)",
   "        .ask[LedgerProtocol.Reply](replyTo =>",
   "          cancelIncomingTransfer(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapLedgerReply(events => events.exists { case _: LedgerEntity.TransferInCancelled => true; case _ => false })))",
   "",
   "  private def auditTrailPreparePort(repository: AuditRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      auditTrailRef(repository, request.args)",
   "        .ask[AuditProtocol.Reply](replyTo =>",
   "          recordAuditTrail(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapAuditReply(events => events.exists { case _: AuditEntity.AuditTrailRecorded => true; case _ => false })))",
   "",
   "  private def auditTrailCommitPort(repository: AuditRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      auditTrailRef(repository, request.args)",
   "        .ask[AuditProtocol.Reply](replyTo =>",
   "          confirmAuditTrail(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapAuditReply(events => events.exists { case _: AuditEntity.AuditTrailConfirmed => true; case _ => false })))",
   "",
   "  private def auditTrailCompensatePort(repository: AuditRepository)",
   "      (implicit ec: ExecutionContext): RetryPhasePort[MoneyTransferArgs] =",
   "    RetryPhasePort(request =>",
   "      auditTrailRef(repository, request.args)",
   "        .ask[AuditProtocol.Reply](replyTo =>",
   "          cancelAuditTrail(request.args, request.identity.transactionId, replyTo))(Timeout(9.seconds))",
   "        .map(mapAuditReply(events => events.exists { case _: AuditEntity.AuditTrailCancelled => true; case _ => false })))",
   "",
   "}",
   ""
  ],
  "app/com/acme/transfer/application/process/MoneyTransferInvocationFace.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.process",
   "",
   "import com.acme.saga.retry.{RetryStatus, RetryTransactionIdentity}",
   "import com.acme.saga.strict.Phase",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import scala.concurrent.Future",
   "",
   "/** Entry face for the MoneyTransfer saga (recovery: retry): start by typed",
   "  * args, never a stringly payload map. start only confirms the",
   "  * transaction is durably started; completion is observed by",
   "  * polling status. No reconcile entry: recovery resumes driving",
   "  * automatically under the idempotency guard. Operator surface",
   "  * (legacy manual-fix/single-step alignment): a commit/compensate",
   "  * that exhausts its retry budget suspends \u2014 fixStep marks the",
   "  * stuck step logically succeeded after an offline fix,",
   "  * retryPhase/resolveSuspended re-drive it after the external",
   "  * condition is repaired; singleStep start pauses before every",
   "  * step and proceed advances exactly one. */",
   "object MoneyTransferInvocationFace {",
   "  final case class StartRequest(transactionId: String, args: MoneyTransferArgs, singleStep: Boolean = false)",
   "",
   "  sealed trait StartOutcome",
   "  object StartOutcome {",
   "    final case class Accepted(identity: RetryTransactionIdentity) extends StartOutcome",
   "    final case class Denied(reason: String) extends StartOutcome",
   "    case object Conflicting extends StartOutcome",
   "  }",
   "",
   "  /** Completion business event (truth onResult), carried on the",
   "    * status surface once the saga has Succeeded. */",
   "  final case class TransferCompleted(args: MoneyTransferArgs)",
   "",
   "  final case class SagaStatus(",
   "    status: RetryStatus,",
   "    identity: Option[RetryTransactionIdentity],",
   "    paused: Boolean,",
   "    suspendedStep: Option[String],",
   "    suspendedPhase: Option[Phase],",
   "    reason: String,",
   "    result: Option[TransferCompleted])",
   "",
   "  trait Client {",
   "    def start(req: StartRequest): Future[StartOutcome]",
   "    def status(transactionId: String): Future[SagaStatus]",
   "    def fixStep(transactionId: String, stepId: String, phase: Phase): Future[StartOutcome]",
   "    def retryPhase(transactionId: String): Future[StartOutcome]",
   "    def resolveSuspended(transactionId: String): Future[StartOutcome]",
   "    def proceed(transactionId: String): Future[StartOutcome]",
   "  }",
   "}",
   ""
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/MoneyTransferSagaClient.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.infrastructure.bootstrap",
   "",
   "import akka.actor.typed.scaladsl.adapter._",
   "import akka.cluster.sharding.typed.scaladsl.ClusterSharding",
   "import akka.util.Timeout",
   "import javax.inject.{Inject, Singleton}",
   "import scala.concurrent.{ExecutionContext, Future}",
   "import scala.concurrent.duration._",
   "import com.acme.transfer.application.process.MoneyTransferInvocationFace",
   "import com.acme.transfer.application.process.MoneyTransferInvocationFace.{SagaStatus, StartOutcome, StartRequest}",
   "import com.acme.transfer.application.process.MoneyTransferSagaDefinition",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import com.acme.saga.retry.{RetrySagaCoordinator, RetrySagaDefinition, RetryStatus}",
   "import com.acme.saga.strict.Phase",
   "",
   "/** [generated] MoneyTransfer entry client (recovery: retry): asks the retry",
   "  * coordinator entity. start encodes args with the definition",
   "  * argsCodec and returns the durable-start outcome; status polls",
   "  * GetStatus and carries the onResult business event once Succeeded. */",
   "@Singleton",
   "final class MoneyTransferSagaClient @Inject()(",
   "  classicSystem: akka.actor.ActorSystem,",
   "  definition: RetrySagaDefinition[MoneyTransferArgs]",
   ") extends MoneyTransferInvocationFace.Client {",
   "  private implicit val ec: ExecutionContext = classicSystem.dispatcher",
   "  private implicit val timeout: Timeout = Timeout(9.seconds)",
   "  private val sharding = ClusterSharding(classicSystem.toTyped)",
   "",
   "  private def entityRef(transactionId: String) =",
   "    sharding.entityRefFor(MoneyTransferSagaDefinition.CoordinatorEntityKey, transactionId)",
   "",
   "  private def outcome(reply: RetrySagaCoordinator.Reply): StartOutcome = reply match {",
   "    case RetrySagaCoordinator.Status(state) =>",
   "      state.identity match {",
   "        case Some(identity) => StartOutcome.Accepted(identity)",
   "        case None => StartOutcome.Denied(\"coordinator has no started transaction\")",
   "      }",
   "    case RetrySagaCoordinator.Denied(reason) => StartOutcome.Denied(reason)",
   "    case RetrySagaCoordinator.ConflictingIdentity => StartOutcome.Conflicting",
   "  }",
   "",
   "  override def start(req: StartRequest): Future[StartOutcome] =",
   "    entityRef(req.transactionId)",
   "      .ask[RetrySagaCoordinator.Reply](replyTo =>",
   "        RetrySagaCoordinator.Start(req.transactionId, definition.argsCodec.encode(req.args), req.singleStep, replyTo))",
   "      .map(outcome)",
   "",
   "  override def status(transactionId: String): Future[SagaStatus] =",
   "    entityRef(transactionId)",
   "      .ask[RetrySagaCoordinator.Reply](replyTo => RetrySagaCoordinator.GetStatus(replyTo))",
   "      .flatMap {",
   "        case RetrySagaCoordinator.Status(state) =>",
   "          val result =",
   "            if (state.status == RetryStatus.Succeeded)",
   "              definition.argsCodec.decode(state.argsBytes).toOption.map(MoneyTransferInvocationFace.TransferCompleted)",
   "            else None",
   "          Future.successful(SagaStatus(state.status, state.identity, state.paused,",
   "            state.suspendedStep, state.suspendedPhase,",
   "            if (state.status == RetryStatus.Suspended) state.suspendedReason else state.reason,",
   "            result))",
   "        case RetrySagaCoordinator.Denied(reason) =>",
   "          Future.failed(new IllegalStateException(s\"status denied: $reason\"))",
   "        case RetrySagaCoordinator.ConflictingIdentity =>",
   "          Future.failed(new IllegalStateException(\"status identity conflict\"))",
   "      }",
   "",
   "  override def fixStep(transactionId: String, stepId: String, phase: Phase): Future[StartOutcome] =",
   "    entityRef(transactionId)",
   "      .ask[RetrySagaCoordinator.Reply](replyTo =>",
   "        RetrySagaCoordinator.FixStep(stepId, phase, replyTo))",
   "      .map(outcome)",
   "",
   "  override def retryPhase(transactionId: String): Future[StartOutcome] =",
   "    entityRef(transactionId)",
   "      .ask[RetrySagaCoordinator.Reply](replyTo => RetrySagaCoordinator.RetryPhase(replyTo))",
   "      .map(outcome)",
   "",
   "  override def resolveSuspended(transactionId: String): Future[StartOutcome] =",
   "    retryPhase(transactionId)",
   "",
   "  override def proceed(transactionId: String): Future[StartOutcome] =",
   "    entityRef(transactionId)",
   "      .ask[RetrySagaCoordinator.Reply](replyTo => RetrySagaCoordinator.Proceed(replyTo))",
   "      .map(outcome)",
   "}",
   ""
  ],
  "app/com/acme/transfer/application/projection/MoneyTransferReconciliation.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.projection",
   "",
   "import com.acme.transfer.application.projection.TxSession",
   "import com.acme.transfer.domain.entities.AccountEntity",
   "import com.acme.transfer.domain.entities.AuditEntity",
   "import com.acme.transfer.domain.entities.LedgerEntity",
   "import java.time.Instant",
   "import scala.concurrent.Future",
   "",
   "/** [generated] Reconciliation read model for sagas.moneyTransfer.",
   "  * Fixed columns are framework-owned; business columns are declared",
   "  * mappings from event/context fields in the truth metadata. The",
   "  * composite primary key (transactionId, participantRole, phase)",
   "  * makes handler replay an idempotent upsert. Reconcile against the",
   "  * saga process record by transactionId: this side is what actually",
   "  * happened, the process record is where the flow got to. */",
   "object MoneyTransferReconciliation {",
   "",
   "  final case class Entry(",
   "    transactionId: String,",
   "    saga: String,",
   "    participantRole: String,",
   "    aggregateId: String,",
   "    phase: String,",
   "    eventType: String,",
   "    direction: String,",
   "    occurredAt: Instant,",
   "    status: String,",
   "    amount: Long,",
   "    feeAmount: BigDecimal,",
   "    ratio: BigDecimal,",
   "    flagged: Boolean,",
   "    recipientName: String,",
   "    txRef: String,",
   "    amountAgain: Long,",
   "    missingNote: String,",
   "    valueDate: String,",
   "    memo: String",
   "  )",
   "",
   "  val TableName: String = \"money_transfer_reconciliation\"",
   "",
   "  val CreateTableSql: String =",
   "    \"\"\"CREATE TABLE IF NOT EXISTS money_transfer_reconciliation (",
   "          transaction_id VARCHAR(128) NOT NULL,",
   "          saga VARCHAR(128) NOT NULL,",
   "          participant_role VARCHAR(128) NOT NULL,",
   "          aggregate_id VARCHAR(128) NOT NULL,",
   "          phase VARCHAR(32) NOT NULL,",
   "          event_type VARCHAR(128) NOT NULL,",
   "          direction VARCHAR(8) NOT NULL,",
   "          occurred_at TIMESTAMP NOT NULL,",
   "          status VARCHAR(32) NOT NULL,",
   "          amount BIGINT NOT NULL,",
   "          fee_amount DECIMAL(38, 4) NOT NULL,",
   "          ratio DECIMAL(38, 2) NOT NULL,",
   "          flagged BOOLEAN NOT NULL,",
   "          recipient_name VARCHAR(512) NOT NULL,",
   "          tx_ref VARCHAR(512) NOT NULL,",
   "          amount_again BIGINT NOT NULL,",
   "          missing_note VARCHAR(512) NOT NULL,",
   "          value_date VARCHAR(512) NOT NULL,",
   "          memo VARCHAR(512) NOT NULL",
   "      , PRIMARY KEY (transaction_id, participant_role, phase)",
   "    )\"\"\".stripMargin",
   "",
   "  /** Events this reconciliation consumes, derived from participant",
   "    * reconcileOn metadata (never a second hand-written list). */",
   "  val SubscribedEvents: Set[String] = Set(\"AuditTrailRecorded\", \"ExternalAuditEvent\", \"TransferInCancelled\", \"TransferInRecorded\", \"TransferOutCommitted\", \"TransferOutReserved\")",
   "",
   "  val Binding: String = \"derived\"",
   "",
   "  /** Consumes exactly the reconcileOn events declared for Account",
   "    * participants; other aggregate events are not subscribed. */",
   "  def onEvent(aggregateId: String, event: AccountEntity.Event, occurredAt: Instant): Seq[Entry] =",
   "    event match {",
   "      case e: AccountEntity.TransferOutReserved => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferOut\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"TransferOutReserved\",",
   "        direction = \"out\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: AccountEntity.TransferOutCommitted => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferOut\",",
   "        aggregateId = aggregateId,",
   "        phase = \"confirm\",",
   "        eventType = \"TransferOutCommitted\",",
   "        direction = \"out\",",
   "        occurredAt = occurredAt,",
   "        status = \"confirmed\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case _ => Nil // not a reconciled event for this saga",
   "    }",
   "",
   "  /** Consumes exactly the reconcileOn events declared for Ledger",
   "    * participants; other aggregate events are not subscribed. */",
   "  def onEvent(aggregateId: String, event: LedgerEntity.Event, occurredAt: Instant): Seq[Entry] =",
   "    event match {",
   "      case e: LedgerEntity.TransferInRecorded => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"TransferInRecorded\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: LedgerEntity.TransferOutReserved => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"TransferOutReserved\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: LedgerEntity.ExternalAuditEvent => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"confirm\",",
   "        eventType = \"ExternalAuditEvent\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"confirmed\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case e: LedgerEntity.TransferInCancelled => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"transferIn\",",
   "        aggregateId = aggregateId,",
   "        phase = \"cancel\",",
   "        eventType = \"TransferInCancelled\",",
   "        direction = \"in\",",
   "        occurredAt = occurredAt,",
   "        status = \"cancelled\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case _ => Nil // not a reconciled event for this saga",
   "    }",
   "",
   "  /** Consumes exactly the reconcileOn events declared for Audit",
   "    * participants; other aggregate events are not subscribed. */",
   "  def onEvent(aggregateId: String, event: AuditEntity.Event, occurredAt: Instant): Seq[Entry] =",
   "    event match {",
   "      case e: AuditEntity.AuditTrailRecorded => Seq(Entry(",
   "        transactionId = e.transactionId,",
   "        saga = \"moneyTransfer\",",
   "        participantRole = \"auditTrail\",",
   "        aggregateId = aggregateId,",
   "        phase = \"prepare\",",
   "        eventType = \"AuditTrailRecorded\",",
   "        direction = \"out\",",
   "        occurredAt = occurredAt,",
   "        status = \"pending\",",
   "        amount = e.reservation.amount,",
   "        feeAmount = e.reservation.fee,",
   "        ratio = e.reservation.amount,",
   "        flagged = e.reservation.flagged,",
   "        recipientName = e.reservation.recipient.name,",
   "        txRef = e.transactionId,",
   "        amountAgain = e.reservation.amount,",
   "        missingNote = e.reservation.missingField,",
   "        valueDate = e.reservation.note,",
   "        memo = e.reservation.note",
   "      ))",
   "      case _ => Nil // not a reconciled event for this saga",
   "    }",
   "",
   "}",
   "",
   "/** Read side of the MoneyTransfer reconciliation view. */",
   "trait MoneyTransferReconciliationView {",
   "  def entries(from: Instant, to: Instant): Future[Seq[MoneyTransferReconciliation.Entry]]",
   "  def byTransaction(transactionId: String): Future[Seq[MoneyTransferReconciliation.Entry]]",
   "}",
   "",
   "/** Write side: only through the projection TxSession, so the",
   "  * reconciliation row and the projection offset commit in one",
   "  * transaction (exactly-once). No self-opened transaction path. */",
   "trait MoneyTransferReconciliationRepository extends MoneyTransferReconciliationView {",
   "  def upsertTx(tx: TxSession, entry: MoneyTransferReconciliation.Entry): Unit",
   "  def ensureSchema(): Unit",
   "}",
   ""
  ],
  "app/com/acme/transfer/application/projection/MoneyTransferReconciliationProjection.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.application.projection",
   "",
   "import akka.actor.typed.ActorSystem",
   "import akka.persistence.query.Offset",
   "import akka.projection.ProjectionId",
   "import akka.projection.eventsourced.EventEnvelope",
   "import akka.projection.eventsourced.scaladsl.EventSourcedProvider",
   "import akka.projection.jdbc.scaladsl.{JdbcHandler, JdbcProjection}",
   "import akka.projection.scaladsl.{ExactlyOnceProjection, SourceProvider}",
   "import com.acme.transfer.application.projection.ScalikeJdbcProjectionSession",
   "import com.acme.transfer.domain.entities.AccountEntity",
   "import com.acme.transfer.domain.entities.AuditEntity",
   "import com.acme.transfer.domain.entities.LedgerEntity",
   "import java.time.Instant",
   "",
   "/** [generated] Exactly-once handler for the MoneyTransfer reconciliation",
   "  * projection. Consumes exactly the reconcileOn events declared in",
   "  * the truth metadata (see SubscribedEvents); writes go through the",
   "  * projection session so offset + row commit atomically. */",
   "final class MoneyTransferReconciliationProjectionHandler(",
   "  repository: MoneyTransferReconciliationRepository,",
   "  eventDecoder: Any => Any = identity",
   ") extends JdbcHandler[EventEnvelope[Any], ScalikeJdbcProjectionSession] {",
   "  override def process(session: ScalikeJdbcProjectionSession, envelope: EventEnvelope[Any]): Unit = {",
   "    val aggregateId = envelope.persistenceId.split(\"\\\\|\", 2).lastOption.getOrElse(envelope.persistenceId)",
   "    val occurredAt = Instant.ofEpochMilli(envelope.timestamp)",
   "    val entries = eventDecoder(envelope.event) match {",
   "      case e: AccountEntity.Event =>",
   "        MoneyTransferReconciliation.onEvent(aggregateId, e, occurredAt)",
   "      case e: LedgerEntity.Event =>",
   "        MoneyTransferReconciliation.onEvent(aggregateId, e, occurredAt)",
   "      case e: AuditEntity.Event =>",
   "        MoneyTransferReconciliation.onEvent(aggregateId, e, occurredAt)",
   "      case _ => Seq.empty // outside the reconcileOn subscription set",
   "    }",
   "    entries.foreach(entry => repository.upsertTx(session, entry))",
   "  }",
   "}",
   "",
   "object MoneyTransferReconciliationProjection {",
   "  val ProjectionName: String = \"money_transfer-reconciliation\"",
   "",
   "  def sourceProvider(",
   "    system: ActorSystem[Nothing],",
   "    readJournalPluginId: String,",
   "    tag: String",
   "  ): SourceProvider[Offset, EventEnvelope[Any]] =",
   "    EventSourcedProvider.eventsByTag[Any](system, readJournalPluginId, tag)",
   "",
   "  def projectionId(tag: String): ProjectionId =",
   "    ProjectionId(ProjectionName, tag)",
   "",
   "  def createProjection(",
   "    system: ActorSystem[Nothing],",
   "    readJournalPluginId: String,",
   "    tag: String,",
   "    repository: MoneyTransferReconciliationRepository,",
   "    sessionFactory: () => ScalikeJdbcProjectionSession,",
   "    eventDecoder: Any => Any = identity",
   "  ): ExactlyOnceProjection[Offset, EventEnvelope[Any]] =",
   "    JdbcProjection.exactlyOnce(",
   "      projectionId = projectionId(tag),",
   "      sourceProvider = sourceProvider(system, readJournalPluginId, tag),",
   "      sessionFactory = sessionFactory,",
   "      handler = () => new MoneyTransferReconciliationProjectionHandler(repository, eventDecoder)",
   "    )(system)",
   "}",
   ""
  ],
  "app/com/acme/transfer/infrastructure/repositories/projection/MoneyTransferReconciliationRepositoryImpl.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.infrastructure.repositories.projection",
   "",
   "import java.sql.Timestamp",
   "import java.time.Instant",
   "import javax.inject.{Inject, Singleton}",
   "import com.acme.transfer.application.projection.{MoneyTransferReconciliation, MoneyTransferReconciliationRepository, ScalikeJdbcProjectionSession, TxSession}",
   "import com.acme.transfer.infrastructure.persistence.ProjectionOffsetStoreSchema",
   "import scalikejdbc._",
   "import scala.concurrent.{ExecutionContext, Future}",
   "",
   "/** [generated] JDBC reconciliation store for sagas.moneyTransfer.",
   "  * Upsert SQL dialect: postgresql (bindings runtime.sqlDialect,",
   "  * default postgresql; H-08). */",
   "@Singleton",
   "final class MoneyTransferReconciliationRepositoryImpl @Inject()(implicit ec: ExecutionContext)",
   "    extends MoneyTransferReconciliationRepository {",
   "",
   "  private def fromResultSet(rs: WrappedResultSet): MoneyTransferReconciliation.Entry =",
   "    MoneyTransferReconciliation.Entry(",
   "      transactionId = rs.string(\"transaction_id\"),",
   "      saga = rs.string(\"saga\"),",
   "      participantRole = rs.string(\"participant_role\"),",
   "      aggregateId = rs.string(\"aggregate_id\"),",
   "      phase = rs.string(\"phase\"),",
   "      eventType = rs.string(\"event_type\"),",
   "      direction = rs.string(\"direction\"),",
   "      occurredAt = rs.timestamp(\"occurred_at\").toInstant,",
   "      status = rs.string(\"status\"),",
   "      amount = rs.long(\"amount\"),",
   "      feeAmount = rs.bigDecimal(\"fee_amount\"),",
   "      ratio = rs.bigDecimal(\"ratio\"),",
   "      flagged = rs.boolean(\"flagged\"),",
   "      recipientName = rs.string(\"recipient_name\"),",
   "      txRef = rs.string(\"tx_ref\"),",
   "      amountAgain = rs.long(\"amount_again\"),",
   "      missingNote = rs.string(\"missing_note\"),",
   "      valueDate = rs.timestamp(\"value_date\").toInstant,",
   "      memo = rs.string(\"memo\")",
   "    )",
   "",
   "  /** Creates the reconciliation table and the Akka Projection",
   "    * offset-store tables the exactlyOnce runtime commits through;",
   "    * both DDL sets are idempotent (IF NOT EXISTS). */",
   "  override def ensureSchema(): Unit =",
   "    DB.autoCommit { implicit session =>",
   "      ProjectionOffsetStoreSchema.AllDdl.foreach(ddl => SQL(ddl).execute().apply())",
   "      SQL(MoneyTransferReconciliation.CreateTableSql).execute().apply()",
   "      ()",
   "    }",
   "",
   "  override def upsertTx(tx: TxSession, entry: MoneyTransferReconciliation.Entry): Unit =",
   "    tx.withTxConnection { conn =>",
   "      implicit val session: DBSession = ScalikeJdbcProjectionSession.dbSession(conn)",
   "      sql\"\"\"|INSERT INTO money_transfer_reconciliation (transaction_id, saga, participant_role, aggregate_id, phase, event_type, direction, occurred_at, status, amount, fee_amount, ratio, flagged, recipient_name, tx_ref, amount_again, missing_note, value_date, memo)",
   "            |VALUES (${entry.transactionId}, ${entry.saga}, ${entry.participantRole}, ${entry.aggregateId}, ${entry.phase}, ${entry.eventType}, ${entry.direction}, ${Timestamp.from(entry.occurredAt)}, ${entry.status}, ${entry.amount}, ${entry.feeAmount}, ${entry.ratio}, ${entry.flagged}, ${entry.recipientName}, ${entry.txRef}, ${entry.amountAgain}, ${entry.missingNote}, ${Timestamp.from(entry.valueDate)}, ${entry.memo})",
   "            |ON CONFLICT (transaction_id, participant_role, phase) DO UPDATE SET saga = EXCLUDED.saga, aggregate_id = EXCLUDED.aggregate_id, event_type = EXCLUDED.event_type, direction = EXCLUDED.direction, occurred_at = EXCLUDED.occurred_at, status = EXCLUDED.status, amount = EXCLUDED.amount, fee_amount = EXCLUDED.fee_amount, ratio = EXCLUDED.ratio, flagged = EXCLUDED.flagged, recipient_name = EXCLUDED.recipient_name, tx_ref = EXCLUDED.tx_ref, amount_again = EXCLUDED.amount_again, missing_note = EXCLUDED.missing_note, value_date = EXCLUDED.value_date, memo = EXCLUDED.memo\"\"\".stripMargin.update().apply()",
   "      ()",
   "    }",
   "",
   "  override def entries(from: Instant, to: Instant): Future[Seq[MoneyTransferReconciliation.Entry]] = Future {",
   "    DB.autoCommit { implicit session =>",
   "      sql\"SELECT transaction_id, saga, participant_role, aggregate_id, phase, event_type, direction, occurred_at, status, amount, fee_amount, ratio, flagged, recipient_name, tx_ref, amount_again, missing_note, value_date, memo FROM money_transfer_reconciliation WHERE occurred_at >= ${Timestamp.from(from)} AND occurred_at < ${Timestamp.from(to)} ORDER BY occurred_at\"",
   "        .map(fromResultSet)",
   "        .list()",
   "        .apply()",
   "    }",
   "  }",
   "",
   "  override def byTransaction(transactionId: String): Future[Seq[MoneyTransferReconciliation.Entry]] = Future {",
   "    DB.autoCommit { implicit session =>",
   "      sql\"SELECT transaction_id, saga, participant_role, aggregate_id, phase, event_type, direction, occurred_at, status, amount, fee_amount, ratio, flagged, recipient_name, tx_ref, amount_again, missing_note, value_date, memo FROM money_transfer_reconciliation WHERE transaction_id = $transactionId ORDER BY occurred_at\"",
   "        .map(fromResultSet)",
   "        .list()",
   "        .apply()",
   "    }",
   "  }",
   "}",
   ""
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/MoneyTransferSagaBootstrap.scala": [
   "// @knowledge source:doc-1#/sagas/moneyTransfer",
   "package com.acme.transfer.infrastructure.bootstrap",
   "",
   "import akka.actor.typed.ActorSystem",
   "import akka.actor.typed.scaladsl.adapter._",
   "import akka.cluster.sharding.typed.scaladsl.ShardedDaemonProcess",
   "import akka.cluster.sharding.typed.scaladsl.{ClusterSharding, Entity}",
   "import akka.projection.ProjectionBehavior",
   "import com.acme.saga.retry.{RetrySagaCoordinator, RetrySagaDefinition}",
   "import com.acme.transfer.application.aggregates.AccountAggregate",
   "import com.acme.transfer.application.aggregates.AuditAggregate",
   "import com.acme.transfer.application.aggregates.LedgerAggregate",
   "import com.acme.transfer.application.process.MoneyTransferSagaDefinition",
   "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
   "import com.acme.transfer.application.projection.{MoneyTransferReconciliationProjection, MoneyTransferReconciliationRepository, ScalikeJdbcProjectionSession}",
   "import com.acme.transfer.infrastructure.persistence.DomainEventDecoder",
   "import javax.inject.{Inject, Singleton}",
   "",
   "/** [generated] Assembly for sagas.moneyTransfer: retry coordinator",
   "  * entity sharding init (definition injected) plus the",
   "  * exactly-once reconciliation projection.",
   "  * Mounted as a Guice eager singleton by GeneratedBindingsModule. */",
   "@Singleton",
   "final class MoneyTransferSagaBootstrap @Inject()(",
   "  classicSystem: akka.actor.ActorSystem,",
   "  definition: RetrySagaDefinition[MoneyTransferArgs],",
   "  reconciliationRepository: MoneyTransferReconciliationRepository",
   ") {",
   "  private implicit val system: ActorSystem[Nothing] = classicSystem.toTyped",
   "  private val sharding = ClusterSharding(system)",
   "",
   "  // One coordinator entity per transactionId, retry persistence",
   "  // namespace. Recovery resumes driving the pending phase: the",
   "  // participant idempotency guard makes re-execution safe.",
   "  sharding.init(Entity(MoneyTransferSagaDefinition.CoordinatorEntityKey) { entityContext =>",
   "    RetrySagaCoordinator(MoneyTransferSagaDefinition.persistenceId(entityContext.entityId), definition)",
   "  })",
   "",
   "  private val readJournalPluginId =",
   "    classicSystem.settings.config.getString(\"akka.persistence.query.journal.id\")",
   "  private val tags: Vector[String] = AccountAggregate.tags ++ LedgerAggregate.tags ++ AuditAggregate.tags",
   "  if (tags.nonEmpty && readJournalPluginId.nonEmpty && readJournalPluginId != \"disabled\") {",
   "    reconciliationRepository.ensureSchema()",
   "    ShardedDaemonProcess(system).init[ProjectionBehavior.Command](",
   "      name = MoneyTransferReconciliationProjection.ProjectionName,",
   "      numberOfInstances = tags.size,",
   "      behaviorFactory = idx =>",
   "        ProjectionBehavior(",
   "          MoneyTransferReconciliationProjection.createProjection(system, readJournalPluginId, tags(idx), reconciliationRepository, () => new ScalikeJdbcProjectionSession(), DomainEventDecoder.decode)",
   "        ),",
   "      stopMessage = ProjectionBehavior.Stop",
   "    )",
   "  }",
   "}",
   ""
  ]
 },
 "handwrittenFiles": {}
};
const GOLDEN_B = {
 "files": {
  "app/com/acme/transfer/application/process/SimpleTransferSagaDefinition.scala": [
   "8b64d6f9f88e5b6719078cdfdb4dabfb4224371276d53002fa93d48ade7ba223",
   146
  ],
  "app/com/acme/transfer/application/process/SimpleTransferReceipts.scala": [
   "7488a38e4d4e2810a1aa102a58d27bc881ac99eadaa521981395a89879c5a92c",
   187
  ],
  "app/com/acme/transfer/application/process/SimpleTransferInvocationFace.scala": [
   "84dba239d44f0a2b77172826af9fe567f676497c4ffee6312d9d0fd691a500eb",
   34
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/SimpleTransferSagaClient.scala": [
   "1509b0ad7782e1b02c33df245933920faf0e12d8887ea7e70585b72a7fd8ffdc",
   67
  ],
  "app/com/acme/transfer/application/projection/SimpleTransferReconciliation.scala": [
   "0ea1668fe005a2533159389350b641d9341f3ca3f389ca41d54de1b1d04f1408",
   74
  ],
  "app/com/acme/transfer/application/projection/SimpleTransferReconciliationProjection.scala": [
   "cdf54eec8cab2334ab9aaf63c0395f4a3032b90a2638df79088222c206188803",
   63
  ],
  "app/com/acme/transfer/infrastructure/repositories/projection/SimpleTransferReconciliationRepositoryImpl.scala": [
   "c9e072bdc12093670e8502eb11c4da10d8ff1f2ea61087610ba3ade3937b02e3",
   69
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/SimpleTransferSagaBootstrap.scala": [
   "e1f32f6fdcd384a5ee87ffedf8730e6447d257f0daf44316a064d8a3b80e60c7",
   54
  ]
 },
 "handwrittenFiles": {
  "handwritten/scala/com/acme/transfer/infrastructure/bootstrap/SimpleTransferReconcileAuthorizer.scala": [
   "44675938261ec3837905bd1430d608326e9065b2fd332feec0c9dc44a2ba3fc7",
   18
  ]
 }
};
const GOLDEN_C = {
 "files": {
  "app/com/acme/transfer/application/process/HoldFundsSagaDefinition.scala": [
   "7c1c7594e4c611c55f34c04108428029815ce65d67e9b167a7e017769039c258",
   198
  ],
  "app/com/acme/transfer/application/process/HoldFundsReceipts.scala": [
   "628f3317b35fa4388872b27c14f9c81920b3882488aa1384f935c6c3273a7b8b",
   367
  ],
  "app/com/acme/transfer/application/process/HoldFundsInvocationFace.scala": [
   "3ead5777b5d6374691ab2e5365bd789b94b475d8d42695324f9412f0d5d8a508",
   34
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/HoldFundsSagaClient.scala": [
   "4e91d788c4ca1ddbcd80f11f2d56eb6e62bbcd2ecc6ff1d0a3cdd264c7b382a6",
   67
  ],
  "app/com/acme/transfer/application/projection/HoldFundsReconciliation.scala": [
   "fa3360b19fc216a515bc8b0fa5e05e50d01df00359431f993ba3e6205585e05d",
   63
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/HoldFundsSagaBootstrap.scala": [
   "3fc863312aa71efd928e1e0b78f7283373e3518cf3f717ab7cd6666d5091e8c7",
   33
  ]
 },
 "handwrittenFiles": {}
};
const GOLDEN_E = {
 "files": {
  "app/com/acme/transfer/application/process/SimpleTransferSagaDefinition.scala": [
   "c9bf42118837b5532bac97fe49e300bfa1f7ffa0dbc0f0b46217e0a567c8a697",
   132
  ],
  "app/com/acme/transfer/application/process/SimpleTransferInvocationFace.scala": [
   "0c4b6d04aac7c9916ebab34ee962f9222c8edbc0d498038b92c316b306c7d50c",
   47
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/SimpleTransferSagaClient.scala": [
   "aa61a091f4f9c774c6c2a129e6d0a3b60295d81ca6aa60b08db433527426fa62",
   82
  ],
  "app/com/acme/transfer/application/projection/SimpleTransferReconciliation.scala": [
   "2aacf6ddf62fd5656e969670f9682346ac2cf7ee44b9d7e6a31216b55a7d9f3f",
   61
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/SimpleTransferSagaBootstrap.scala": [
   "764113aae50b29d2d348c3231a3d51cef2d00c25404010e0c82c072d13a24cc5",
   32
  ]
 },
 "handwrittenFiles": {}
};
const GOLDEN_F = {
 "files": {
  "app/com/acme/transfer/application/process/GhostTransferSagaDefinition.scala": [
   "eb14d8d3603b4ebdb8edb98616f5b54c120e9c3de702f3f34f09c5e3345c4e87",
   132
  ],
  "app/com/acme/transfer/application/process/GhostTransferInvocationFace.scala": [
   "836d37bbb3974df493c064b5561e0ab6a673bade91d2b70939099d2afc4b79dc",
   47
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/GhostTransferSagaClient.scala": [
   "91d76ee27272a32944c43a826cfc723d0368c0b5a180c756f45ca466688943ac",
   82
  ],
  "app/com/acme/transfer/application/projection/GhostTransferReconciliation.scala": [
   "a435b88c51bd00d0dbd31dcec13facbb50ffb9669bbbde4e9f5288710db2b0a7",
   74
  ],
  "app/com/acme/transfer/application/projection/GhostTransferReconciliationProjection.scala": [
   "449861a1d5391a83ee50f68e96951960d3527b1a67f5a8f5f8887c908e468310",
   63
  ],
  "app/com/acme/transfer/infrastructure/repositories/projection/GhostTransferReconciliationRepositoryImpl.scala": [
   "6e3541e5819b277777229a027d4d0753699fcee87c144eecb48d8642cecc9cb5",
   69
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/GhostTransferSagaBootstrap.scala": [
   "bbbe3eb859af43d56745b420a3844b7fd04da3c5ec2c24c1dea61ae898228af7",
   53
  ]
 },
 "handwrittenFiles": {}
};
const GOLDEN_G = {
 "files": {
  "app/com/acme/transfer/application/process/GhostVerifiedSagaDefinition.scala": [
   "6e8b9a9e4b01b013e1f5d55c7fab41888a69aab51df96ccba25f98dbe13bb98e",
   146
  ],
  "app/com/acme/transfer/application/process/GhostVerifiedReceipts.scala": [
   "ac6589047be0c05c318008dc5206be3267784f4afe6a7b13051a92c97c2a16b6",
   187
  ],
  "app/com/acme/transfer/application/process/GhostVerifiedInvocationFace.scala": [
   "c33a84f0414794185a16057ab97d02c660d7cecff1f6afa9ca5d63cfb648b7e4",
   34
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/GhostVerifiedSagaClient.scala": [
   "db8c0af3836b56a7295543fbef036bf41f6313784b26e9b6f51b98b9e2293771",
   67
  ],
  "app/com/acme/transfer/application/projection/GhostVerifiedReconciliation.scala": [
   "3113c05d17dd9d5344f096013f22e2625533bec014aab2dece09f10ce5ef6fbf",
   76
  ],
  "app/com/acme/transfer/application/projection/GhostVerifiedReconciliationProjection.scala": [
   "1c2f1bf04afbcc2a1453ae3e51e0785721ebba2bb27abd96ffd2ad71bf5be127",
   63
  ],
  "app/com/acme/transfer/infrastructure/repositories/projection/GhostVerifiedReconciliationRepositoryImpl.scala": [
   "519d99b02487bc6aad771684b38def47f50c50ee187f88ee45702091ba831df6",
   70
  ],
  "app/com/acme/transfer/infrastructure/bootstrap/GhostVerifiedSagaBootstrap.scala": [
   "56103e2dc94245c6bfabe2f577e73294bf9d9181a380ccde398bfff5d9187429",
   54
  ]
 },
 "handwrittenFiles": {
  "handwritten/scala/com/acme/transfer/infrastructure/bootstrap/GhostVerifiedReconcileAuthorizer.scala": [
   "71fa757553f684908efc56b5cb31de302449f1c0c0c0965bce19521f41f8049c",
   18
  ]
 }
};
const SPECS_A = [
 {
  "flow": "MoneyTransfer",
  "sagaName": "moneyTransfer",
  "argsSimple": "MoneyTransferArgs",
  "argsType": "com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
  "derived": true,
  "repos": [
   {
    "aggregate": "Account",
    "repoField": "accountRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.AccountRepository"
   },
   {
    "aggregate": "Ledger",
    "repoField": "ledgerRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.LedgerRepository"
   },
   {
    "aggregate": "Audit",
    "repoField": "auditRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.AuditRepository"
   }
  ],
  "recovery": "verified",
  "strictDefinitionType": "com.acme.saga.strict.StrictSagaDefinition[MoneyTransferArgs]",
  "strictSagaPackage": "com.acme.saga.strict",
  "retryDefinitionType": "com.acme.saga.retry.RetrySagaDefinition[MoneyTransferArgs]"
 }
];
const SPECS_D = [
 {
  "flow": "MoneyTransfer",
  "sagaName": "moneyTransfer",
  "argsSimple": "MoneyTransferArgs",
  "argsType": "com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
  "derived": true,
  "repos": [
   {
    "aggregate": "Account",
    "repoField": "accountRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.AccountRepository"
   },
   {
    "aggregate": "Ledger",
    "repoField": "ledgerRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.LedgerRepository"
   },
   {
    "aggregate": "Audit",
    "repoField": "auditRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.AuditRepository"
   }
  ],
  "recovery": "retry",
  "strictDefinitionType": "com.acme.saga.strict.StrictSagaDefinition[MoneyTransferArgs]",
  "strictSagaPackage": "com.acme.saga.strict",
  "retryDefinitionType": "com.acme.saga.retry.RetrySagaDefinition[MoneyTransferArgs]"
 }
];
const SPECS_C = [
 {
  "flow": "HoldFunds",
  "sagaName": "holdFunds",
  "argsSimple": "SimpleArgs",
  "argsType": "com.acme.transfer.application.process.protocol.SimpleMessages.SimpleArgs",
  "derived": false,
  "repos": [
   {
    "aggregate": "Account",
    "repoField": "accountRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.AccountRepository"
   }
  ],
  "recovery": "verified",
  "strictDefinitionType": "com.acme.saga.strict.StrictSagaDefinition[SimpleArgs]",
  "strictSagaPackage": "com.acme.saga.strict",
  "retryDefinitionType": "com.acme.saga.retry.RetrySagaDefinition[SimpleArgs]"
 }
];
const SPECS_E = [
 {
  "flow": "SimpleTransfer",
  "sagaName": "simpleTransfer",
  "argsSimple": "SimpleArgs",
  "argsType": "com.acme.transfer.application.process.protocol.SimpleMessages.SimpleArgs",
  "derived": false,
  "repos": [
   {
    "aggregate": "Account",
    "repoField": "accountRepository",
    "repoType": "com.acme.transfer.application.aggregates.repository.AccountRepository"
   }
  ],
  "recovery": "retry",
  "strictDefinitionType": "com.acme.saga.strict.StrictSagaDefinition[SimpleArgs]",
  "strictSagaPackage": "com.acme.saga.strict",
  "retryDefinitionType": "com.acme.saga.retry.RetrySagaDefinition[SimpleArgs]"
 }
];
const BIND_A = {
 "imports": [
  "import com.acme.transfer.infrastructure.bootstrap.{MoneyTransferReconcileAuthorizer, MoneyTransferSagaBootstrap}",
  "import com.acme.saga.strict.ReconcileAuthorizer",
  "import com.google.inject.name.Names",
  "import com.acme.transfer.application.projection.{MoneyTransferReconciliationRepository, MoneyTransferReconciliationView}",
  "import com.acme.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl",
  "import com.acme.transfer.application.process.MoneyTransferSagaDefinition",
  "import com.acme.transfer.application.process.MoneyTransferInvocationFace",
  "import com.acme.transfer.infrastructure.bootstrap.MoneyTransferSagaClient",
  "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
  "import com.acme.transfer.application.aggregates.repository.AccountRepository",
  "import com.acme.transfer.application.aggregates.repository.LedgerRepository",
  "import com.acme.transfer.application.aggregates.repository.AuditRepository"
 ],
 "binds": [
  "    bind(classOf[MoneyTransferSagaBootstrap]).asEagerSingleton()",
  "    bind(classOf[ReconcileAuthorizer]).annotatedWith(Names.named(\"MoneyTransfer\")).to(classOf[MoneyTransferReconcileAuthorizer])",
  "    bind(classOf[MoneyTransferReconciliationRepository]).to(classOf[MoneyTransferReconciliationRepositoryImpl])",
  "    bind(classOf[MoneyTransferReconciliationView]).to(classOf[MoneyTransferReconciliationRepositoryImpl])",
  "    bind(classOf[MoneyTransferInvocationFace.Client]).to(classOf[MoneyTransferSagaClient])"
 ],
 "providers": [
  "",
  "  @Provides @Singleton",
  "  def provideMoneyTransferStrictSagaDefinition(classicSystem: akka.actor.ActorSystem, accountRepository: AccountRepository, ledgerRepository: LedgerRepository, auditRepository: AuditRepository): com.acme.saga.strict.StrictSagaDefinition[MoneyTransferArgs] = {",
  "    implicit val ec: scala.concurrent.ExecutionContext = classicSystem.dispatcher",
  "    implicit val scheduler: akka.actor.typed.Scheduler =",
  "      akka.actor.typed.scaladsl.adapter.ClassicActorSystemOps(classicSystem).toTyped.scheduler",
  "    MoneyTransferSagaDefinition.definition(accountRepository, ledgerRepository, auditRepository)",
  "  }"
 ]
};
const BIND_D = {
 "imports": [
  "import com.acme.transfer.infrastructure.bootstrap.MoneyTransferSagaBootstrap",
  "import com.acme.transfer.application.projection.{MoneyTransferReconciliationRepository, MoneyTransferReconciliationView}",
  "import com.acme.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl",
  "import com.acme.transfer.application.process.MoneyTransferSagaDefinition",
  "import com.acme.transfer.application.process.MoneyTransferInvocationFace",
  "import com.acme.transfer.infrastructure.bootstrap.MoneyTransferSagaClient",
  "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
  "import com.acme.transfer.application.aggregates.repository.AccountRepository",
  "import com.acme.transfer.application.aggregates.repository.LedgerRepository",
  "import com.acme.transfer.application.aggregates.repository.AuditRepository"
 ],
 "binds": [
  "    bind(classOf[MoneyTransferSagaBootstrap]).asEagerSingleton()",
  "    bind(classOf[MoneyTransferReconciliationRepository]).to(classOf[MoneyTransferReconciliationRepositoryImpl])",
  "    bind(classOf[MoneyTransferReconciliationView]).to(classOf[MoneyTransferReconciliationRepositoryImpl])",
  "    bind(classOf[MoneyTransferInvocationFace.Client]).to(classOf[MoneyTransferSagaClient])"
 ],
 "providers": [
  "",
  "  @Provides @Singleton",
  "  def provideMoneyTransferRetrySagaDefinition(classicSystem: akka.actor.ActorSystem, accountRepository: AccountRepository, ledgerRepository: LedgerRepository, auditRepository: AuditRepository): com.acme.saga.retry.RetrySagaDefinition[MoneyTransferArgs] = {",
  "    implicit val ec: scala.concurrent.ExecutionContext = classicSystem.dispatcher",
  "    MoneyTransferSagaDefinition.definition(accountRepository, ledgerRepository, auditRepository)",
  "  }"
 ]
};
const BIND_MIXED = {
 "imports": [
  "import com.acme.transfer.infrastructure.bootstrap.{MoneyTransferReconcileAuthorizer, MoneyTransferSagaBootstrap}",
  "import com.acme.saga.strict.ReconcileAuthorizer",
  "import com.google.inject.name.Names",
  "import com.acme.transfer.application.projection.{MoneyTransferReconciliationRepository, MoneyTransferReconciliationView}",
  "import com.acme.transfer.infrastructure.repositories.projection.MoneyTransferReconciliationRepositoryImpl",
  "import com.acme.transfer.application.process.MoneyTransferSagaDefinition",
  "import com.acme.transfer.application.process.MoneyTransferInvocationFace",
  "import com.acme.transfer.infrastructure.bootstrap.MoneyTransferSagaClient",
  "import com.acme.transfer.application.process.protocol.MoneyTransferMessages.MoneyTransferArgs",
  "import com.acme.transfer.application.aggregates.repository.AccountRepository",
  "import com.acme.transfer.application.aggregates.repository.LedgerRepository",
  "import com.acme.transfer.application.aggregates.repository.AuditRepository",
  "import com.acme.transfer.infrastructure.bootstrap.SimpleTransferSagaBootstrap",
  "import com.acme.transfer.application.process.SimpleTransferSagaDefinition",
  "import com.acme.transfer.application.process.SimpleTransferInvocationFace",
  "import com.acme.transfer.infrastructure.bootstrap.SimpleTransferSagaClient",
  "import com.acme.transfer.application.process.protocol.SimpleMessages.SimpleArgs",
  "import com.acme.transfer.application.aggregates.repository.AccountRepository"
 ],
 "binds": [
  "    bind(classOf[MoneyTransferSagaBootstrap]).asEagerSingleton()",
  "    bind(classOf[ReconcileAuthorizer]).annotatedWith(Names.named(\"MoneyTransfer\")).to(classOf[MoneyTransferReconcileAuthorizer])",
  "    bind(classOf[MoneyTransferReconciliationRepository]).to(classOf[MoneyTransferReconciliationRepositoryImpl])",
  "    bind(classOf[MoneyTransferReconciliationView]).to(classOf[MoneyTransferReconciliationRepositoryImpl])",
  "    bind(classOf[MoneyTransferInvocationFace.Client]).to(classOf[MoneyTransferSagaClient])",
  "    bind(classOf[SimpleTransferSagaBootstrap]).asEagerSingleton()",
  "    bind(classOf[SimpleTransferInvocationFace.Client]).to(classOf[SimpleTransferSagaClient])"
 ],
 "providers": [
  "",
  "  @Provides @Singleton",
  "  def provideMoneyTransferStrictSagaDefinition(classicSystem: akka.actor.ActorSystem, accountRepository: AccountRepository, ledgerRepository: LedgerRepository, auditRepository: AuditRepository): com.acme.saga.strict.StrictSagaDefinition[MoneyTransferArgs] = {",
  "    implicit val ec: scala.concurrent.ExecutionContext = classicSystem.dispatcher",
  "    implicit val scheduler: akka.actor.typed.Scheduler =",
  "      akka.actor.typed.scaladsl.adapter.ClassicActorSystemOps(classicSystem).toTyped.scheduler",
  "    MoneyTransferSagaDefinition.definition(accountRepository, ledgerRepository, auditRepository)",
  "  }",
  "",
  "  @Provides @Singleton",
  "  def provideSimpleTransferRetrySagaDefinition(classicSystem: akka.actor.ActorSystem, accountRepository: AccountRepository): com.acme.saga.retry.RetrySagaDefinition[SimpleArgs] = {",
  "    implicit val ec: scala.concurrent.ExecutionContext = classicSystem.dispatcher",
  "    SimpleTransferSagaDefinition.definition(accountRepository)",
  "  }"
 ]
};


// ---- golden comparison helpers ---------------------------------------------
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
function assertGoldenLines(variant, golden) {
  assert.equal(variant.ret, true);
  assert.deepEqual(Object.keys(variant.files), Object.keys(golden.files));
  for (const [path, lines] of Object.entries(golden.files)) {
    assert.deepEqual(variant.files[path].split('\n'), lines, path);
  }
  assert.deepEqual(Object.keys(variant.handwrittenFiles), Object.keys(golden.handwrittenFiles));
  for (const [path, lines] of Object.entries(golden.handwrittenFiles)) {
    assert.deepEqual(variant.handwrittenFiles[path].split('\n'), lines, path);
  }
}
function assertGoldenHashes(variant, golden) {
  assert.equal(variant.ret, true);
  assert.deepEqual(Object.keys(variant.files), Object.keys(golden.files));
  for (const [path, [hash, lineCount]] of Object.entries(golden.files)) {
    assert.equal(variant.files[path].split('\n').length, lineCount, path);
    assert.equal(sha256(variant.files[path]), hash, path);
  }
  assert.deepEqual(Object.keys(variant.handwrittenFiles), Object.keys(golden.handwrittenFiles));
  for (const [path, [hash, lineCount]] of Object.entries(golden.handwrittenFiles)) {
    assert.equal(variant.handwrittenFiles[path].split('\n').length, lineCount, path);
    assert.equal(sha256(variant.handwrittenFiles[path]), hash, path);
  }
}
const fileText = (variant, suffix) => {
  const entry = Object.entries(variant.files).find(([p]) => p.endsWith(suffix));
  assert.ok(entry, `missing ${suffix}`);
  return entry[1];
};
const hasLine = (text, line) => text.split('\n').includes(line);

// ---- full-text goldens: verified rich + retry rich --------------------------
test('verified rich saga: every generated file matches the line golden', () => {
  assertGoldenLines(variantA, GOLDEN_A);
});
test('retry rich saga: every generated file matches the line golden, no verified apparatus', () => {
  assertGoldenLines(variantD, GOLDEN_D);
  assert.deepEqual(variantD.handwrittenFiles, {});
  assert.ok(!Object.keys(variantD.files).some(p => p.includes('Receipts')));
});
test('verified minimal / explicit same-aggregate / retry explicit / retry bare / verified ghost match full-text hashes', () => {
  assertGoldenHashes(variantB, GOLDEN_B);
  assertGoldenHashes(variantC, GOLDEN_C);
  assertGoldenHashes(variantE, GOLDEN_E);
  assertGoldenHashes(variantF, GOLDEN_F);
  assertGoldenHashes(variantG, GOLDEN_G);
});

// ---- declaration difference matrix (semantic anchors over the goldens) -----
test('verified rich: declaration wiring, digest, timeout, duplicate command names', () => {
  const def = fileText(variantA, 'MoneyTransferSagaDefinition.scala');
  const digest = 'sha256:' + crypto.createHash('sha256')
    .update(JSON.stringify({ name: sagaA.name, version: sagaA.version, args: sagaA.args, participants: sagaA.participants }))
    .digest('hex');
  assert.ok(def.includes(`definitionDigest = ${JSON.stringify(digest)}`));
  assert.ok(hasLine(def, '    def pin: CodecPin = CodecPin("money_transfer-args", 3)'));
  assert.ok(hasLine(def, '      .step(StrictSagaStep.builder[MoneyTransferArgs, (AccountRepository, LedgerRepository, AuditRepository)]('));
  assert.ok(hasLine(def, '      .build((accountRepository, ledgerRepository, auditRepository))'));
  assert.ok(hasLine(def, '    repositories._1.entityRefFor(args.fromAccount)'));
  assert.ok(hasLine(def, '    repositories._2.entityRefFor(args.toAccount)'));
  assert.ok(hasLine(def, '    repositories._3.entityRefFor(args.fromAccount)'));
  assert.ok(def.includes('Timeout(7.seconds)'));
  // ReserveTransferOut is declared by two participants: role-prefixed wiring fns.
  assert.ok(def.includes('private def transferOutReserveTransferOut('));
  assert.ok(def.includes('private def transferInReserveTransferOut('));
  assert.ok(!def.includes('private def reserveTransferOut('));
  assert.ok(hasLine(def, '      .preCheck(args => Either.cond(args.amount > 0, args, "amount must be positive")'));
  assert.ok(def.includes('.flatMap(_ => Either.cond(args.fromAccount != args.toAccount, args, "fromAccount and toAccount must differ"))'));
  const face = fileText(variantA, 'MoneyTransferInvocationFace.scala');
  assert.ok(hasLine(face, '  final case class TransferCompleted(args: MoneyTransferArgs)'));
  assert.ok(hasLine(face, '    result: Option[TransferCompleted])'));
  assert.ok(hasLine(face, '    def reconcile(identity: TransactionIdentity, authorization: String,'));
});
test('verified rich: receipts whole-record, path leaf, default columns, empty narrowing', () => {
  const rec = fileText(variantA, 'MoneyTransferReceipts.scala');
  // Declared narrowing: whole record + deep path + scalar.
  assert.ok(hasLine(rec, '    recipient: Option[Recipient],'));
  assert.ok(hasLine(rec, '    recipientAddressCity: Option[String],'));
  assert.ok(rec.includes('recipient = Some(presentTransferOutReserved.head.reservation.recipient)'));
  assert.ok(rec.includes('recipientAddressCity = Some(presentTransferOutReserved.head.reservation.recipient.address.city)'));
  assert.ok(rec.includes('recipient = reservation.map(_.recipient)'));
  assert.ok(rec.includes('* fields are the declared receipt.fields narrowing.'));
  // Default: reconciliation columns deduped by source, unresolvable dropped.
  assert.ok(hasLine(rec, '    fee: Option[BigDecimal],'));
  assert.ok(hasLine(rec, '    recipientName: Option[String],'));
  assert.ok(!rec.includes('missingNote: Option'));
  assert.ok(!rec.includes('amountAgain: Option'));
  assert.ok(rec.includes('* fields default to the reconciliation business columns;'));
  // Empty declared narrowing: no business fields at all.
  const cancel = rec.slice(rec.indexOf('TransferOutCancelReceipt('), rec.indexOf('object TransferOutCancelReceiptHelper'));
  assert.ok(cancel.includes('source: String\n  )'));
  // reconcileOn event outside expects: receipt converts from first expected.
  assert.ok(rec.includes('val EventType: String = "ExternalAuditEvent"'));
  assert.ok(rec.includes('transactionId = presentTransferInCommitted.head.transactionId'));
  // Codec pins are snake-flow / kebab-role / phase.
  assert.ok(rec.includes('CodecPin("money_transfer-transfer-out-prepare-receipt", 1)'));
  assert.ok(rec.includes('CodecPin("money_transfer-audit-trail-cancel-receipt", 1)'));
  // Nested formats innermost first.
  const addrFmt = rec.indexOf('private implicit val addressFormat');
  const recipFmt = rec.indexOf('private implicit val recipientFormat');
  assert.ok(addrFmt >= 0 && recipFmt > addrFmt);
});
test('verified rich: reconciliation columns, DDL types, subscription set, upsert', () => {
  const recon = fileText(variantA, 'MoneyTransferReconciliation.scala');
  assert.ok(hasLine(recon, '  val TableName: String = "money_transfer_reconciliation"'));
  assert.ok(recon.includes('amount BIGINT NOT NULL'));
  assert.ok(recon.includes('fee_amount DECIMAL(38, 4) NOT NULL'));
  assert.ok(recon.includes('ratio DECIMAL(38, 2) NOT NULL')); // undeclared scale defaults to 2
  assert.ok(recon.includes('flagged BOOLEAN NOT NULL'));
  assert.ok(recon.includes('recipient_name VARCHAR(512) NOT NULL'));
  assert.ok(recon.includes('value_date VARCHAR(512) NOT NULL'));
  assert.ok(hasLine(recon, '  val SubscribedEvents: Set[String] = Set("AuditTrailRecorded", "ExternalAuditEvent", "TransferInCancelled", "TransferInRecorded", "TransferOutCommitted", "TransferOutReserved")'));
  assert.ok(recon.includes('txRef = e.transactionId'));
  assert.ok(recon.includes('recipientName = e.reservation.recipient.name'));
  assert.ok(recon.includes('status = "pending"'));
  assert.ok(recon.includes('status = "confirmed"'));
  assert.ok(recon.includes('status = "cancelled"'));
  const impl = fileText(variantA, 'MoneyTransferReconciliationRepositoryImpl.scala');
  assert.ok(impl.includes('Upsert SQL dialect: postgresql'));
  assert.ok(impl.includes('ON CONFLICT (transaction_id, participant_role, phase) DO UPDATE SET saga = EXCLUDED.saga'));
  assert.ok(!impl.includes('transaction_id = EXCLUDED.transaction_id'));
  assert.ok(impl.includes('amount = rs.long("amount")'));
  assert.ok(impl.includes('feeAmount = rs.bigDecimal("fee_amount")'));
  assert.ok(impl.includes('flagged = rs.boolean("flagged")'));
  assert.ok(impl.includes('occurredAt = rs.timestamp("occurred_at").toInstant'));
  assert.ok(impl.includes('valueDate = rs.timestamp("value_date").toInstant'));
  assert.ok(impl.includes('memo = rs.string("memo")'));
  assert.ok(impl.includes('${Timestamp.from(entry.occurredAt)}'));
  assert.ok(impl.includes('${Timestamp.from(entry.valueDate)}'));
  const boot = fileText(variantA, 'MoneyTransferSagaBootstrap.scala');
  assert.ok(boot.includes('@Named("MoneyTransfer") authorizer: ReconcileAuthorizer,'));
  assert.ok(boot.includes('StrictSagaCoordinator(MoneyTransferSagaDefinition.persistenceId(entityContext.entityId), definition, authorizer)'));
  assert.ok(boot.includes('private val tags: Vector[String] = AccountAggregate.tags ++ LedgerAggregate.tags ++ AuditAggregate.tags'));
});
test('retry rich: policy, classification, admin surface, no authorizer/receipts', () => {
  const def = fileText(variantD, 'MoneyTransferSagaDefinition.scala');
  assert.ok(hasLine(def, '      policy = RetryPolicy(maxRetries = 5, backoff = RetryBackoff.Exponential(2.seconds, 3, 60.seconds), attemptTimeout = 9.seconds),'));
  assert.ok(def.includes('if (Set("INSUFFICIENT_FUNDS", "ACCOUNT_FROZEN").contains(error.code))'));
  assert.ok(def.includes('RetryOutcome.Unknown(s"${error.code}: ${error.message}")'));
  assert.ok(def.includes('EntityTypeKey[RetrySagaCoordinator.Command]("retry-saga-moneyTransfer")'));
  assert.ok(def.includes('PersistenceId.ofUniqueId(s"retry-saga|moneyTransfer|$transactionId")'));
  assert.ok(!def.includes('ReservationQuery'));
  assert.ok(!def.includes('ReceiptHelper'));
  const face = fileText(variantD, 'MoneyTransferInvocationFace.scala');
  for (const m of ['fixStep', 'retryPhase', 'resolveSuspended', 'proceed']) {
    assert.ok(face.includes(`def ${m}(`), m);
  }
  assert.ok(hasLine(face, '  final case class StartRequest(transactionId: String, args: MoneyTransferArgs, singleStep: Boolean = false)'));
  assert.ok(hasLine(face, '    result: Option[TransferCompleted])'));
  const client = fileText(variantD, 'MoneyTransferSagaClient.scala');
  assert.ok(client.includes('RetrySagaCoordinator.FixStep(stepId, phase, replyTo)'));
  assert.ok(client.includes('if (state.status == RetryStatus.Suspended) state.suspendedReason else state.reason'));
  assert.ok(hasLine(client, '  private implicit val timeout: Timeout = Timeout(9.seconds)'));
  const boot = fileText(variantD, 'MoneyTransferSagaBootstrap.scala');
  assert.ok(!boot.includes('authorizer'));
  assert.ok(boot.includes('RetrySagaCoordinator(MoneyTransferSagaDefinition.persistenceId(entityContext.entityId), definition)'));
});
test('minimal/explicit/bare/ghost variants: mode and binding differences', () => {
  // B: defaults — timeout 5, postgresql, derived fixed columns only.
  const defB = fileText(variantB, 'SimpleTransferSagaDefinition.scala');
  assert.ok(defB.includes('Timeout(5.seconds)'));
  assert.ok(!defB.includes('.preCheck('));
  assert.ok(hasLine(defB, '      .step(StrictSagaStep.builder[SimpleArgs, AccountRepository]('));
  assert.ok(hasLine(defB, '      .build(accountRepository)'));
  assert.ok(hasLine(defB, '    repository.entityRefFor(args.accountId)'));
  const reconB = fileText(variantB, 'SimpleTransferReconciliation.scala');
  assert.ok(hasLine(reconB, '  val SubscribedEvents: Set[String] = Set()'));
  assert.ok(hasLine(reconB, '    status: String'));
  assert.ok(reconB.includes('trait SimpleTransferReconciliationRepository extends SimpleTransferReconciliationView'));
  const faceB = fileText(variantB, 'SimpleTransferInvocationFace.scala');
  assert.ok(hasLine(faceB, '    identity: Option[TransactionIdentity])'));
  assert.ok(!faceB.includes('result: Option'));
  // C: explicit binding, same aggregate twice, runtime timeout 13.
  assert.ok(!Object.keys(variantC.files).some(p => p.includes('Projection.scala') || p.includes('RepositoryImpl')));
  assert.deepEqual(variantC.handwrittenFiles, {});
  const reconC = fileText(variantC, 'HoldFundsReconciliation.scala');
  assert.ok(hasLine(reconC, '  val Binding: String = "explicit"'));
  assert.ok(hasLine(reconC, '  val HandlerClass: String = "com.acme.HandwrittenRecon"'));
  assert.ok(!reconC.includes('TxSession'));
  assert.ok(!reconC.includes('ReconciliationRepository extends'));
  assert.ok(hasLine(reconC, '    amount: Long'));
  const defC = fileText(variantC, 'HoldFundsSagaDefinition.scala');
  assert.ok(defC.includes('Timeout(13.seconds)'));
  assert.equal(defC.split('private def mapAccountReply').length - 1, 1);
  assert.ok(hasLine(defC, '      .build(accountRepository)'));
  const bootC = fileText(variantC, 'HoldFundsSagaBootstrap.scala');
  assert.ok(hasLine(bootC, '  @Named("HoldFunds") authorizer: ReconcileAuthorizer'));
  assert.ok(!bootC.includes('reconciliationRepository'));
  assert.ok(!bootC.includes('ShardedDaemonProcess'));
  // E: retry explicit, fixed backoff, empty nonRetryable = legacy Rejected.
  const defE = fileText(variantE, 'SimpleTransferSagaDefinition.scala');
  assert.ok(hasLine(defE, '      policy = RetryPolicy(maxRetries = 3, backoff = RetryBackoff.Fixed(4.seconds), attemptTimeout = 11.seconds))'));
  assert.ok(!defE.includes('preCheck ='));
  assert.ok(defE.includes('legacy ErrorRules default, unmatched = non-retryable'));
  assert.ok(!defE.includes('Set('));
  const bootE = fileText(variantE, 'SimpleTransferSagaBootstrap.scala');
  assert.ok(hasLine(bootE, '  definition: RetrySagaDefinition[SimpleArgs]'));
  assert.ok(!bootE.includes('Named'));
  // F: bare retry — undeclared resilience stays visible, empty expects predicate.
  const defF = fileText(variantF, 'GhostTransferSagaDefinition.scala');
  assert.ok(defF.includes('RetryPolicy(maxRetries = undefined, backoff = RetryBackoff.Fixed(undefined.seconds), attemptTimeout = 5.seconds)'));
  assert.ok(defF.includes('.map(mapAccountReply(events => )))'));
  assert.ok(hasLine(defF, '  private implicit val argsFormat: Format[GhostArgs] = Json.format[GhostArgs]'));
  // G: ghost VOs — payload is the bare context, receipt has no business fields.
  const defG = fileText(variantG, 'GhostVerifiedSagaDefinition.scala');
  assert.ok(defG.includes('context = TxContext[GhostCtx](txId, GhostCtx())'));
  const recG = fileText(variantG, 'GhostVerifiedReceipts.scala');
  assert.ok(!recG.includes('amount: Option'));
  assert.ok(recG.includes('CodecPin("ghost_verified-debit-prepare-receipt", 1)'));
});
test('authorizer cloze is fail-closed and exact', () => {
  const hw = Object.values(variantA.handwrittenFiles)[0];
  assert.deepEqual(hw.split('\n'), [
    'package com.acme.transfer.infrastructure.bootstrap',
    '',
    'import com.acme.saga.strict.{ReconcileAuthorizer, TransactionIdentity}',
    '',
    '/** Handwritten slot: who may authorize Reconcile recovery for the',
    '  * MoneyTransfer saga. Generated once, never overwritten. The default',
    '  * denies every reconciliation (fail-closed): strict recovery is an',
    '  * ops action, not an automatic behavior. Implement token checking',
    '  * here (synchronous, no I/O) and return Right(principal) to allow',
    '  * bounded recovery; the principal is journaled. */',
    'final class MoneyTransferReconcileAuthorizer extends ReconcileAuthorizer {',
    '  // @cloze:start(reconcile-authorizer)',
    '  override def authorize(identity: TransactionIdentity,',
    '                         token: String): Either[String, String] =',
    '    Left("reconcile not authorized: implement MoneyTransferReconcileAuthorizer")',
    '  // @cloze:end(reconcile-authorizer)',
    '}',
    '',
  ]);
  // Direct call agrees with the emitted cloze.
  assert.equal(
    authorizerClozeFile({ ctx: { flow: 'MoneyTransfer' }, packageName: PKG, rp: RP }), hw);
});
test('emit rejects duplicate receipt fields and untyped reconciliation columns', () => {
  const dup = richSaga();
  dup.participants[0].prepare.receiptFields = ['amount', 'amount'];
  assert.throws(() => emitVariant(dup, canonicalWith(dup)),
    /saga "moneyTransfer" receipt fields generate duplicate field "amount"/);
  const dupPath = richSaga();
  dupPath.participants[0].prepare.receiptFields = ['recipient.name', 'recipientName'];
  dupPath.participants[0].context = 'TransferOut';
  // recipientName is not a payload field, so it is filtered, not a collision.
  assert.equal(emitVariant(dupPath, canonicalWith(dupPath)).ret, true);
  const untyped = { ...sagaB, reconciliation: { binding: 'derived', columns: [{ name: 'x', from: 'amount' }] } };
  assert.throws(() => emitVariant(untyped, canonicalWith(untyped)),
    /reconciliation column "x" of saga "simpleTransfer" has no resolvedType/);
  const kindless = { ...sagaB, reconciliation: { binding: 'derived', columns: [{ name: 'x', from: 'amount', resolvedType: {} }] } };
  assert.throws(() => emitVariant(kindless, canonicalWith(kindless)), /has no resolvedType/);
});

// ---- participantSagas / participantSagaSpecs --------------------------------
test('participantSagas filter matrix', () => {
  const good = simpleParticipant();
  const saga = (over = {}) => ({ name: 's', args: 'SimpleArgs', participants: [good], ...over });
  const wrap = s => ({ structures: { sagas: [s] } });
  const names = c => participantSagas(c).map(s => s.name);
  assert.deepEqual(names(wrap(saga())), ['s']);
  assert.deepEqual(names({ sagas: [saga()] }), ['s']); // top-level fallback
  assert.deepEqual(names({ structures: {}, sagas: [saga()] }), ['s']);
  assert.deepEqual(names({ structures: { sagas: [] }, sagas: [saga()] }), []); // structures wins
  assert.deepEqual(names({}), []);
  assert.deepEqual(names({ structures: {} }), []);
  assert.deepEqual(names(wrap(saga({ args: undefined }))), []);
  assert.deepEqual(names(wrap(saga({ participants: undefined }))), []);
  assert.deepEqual(names(wrap(saga({ participants: [] }))), []);
  for (const field of ['context', 'reservation', 'entity']) {
    const part = { ...good, [field]: undefined };
    assert.deepEqual(names(wrap(saga({ participants: [part] }))), [], field);
  }
  for (const phase of ['prepare', 'confirm', 'cancel']) {
    assert.deepEqual(names(wrap(saga({ participants: [{ ...good, [phase]: undefined }] }))), [], phase);
    assert.deepEqual(names(wrap(saga({ participants: [{ ...good, [phase]: { expects: ['E'] } }] }))), [], `${phase}.command`);
    assert.deepEqual(names(wrap(saga({ participants: [{ ...good, [phase]: { command: 'C' } }] }))), [], `${phase}.expects`);
  }
  // Empty expects is still declared wiring (truthy), second participant gates.
  const emptyExpects = { ...good, prepare: { command: 'C', expects: [] } };
  assert.deepEqual(names(wrap(saga({ participants: [emptyExpects] }))), ['s']);
  assert.deepEqual(names(wrap(saga({ participants: [good, { ...good, entity: undefined }] }))), []);
});
test('participantSagaSpecs exact for verified/retry/explicit', () => {
  assert.deepEqual(participantSagaSpecs(canonicalWith(sagaA), PKG, RP), SPECS_A);
  assert.deepEqual(participantSagaSpecs(canonicalWith(sagaD), PKG, RP), SPECS_D);
  assert.deepEqual(participantSagaSpecs(canonicalWith(sagaC), PKG, RP), SPECS_C);
  assert.deepEqual(participantSagaSpecs(canonicalWith(sagaE), PKG, RP), SPECS_E);
  const odd = { ...sagaB, recovery: 'sometimes' };
  assert.equal(participantSagaSpecs(canonicalWith(odd), PKG, RP)[0].recovery, 'verified');
  assert.equal(participantSagaSpecs(canonicalWith(sagaB), PKG, RP)[0].derived, true);
  // No structures at all: aggregates/valueObjects default to empty.
  assert.deepEqual(participantSagaSpecs({ sagas: [sagaB] }, PKG, RP)[0].repos,
    [{ aggregate: 'Account', repoField: 'accountRepository', repoType: `${PKG}.application.aggregates.repository.AccountRepository` }]);
});
test('sagaBindingLines exact for verified, retry, mixed, and empty', () => {
  assert.deepEqual(sagaBindingLines(participantSagaSpecs(canonicalWith(sagaA), PKG, RP), PKG), BIND_A);
  assert.deepEqual(sagaBindingLines(participantSagaSpecs(canonicalWith(sagaD), PKG, RP), PKG), BIND_D);
  assert.deepEqual(
    sagaBindingLines([...participantSagaSpecs(canonicalWith(sagaA), PKG, RP),
      ...participantSagaSpecs(canonicalWith(sagaE), PKG, RP)], PKG), BIND_MIXED);
  const empty = { imports: [], binds: [], providers: [] };
  assert.deepEqual(sagaBindingLines(null, PKG), empty);
  assert.deepEqual(sagaBindingLines(undefined, PKG), empty);
  assert.deepEqual(sagaBindingLines([], PKG), empty);
  // Explicit + zero repos: no reconciliation binds, provider with no repo params.
  const spec = {
    flow: 'Solo', recovery: 'verified', derived: false, strictSagaPackage: RP.strictSagaPackage,
    argsType: 'com.acme.SoloArgs', repos: [],
    strictDefinitionType: 'com.acme.saga.strict.StrictSagaDefinition[SoloArgs]',
    retryDefinitionType: 'com.acme.saga.retry.RetrySagaDefinition[SoloArgs]',
  };
  const lines = sagaBindingLines([spec], PKG);
  assert.ok(!lines.imports.some(l => l.includes('Reconciliation')));
  assert.ok(lines.providers.some(l => l.includes('provideSoloStrictSagaDefinition(classicSystem: akka.actor.ActorSystem, ):')));
  assert.ok(lines.providers.some(l => l === '    SoloSagaDefinition.definition()'));
  const retryLines = sagaBindingLines([{ ...spec, recovery: 'retry', derived: true }], PKG);
  assert.ok(!retryLines.imports.some(l => l.includes('ReconcileAuthorizer')));
  assert.ok(retryLines.providers.some(l => l.includes('provideSoloRetrySagaDefinition')));
  assert.ok(!retryLines.providers.some(l => l.includes('scheduler')));
});

// ---- saga-wiring-shared ------------------------------------------------------
test('SAGA_PHASES and snake exact', () => {
  assert.deepEqual(SAGA_PHASES, [
    { key: 'prepare', strict: 'Prepare', builder: 'prepare', status: 'pending' },
    { key: 'confirm', strict: 'Commit', builder: 'commit', status: 'confirmed' },
    { key: 'cancel', strict: 'Compensate', builder: 'compensate', status: 'cancelled' },
  ]);
  assert.deepEqual(
    ['moneyTransfer', 'ABCDef', 'a1B2', 'already_snake', '', 'A', 'transfer2Out'].map(snake),
    ['money_transfer', 'abcdef', 'a1_b2', 'already_snake', '', 'a', 'transfer2_out']);
});
test('nestedRecordFormats branch matrix', () => {
  const vos = new Map([
    ['Address', vo('Address', [f('city', S), f('zip', S)])],
    ['Recipient', vo('Recipient', [f('name', S), f('address', addrT)])],
    ['Bare', { name: 'Bare' }],
  ]);
  const run = (rootTypes, valueObjects = vos, indent) =>
    nestedRecordFormats({ rootTypes, valueObjects, packageName: PKG, ...(indent ? { indent } : {}) });
  assert.deepEqual(run([recipT]), {
    imports: [
      `import ${PKG}.domain.values.Address`,
      `import ${PKG}.domain.values.Recipient`,
    ],
    lines: [
      '  private implicit val addressFormat: Format[Address] = Json.format[Address]',
      '  private implicit val recipientFormat: Format[Recipient] = Json.format[Recipient]',
    ],
  });
  // Non-records, nulls, unnamed and exact-form records emit nothing.
  assert.deepEqual(run([S, I, null, undefined, { kind: 'string', typeName: 'Named' }, { kind: 'record' }, { kind: 'record', typeName: 'Exact', exactForm: true }]),
    { imports: [], lines: [] });
  assert.deepEqual(run(null), { imports: [], lines: [] });
  assert.deepEqual(run(undefined), { imports: [], lines: [] });
  assert.deepEqual(run([]), { imports: [], lines: [] });
  // Duplicate roots dedupe; custom indent applies to every line.
  assert.deepEqual(run([recipT, recipT, addrT], vos, '    ').lines, [
    '    private implicit val addressFormat: Format[Address] = Json.format[Address]',
    '    private implicit val recipientFormat: Format[Recipient] = Json.format[Recipient]',
  ]);
  // VO without fields, and record absent from the VO map (inline fields).
  assert.deepEqual(run([{ kind: 'record', typeName: 'Bare' }]).lines,
    ['  private implicit val bareFormat: Format[Bare] = Json.format[Bare]']);
  assert.deepEqual(run([recipT], null).lines, [
    '  private implicit val addressFormat: Format[Address] = Json.format[Address]',
    '  private implicit val recipientFormat: Format[Recipient] = Json.format[Recipient]',
  ]);
  assert.deepEqual(run([{ kind: 'record', typeName: 'Inline' }], new Map()).lines,
    ['  private implicit val inlineFormat: Format[Inline] = Json.format[Inline]']);
  assert.deepEqual(run([{ kind: 'record', typeName: 'Inline', fields: { inner: addrT } }], new Map()).lines, [
    '  private implicit val addressFormat: Format[Address] = Json.format[Address]',
    '  private implicit val inlineFormat: Format[Inline] = Json.format[Inline]',
  ]);
});
test('payloadExpr / commandExpr / commandFnNames exact', () => {
  const p = {
    name: 'transferOut', context: 'TransferOut', protocol: 'AccountProtocol',
    contextVo: vo('TransferOut', [f('counterparty', S), f('amount', I)]),
    contextFrom: { counterparty: 'toAccount' },
    prepare: { command: 'ReserveTransferOut' },
    confirm: { command: 'CommitTransferOut' },
    cancel: { command: 'ReleaseTransferOut' },
  };
  assert.equal(payloadExpr(p, 'args'), 'TransferOut(counterparty = args.toAccount, amount = args.amount)');
  assert.equal(payloadExpr({ ...p, contextFrom: undefined }, 'a'),
    'TransferOut(counterparty = a.counterparty, amount = a.amount)');
  assert.equal(payloadExpr({ context: 'Ctx' }, 'a'), 'Ctx()');
  assert.equal(payloadExpr({ context: 'Ctx', contextVo: { fields: [] } }, 'a'), 'Ctx()');
  assert.equal(commandExpr(p, SAGA_PHASES[0], 'tx', 'args', 'replyTo'),
    'AccountProtocol.ReserveTransferOut(context = TxContext[TransferOut](tx, TransferOut(counterparty = args.toAccount, amount = args.amount)), replyTo = replyTo)');
  assert.equal(commandExpr(p, SAGA_PHASES[1], 'tx', 'args', 'replyTo'),
    'AccountProtocol.CommitTransferOut(context = TxContext[TransferOut](tx, TransferOut(counterparty = args.toAccount, amount = args.amount)), replyTo = replyTo)');
  assert.deepEqual([...commandFnNames([p])], [
    ['transferOut:prepare', 'reserveTransferOut'],
    ['transferOut:confirm', 'commitTransferOut'],
    ['transferOut:cancel', 'releaseTransferOut'],
  ]);
  const q = { ...p, name: 'transferIn', prepare: { command: 'ReserveTransferOut' },
    confirm: { command: 'CommitTransferIn' }, cancel: { command: 'CancelIncomingTransfer' } };
  assert.deepEqual([...commandFnNames([p, q])], [
    ['transferOut:prepare', 'transferOutReserveTransferOut'],
    ['transferOut:confirm', 'commitTransferOut'],
    ['transferOut:cancel', 'releaseTransferOut'],
    ['transferIn:prepare', 'transferInReserveTransferOut'],
    ['transferIn:confirm', 'commitTransferIn'],
    ['transferIn:cancel', 'cancelIncomingTransfer'],
  ]);
  // Same command in two phases of one participant also collides.
  const r = { ...p, confirm: { command: 'ReserveTransferOut' } };
  assert.deepEqual([...commandFnNames([r])], [
    ['transferOut:prepare', 'transferOutReserveTransferOut'],
    ['transferOut:confirm', 'transferOutReserveTransferOut'],
    ['transferOut:cancel', 'releaseTransferOut'],
  ]);
});
test('preCheckExprs / preCheckLambda exact', () => {
  assert.deepEqual(preCheckExprs({}), []);
  assert.deepEqual(preCheckExprs({ preCheck: [] }), []);
  assert.deepEqual(preCheckExprs({ preCheck: [{ positive: 'amount' }] }),
    ['Either.cond(args.amount > 0, args, "amount must be positive")']);
  assert.deepEqual(preCheckExprs({ preCheck: [{ distinct: ['a', 'b'] }] }),
    ['Either.cond(args.a != args.b, args, "a and b must differ")']);
  assert.equal(preCheckLambda({}), null);
  assert.equal(preCheckLambda({ preCheck: [] }), null);
  assert.equal(preCheckLambda({ preCheck: [{ positive: 'x' }] }),
    'args => Either.cond(args.x > 0, args, "x must be positive")');
  assert.equal(
    preCheckLambda({ preCheck: [{ positive: 'x' }, { positive: 'y' }, { distinct: ['a', 'b'] }] }),
    'args => Either.cond(args.x > 0, args, "x must be positive")\n'
    + '        .flatMap(_ => Either.cond(args.y > 0, args, "y must be positive"))\n'
    + '        .flatMap(_ => Either.cond(args.a != args.b, args, "a and b must differ"))');
});

// ---- saga-receipts helpers ---------------------------------------------------
test('receipt naming helpers exact', () => {
  const ph = { key: 'prepare' };
  assert.equal(receiptEventName({ prepare: { expects: ['A', 'B'] } }, ph), 'A');
  assert.equal(receiptEventName({ prepare: { expects: ['A'], reconcileOn: ['C', 'D'] } }, ph), 'C');
  assert.equal(receiptEventName({ prepare: { expects: ['A'], reconcileOn: [] } }, ph), 'A');
  assert.equal(receiptTypeName({ name: 'transferOut' }, { key: 'confirm' }), 'TransferOutConfirmReceipt');
  assert.equal(receiptTypeName({ name: 'auditTrail' }, { key: 'cancel' }), 'AuditTrailCancelReceipt');
  assert.equal(receiptHelperName({ name: 'transferOut' }, { key: 'cancel' }), 'TransferOutCancelReceiptHelper');
});

// ---- participant-context -----------------------------------------------------
test('participant-context type trees, slots, params, fold, dispatch exact', () => {
  const shape = {
    contextVo: 'TransferOut', reservation: 'transferOut', phase: 'prepare',
    payloadFields: [f('amount', I), f('recipient', recipT)],
  };
  const nominalIdx = { exactByName: new Map(), voByName: new Map([['Recipient', {}]]) };
  assert.deepEqual(reservationTypeTree('account', shape), {
    form: 'map',
    key: { form: 'primitive', name: 'string' },
    value: { form: 'nominal', context: 'account', name: 'TransferOut' },
  });
  assert.deepEqual(participantEventSlots('account', shape), [
    { name: 'transactionId', valueType: { form: 'primitive', name: 'string' } },
    { name: 'reservation', valueType: { form: 'nominal', context: 'account', name: 'TransferOut' } },
  ]);
  const spec = participantParamsSpec('account', shape, nominalIdx);
  assert.equal(spec[0].name, 'transactionId');
  assert.equal(spec[1].name, 'reservation');
  assert.deepEqual(spec[1].accessors.map(a => [a.name, a.path]), [['amount', 'amount'], ['recipient', 'recipient']]);
  assert.deepEqual(spec[1].valueType, { form: 'nominal', context: 'account', name: 'TransferOut' });
  const typeStub = rt => (rt.kind === 'record' ? rt.typeName : rt.kind);
  assert.equal(participantParamsDecl({ name: 'Reserve' }, shape, PKG, nominalIdx, typeStub), [
    '  final case class ReserveParams(transactionId: String, reservation: TransferOut) {',
    '    def amount: int = reservation.amount',
    '    def recipient: Recipient = reservation.recipient',
    '  }',
  ].join('\n'));
  assert.equal(participantParamsDecl({ name: 'Empty' }, { ...shape, payloadFields: [] }, PKG, nominalIdx, typeStub),
    '  final case class EmptyParams(transactionId: String, reservation: TransferOut) {\n\n  }');
  assert.deepEqual(participantReservationFoldEntry(shape, 'doc-1', '/aggregates/account'), {
    target: 'transferOut',
    valueType: 'Map[String, TransferOut]',
    expression: 'state.transferOut.updated(event.transactionId, event.reservation)',
    source: { document: 'doc-1', pointer: '/aggregates/account/transferOut' },
  });
  for (const phase of ['confirm', 'cancel']) {
    assert.equal(
      participantReservationFoldEntry({ ...shape, phase }, 'doc-1', '/agg').expression,
      'state.transferOut - event.transactionId', phase);
  }
  assert.equal(
    dispatchContextArg(shape, new Map([['transactionId', 'tx'], ['amount', 'amt'], ['recipient', 'rec']])),
    'TxContext[TransferOut](tx, TransferOut(amount = amt, recipient = rec))');
  assert.equal(
    dispatchContextArg({ ...shape, payloadFields: [] }, new Map([['transactionId', 'tx']])),
    'TxContext[TransferOut](tx, TransferOut())');
});
test('generateAllCommandRuleParams usesValues matrix exact', () => {
  const agg = { name: 'Account' };
  const shape = {
    contextVo: 'TransferOut', reservation: 'transferOut', phase: 'prepare',
    payloadFields: [f('amount', I)],
  };
  const typeStub = rt => (rt.kind === 'record' ? rt.typeName : rt.kind);
  const nominal = { exactByName: new Map([['Exact', {}]]), voByName: new Map([['Recipient', {}]]) };
  const run = (cmds, opts = {}, idx = nominal) =>
    generateAllCommandRuleParams(agg, cmds, PKG, idx, { v1ScalaTypeString: typeStub, ...opts });
  // Participant shape command: values import + params decl with accessors.
  assert.equal(run(
    [{ name: 'Reserve', parameters: [f('x', I)] }, { name: 'Plain', parameters: [f('y', S)] }, { name: 'NoParams' }],
    { aggShapes: { commands: new Map([['Reserve', shape]]) } }),
  [
    `package ${PKG}.domain.invariants.params`, '',
    `import ${PKG}.domain.values._`, '',
    'object AccountRuleParams {',
    '  final case class ReserveParams(transactionId: String, reservation: TransferOut) {',
    '    def amount: int = reservation.amount',
    '  }',
    '  final case class PlainParams(y: string)',
    '  final case class NoParamsParams()',
    '}', '',
  ].join('\n'));
  // Scalar-only, no aggShapes: no values import.
  assert.equal(run([{ name: 'Plain', parameters: [f('y', S)] }, { name: 'NoParams' }]), [
    `package ${PKG}.domain.invariants.params`, '',
    'object AccountRuleParams {',
    '  final case class PlainParams(y: string)',
    '  final case class NoParamsParams()',
    '}', '',
  ].join('\n'));
  // Nominal record param pulls the import even when aggShapes has no shape.
  const nominalOut = run([{ name: 'Plain', parameters: [f('y', recipT)] }],
    { aggShapes: { commands: new Map() } });
  assert.ok(nominalOut.includes(`import ${PKG}.domain.values._`));
  assert.ok(nominalOut.includes('  final case class PlainParams(y: Recipient)'));
  // Exact record param pulls the import.
  const exactOut = run([{ name: 'E', parameters: [f('z', { kind: 'record', typeName: 'Exact' })] }]);
  assert.ok(exactOut.includes(`import ${PKG}.domain.values._`));
  // Non-nominal record param does not.
  const plainOut = run([{ name: 'Plain', parameters: [f('y', recipT)] }], {},
    { exactByName: new Map(), voByName: new Map() });
  assert.ok(!plainOut.includes('domain.values'));
  // aggShapes present but command not a participant, scalar param: no import.
  const scalarOut = run([{ name: 'Plain', parameters: [f('y', S)] }],
    { aggShapes: { commands: new Map([['Other', shape]]) } });
  assert.ok(!scalarOut.includes('domain.values'));
  // No commands at all.
  assert.equal(run([]), [
    `package ${PKG}.domain.invariants.params`, '',
    'object AccountRuleParams {',
    '}', '',
  ].join('\n'));
});
