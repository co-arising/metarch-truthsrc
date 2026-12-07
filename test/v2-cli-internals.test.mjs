import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  flagCsv,
  flagNum,
  flagStr,
  parseFlags,
  parseOutputFormat,
  resolveCanonicalPathFromFlags,
  resolveStrictFlag,
  resolveTriStateBoolFlag,
} from '../lib/v2/cli/_internal/flags.mjs';
import {
  backTranslateV2Cli,
  completenessV2Cli,
  featureMapV2Cli,
  whereReadV2Cli,
  whichAggregatesV2Cli,
  whichStoriesV2Cli,
} from '../lib/v2/cli/_internal/query-commands.mjs';
import {
  apiContractsV2Cli,
  atlasV2Cli,
  auditCoverageV2Cli,
  auditSystemLineageV2Cli,
  guardWriteCli,
  initHooksV2Cli,
  locateV2Cli,
  viewV2Cli,
} from '../lib/v2/cli/_internal/view-and-audit-commands.mjs';
import {
  adoptV2Cli,
  contextPackV2Cli,
  emitTestsV2Cli,
  eventMatrixV2Cli,
  initV2Cli,
  scorecardV2Cli,
} from '../lib/v2/cli/_internal/build-commands.mjs';

function makeMinimalCanonicalFixture(dir) {
  const canonicalPath = join(dir, '.truthsrc', 'canonical-v2.json');
  mkdirSync(join(dir, '.truthsrc'), { recursive: true });
  const canonical = {
    schemaVersion: 'co-arising.canonical-v2/v1',
    system: 'demo',
    context: 'core',
    canonicalSha256: 'a'.repeat(64),
    aggregates: [
      {
        name: 'Order',
        stateFields: [{ name: 'status', type: 'String' }],
        commands: [{ name: 'SubmitOrder', fields: [{ name: 'orderId', type: 'String' }] }],
        events: [{ name: 'OrderSubmitted', fields: [{ name: 'orderId', type: 'String' }] }],
      },
    ],
    stories: [
      {
        id: 'ST-01',
        name: 'SubmitOrderStory',
        actor: 'Buyer',
        command: 'SubmitOrder',
        aggregate: 'Order',
        emits: ['OrderSubmitted'],
        readsViews: ['OrderSummaryView'],
      },
    ],
    readModels: [
      {
        name: 'OrderSummaryView',
        subscribesTo: ['OrderSubmitted'],
        fields: [{ name: 'orderId', type: 'String' }],
      },
    ],
    policies: [
      {
        name: 'NotifyOnSubmit',
        listensTo: ['OrderSubmitted'],
        triggersCommand: 'SubmitOrder',
        targetAggregate: 'Order',
      },
    ],
    behaviors: [
      {
        id: 'BH-01',
        aggregate: 'Order',
        command: 'SubmitOrder',
        channel: '4A',
        kind: 'deterministic',
        ears: 'When SubmitOrder is received, the Order shall emit OrderSubmitted.',
        testIr: { scenarios: [] },
      },
    ],
    valueObjects: [],
    externalSystems: [],
    endpoints: [],
    journeys: [],
    eventFlow: [],
    verificationSummary: { behaviorCount: 1, deterministicCount: 1, clozeCount: 0 },
  };
  writeFileSync(canonicalPath, `${JSON.stringify(canonical, null, 2)}\n`, 'utf8');
  return canonicalPath;
}

