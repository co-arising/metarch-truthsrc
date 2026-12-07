import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_LIB_LAYER_DEPS,
  auditModuleDependencies,
} from '../tools/check-module-deps.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('auditModuleDependencies passes on metarch-truthsrc with 0 cycles, 0 layer violations, and publishes shape telemetry', () => {
  assert.deepEqual(ALLOWED_LIB_LAYER_DEPS.ears, []);
  const res = auditModuleDependencies(REPO_ROOT);
  assert.equal(res.schemaVersion, 'co-arising.module-deps/v1');
  assert.equal(res.passed, true);
  assert.ok(res.fileCount >= 110);
  assert.deepEqual(res.cycles, []);
  assert.deepEqual(res.layerViolations, []);
  assert.equal(res.widestModules.length, 10);
  assert.equal(res.largestModules.length, 10);
  assert.ok(res.widestModules[0].exports >= res.widestModules[1].exports);
  assert.ok(res.largestModules[0].lines >= res.largestModules[1].lines);
});

test('auditModuleDependencies catches import cycles and upward cross-layer imports', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-deps-'));
  try {
    mkdirSync(join(tmpDir, 'lib', 'ears'), { recursive: true });
    mkdirSync(join(tmpDir, 'lib', 'v2'), { recursive: true });

    // Cycle: lib/v2/a.mjs <-> lib/v2/b.mjs
    writeFileSync(join(tmpDir, 'lib', 'v2', 'a.mjs'), "import { b } from './b.mjs';\nexport const a = () => b();\n", 'utf8');
    writeFileSync(join(tmpDir, 'lib', 'v2', 'b.mjs'), "import { a } from './a.mjs';\nexport const b = () => a();\n", 'utf8');
    // Upward layer violation: lib/ears/up.mjs -> lib/v2/a.mjs
    writeFileSync(join(tmpDir, 'lib', 'ears', 'up.mjs'), "import { a } from '../v2/a.mjs';\nexport { a };\n", 'utf8');

    const res = auditModuleDependencies(tmpDir);
    assert.equal(res.passed, false);
    assert.equal(res.cycles.length, 1);
    assert.equal(res.layerViolations.length, 1);
    assert.equal(res.layerViolations[0].fromLayer, 'ears');
    assert.equal(res.layerViolations[0].toLayer, 'v2');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
