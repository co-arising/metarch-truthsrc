// Hardening Wave 2 group A permanent regression probes (H-02/H-03/H-11).
// Each probe was verified RED before its fix, GREEN after (see commit messages).
// This file matches test/v2-*.test.mjs, so it is in the npm test / test:v2
// must-run path (Ring 1 static scans + generated-code assertions).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { renderInvariantRuleFiles } from '../lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const rulesInput = () => ({
  schemaVersion: 'truthsrc.aggregate-invariant-rules-input/v1',
  packages: [{ context: 'core', package: 'example.core' }],
  aggregates: [{
    context: 'core',
    aggregate: 'SalaryPlan',
    package: 'example.core',
    name: 'SalaryPlan',
    source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan' },
    commands: [{
      command: 'DeletePlan',
      source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan/commands/DeletePlan' },
      parameters: [{ name: 'today', valueType: { form: 'primitive', name: 'integer' } }],
      guards: [
        {
          source: { document: 'demo/core', pointer: '/behaviors/SalaryPlan.DeletePlan/rules/DELETE_NO_PLAN' },
          text: '!(state.status == "unset")',
          outcome: { kind: 'reject', code: 'DELETE_NO_PLAN', message: 'no salary plan to delete' },
        },
        {
          source: { document: 'demo/core', pointer: '/behaviors/SalaryPlan.DeletePlan/rules/DELETE_ALREADY_DELETED' },
          text: '!(state.deleted)',
          outcome: { kind: 'succeed-empty' },
        },
      ],
      // Emit rule guard from truth: only a set, not-yet-deleted plan may emit.
      // Combinations outside reject/succeed-empty/emit are UNCOVERED and must
      // fail closed (Left), never fall through to the default event.
      emitGuard: {
        source: { document: 'demo/core', pointer: '/behaviors/SalaryPlan.DeletePlan/rules/DELETE_OK' },
        text: 'state.status == "set" && !state.deleted',
      },
      events: [{
        name: 'PlanDeleted',
        slots: [{ producer: { op: 'ref', scope: 'parameter', name: 'today' } }],
      }],
    }],
  }],
});

const renderedRules = () => renderInvariantRuleFiles(rulesInput())
  .find(f => f.path.endsWith('SalaryPlanRules.scala')).content;

describe('H-02 rules fail-closed (no common Decision dependency)', () => {
  test('uncovered state combination returns Left UNCOVERED_STATE, not default event', () => {
    const src = renderedRules();
    assert.match(src, /else if \(state\.status == "set" && !state\.deleted\) Right\(List\(PlanDeleted\(p\.today\)\)\)/);
    assert.match(src, /else Left\(iMadzError\("UNCOVERED_STATE"/);
    assert.ok(!/else Right\(List\(/.test(src), `unguarded else emits default event:\n${src}`);
  });

  test('emit branch carries @knowledge rule id', () => {
    const src = renderedRules();
    const emitIdx = src.indexOf('DELETE_OK');
    assert.ok(emitIdx >= 0, 'emit rule id missing from generated rules');
    assert.ok(src.slice(0, emitIdx).includes('@knowledge'), 'emit branch lacks @knowledge anchor');
    assert.ok(emitIdx < src.indexOf('Right(List(PlanDeleted'), '@knowledge must precede emit branch');
  });

  test('Right(Nil) succeed-empty is explicitly marked already-applied/idempotent', () => {
    const src = renderedRules();
    assert.match(src, /succeed-empty \(already-applied\/idempotent\)/);
    assert.match(src, /Right\(Nil\)/);
  });

  test('multi-branch template does not discard last rule guard into else outcome', () => {
    const src = read('lib/v2/targets/scala-play/scala-domain.mjs');
    assert.ok(!src.includes('else ${outcomeExpr}'),
      'multi-branch last rule guard still discarded (fail-open else)');
    assert.match(src, /UNCOVERED_STATE/);
  });

  test('single-branch derivation carries emit guard into rules input', () => {
    const src = read('lib/v2/targets/scala-play/scala-domain.mjs');
    assert.match(src, /emitGuard/);
  });
});