describe('v2 CLI _internal deep modules (#19 Stage 2D)', () => {
  it('flags.mjs parses boolean/value/positional flags, strict/tristate/csv/format, and canonical discovery', () => {
    assert.deepEqual(parseFlags(['--strict', '--out', 'a.json']), { '--strict': true, '--out': 'a.json' });
    assert.throws(() => parseFlags(['pos']), /unexpected positional argument: pos/u);
    assert.throws(() => parseFlags(['--out']), /missing value for flag --out/u);
    assert.throws(() => parseFlags(['--out', '--strict']), /missing value for flag --out/u);
    assert.deepEqual(parseFlags(['dir1', '--force', 'dir2'], { allowPositional: true }), {
      flags: { '--force': true },
      positionals: ['dir1', 'dir2'],
    });

    assert.equal(resolveStrictFlag({ '--strict': true }), true);
    assert.equal(resolveStrictFlag({ '--no-strict': true }), false);
    const prevCi = process.env.CI;
    try {
      delete process.env.CI;
      assert.equal(resolveStrictFlag({}), false);
      process.env.CI = 'true';
      assert.equal(resolveStrictFlag({}), true);
    } finally {
      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;
    }

    assert.equal(resolveTriStateBoolFlag({ '--a': true }, '--a', '--no-a'), true);
    assert.equal(resolveTriStateBoolFlag({ '--no-a': true }, '--a', '--no-a'), false);
    assert.equal(resolveTriStateBoolFlag({}, '--a', '--no-a'), null);

    assert.equal(flagStr({ '--k': 'v' }, '--k', 'd'), 'v');
    assert.equal(flagStr({}, '--k', 'd'), 'd');
    assert.equal(flagStr({}, '--k'), null);
    assert.equal(flagNum({ '--n': '42' }, '--n', 1), 42);
    assert.equal(flagNum({}, '--n', 7), 7);
    assert.deepEqual(flagCsv({ '--t': ' a , , b ' }, '--t'), ['a', 'b']);
    assert.equal(flagCsv({}, '--t'), null);
    assert.deepEqual(flagCsv({}, '--t', ['x']), ['x']);

    assert.equal(parseOutputFormat({}), 'json');
    assert.equal(parseOutputFormat({ '--format': 'human' }), 'human');
    assert.throws(() => parseOutputFormat({ '--format': 'xml' }), /--format must be human or json/u);

    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-cli-flags-'));
    try {
      assert.throws(
        () => resolveCanonicalPathFromFlags({ '--root': tmp }, 'demo-cmd'),
        /demo-cmd requires --canonical/u,
      );
      const canon = makeMinimalCanonicalFixture(tmp);
      assert.equal(resolveCanonicalPathFromFlags({ '--root': tmp }, 'demo-cmd'), canon);
      assert.equal(resolveCanonicalPathFromFlags({ '--in': canon }, 'demo-cmd'), canon);
      assert.equal(resolveCanonicalPathFromFlags({ '--canonical': canon }, 'demo-cmd'), canon);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('query-commands.mjs handles validation errors, --diff-prd branches, and output writers', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-cli-query-'));
    try {
      const canon = makeMinimalCanonicalFixture(tmp);
      const compOutJson = join(tmp, 'out', 'comp.json');
      const compOutMd = join(tmp, 'out', 'comp.md');
      const comp = completenessV2Cli(['--root', tmp, '--format', 'human', '--out', compOutJson, '--out-md', compOutMd]);
      assert.equal(comp.format, 'human');
      assert.equal(existsSync(compOutJson), true);
      assert.equal(existsSync(compOutMd), true);

      const btPacket = backTranslateV2Cli(['--canonical', canon, '--out-json', join(tmp, 'bt.json'), '--out-md', join(tmp, 'bt.md')]);
      assert.equal(btPacket.format, 'json');
      assert.equal(existsSync(join(tmp, 'bt.json')), true);

      const prdFile = join(tmp, 'prd.md');
      writeFileSync(prdFile, '# PRD\n- SubmitOrder emits OrderSubmitted\n', 'utf8');
      const diffAuto = backTranslateV2Cli(['--canonical', canon, '--diff-prd', prdFile, '--format', 'human']);
      assert.equal(diffAuto.format, 'human');

      const blindFile = join(tmp, 'blind.md');
      writeFileSync(blindFile, '# Blind\n- SubmitOrder emits OrderSubmitted\n', 'utf8');
      const diffExplicit = backTranslateV2Cli(['--diff-prd', prdFile, '--blind-prd', blindFile]);
      assert.equal(diffExplicit.format, 'json');

      assert.throws(() => whereReadV2Cli(['--canonical', canon]), /where-read requires --event/u);
      assert.throws(() => whereReadV2Cli(['--canonical', canon, '--event', 'OrderSubmitted', '--format', 'xml']), /--format must be line or json/u);
      const wr = whereReadV2Cli(['--canonical', canon, 'OrderSubmitted', '--format', 'json']);
      assert.equal(wr.format, 'json');

      assert.throws(() => whichAggregatesV2Cli(['--canonical', canon]), /which-aggregates requires --policy/u);
      const wa1 = whichAggregatesV2Cli(['--canonical', canon, '--policy', 'NotifyOnSubmit']);
      assert.equal(wa1.format, 'line');
      const wa2 = whichAggregatesV2Cli(['--canonical', canon, '--story', 'SubmitOrderStory']);
      assert.equal(wa2.format, 'line');
      const wa3 = whichAggregatesV2Cli(['--canonical', canon, '--target', 'NotifyOnSubmit']);
      assert.equal(wa3.format, 'line');

      assert.throws(() => whichStoriesV2Cli(['--canonical', canon]), /which-stories requires --aggregate/u);
      const ws = whichStoriesV2Cli(['--canonical', canon, 'Order']);
      assert.equal(ws.format, 'line');

      const fmJson = join(tmp, 'fm.json');
      const fmMd = join(tmp, 'fm.md');
      const fmScreen = join(tmp, 'fm-screen.json');
      const fm = featureMapV2Cli([
        '--canonical', canon,
        '--format', 'human',
        '--out-json', fmJson,
        '--out-md', fmMd,
        '--out-screen-spec', fmScreen,
      ]);
      assert.equal(fm.format, 'human');
      assert.equal(existsSync(fmJson), true);
      assert.equal(existsSync(fmMd), true);
      assert.equal(existsSync(fmScreen), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('view-and-audit-commands.mjs covers flag guards, guard-write payloads, hooks, and contract/atlas wrappers', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-cli-view-'));
    try {
      const canon = makeMinimalCanonicalFixture(tmp);
      assert.throws(() => auditCoverageV2Cli([]), /requires --root/u);
      assert.throws(() => auditCoverageV2Cli(['--root', tmp]), /requires --manifest/u);
      assert.throws(() => auditSystemLineageV2Cli([]), /requires --canonicals/u);
      const lineage = auditSystemLineageV2Cli(['--canonicals', canon]);
      assert.equal(typeof lineage.passed, 'boolean');

      const gwBad = guardWriteCli(['--root', tmp, '--payload', '{not-json']);
      assert.equal(gwBad.allowed, false);
      assert.equal(gwBad.code, 'INVALID_HOOK_JSON');

      const gwEmpty = guardWriteCli(['--root', tmp, '--payload', '']);
      assert.equal(gwEmpty.allowed, true);

      const gwOk = guardWriteCli(['--root', tmp, '--active-cloze', 'Order', '--payload', JSON.stringify({ tool_input: { file_path: join(tmp, 'notes.md') } })]);
      assert.equal(gwOk.allowed, true);

      const hooksRes = initHooksV2Cli(['--root', tmp, '--target', 'typescript', '--force']);
      assert.ok(hooksRes);

      assert.throws(() => viewV2Cli(['--root', tmp]), /view-v2 requires --out/u);
      assert.throws(() => atlasV2Cli([]), /atlas-v2 requires --out/u);
      assert.throws(() => atlasV2Cli(['--out', join(tmp, 'atlas.html')]), /atlas-v2 requires --canonical/u);
      const atlasOut = join(tmp, 'atlas.html');
      const atlasRes = atlasV2Cli(['--canonicals', canon, '--out', atlasOut, '--title', 'Demo']);
      assert.ok(atlasRes);
      assert.equal(existsSync(atlasOut), true);

      assert.throws(() => locateV2Cli(['--root', tmp]), /locate-v2 requires --file/u);
      assert.throws(
        () => locateV2Cli(['--root', tmp, '--canonical', canon, 'foo.scala', '--line', '3', '--format', 'human']),
        /V2_LOCATE_MISSING_DB/u,
      );

      const apiOutOpen = join(tmp, 'openapi.json');
      const apiOutAsync = join(tmp, 'asyncapi.json');
      const api = apiContractsV2Cli([
        '--in', canon,
        '--format', 'human',
        '--out-openapi', apiOutOpen,
        '--out-asyncapi', apiOutAsync,
      ]);
      assert.equal(api.format, 'human');
      assert.equal(existsSync(apiOutOpen), true);
      assert.equal(existsSync(apiOutAsync), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('build-commands.mjs covers guard errors, event-matrix writers, scorecard, init, emit, and adopt', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-cli-build-'));
    try {
      const canon = makeMinimalCanonicalFixture(tmp);

      assert.throws(() => emitTestsV2Cli([]), /emit-tests-v2 requires --in/u);
      assert.throws(() => emitTestsV2Cli(['--in', canon]), /emit-tests-v2 requires --out/u);
      const emptyCanon = join(tmp, 'empty-canonical.json');
      writeFileSync(emptyCanon, `${JSON.stringify({ ...JSON.parse(readFileSync(canon, 'utf8')), behaviors: [] }, null, 2)}\n`, 'utf8');
      const emitRes = emitTestsV2Cli(['--in', emptyCanon, '--out', join(tmp, 'tests'), '--target', 'typescript', '--package', 'demo.pkg']);
      assert.ok(emitRes);

      assert.throws(() => contextPackV2Cli([]), /context-pack-v2 requires --in/u);
      assert.throws(() => contextPackV2Cli(['--in', canon]), /context-pack-v2 requires --slot/u);

      assert.throws(() => initV2Cli([]), /init-v2 requires <dir>/u);
      const initDir = join(tmp, 'proj');
      const initRes = initV2Cli([initDir, '--system', 'demo', '--context', 'core', '--skip-compile', '--no-hooks', '--force']);
      assert.ok(initRes);

      assert.throws(() => eventMatrixV2Cli([]), /event-matrix-v2 requires --canonical/u);
      const emMd = join(tmp, 'em.md');
      const emYaml = join(tmp, 'em.yaml');
      const emJson = join(tmp, 'em.json');
      const em = eventMatrixV2Cli(['--canonical', canon, '--out-md', emMd, '--out-yaml', emYaml, '--out', emJson]);
      assert.equal(em.outMd, emMd);
      assert.equal(em.outYaml, emYaml);
      assert.equal(em.outJson, emJson);
      assert.ok(readFileSync(emMd, 'utf8').length > 0);
      assert.ok(readFileSync(emYaml, 'utf8').length > 0);
      assert.ok(readFileSync(emJson, 'utf8').length > 0);

      const sc = scorecardV2Cli([
        '--root', tmp,
        '--canonical', canon,
        '--format', 'human',
        '--min-generated-ratio', '0',
        '--min-handwritten-coverage', '0',
        '--min-domain-kill-rate', '0',
        '--min-handwritten-kill-rate', '0',
        '--allow-unverified-externs',
      ]);
      assert.equal(sc.format, 'human');

      const adoptDir = join(tmp, 'legacy');
      mkdirSync(join(adoptDir, 'src'), { recursive: true });
      writeFileSync(join(adoptDir, 'src', 'Order.ts'), 'export const x = 1;\n', 'utf8');
      const adopted = adoptV2Cli([adoptDir, '--roots', 'src', '--extensions', '.ts', '--target', 'typescript', '--format', 'human', '--force']);
      assert.equal(adopted.format, 'human');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
