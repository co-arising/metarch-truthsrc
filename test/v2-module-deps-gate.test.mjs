import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_LIB_LAYER_DEPS,
  DEFAULT_SHAPE_LIMITS,
  auditModuleDependencies,
  buildShapeBaselineFromModules,
} from '../tools/check-module-deps.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('auditModuleDependencies passes on metarch-truthsrc with 0 cycles, 0 layer/encapsulation/phase/shape violations', () => {
  assert.deepEqual(ALLOWED_LIB_LAYER_DEPS.ears, []);
  const res = auditModuleDependencies(REPO_ROOT);
  assert.equal(res.schemaVersion, 'co-arising.module-deps/v1');
  assert.equal(res.passed, true, JSON.stringify({
    cycles: res.cycles,
    layer: res.layerViolations,
    encap: res.encapsulationViolations,
    v2: res.v2SublayerViolations,
    shape: res.shapeViolations,
  }));
  assert.ok(res.fileCount >= 110);
  assert.deepEqual(res.cycles, []);
  assert.deepEqual(res.layerViolations, []);
  assert.deepEqual(res.encapsulationViolations, []);
  assert.deepEqual(res.v2SublayerViolations, []);
  assert.deepEqual(res.shapeViolations, []);
  assert.equal(res.widestModules.length, 10);
  assert.equal(res.largestModules.length, 10);
  assert.ok(res.widestModules[0].exports >= res.widestModules[1].exports);
  assert.ok(res.largestModules[0].lines >= res.largestModules[1].lines);
});

test('auditModuleDependencies catches import cycles, upward layer imports, _internal deep-imports, v2 phase inversions, and shape ratchet violations', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-deps-'));
  try {
    mkdirSync(join(tmpDir, 'lib', 'ears'), { recursive: true });
    mkdirSync(join(tmpDir, 'lib', 'v2', 'cli', '_internal'), { recursive: true });
    mkdirSync(join(tmpDir, 'lib', 'v2', 'codegen'), { recursive: true });
    mkdirSync(join(tmpDir, 'tools'), { recursive: true });

    // Cycle: lib/v2/a.mjs <-> lib/v2/b.mjs
    writeFileSync(join(tmpDir, 'lib', 'v2', 'a.mjs'), "import { b } from './b.mjs';\nexport const a = () => b();\n", 'utf8');
    writeFileSync(join(tmpDir, 'lib', 'v2', 'b.mjs'), "import { a } from './a.mjs';\nexport const b = () => a();\n", 'utf8');
    // Upward layer violation: lib/ears/up.mjs -> lib/v2/a.mjs
    writeFileSync(join(tmpDir, 'lib', 'ears', 'up.mjs'), "import { a } from '../v2/a.mjs';\nexport { a };\n", 'utf8');
    // Private _internal module owned by lib/v2/cli.mjs
    writeFileSync(join(tmpDir, 'lib', 'v2', 'cli', '_internal', 'secret.mjs'), 'export const s = 1;\n', 'utf8');
    writeFileSync(join(tmpDir, 'lib', 'v2', 'cli.mjs'), "export { s } from './cli/_internal/secret.mjs';\n", 'utf8');
    // Encapsulation violation + v2 phase violation: codegen -> cli/_internal/secret.mjs (and -> surface)
    writeFileSync(join(tmpDir, 'lib', 'v2', 'codegen', 'bad.mjs'), "import { s } from '../cli/_internal/secret.mjs';\nexport const x = s;\n", 'utf8');
    // Shape violation: new file exceeding 8 exports (10 exports)
    const wideBody = Array.from({ length: 10 }, (_, i) => `export const e${i} = ${i};`).join('\n');
    writeFileSync(join(tmpDir, 'lib', 'v2', 'too-wide.mjs'), `${wideBody}\n`, 'utf8');

    const baseline = buildShapeBaselineFromModules([], DEFAULT_SHAPE_LIMITS);
    writeFileSync(join(tmpDir, 'tools', 'module-shape-baseline.json'), JSON.stringify(baseline, null, 2), 'utf8');

    const res = auditModuleDependencies(tmpDir);
    assert.equal(res.passed, false);
    assert.equal(res.cycles.length, 1);
    assert.equal(res.layerViolations.length, 1);
    assert.equal(res.layerViolations[0].fromLayer, 'ears');
    assert.equal(res.layerViolations[0].toLayer, 'v2');
    assert.equal(res.encapsulationViolations.length, 1);
    assert.equal(res.encapsulationViolations[0].rule, 'arch/internal-encapsulation');
    assert.equal(res.v2SublayerViolations.length, 1);
    assert.equal(res.v2SublayerViolations[0].fromSublayer, 'codegen');
    assert.equal(res.v2SublayerViolations[0].toSublayer, 'surface');
    assert.equal(res.shapeViolations.length, 1);
    assert.equal(res.shapeViolations[0].file, 'lib/v2/too-wide.mjs');
    assert.equal(res.shapeViolations[0].metric, 'exports');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
