// Counterexample gate probes (Wave 2, Barry route): the gate must be red
// on pre-fix counterexample forms (fixture) and green on the repo.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditCounterexamples } from '../tools/check-counterexamples.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('counterexample gate', () => {
  test('repo templates are green', () => {
    const { violations } = auditCounterexamples(ROOT);
    assert.deepEqual(violations, []);
  });

  test('pre-fix counterexample forms are red', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counterexample-fixture-'));
    const tpl = path.join(dir, 'lib/v2/targets/scala-play');
    fs.mkdirSync(tpl, { recursive: true });
    fs.writeFileSync(path.join(tpl, 'bad.mjs'), [
      "const a = 'bury(e).recover { case _ => () }';",
      "const b = 'else Right(Nil)';",
      "const c = 'Accepted(Vector.empty)';",
      "const d = 'dlqSink: PolicyDlqSink = PolicyDlqSink.Noop,';",
      "const e = 'object Noop extends PolicyDlqSink { override def buryTx(): Unit = () }';",
      "const f = 'bind(classOf[AuthorizationPort]).to[AuthorizationPortImpl]';",
    ].join('\n'));
    const { violations } = auditCounterexamples(dir);
    const rules = violations.map(v => v.rule);
    for (const expected of [
      'counterexample/silent-swallow',
      'counterexample/empty-success',
      'counterexample/empty-accepted',
      'counterexample/noop-default',
      'counterexample/noop-in-production',
      'counterexample/unconditional-authz-bind',
    ]) assert.ok(rules.includes(expected), `missing ${expected}: ${rules.join(',')}`);
  });

  test('fail-closed NoopStages shape is allowed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counterexample-ok-'));
    const tpl = path.join(dir, 'lib/v2/targets/scala-play');
    fs.mkdirSync(tpl, { recursive: true });
    fs.writeFileSync(path.join(tpl, 'ok.mjs'), [
      "const a = 'object NoopStages extends Stages { def run() = Future.failed(new IllegalStateException(\"not wired\")) }';",
      "const b = 'Accepted(Vector.empty, Disposition.AlreadyApplied)';",
    ].join('\n'));
    assert.deepEqual(auditCounterexamples(dir).violations, []);
  });
});
