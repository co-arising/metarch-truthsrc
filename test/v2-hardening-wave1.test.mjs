// Hardening Wave 1 permanent regression probes (H-01..H-16 stop-bleed).
// Each probe was verified RED on cf86a43 before its fix, GREEN after.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { collectReadModelConsumers } from '../lib/v2/lineage/_internal/readmodel-consumers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('H-01 derived examples without eventFields must not crash compile lineage', () => {
  test('collectReadModelConsumers tolerates example missing eventFields', () => {
    const agg = { name: 'SalaryPlan', events: [{ name: 'PlanConfigured', fields: [] }] };
    const structures = {
      aggregates: [agg],
      readModels: [{
        name: 'PlanView', sourceAggregate: 'SalaryPlan', sourceEvents: ['PlanConfigured'],
        fields: [{ name: 'total', source: 'derived', examples: [{ event: 'PlanConfigured' }] }],
      }],
    };
    const state = { consumedEventFields: new Set(), readStateFields: new Set(), nested: null };
    assert.doesNotThrow(() => collectReadModelConsumers(structures, new Map([['SalaryPlan', agg]]), state));
  });
});

import { buildEndpointAuthzSpec } from '../lib/v2/targets/scala-play/endpoint-authz-spec.mjs';
import { emitV1ApiAuthSuite } from '../lib/v2/targets/scala-play/api-auth.mjs';
import { emitV1BlockD } from '../lib/v2/targets/scala-play/block-d-bootstrap.mjs';

describe('H-04 authz fail-closed', () => {
  test('internal-only route spec is marked internalOnly (external call must deny)', () => {
    const spec = buildEndpointAuthzSpec({ method: 'POST', authz: { mode: 'internal-only', allowedRoles: [] } });
    assert.equal(spec.internalOnly, true);
    assert.equal(spec.requireAuth, true);
  });
  test('generated EndpointAuthz.decide denies internalOnly before role check', () => {
    const src = read('lib/v2/targets/scala-play/interfaces-authz-play.mjs');
    assert.match(src, /internalOnly/);
    assert.match(src, /spec\.internalOnly/);
  });
  test('no external-pdp route => no AuthorizationPortImpl fake stub emitted', () => {
    const canon = { system: 'demo', context: 'core', behaviors: [], structures: {} };
    const out = emitV1ApiAuthSuite(canon, { packageName: 'example.v2' });
    const all = { ...(out.files ?? {}), ...(out.handwrittenFiles ?? {}) };
    assert.ok(!Object.keys(all).some(k => k.endsWith('AuthorizationPortImpl.scala')),
      `fake stub emitted: ${Object.keys(all).filter(k => k.includes('Authorization'))}`);
  });
  // H-04 residual / H-27 prerequisite (Wave 2 merge): the Guice binding must follow
  // the same conditional emission as the stub, or GeneratedBindingsModule imports
  // and binds a class that was never emitted (starter stage/boot breaks).
  test('no external-pdp route => GeneratedBindingsModule has no AuthorizationPort binding or import', () => {
    const canon = { system: 'demo', context: 'core', behaviors: [], structures: { aggregates: [], externContracts: [] } };
    const out = emitV1BlockD(canon, { packageName: 'example.v2' });
    const key = Object.keys(out.files).find(k => k.endsWith('GeneratedBindingsModule.scala'));
    assert.ok(key, 'GeneratedBindingsModule.scala not emitted');
    assert.ok(!out.files[key].includes('AuthorizationPort'),
      `unconditional AuthorizationPort binding/import without external-pdp:\n${out.files[key]}`);
    assert.ok(!Object.keys(out.handwrittenFiles).some(k => k.endsWith('AuthorizationPortImpl.scala')));
  });
  test('external-pdp state route => binding and AuthorizationPortImpl both emitted', () => {
    const canon = {
      system: 'demo', context: 'core', behaviors: [],
      structures: {
        externContracts: [],
        stateApi: { authz: { mode: 'external-pdp', allowedRoles: ['admin'] } },
        aggregates: [{ name: 'Order', idField: 'id', commands: [] }],
      },
    };
    const out = emitV1BlockD(canon, { packageName: 'example.v2' });
    const key = Object.keys(out.files).find(k => k.endsWith('GeneratedBindingsModule.scala'));
    assert.match(out.files[key], /bind\(classOf\[AuthorizationPort\]\)\.to\(classOf\[AuthorizationPortImpl\]\)/u);
    assert.ok(Object.keys(out.handwrittenFiles).some(k => k.endsWith('AuthorizationPortImpl.scala')),
      'external-pdp declared but AuthorizationPortImpl stub not emitted (binding would dangle)');
  });
});

describe('H-05 dispatch fail-closed', () => {
  const src = () => read('lib/v2/targets/scala-play/interfaces-authz-play.mjs');
  test('unknown dispatch target throws instead of case _ => ()', () => {
    assert.ok(!src().includes("'    case _ => ()'"), 'silent unknown-target swallow still in template');
    assert.match(src(), /unknown dispatch target/);
  });
  test('payload converters do not silently default unparseable values', () => {
    assert.ok(!src().includes('Try(BigDecimal(s.trim)).getOrElse(BigDecimal(0))'));
    assert.ok(!src().includes('Try(s.trim.toLong).getOrElse(0L)'));
    assert.match(src(), /invalid dispatch payload/);
  });
  test('required dispatch payload field missing throws at arg site', () => {
    assert.match(src(), /missing dispatch payload field/);
  });
});

