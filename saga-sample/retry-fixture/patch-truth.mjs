// Build the retry fixture truth from the sample truth: same aggregate,
// same participants, only the recovery mode declaration changes (plus
// participant order for the terminal-compensate scenario, so a
// confirmed prepare exists to compensate). Usage:
//   node patch-truth.mjs <unknown-retry|terminal-compensate|single-step-admin> <truthDir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const [variant, truthDir] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const model = parse(fs.readFileSync(
  path.join(here, '..', 'truth', 'structures', 'model.yaml'), 'utf8'));
const saga = model.sagas.find(s => s.name === 'moneyTransfer');
saga.recovery = 'retry';
if (variant === 'terminal-compensate') {
  saga.participants = [...saga.participants].reverse();
  saga.resilience = { maxRetries: 3, timeoutPerAttemptSeconds: 5, backoff: { fixedSeconds: 1 } };
  saga.errorRules = { nonRetryable: ['INSUFFICIENT_BALANCE'] };
} else if (variant === 'single-step-admin') {
  saga.resilience = { maxRetries: 0, timeoutPerAttemptSeconds: 5, backoff: { fixedSeconds: 1 } };
  saga.errorRules = { nonRetryable: ['BAD_AMOUNT'] };
} else {
  saga.resilience = { maxRetries: 10, timeoutPerAttemptSeconds: 5, backoff: { fixedSeconds: 2 } };
  saga.errorRules = { nonRetryable: ['BAD_AMOUNT'] };
}
fs.mkdirSync(path.join(truthDir, 'structures'), { recursive: true });
fs.writeFileSync(path.join(truthDir, 'structures', 'model.yaml'), stringify(model, { lineWidth: 0 }));
console.log(`retry fixture truth (${variant}) -> ${truthDir}`);
