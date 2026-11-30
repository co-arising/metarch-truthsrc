import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';

const STRUCTURES = (sourceEvents) => `
system: warning-gate
context: core

aggregates:
  - name: Box
    aliases: [box, state]
    stateFields:
      - qty: Int = 0
    commands:
      - name: Put
        parameters:
          - qty: Int
        produces: [PutDone]
      - name: Bump
        parameters: []
        produces: [Bumped]
    events:
      - name: PutDone
        fields:
          - qty: Int
      - name: Bumped
        fields: []

readModels:
  - name: box-view
    sourceAggregate: Box
    sourceEvents: [${sourceEvents}]
    fields:
      - name: qty
        type: Int
        source: stateField:qty
`;

const PUT_EARS = `
slice Box.Put
rules:
  [P1] IF qty <= 0 THEN SHALL reject request with BAD_QTY
  [P2] WHILE qty > 0 WHEN Put SHALL emit PutDone
       post:
         box.qty' = box.qty + qty
`;

const BUMP_EARS = `
slice Box.Bump
rules:
  [B1] WHEN Bump SHALL emit Bumped
       post:
         box.qty' = box.qty + 1
`;

function makeProject(structuresYaml) {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-v2-unsub-fold-'));
  mkdirSync(join(dir, 'structures'), { recursive: true });
  mkdirSync(join(dir, 'behaviors/domain'), { recursive: true });
  writeFileSync(join(dir, 'structures/model.yaml'), structuresYaml, 'utf8');
  writeFileSync(join(dir, 'behaviors/domain/put.ears'), PUT_EARS, 'utf8');
  writeFileSync(join(dir, 'behaviors/domain/bump.ears'), BUMP_EARS, 'utf8');
  return dir;
}

function compile(dir) {
  return compileCanonicalV2({ structuresDir: join(dir, 'structures'), specsPath: join(dir, 'behaviors') });
}

describe('V2_READMODEL_UNSUBSCRIBED_FOLD_EVENT', () => {
  it('warns with the readModel origin file when a tracked stateField is mutated by an unsubscribed event, and goes quiet once subscribed', () => {
    const dir = makeProject(STRUCTURES('PutDone'));
    try {
      // The loader keeps `structures` free of sourceFile (canonical stability) and exposes the origin as a side table.
      const loaded = loadV2Structures(join(dir, 'structures'));
      assert.equal(loaded.readModelSourceFiles['box-view'], join(dir, 'structures/model.yaml'));
      assert.ok(!('sourceFile' in loaded.structures.readModels[0]), 'structures must stay free of sourceFile');

      const res = compile(dir);
      assert.equal(res.passed, true, `fixture must compile cleanly: ${JSON.stringify(res.diagnostics.filter(d => d.severity === 'error'))}`);
      const warnings = res.diagnostics.filter(d => d.code === 'V2_READMODEL_UNSUBSCRIBED_FOLD_EVENT');
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].severity, 'warning');
      assert.equal(warnings[0].file, join(dir, 'structures/model.yaml'), 'warning points at the readModel yaml, not null');
      assert.match(warnings[0].message, /readModel "box-view" tracks stateField \[qty\] on "Box"/u);
      assert.match(warnings[0].message, /omits "Bumped" which mutates those fields/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const fixed = makeProject(STRUCTURES('PutDone, Bumped'));
    try {
      const res = compile(fixed);
      assert.equal(res.passed, true);
      assert.equal(res.diagnostics.filter(d => d.code === 'V2_READMODEL_UNSUBSCRIBED_FOLD_EVENT').length, 0);
    } finally {
      rmSync(fixed, { recursive: true, force: true });
    }
  });
});