describe('H-06 Noop stages must not fake success', () => {
  const src = () => read('lib/v2/targets/scala-play/orchestration.mjs');
  test('NoopStages methods fail instead of Future.successful continue', () => {
    assert.ok(!src().includes('Future.successful(${built.firstContinueCtor})'));
    assert.match(src(), /stages not wired/);
  });
  test('no production default parameter falls back to NoopStages', () => {
    assert.ok(!/= \$\{execName\}\.NoopStages/.test(src()));
    assert.ok(!/= \$\{flow\}MonarchExecution\.NoopStages/.test(src()));
  });
});

describe('H-06 saga CompositionHost must not fake completion', () => {
  test('shadow host does not reply completed=true with all steps succeeded', () => {
    const src = read('lib/v2/targets/scala-play/orchestration.mjs');
    assert.ok(!src.includes('val outcomes = OrderedSteps.map(s => StepOutcome(s, succeeded = true))'));
  });
});

import os from 'node:os';
import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';

describe('H-07 generator write deny-zone (.github/)', () => {
  test('existing custom ci.yml is preserved on regenerate', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave1-h07-'));
    try {
      const ciPath = path.join(tmpDir, '.github/workflows/ci.yml');
      fs.mkdirSync(path.dirname(ciPath), { recursive: true });
      fs.writeFileSync(ciPath, '# CUSTOM CI - DO NOT OVERWRITE\n');
      generateScalaCqrsPlayServiceV2(
        { system: 'demo', context: 'core', behaviors: [], structures: { aggregates: [] } },
        { outDir: tmpDir, packageName: 'example.v2' });
      assert.equal(fs.readFileSync(ciPath, 'utf8'), '# CUSTOM CI - DO NOT OVERWRITE\n');
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });
});

import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import { bindEarsSpec, buildSymbolTableFromCompiled } from '../lib/ears/binder.mjs';

describe('H-15 binder reconciliation blind spots', () => {
  test('slice header target command segment is validated', () => {
    const canonical = { aggregates: [{ name: 'QuotaPool', commands: [{ name: 'ReserveQuota', produces: ['QuotaReserved'] }], events: [{ name: 'QuotaReserved' }] }], stories: [], readModels: [] };
    const layout = { contexts: ['demo'], declarations: [
      { ref: { context: 'demo', kind: 'aggregate', owner: [], id: 'QuotaPool' }, valueType: null },
      { ref: { context: 'demo', kind: 'command', owner: ['QuotaPool'], id: 'ReserveQuota' }, valueType: null },
      { ref: { context: 'demo', kind: 'event', owner: ['QuotaPool'], id: 'QuotaReserved' }, valueType: null },
    ] };
    const sym = buildSymbolTableFromCompiled({ canonical, layout, exactTypes: [] });
    const norm = normalizeEars(parseEars(`
slice QuotaPool.OldReserveName
rules:
  [Q_OK] WHEN ReserveQuota SHALL emit QuotaReserved
`));
    const bound = bindEarsSpec(norm, sym, {});
    assert.ok(bound.diagnostics.some(d => d.code === 'EARS_UNKNOWN_COMMAND' && /OldReserveName/.test(d.message)),
      `expected header command diagnostic, got ${JSON.stringify(bound.diagnostics)}`);
  });
  test('pin action with empty declared pins is not silently skipped', () => {
    const src = read('lib/ears/binder.mjs');
    assert.ok(!src.includes('if (pinsSet.size > 0 && !pinsSet.has(act.artifact))'));
    assert.match(src, /EARS_PIN_UNDECLARED/);
  });
});

import { renderProtoSchemaFiles } from '../lib/v2/targets/scala-play/families/proto-schema.mjs';
import { checkProtoWireCompatibility } from '../lib/v2/proto-compat.mjs';

describe('H-16 proto field number freeze', () => {
  const input = reserved => ({ schemaVersion: 'truthsrc.proto-schema-input/v1', files: [{
    path: 'app/protobuf/demo.proto', kind: 'proto', packageName: 'demo.proto',
    imports: ['scalapb/scalapb.proto'], deps: [], sources: [{ document: 'demo', pointer: '/aggregates/Demo' }],
    messages: [{ name: 'DemoPO', reserved, fields: [{ modifier: '', type: 'string', name: 'id', number: 1 }] }],
  }] });
  test('reserved numbers are rendered into proto', () => {
    const [f] = renderProtoSchemaFiles(input([2, 3]));
    assert.match(f.content, /reserved 2, 3;/);
  });
  test('field reusing a reserved number is rejected', () => {
    const bad = input([1]);
    assert.throws(() => renderProtoSchemaFiles(bad), /reserved/);
  });
  test('inserting a field that renumbers existing fields is caught by wire compat gate', () => {
    const prev = { 'demo.proto': 'syntax = "proto3";\nmessage DemoPO {\n  string id = 1;\n  string name = 2;\n}\n' };
    const next = { 'demo.proto': 'syntax = "proto3";\nmessage DemoPO {\n  string id = 1;\n  string inserted = 2;\n  string name = 3;\n}\n' };
    const res = checkProtoWireCompatibility(prev, next);
    const errs = res.errors ?? res.violations ?? res;
    assert.ok(JSON.stringify(errs).length > 2 && JSON.stringify(res).match(/name|renumber|number/i),
      `expected renumber violation, got ${JSON.stringify(res)}`);
  });
});
