// Build the nested-record fixture truth from the sample truth: same
// aggregate and participants, but args/context carry a nested
// recipient record three levels deep
// (Recipient{address: Address{geo: GeoPoint}}). The transferOut
// prepare receipt declares the recipient whole; reconciliation
// columns extract recipient.name and recipient.address.city by path,
// and the remaining receipts mirror those paths by default.
// Usage: node patch-truth.mjs <truthDir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const [truthDir] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const model = parse(fs.readFileSync(
  path.join(here, '..', 'truth', 'structures', 'model.yaml'), 'utf8'));

model.valueObjects.push(
  { name: 'GeoPoint', fields: [{ latitude: 'Decimal' }, { longitude: 'Decimal' }] },
  { name: 'Address', fields: [{ city: 'String' }, { postcode: 'String' }, { geo: 'GeoPoint' }] },
  // A field literally named `name` uses the quoted string form:
  // `- name: String` would parse as a field spec named "String".
  { name: 'Recipient', fields: ['name: String', { phone: 'String' }, { address: 'Address' }] },
);
for (const vo of model.valueObjects) {
  if (['TransferOut', 'RecordIncoming', 'MoneyTransferArgs'].includes(vo.name)) {
    vo.fields.push({ recipient: 'Recipient' });
  }
}
for (const agg of model.aggregates) {
  for (const cmd of agg.commands) cmd.parameters.push({ recipient: 'Recipient' });
  for (const ev of agg.events) ev.fields.push({ recipient: 'Recipient' });
}
const saga = model.sagas.find(s => s.name === 'moneyTransfer');
const transferOut = saga.participants.find(p => p.name === 'transferOut');
transferOut.prepare.receipt = { fields: ['amount', 'recipient'] };
saga.reconciliation.columns.push(
  { name: 'recipientName', from: 'recipient.name' },
  { name: 'recipientCity', from: 'recipient.address.city' },
);
fs.mkdirSync(path.join(truthDir, 'structures'), { recursive: true });
fs.writeFileSync(path.join(truthDir, 'structures', 'model.yaml'), stringify(model, { lineWidth: 0 }));
console.log(`nested fixture truth -> ${truthDir}`);
