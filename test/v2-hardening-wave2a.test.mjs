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

describe('H-02 rules fail-closed (common Decision contract)', () => {
  test('uncovered state combination returns Left UNCOVERED_STATE, not default event', () => {
    const src = renderedRules();
    assert.match(src, /else if \(state\.status == "set" && !state\.deleted\) \(SalaryPlanAxioms\.checkAfter\(state, List\(PlanDeleted\(p\.today\)\)\)\)\.map\(events => Decision\.fromEvents\(events\)\)/);
    assert.match(src, /else Left\(iMadzError\("UNCOVERED_STATE"/);
    assert.ok(!/else Right\(List\(/.test(src), `unguarded else emits default event:\n${src}`);
  });

  test('emit branch carries @knowledge rule id', () => {
    const src = renderedRules();
    const emitIdx = src.indexOf('DELETE_OK');
    assert.ok(emitIdx >= 0, 'emit rule id missing from generated rules');
    assert.ok(src.slice(0, emitIdx).includes('@knowledge'), 'emit branch lacks @knowledge anchor');
    assert.ok(emitIdx < src.indexOf('checkAfter(state, List(PlanDeleted'), '@knowledge must precede emit branch');
  });

  test('succeed-empty is Decision.AlreadyApplied, not Right(Nil)', () => {
    const src = renderedRules();
    assert.match(src, /succeed-empty: Decision\.AlreadyApplied/);
    assert.match(src, /Right\(Decision\.AlreadyApplied\(/);
    assert.ok(!src.includes('Right(Nil)'));
    assert.ok(!src.includes('AlreadyApplied(undefined)'));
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

import { renderProtocolLayerFiles } from '../lib/v2/targets/scala-play/families/protocol-layer.mjs';
import { renderAggregateLayerFiles } from '../lib/v2/targets/scala-play/families/aggregate-layer.mjs';

const protocolInput = () => ({
  schemaVersion: 'truthsrc.protocol-layer-input/v1',
  packages: [{ context: 'core', package: 'example.core' }],
  aggregates: [{
    context: 'core', name: 'SalaryPlan',
    source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan' },
    commands: [{
      name: 'DeletePlan',
      source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan/commands/DeletePlan' },
      parameters: [{ name: 'today', valueType: { form: 'primitive', name: 'integer' } }],
    }],
    hosts: [], externalProducers: [],
  }],
});

const aggregateInput = () => ({
  schemaVersion: 'truthsrc.aggregate-layer-input/v1',
  packages: [{ context: 'core', package: 'example.core' }],
  aggregates: [{
    context: 'core', name: 'SalaryPlan',
    source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan' },
    commands: [{
      name: 'DeletePlan',
      source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan/commands/DeletePlan' },
    }],
    externalProducers: [],
  }],
});

describe('H-03 success reply carries real events + disposition', () => {
  test('generated Behaviors replies Accepted(events, Applied), empty only for AlreadyApplied', () => {
    const behaviors = renderAggregateLayerFiles(aggregateInput())
      .find(f => f.path.endsWith('SalaryPlanBehaviors.scala')).content;
    assert.match(behaviors, /Accepted\(events\.toVector, Disposition\.Applied\)/);
    const behaviorLines = behaviors.split('\n');
    behaviorLines.forEach((line, i) => {
      if (line.includes('Accepted(Vector.empty')) {
        assert.match(line, /Disposition\.AlreadyApplied/,
          `empty success reply without AlreadyApplied disposition: ${line}`);
        assert.match(behaviorLines[i - 1] ?? '', /Decision\.AlreadyApplied/,
          `unconditional empty success reply: ${line}`);
      }
    });
    assert.match(behaviors, /checkEventPostconditions\(events\)/);
  });

  test('CommandHelpers template no longer hardcodes Accepted(Vector.empty)', () => {
    const helpers = renderProtocolLayerFiles(protocolInput())
      .find(f => f.path.endsWith('SalaryPlanCommandHelpers.scala')).content;
    assert.ok(!helpers.includes('Accepted(Vector.empty)'),
      `helper still lies about events:\n${helpers}`);
    assert.match(helpers, /SUCCESS_REPLY_EVENTS_UNAVAILABLE/);
    assert.ok(!helpers.includes('throw new'), 'application layer must not throw');
    const template = read('lib/v2/targets/scala-play/families/protocol-layer.mjs');
    assert.ok(!template.includes('Accepted(Vector.empty)'),
      'protocol-layer template still contains hardcoded Accepted(Vector.empty)');
  });

  test('scan gate: no unconditional Accepted(Vector.empty) in reply templates', () => {
    for (const rel of [
      'lib/v2/targets/scala-play/families/protocol-layer.mjs',
      'lib/v2/targets/scala-play/families/aggregate-layer.mjs',
    ]) {
      const lines = read(rel).split('\n');
      lines.forEach((line, i) => {
        if (line.includes('Accepted(Vector.empty)') && !line.trim().startsWith('//')) {
          assert.match(lines[i - 1] ?? '', /Decision\.AlreadyApplied|Disposition\.AlreadyApplied/,
            `${rel}: unconditional empty reply: ${line.trim()}`);
        }
      });
    }
  });
});

describe('H-11 axioms executed on write path before persist (Either channel)', () => {
  test('generated single-branch rule checks axioms after emit, before returning events', () => {
    const src = renderedRules();
    assert.match(src, /SalaryPlanAxioms\.checkAfter\(state,/);
    assert.match(src, /import example\.core\.domain\.entities\.SalaryPlanAxioms/);
  });

  test('Axioms template generates checkAfter rejecting new violations via Left', () => {
    const src = read('lib/v2/targets/scala-play/scala-domain.mjs');
    assert.match(src, /def checkAfter\(state: State, events: List\[Event\]\): Either\[iMadzError, List\[Event\]\]/);
    assert.match(src, /AXIOM_VIOLATED/);
    // Pre-existing (stock) violations must not freeze the aggregate:
    // only violations introduced by these events block the write.
    assert.match(src, /checkAxioms\(state\)/);
    assert.match(src, /introduced/);
  });

  test('multi-branch and host-delegated rules also route through checkAfter', () => {
    // Host-delegated rule rendering lives in saga-phase-guards.mjs
    // (L2 guard + cloze decide entry, Barry 2026-12-12).
    const src = read('lib/v2/targets/scala-play/scala-domain.mjs')
      + read('lib/v2/saga-phase-guards.mjs');
    const callSites = src.match(/Axioms\.checkAfter\(state,/g) ?? [];
    assert.ok(callSites.length >= 2,
      `expected multi-branch + host checkAfter call sites, got ${callSites.length}`);
    assert.match(src, /\.flatMap\(events => .*Axioms\.checkAfter\(state, events\)\)/);
  });

  test('external ingress events are axiom-checked before persist', () => {
    const input = aggregateInput();
    input.aggregates[0].externalProducers = [{
      id: 'salary-feed',
      outputType: { form: 'primitive', name: 'string' },
      source: { document: 'demo/core', pointer: '/aggregates/SalaryPlan/externalProducers/salary-feed' },
    }];
    const behaviors = renderAggregateLayerFiles(input)
      .find(f => f.path.endsWith('SalaryPlanBehaviors.scala')).content;
    assert.match(behaviors, /SalaryPlanAxioms\.checkAfter\(state, List\(event\)\)/);
    assert.match(behaviors, /case Left\(error\) => Effect\.reply\(replyTo\)\(Refused\(error\)\)/);
  });

  test('postgres write authority rejects axiom violations without require', () => {
    const src = read('lib/v2/targets/scala-play/postgres-authority.mjs');
    assert.ok(!src.includes('require(${name}Axioms.checkAxioms'),
      'postgres authority still uses require for axioms');
    assert.match(src, /Axioms\.checkAfter\(state, events\)/);
  });

  test('call-site count gate: every generated rule path references checkAfter', () => {
    const family = read('lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs');
    assert.match(family, /Axioms\.checkAfter\(state,/);
    const behaviors = renderAggregateLayerFiles(aggregateInput())
      .find(f => f.path.endsWith('SalaryPlanBehaviors.scala')).content;
    // Execution path goes through the rule, which now axiom-checks (above);
    // postconditions remain checked in Behaviors pre-persist.
    assert.match(behaviors, /checkEventPostconditions\(events\)/);
  });
});

describe("H-02/H-03 common Decision contract wiring (Barry approved common change)", () => {
  test("generated rules are DecisionInvariantRule with decide returning Emit/AlreadyApplied/Left", () => {
    const src = renderedRules();
    assert.match(src, /extends DecisionInvariantRule\[Event, State,/);
    assert.match(src, /override def decide\(state: State, p: DeletePlanParams\): Either\[iMadzError, Decision\[Event\]\]/);
    assert.match(src, /Decision\.AlreadyApplied\(/);
    assert.match(src, /Decision\.fromEvents|Decision\.Emit\(/);
    assert.ok(!src.includes("Right(Nil)"), "succeed-empty must be AlreadyApplied, not Right(Nil)");
  });
  test("Behaviors branches on Decision and stamps disposition on Accepted", () => {
    const behaviors = renderAggregateLayerFiles(aggregateInput())
      .find(f => f.path.endsWith("SalaryPlanBehaviors.scala")).content;
    assert.match(behaviors, /\.decide\(state,/);
    assert.match(behaviors, /Decision\.AlreadyApplied/);
    assert.match(behaviors, /Accepted\(Vector\.empty, Disposition\.AlreadyApplied\)/);
    assert.match(behaviors, /Accepted\(events\.toVector, Disposition\.Applied\)/);
  });
  test("Protocol Accepted carries disposition and commands carry optional CommandMeta", () => {
    const files = renderProtocolLayerFiles(protocolInput());
    const protocol = files.find(f => f.path.endsWith("SalaryPlanProtocol.scala")).content;
    assert.match(protocol, /final case class Accepted\(events: Vector\[Event\], disposition: Disposition = Disposition\.Applied\)/);
    assert.match(protocol, /meta: Option\[CommandMeta\] = None/);
    const helpers = files.find(f => f.path.endsWith("SalaryPlanCommandHelpers.scala")).content;
    assert.match(helpers, /createDispositionReply/);
  });
});
