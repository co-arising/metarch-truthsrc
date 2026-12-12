// Saga args/context nested record probes (Barry 2026-12-12): args and
// context payload fields may be nested value-object records to any
// depth (recipient: Recipient{address: Address{geo: GeoPoint}}).
// Receipt fields take a nested field whole (recipient) or extract a
// leaf by path (recipient.name); reconciliation business columns
// extract a scalar leaf by path (from: recipient.address.city) and a
// whole record column fails closed. Collections, Map, Optional,
// exact-type records and recursive self-reference stay fail-closed.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { emitV1OrchestrationSuite } from '../lib/v2/targets/scala-play/orchestration.mjs';
import { emitV1BlockC } from '../lib/v2/targets/scala-play/block-c-persistence.mjs';
import { scalaStrictCodegenPlugin } from '../lib/v2/targets/scala-play/scala-domain.mjs';

function project(mutate = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-nested-'));
  fs.mkdirSync(path.join(dir, 'structures'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'behaviors/domain'), { recursive: true });
  const model = {
    recipientFields: '      - "name: String"\n      - phone: String\n      - address: Address\n',
    argsRecipient: '      - recipient: Recipient\n',
    contextRecipient: '      - recipient: Recipient\n',
    flatRecipient: '          - recipient: Recipient\n',
    entityOut: 'fromAccount',
    contextFromOut: '{ counterparty: toAccount }',
    contextFromIn: '{ counterparty: fromAccount }',
    prepareReceipt: ', receipt: { fields: [amount, recipient] }',
    recoveryLine: '',
    resilienceLine: '    resilience: { timeoutPerAttemptSeconds: 5 }\n',
    reconciliation: '    reconciliation:\n      columns:\n'
      + '        - { name: amount, from: amount }\n'
      + '        - { name: recipientName, from: recipient.name }\n'
      + '        - { name: recipientCity, from: recipient.address.city }\n',
    extraValueObjects: '',
    exactTypes: '',
  };
  mutate(model);
  const flat = '          - transactionId: String\n          - counterparty: String\n'
    + '          - amount: Int\n          - orderRef: String\n' + model.flatRecipient;
  const cmd = (name, event) => `      - name: ${name}\n        parameters:\n${flat}        produces: [${event}]\n`;
  const ev = name => `      - name: ${name}\n        fields:\n${flat}`;
  fs.writeFileSync(path.join(dir, 'structures/model.yaml'), `
system: transfer
context: account
${model.exactTypes}valueObjects:
  - name: GeoPoint
    fields:
      - latitude: Decimal
      - longitude: Decimal
  - name: Address
    fields:
      - city: String
      - postcode: String
      - geo: GeoPoint
  - name: Recipient
    fields:
${model.recipientFields}  - name: TransferOut
    fields:
      - counterparty: String
      - amount: Int
      - orderRef: String
${model.contextRecipient}  - name: RecordIncoming
    fields:
      - counterparty: String
      - amount: Int
      - orderRef: String
${model.contextRecipient}  - name: MoneyTransferArgs
    fields:
      - fromAccount: String
      - toAccount: String
      - amount: Int
      - orderRef: String
${model.argsRecipient}${model.extraValueObjects}aggregates:
  - name: Account
    aliases: [account, state]
    stateFields:
      - name: balance
        type: Int
        default: 1000
      - name: transferOut
        type: Map[String, TransferOut]
      - name: transferIn
        type: Map[String, RecordIncoming]
    commands:
${cmd('ReserveTransferOut', 'TransferOutReserved')}${cmd('CommitTransferOut', 'TransferOutCommitted')}${cmd('ReleaseTransferOut', 'TransferOutReleased')}${cmd('RecordIncomingTransfer', 'TransferInRecorded')}${cmd('CommitTransferIn', 'TransferInCommitted')}${cmd('CancelIncomingTransfer', 'TransferInCancelled')}    events:
${ev('TransferOutReserved')}${ev('TransferOutCommitted')}${ev('TransferOutReleased')}${ev('TransferInRecorded')}${ev('TransferInCommitted')}${ev('TransferInCancelled')}sagas:
  - name: moneyTransfer
    version: 1
    args: MoneyTransferArgs
    participants:
      - name: transferOut
        aggregate: Account
        context: TransferOut
        reservation: transferOut
        direction: out
        entity: ${model.entityOut}
        contextFrom: ${model.contextFromOut}
        prepare: { command: ReserveTransferOut, expects: [TransferOutReserved]${model.prepareReceipt} }
        confirm: { command: CommitTransferOut, expects: [TransferOutCommitted] }
        cancel: { command: ReleaseTransferOut, expects: [TransferOutReleased] }
      - name: transferIn
        aggregate: Account
        context: RecordIncoming
        reservation: transferIn
        direction: in
        entity: toAccount
        contextFrom: ${model.contextFromIn}
        prepare: { command: RecordIncomingTransfer, expects: [TransferInRecorded] }
        confirm: { command: CommitTransferIn, expects: [TransferInCommitted] }
        cancel: { command: CancelIncomingTransfer, expects: [TransferInCancelled] }
    preCheck:
      - positive: amount
      - distinct: [fromAccount, toAccount]
    onResult: TransferCompleted
${model.recoveryLine}${model.resilienceLine}${model.reconciliation}`);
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
    'reserve.ears': slice('ReserveTransferOut', 'TransferOutReserved',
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

function compile(dir) {
  return compileCanonicalV2({
    structuresDir: path.join(dir, 'structures'),
    specsPath: path.join(dir, 'behaviors'),
    strictLineage: false,
  });
}
const codes = res => res.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
function withProject(mutate, fn) {
  const dir = project(mutate);
  try { return fn(compile(dir)); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function generated(mutate = () => {}) {
  return withProject(mutate, res => {
    assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
    const files = {
      ...emitV1OrchestrationSuite(res.canonical, { packageName: 'example.transfer' }).files,
      ...emitV1BlockC(res.canonical, { packageName: 'example.transfer' }).files,
    };
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-nested-gen-'));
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

describe('saga nested record args/context (Barry 2026-12-12)', () => {
  test('nested record three levels deep compiles; lineage holds by recursive type', () => {
    withProject(() => {}, res => {
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics, null, 1));
    });
  });

  test('args codec generates nested formats innermost-first; command carries recipient whole', () => {
    const files = generated();
    const def = find(files, 'MoneyTransferSagaDefinition.scala');
    assert.ok(def);
    const geo = def.indexOf('Format[GeoPoint]');
    const addr = def.indexOf('Format[Address]');
    const recip = def.indexOf('Format[Recipient]');
    const args = def.indexOf('Format[MoneyTransferArgs]');
    assert.ok(geo >= 0 && geo < addr && addr < recip && recip < args, def.slice(0, 3000));
    assert.match(def, /recipient = args\.recipient/);
    assert.doesNotMatch(def, /context\.payload\./);
  });

  test('receipt takes nested field whole when declared, extracts leaf paths by default', () => {
    const files = generated();
    const receipts = find(files, 'MoneyTransferReceipts.scala');
    assert.ok(receipts);
    // declared narrowing on transferOut prepare: whole Recipient
    assert.match(receipts, /recipient: Option\[Recipient\]/);
    assert.match(receipts, /recipient = Some\(presentTransferOutReserved\.head\.reservation\.recipient\)/);
    assert.match(receipts, /recipient = reservation\.map\(_\.recipient\)/);
    // default phases mirror reconciliation columns as leaf paths
    assert.match(receipts, /recipientName: Option\[String\]/);
    assert.match(receipts, /recipientAddressCity: Option\[String\]/);
    assert.match(receipts, /\.reservation\.recipient\.name\)/);
    assert.match(receipts, /\.reservation\.recipient\.address\.city\)/);
    assert.match(receipts, /reservation\.map\(_\.recipient\.address\.city\)/);
    // nested formats for the receipt codec, innermost first
    const geo = receipts.indexOf('Format[GeoPoint]');
    const recip = receipts.indexOf('Format[Recipient]');
    assert.ok(geo >= 0 && geo < recip, receipts.slice(0, 2000));
  });

  test('reconciliation columns extract scalar leaves by path', () => {
    const files = generated();
    const rec = find(files, 'MoneyTransferReconciliation.scala');
    assert.ok(rec);
    assert.match(rec, /recipientName: String/);
    assert.match(rec, /recipientCity: String/);
    assert.match(rec, /recipient_name VARCHAR\(512\) NOT NULL/);
    assert.match(rec, /recipientName = e\.reservation\.recipient\.name/);
    assert.match(rec, /recipientCity = e\.reservation\.recipient\.address\.city/);
    const impl = find(files, 'MoneyTransferReconciliationRepositoryImpl.scala');
    assert.match(impl, /recipient_name/);
    assert.match(impl, /recipient_city/);
  });

  test('proto/journal: nested PO messages and converters, event PO carries recipient PO', () => {
    const files = generated();
    const proto = Object.entries(files).filter(([k]) => k.endsWith('.proto')).map(([, v]) => v).join('\n');
    assert.match(proto, /message RecipientPO \{/);
    assert.match(proto, /message AddressPO \{/);
    assert.match(proto, /message GeoPointPO \{/);
    assert.match(proto, /RecipientPO recipient = \d+;/);
    assert.doesNotMatch(proto, /TxContextPO/);
    const conv = Object.entries(files)
      .filter(([k]) => k.endsWith('ProtoConverters.scala')).map(([, v]) => v).join('\n');
    assert.match(conv, /encodeRecipientPO/);
    assert.match(conv, /decodeRecipientPO/);
    assert.match(conv, /recipient = value\.reservation\.recipient|recipient = Some\(encodeRecipientPO\(value\.reservation\.recipient\)\)/);
    const accountConv = find(files, 'AccountProtoConverters.scala');
    assert.match(accountConv, /recipient = value\.recipient/);
    assert.doesNotMatch(accountConv, /recipient = decodeRecipientPO/);
    const values = find(files, 'Recipient.scala');
    assert.match(values, /final case class Recipient\(name: String, phone: String, address: Address\)/);
    const params = find(files, 'AccountRuleParams.scala');
    assert.match(params, /def recipient: Recipient = reservation\.recipient/);
    assert.doesNotMatch(params, /TxContext/);
  });

  test('contextFrom may extract the nested record from an args path', () => {
    const files = generated(m => {
      m.argsRecipient = '      - party: Party\n';
      m.extraValueObjects = '  - name: Party\n    fields:\n      - recipient: Recipient\n';
      m.contextFromOut = '{ counterparty: toAccount, recipient: party.recipient }';
      m.contextFromIn = '{ counterparty: fromAccount, recipient: party.recipient }';
    });
    const def = find(files, 'MoneyTransferSagaDefinition.scala');
    assert.match(def, /recipient = args\.party\.recipient/);
    assert.match(def, /Format\[Party\]/);
  });

  test('retry mode args codec also generates nested formats', () => {
    const files = generated(m => {
      m.recoveryLine = '    recovery: retry\n';
      m.resilienceLine = '    resilience: { maxRetries: 3, timeoutPerAttemptSeconds: 5, backoff: { fixedSeconds: 1 } }\n';
      m.prepareReceipt = '';
    });
    const def = find(files, 'MoneyTransferSagaDefinition.scala');
    assert.match(def, /RetrySagaDefinition/);
    const recip = def.indexOf('Format[Recipient]');
    const args = def.indexOf('Format[MoneyTransferArgs]');
    assert.ok(recip >= 0 && recip < args, def.slice(0, 3000));
    assert.equal(find(files, 'MoneyTransferReceipts.scala'), undefined);
  });

  test('collection, Map and Optional fields stay fail-closed, nested included', () => {
    for (const bad of ['Seq[String]', 'Map[String, String]', 'Optional[String]']) {
      withProject(m => {
        m.recipientFields = `      - "name: String"\n      - tags: ${bad}\n      - address: Address\n`;
      }, res => {
        assert.equal(res.passed, false, bad);
        assert.ok(codes(res).includes('V2_SAGA_ARGS_FIELD_UNSUPPORTED'),
          `${bad}: ${codes(res).join(',')}`);
        const msg = res.diagnostics.map(d => d.message).join('\n');
        assert.match(msg, /recipient\.tags/, msg);
      });
    }
  });

  test('recursive self-reference fails closed instead of crashing the loader', () => {
    withProject(m => {
      m.recipientFields = '      - "name: String"\n      - friend: Recipient\n      - address: Address\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_ARGS_FIELD_UNSUPPORTED'), codes(res).join(','));
      assert.match(res.diagnostics.map(d => d.message).join('\n'), /recursive|cyclic/i);
    });
  });

  test('whole-record reconciliation column fails closed with path guidance', () => {
    withProject(m => {
      m.reconciliation = '    reconciliation:\n      columns:\n'
        + '        - { name: recipient, from: recipient }\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_RECONCILIATION_COLUMN_UNSUPPORTED'),
        codes(res).join(','));
      assert.match(res.diagnostics.map(d => d.message).join('\n'), /recipient\.name|path/);
    });
  });

  test('unknown receipt path and non-string entity fail closed', () => {
    withProject(m => {
      m.prepareReceipt = ', receipt: { fields: [recipient.nickname] }';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_RECEIPT_FIELD_UNKNOWN'), codes(res).join(','));
    });
    withProject(m => { m.entityOut = 'recipient'; }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_INCOMPLETE'), codes(res).join(','));
    });
  });

  test('exact-type record field stays fail-closed (not a plain record)', () => {
    withProject(m => {
      m.exactTypes = 'exactTypes:\n  - name: Money\n    form: unit-decimal\n    scale: 2\n';
      m.recipientFields = '      - "name: String"\n      - fee: Money\n      - address: Address\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_ARGS_FIELD_UNSUPPORTED'), codes(res).join(','));
      assert.match(res.diagnostics.map(d => d.message).join('\n'), /recipient\.fee.*exact type/);
    });
  });

  test('nested lineage drift between context and command fails compile', () => {
    withProject(m => {
      m.flatRecipient = '          - recipient: OtherRecipient\n';
      m.extraValueObjects = '  - name: OtherRecipient\n    fields:\n'
        + '      - "name: String"\n      - phone: String\n      - address: Address\n';
    }, res => {
      assert.equal(res.passed, false);
      assert.ok(codes(res).includes('V2_SAGA_PARTICIPANT_CONTEXT_LINEAGE'), codes(res).join(','));
    });
  });
});
