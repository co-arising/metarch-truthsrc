import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkEventUpcasterCompatibility,
  detectEventEvolutions,
} from '../lib/v2/proto-compat.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TOOL = join(REPO_ROOT, 'tools', 'check-proto-compat.mjs');

const V1_PROTO = {
  'events.proto': `
syntax = "proto3";
message AccountStatePO {
  int64 balance = 1;
}
message IntBoxPO {
  int64 value = 1;
}
message CreditedPO {
  int64 amt = 1;
  string legacyCode = 2;
}
message LegacyClosedEvent {
  string reason = 1;
}
`,
};

const V2_EVOLVED_PROTO = {
  'events.proto': `
syntax = "proto3";
message AccountStatePO {
  string balance = 1;
}
message IntBoxPO {
  string value = 1;
}
message CreditedPO {
  string amt = 1;
  string note = 3;
  optional string optMemo = 4;
}
message AccountClosedEvent {
  string reason = 1;
}
`,
};

describe('U15 Event-Store Upcaster Semantic Compatibility Gate (OPT-Y3)', () => {
  it('detects persisted event removals, field removals, type/cardinality changes, and opt-in additive fields while skipping StatePO/BoxPO', () => {
    const defaultEvs = detectEventEvolutions(V1_PROTO, V2_EVOLVED_PROTO);
    assert.equal(defaultEvs.some(e => e.event === 'AccountStatePO'), false);
    assert.equal(defaultEvs.some(e => e.event === 'IntBoxPO'), false);

    const kinds = defaultEvs.map(e => `${e.event}:${e.evolutionKind}:${e.field ?? ''}`);
    assert.ok(kinds.includes('CreditedPO:field-type-changed:amt'));
    assert.ok(kinds.includes('CreditedPO:field-removed:legacyCode'));
    assert.ok(kinds.includes('LegacyClosedEvent:event-removed-or-renamed:'));
    assert.equal(kinds.some(k => k.includes('field-added')), false);

    const withAdditive = detectEventEvolutions(V1_PROTO, V2_EVOLVED_PROTO, { includeAdditive: true });
    assert.ok(withAdditive.some(e => e.event === 'CreditedPO' && e.evolutionKind === 'field-added' && e.field === 'note'));
    // optional fields never require upcasters
    assert.equal(withAdditive.some(e => e.field === 'optMemo'), false);
  });

  it('enforces UPCASTER_MISSING, UPCASTER_MISSING_REPLAY_FIXTURE, UPCASTER_FIXTURE_INVALID, and UPCASTER_REPLAY_SCHEMA_MISMATCH', () => {
    // 1. Missing upcasters fails closed for both evolved events
    const missing = checkEventUpcasterCompatibility(V1_PROTO, V2_EVOLVED_PROTO);
    assert.equal(missing.compatible, false);
    assert.equal(missing.evolutionCount, 3);
    assert.equal(missing.upcastersRegistered, 0);
    assert.equal(missing.violations.length, 2);
    assert.ok(missing.violations.every(v => v.code === 'UPCASTER_MISSING_FOR_EVENT_EVOLUTION'));

    // 2. Empty replayFixtures + missing upcasterRef + invalid fixture payloads + unknown schema fields
    const invalid = checkEventUpcasterCompatibility(V1_PROTO, V2_EVOLVED_PROTO, {
      upcasters: [
        null,
        {
          event: 'CreditedPO',
          upcasterRef: 'handwritten/CreditedUpcaster.scala',
          replayFixtures: [
            { name: 'bad-payload', legacyPayload: 'not-obj', expectedUpcastPayload: [] },
            { name: 'bad-field', legacyPayload: { amt: 10 }, expectedUpcastPayload: { amt: '10', nonexistentField: true } },
          ],
        },
        {
          event: 'LegacyClosedEvent',
          targetEvent: 'AccountClosedEvent',
          upcasterRef: '',
          replayFixtures: [],
        },
      ],
    });
    assert.equal(invalid.compatible, false);
    assert.equal(invalid.upcastersRegistered, 2);
    const codes = invalid.violations.map(v => v.code);
    assert.ok(codes.includes('UPCASTER_FIXTURE_INVALID'));
    assert.ok(codes.includes('UPCASTER_REPLAY_SCHEMA_MISMATCH'));
    assert.ok(codes.includes('UPCASTER_MISSING_REPLAY_FIXTURE'));

    // 3. Complete valid upcasters & replay fixtures pass cleanly
    const valid = checkEventUpcasterCompatibility(V1_PROTO, V2_EVOLVED_PROTO, {
      upcasters: [
        {
          event: 'CreditedPO',
          upcasterRef: 'handwritten/CreditedUpcaster.scala',
          replayFixtures: [
            { name: 'v1-credit', legacyPayload: { amt: 50, legacyCode: 'X' }, expectedUpcastPayload: { amt: '50', note: 'X' } },
          ],
        },
        {
          event: 'LegacyClosedEvent',
          targetEvent: 'AccountClosedEvent',
          upcasterRef: 'handwritten/ClosedEventRenameUpcaster.scala',
          replayFixtures: [
            { name: 'v1-rename', legacyPayload: { reason: 'done' }, expectedUpcastPayload: { reason: 'done' } },
          ],
        },
      ],
    });
    assert.equal(valid.compatible, true, JSON.stringify(valid.violations));
    assert.equal(valid.violations.length, 0);
  });

  it('CLI check-proto-compat.mjs supports --upcasters <dir> and --require-upcaster-on-additive', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-u15-cli-'));
    try {
      const prevDir = join(tmp, 'prev');
      const nextDir = join(tmp, 'next');
      const upcDir = join(tmp, 'upcasters');
      mkdirSync(prevDir, { recursive: true });
      mkdirSync(nextDir, { recursive: true });
      mkdirSync(upcDir, { recursive: true });

      writeFileSync(join(prevDir, 'events.proto'), 'syntax = "proto3";\nmessage PaidPO {\n  int64 amt = 1;\n}\n', 'utf8');
      writeFileSync(join(nextDir, 'events.proto'), 'syntax = "proto3";\nmessage PaidPO {\n  int64 amt = 1;\n  string channel = 2;\n}\n', 'utf8');

      // Additive without --require-upcaster-on-additive passes
      const addOk = JSON.parse(execFileSync(process.execPath, [TOOL, '--prev', prevDir, '--next', nextDir], { encoding: 'utf8' }));
      assert.equal(addOk.compatible, true);
      assert.equal(addOk.upcasterCompatible, true);

      // Additive WITH --require-upcaster-on-additive fails when no upcaster is supplied
      let failExit = 0;
      try {
        execFileSync(process.execPath, [TOOL, '--prev', prevDir, '--next', nextDir, '--require-upcaster-on-additive'], { encoding: 'utf8' });
      } catch (err) {
        failExit = err.status;
      }
      assert.equal(failExit, 1);

      // Providing upcaster fixture JSON in directory makes it pass
      writeFileSync(
        join(upcDir, 'paid.json'),
        JSON.stringify({
          upcasters: [{
            event: 'PaidPO',
            upcasterRef: 'handwritten/PaidUpcaster.scala',
            replayFixtures: [{ name: 'v1-to-v2', legacyPayload: { amt: 10 }, expectedUpcastPayload: { amt: 10, channel: 'legacy' } }],
          }],
        }),
        'utf8',
      );
      const withUpc = JSON.parse(execFileSync(process.execPath, [TOOL, '--prev', prevDir, '--next', nextDir, '--upcasters', upcDir, '--require-upcaster-on-additive'], { encoding: 'utf8' }));
      assert.equal(withUpc.compatible, true);
      assert.equal(withUpc.upcasterCheck.upcastersRegistered, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
