import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import {
  dispVoFieldExpr,
  renderBridgeExternCallArg,
} from '../lib/v2/targets/scala-play/interfaces-authz-play.mjs';

function makeMinimalCanonicalV2() {
  return {
    schemaVersion: 'co-arising.canonical/v2',
    context: 'demo',
    subdomain: 'demo',
    structures: {
      valueObjects: [],
      exactTypes: [],
      enums: [],
      aggregates: [
        {
          name: 'Order',
          idField: 'orderId',
          stateFields: [
            { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
            { name: 'status', type: 'String', resolvedType: { kind: 'string' } },
          ],
          commands: [
            {
              name: 'CreateOrder',
              parameters: [
                { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
              ],
            },
          ],
          events: [
            {
              name: 'OrderCreated',
              fields: [
                { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
              ],
            },
          ],
        },
      ],
      ports: [],
      externContracts: [],
      readModels: [],
      sagas: [],
    },
    behaviors: [],
    diagnostics: [],
  };
}

describe('Wave 3A debt coverage: manifest pruning and Scala bridge/dispatcher field converters', () => {
  it('generateScalaCqrsPlayServiceV2 prunes stale scaffold, untouched handwritten, managed proto dir, and flags edited stale handwritten', () => {
    const root = mkdtempSync(join(tmpdir(), 'truthsrc-wave3-prune-'));
    try {
      const canonical = makeMinimalCanonicalV2();
      const first = generateScalaCqrsPlayServiceV2(canonical, {
        outDir: root,
        packageName: 'com.acme.alpha',
        overwriteCloze: false,
      });
      const firstManifestPath = join(root, '.truthsrc/generated-scala-manifest.json');
      assert.ok(existsSync(firstManifestPath), 'first run writes generated-scala-manifest.json');
      const firstManifest = JSON.parse(readFileSync(firstManifestPath, 'utf8'));
      const hwPaths = Object.keys(firstManifest.starterHandwrittenHashes ?? {});
      assert.ok(hwPaths.length >= 2, `expected >=2 starter handwritten files, got ${hwPaths.length}`);

      const editedHwRel = hwPaths[0];
      const untouchedHwRel = hwPaths[1];
      writeFileSync(join(root, editedHwRel), `${readFileSync(join(root, editedHwRel), 'utf8')}\n// local user customization\n`, 'utf8');

      // Also register a phantom missing handwritten entry to cover the !existsSync(oldHwAbs) branch
      firstManifest.starterHandwrittenHashes['handwritten/scala/com/acme/alpha/Ghost.scala'] = '0000';
      // And a non-matching entry to cover guard branches
      firstManifest.scaffoldPaths.push('outside/ignored.txt');
      writeFileSync(firstManifestPath, `${JSON.stringify(firstManifest, null, 2)}\n`, 'utf8');

      // Create stale managed proto dir under old package
      const staleManagedProtoDir = join(
        root,
        'generated-scaffold',
        'target',
        'scala-2.13',
        'src_managed',
        'main',
        'com/acme/alpha',
        'infrastructure',
        'proto',
      );
      mkdirSync(staleManagedProtoDir, { recursive: true });
      writeFileSync(join(staleManagedProtoDir, 'OldProto.scala'), 'object OldProto\n', 'utf8');

      const oldScaffoldSample = first.files.find(f => f.path.startsWith('generated-scaffold/scala/com/acme/alpha/'));
      assert.ok(oldScaffoldSample, 'expected old package scaffold file');

      // Regenerate under a new package name
      const second = generateScalaCqrsPlayServiceV2(canonical, {
        outDir: root,
        packageName: 'com.acme.beta',
        overwriteCloze: false,
      });

      assert.equal(existsSync(join(root, oldScaffoldSample.path)), false, 'old scaffold file should be pruned');
      assert.equal(existsSync(staleManagedProtoDir), false, 'stale managed proto dir should be deleted on package rename');
      assert.equal(existsSync(join(root, untouchedHwRel)), false, 'untouched stale handwritten file should be auto-pruned');
      assert.ok(second.prunedHandwrittenFiles.includes(untouchedHwRel), 'prunedHandwrittenFiles should include untouched file');
      assert.equal(existsSync(join(root, editedHwRel)), true, 'locally edited stale handwritten file must be preserved');
      assert.ok(
        second.staleHandwrittenFiles.some(s => s.path === editedHwRel && s.code === 'STALE_HANDWRITTEN_FILE'),
        'edited stale handwritten file must be reported with STALE_HANDWRITTEN_FILE',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dispVoFieldExpr handles resolvedType and all string fallback type branches', () => {
    const nominals = new Map([['Money', { kind: 'exact' }]]);

    assert.equal(
      dispVoFieldExpr({ name: 'price', resolvedType: { kind: 'record', typeName: 'Money' } }, nominals),
      'toMoney(m.getOrElse("price", null))',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'note', type: 'Optional[String]' }, nominals),
      'toOpt(m.getOrElse("note", null), toStr)',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'alt', type: 'Option[String]' }, nominals),
      'toOpt(m.getOrElse("alt", null), toStr)',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'count', type: 'Int64' }, nominals),
      'toLongVal(m.getOrElse("count", 0L))',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'qty', type: 'Integer' }, nominals),
      'toLongVal(m.getOrElse("qty", 0L))',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'active', type: 'Boolean' }, nominals),
      'toBoolVal(m.getOrElse("active", false))',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'rate', type: 'Decimal(12, 4)' }, nominals),
      'toBigDecimalVal(m.getOrElse("rate", BigDecimal(0)))',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'score', type: 'Number' }, nominals),
      'toBigDecimalVal(m.getOrElse("score", BigDecimal(0)))',
    );
    assert.equal(
      dispVoFieldExpr({ name: 'label' }, nominals),
      'toStr(m.getOrElse("label", ""))',
    );
  });

  it('renderBridgeExternCallArg covers matched pass-through, scalar coercions, nominal records, and fallbacks', () => {
    const nominals = new Map([['Amount', { kind: 'exact' }]]);

    assert.equal(
      renderBridgeExternCallArg({ name: 'x', resolvedType: { kind: 'int' } }, { name: 'typedX', matched: true }, null, nominals),
      'typedX',
    );
    assert.equal(
      renderBridgeExternCallArg({ name: 'count', resolvedType: { kind: 'int' } }, { name: 'c', matched: false }, null, nominals),
      'toLongVal(c)',
    );
    assert.equal(
      renderBridgeExternCallArg({ name: 'flag', resolvedType: { kind: 'bool' } }, null, 'f', nominals),
      'toBoolVal(f)',
    );
    assert.equal(
      renderBridgeExternCallArg({ name: 'ratio', resolvedType: { kind: 'decimal' } }, null, null, nominals),
      'toBigDecimalVal(ratio)',
    );
    assert.equal(
      renderBridgeExternCallArg({ name: 'amt', resolvedType: { kind: 'record', typeName: 'Amount' } }, null, 'rawAmt', nominals),
      'toAmount(rawAmt)',
    );
    assert.equal(
      renderBridgeExternCallArg({ name: 'meta', resolvedType: { kind: 'record', typeName: 'UnknownVo' } }, null, 'm', nominals),
      'toStr(m)',
    );
    assert.equal(
      renderBridgeExternCallArg({ name: 'tag' }, null, null, nominals),
      'toStr(tag)',
    );
  });
});
