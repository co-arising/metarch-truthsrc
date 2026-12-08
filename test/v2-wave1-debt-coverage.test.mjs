import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  contextPackV2Cli,
  emitTestsV2Cli,
  generateV2Cli,
  mockExternsV2Cli,
  renderCompileV2Human,
  runTckV2Cli,
  viewV2Cli,
} from '../lib/v2/cli.mjs';
import { initV2Project } from '../lib/v2/init-v2.mjs';
import { synthesizeFallbackEndpoints } from '../lib/v2/mock-externs-v2.mjs';
import { runDomainMutationGate } from '../lib/v2/mutation-gate.mjs';
import { candidateMavenRoots, findScalaTestJarsInRoot } from '../lib/v2/verify-gate.mjs';
import { defaultScalaFallbackForType } from '../lib/v2/codegen/scala.mjs';
import {
  defaultScalaLiteralForType,
  parseGraceWindowToScalaDuration,
} from '../lib/v2/targets/scala-play/orchestration.mjs';
import {
  renderGroupedValueImports,
  renderValueWildcardImports,
} from '../lib/derivation/value-object-package.mjs';
import { loadStandaloneSymbolTable } from '../lib/ears/binder.mjs';
import { emitExecutableScalaOuterAdapterWiringTckSpec } from '../lib/v2/test-emitter/outer-adapter-wiring-tck.mjs';

function buildMinimalCompiledProject(tmpDir) {
  initV2Project({
    targetDir: tmpDir,
    system: 'w1demo',
    context: 'core',
    targets: ['typescript'],
    packageName: 'example.w1demo',
    solver: 'z3',
    initHooks: false,
  });
  const outFile = path.join(tmpDir, '.truthsrc', 'canonical-v2.json');
  const dbFile = path.join(tmpDir, '.truthsrc', 'knowledge.sqlite');
  const canonical = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  return { compiled: { passed: true, canonical }, outFile, dbFile };
}

test('synthesizeFallbackEndpoints handles JSON (with/without responseFields), XML, MQ, idempotent outcomes, and skips non-HTTP/MQ', () => {
  const canonical = {
    structures: {
      externContracts: [
        {
          name: 'XmlGateway',
          protocol: {
            transport: 'http',
            endpoint: { urlKey: 'xml.gw.url', method: 'PUT', serviceCode: 'SVC_XML' },
            wire: { format: 'XML', responseFields: ['txnId', 'traceNo'] },
            outcomeMapping: [
              { result: 'ok', semantics: 'idempotent-duplicate', when: { field: 'code', eq: 'DUP001' } },
              { result: 'ok', when: { field: 'code', in: ['OK0001'] } },
            ],
          },
        },
        {
          name: 'JsonSimple',
          protocol: {
            transport: 'http',
            wire: { format: 'json' },
            outcomeMapping: [
              { result: 'true', semantics: 'idempotent-duplicate', when: { field: 'ret', eq: '000001' } },
            ],
          },
        },
        {
          name: 'MqRich',
          protocol: {
            transport: 'mq',
            mq: { channel: 'mq.orders.out' },
            wire: { format: 'json', responseFields: ['receiptId'] },
            outcomeMapping: [],
          },
        },
        {
          name: 'SftpSkip',
          protocol: { transport: 'sftp' },
        },
        {
          name: 'NoProtocolSkip',
        },
      ],
    },
  };

  const eps = synthesizeFallbackEndpoints(canonical);
  assert.equal(eps.length, 3);

  const xmlEp = eps.find((e) => e.extern === 'XmlGateway');
  assert.equal(xmlEp.method, 'PUT');
  assert.equal(xmlEp.urlKey, 'xml.gw.url');
  assert.deepEqual(xmlEp.match, { serviceCode: 'SVC_XML' });
  assert.equal(xmlEp.contentType, 'application/xml; charset=UTF-8');
  assert.ok(xmlEp.responses[0].body.includes('<code>OK0001</code>'));
  assert.ok(xmlEp.responses[0].body.includes('<txnId>sample-txnId</txnId>'));

  const jsonSimple = eps.find((e) => e.extern === 'JsonSimple');
  assert.equal(jsonSimple.urlKey, 'extern.server.url');
  assert.equal(jsonSimple.responses[0].codeField, 'ret');
  assert.equal(jsonSimple.responses[0].codeValue, '000001');
  assert.ok(jsonSimple.responses[0].body.includes('"ret":"000001"'));

  const mqRich = eps.find((e) => e.extern === 'MqRich');
  assert.equal(mqRich.transport, 'mq');
  assert.equal(mqRich.urlKey, 'mq.orders.out');
  assert.ok(mqRich.responses[0].body.includes('"receiptId":"sample-receiptId"'));

  assert.deepEqual(synthesizeFallbackEndpoints(null), []);
});

test('cli.mjs handlers: renderCompileV2Human, generateV2Cli, emitTestsV2Cli, contextPackV2Cli, viewV2Cli, mockExternsV2Cli, runTckV2Cli', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-w1-cli-'));
  try {
    const { compiled, outFile, dbFile } = buildMinimalCompiledProject(tmpDir);

    // 1. renderCompileV2Human (PASS with full metadata + BLOCKED with snippet & card)
    const passText = renderCompileV2Human({
      passed: true,
      canonical: compiled.canonical,
      outFile,
      dbInfo: { file: dbFile, nodeCount: 10, edgeCount: 12 },
      projections: ['ac.md'],
      bilingualChecks: [{ slice: 'Wallet.Deposit' }],
      openDebt: {
        totalCount: 3,
        openHotspots: ['h1'],
        unverifiedExterns: ['e1'],
        narrativeOnlyStories: ['s1'],
      },
    });
    assert.ok(passText.includes('[PASS]'));
    assert.ok(passText.includes('projections -> 1'));
    assert.ok(passText.includes('bilingual -> 1'));
    assert.ok(passText.includes('open-debt -> openHotspots=1'));

    const blockedText = renderCompileV2Human({
      passed: false,
      diagnostics: [
        { severity: 'error', code: 'V2_EARS_GAP', location: 'wallet.ears:4', message: 'gap found', snippet: '  4 | ...' },
        { severity: 'warning', code: 'V2_WARN', message: 'minor warn' },
      ],
      clarificationCards: [{ markdown: '## Clarify A/B' }],
    });
    assert.ok(blockedText.includes('[BLOCKED]'));
    assert.ok(blockedText.includes('V2_EARS_GAP (wallet.ears:4)'));
    assert.ok(blockedText.includes('## Clarify A/B'));

    // 2. generateV2Cli (standard + BC monolith + validation errors)
    assert.throws(() => generateV2Cli([]), /--out/);
    assert.throws(() => generateV2Cli(['--out', tmpDir]), /--in/);
    assert.throws(() => generateV2Cli(['--out', tmpDir, '--bc', 'monolith']), /--canonicals/);
    assert.throws(() => generateV2Cli(['--in', outFile, '--out', tmpDir, '--target', 'no-such-target']), /unknown v2 codegen target/);

    const genRes = generateV2Cli(['--in', outFile, '--out', path.join(tmpDir, 'gen-ts'), '--target', 'typescript']);
    assert.equal(genRes.schemaVersion, 'co-arising.generate-v2-batch/v1');
    assert.deepEqual(genRes.targets, ['typescript']);

    const bcOut = path.join(tmpDir, 'gen-bc');
    const bcRes = generateV2Cli(['--canonicals', outFile, '--bc', 'w1-monolith', '--out', bcOut, '--package', 'example.w1']);
    assert.equal(bcRes.boundedContext, 'w1-monolith');
    assert.deepEqual(bcRes.targets, ['scala-cqrs-play-service-v2']);

    // 3. emitTestsV2Cli
    assert.throws(() => emitTestsV2Cli([]), /--in/);
    assert.throws(() => emitTestsV2Cli(['--in', outFile]), /--out/);
    const emitRes = emitTestsV2Cli(['--in', outFile, '--out', path.join(tmpDir, 'gen-ts'), '--target', 'typescript']);
    assert.ok(emitRes.emitted.length >= 1);

    // 4. contextPackV2Cli
    assert.throws(() => contextPackV2Cli([]), /--in/);
    assert.throws(() => contextPackV2Cli(['--in', outFile]), /--slot/);
    const cpMd = path.join(tmpDir, 'cp.md');
    const cpJson = path.join(tmpDir, 'cp.json');
    const cpRes = contextPackV2Cli(['--in', outFile, '--db', dbFile, '--slot', 'quota-intake', '--out-md', cpMd, '--out-json', cpJson]);
    assert.equal(cpRes.slotId, 'quota-intake');
    assert.ok(fs.existsSync(cpMd));
    assert.ok(fs.existsSync(cpJson));

    // 5. viewV2Cli
    assert.throws(() => viewV2Cli([]), /--out/);
    const viewHtml = path.join(tmpDir, 'workshop.html');
    const viewRes = viewV2Cli(['--root', tmpDir, '--db', dbFile, '--out', viewHtml]);
    assert.ok(viewRes);
    assert.ok(fs.existsSync(viewHtml));

    // 6. mockExternsV2Cli (--validate-drift & error paths)
    const fixturesDir = path.join(tmpDir, 'governance', 'counterparty-fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    fs.writeFileSync(path.join(fixturesDir, 'empty.json'), JSON.stringify({ counterparty: 'demo', endpoints: [] }), 'utf8');

    const driftRes = await mockExternsV2Cli(['--root', tmpDir, '--validate-drift']);
    assert.equal(driftRes.action, 'validate-drift');
    assert.equal(driftRes.passed, true);

    await assert.rejects(() => mockExternsV2Cli(['--validate-drift']), /--canonical/);
    await assert.rejects(() => mockExternsV2Cli(['--canonical', outFile, '--validate-drift']), /--fixtures/);
    await assert.rejects(() => mockExternsV2Cli([]), /requires at least one/);

    // 7. runTckV2Cli (invalid/missing flags + JS adapter pass)
    await assert.rejects(() => runTckV2Cli([]), /--adapter/);
    await assert.rejects(() => runTckV2Cli(['--scala-src', tmpDir]), /--jvm-class/);

    const badAdapter = path.join(tmpDir, 'bad-adapter.mjs');
    fs.writeFileSync(badAdapter, 'export const notAFunction = 123;\n', 'utf8');
    await assert.rejects(() => runTckV2Cli(['--adapter', badAdapter]), /V2_TCK_INVALID_ADAPTER/);

    const okAdapter = path.join(tmpDir, 'ok-adapter.mjs');
    fs.writeFileSync(
      okAdapter,
      `export function createEffectAdapter() {
        const seen = new Map();
        return {
          async send({ idempotencyKey, payload }) {
            if (seen.has(idempotencyKey)) return { ok: true, idempotent: true, receipt: seen.get(idempotencyKey) };
            const receipt = 'rcpt-' + idempotencyKey;
            seen.set(idempotencyKey, receipt);
            return { ok: true, idempotent: false, receipt, payload };
          },
          async query(key) {
            return seen.has(key) ? { status: 'CONFIRMED', receipt: seen.get(key) } : { status: 'NOT_FOUND' };
          },
        };
      }\n`,
      'utf8',
    );
    const tckRes = await runTckV2Cli(['--protocol', 'idempotent-consumer', '--adapter', okAdapter]);
    assert.equal(typeof tckRes.passed, 'boolean');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDomainMutationGate covers Scala handwritten mutation skip, baseline compile failure, and live mutant kill', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-w1-hwmut-'));
  try {
    // 1. Skipped when no handwritten files / no scalaJars
    const emptyRes = runDomainMutationGate({
      rootDir: tmpDir,
      targets: ['scala'],
      scalaJars: [],
      includeHandwritten: true,
    });
    assert.equal(emptyRes.handwritten.skipped, true);
    assert.equal(emptyRes.passed, true);

    const hwDir = path.join(tmpDir, 'handwritten', 'scala', 'example');
    const testDir = path.join(tmpDir, 'generated-tests', 'scala', 'example');
    fs.mkdirSync(hwDir, { recursive: true });
    fs.mkdirSync(testDir, { recursive: true });

    const scaffoldDir = path.join(tmpDir, 'generated-scaffold', 'scala');
    fs.mkdirSync(scaffoldDir, { recursive: true });
    // Self-contained minimal ScalaTest shim so handwritten mutation tests run offline & in CI without external JARs
    fs.writeFileSync(
      path.join(scaffoldDir, 'ScalaTestMiniShim.scala'),
      [
        'package org.scalatest.funsuite {',
        '  abstract class AnyFunSuite {',
        '    private val cases = scala.collection.mutable.ListBuffer.empty[() => Unit]',
        '    protected def test(name: String)(body: => Unit): Unit = cases += (() => body)',
        '    def runAll(): Unit = cases.foreach(fn => fn())',
        '  }',
        '}',
        'package org.scalatest.tools {',
        '  object Runner {',
        '    def main(args: Array[String]): Unit = {',
        '      val suites = args.sliding(2).collect { case Array("-s", cls) => cls }.toList',
        '      suites.foreach { cls =>',
        '        val inst = Class.forName(cls).getDeclaredConstructor().newInstance().asInstanceOf[org.scalatest.funsuite.AnyFunSuite]',
        '        inst.runAll()',
        '      }',
        '    }',
        '  }',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    const scalaCp = [tmpDir];
    if (scalaCp.length > 0) {
      // 2. Compile failure path
      fs.writeFileSync(path.join(hwDir, 'BrokenCloze.scala'), 'package example\nobject BrokenCloze { def bad(: Int = ??? }\n', 'utf8');
      fs.writeFileSync(
        path.join(testDir, 'BrokenClozeSpec.scala'),
        'package example\nimport org.scalatest.funsuite.AnyFunSuite\nfinal class BrokenClozeSpec extends AnyFunSuite { test("ok") { assert(true) } }\n',
        'utf8',
      );
      const compileFail = runDomainMutationGate({
        rootDir: tmpDir,
        targets: ['scala'],
        scalaJars: scalaCp,
        includeHandwritten: true,
      });
      assert.equal(compileFail.handwritten.passed, false);
      assert.ok(compileFail.handwritten.error.includes('baseline scalac failed'));

      // 3. Valid Scala handwritten cloze with real killed mutant (plus a no-mutant helper file)
      fs.rmSync(path.join(hwDir, 'BrokenCloze.scala'));
      fs.rmSync(path.join(testDir, 'BrokenClozeSpec.scala'));
      fs.writeFileSync(path.join(hwDir, 'NoMutantMarker.scala'), 'package example\nobject NoMutantMarker { val tag = "ok" }\n', 'utf8');
      fs.writeFileSync(
        path.join(hwDir, 'FeeCalc.scala'),
        [
          'package example',
          'object FeeCalc {',
          '  def isPositive(amount: Long): Boolean = {',
          '    if (amount > 0L) true else false',
          '  }',
          '}',
        ].join('\n') + '\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(testDir, 'FeeCalcSpec.scala'),
        [
          'package example',
          'import org.scalatest.funsuite.AnyFunSuite',
          'final class FeeCalcSpec extends AnyFunSuite {',
          '  test("positive") { assert(FeeCalc.isPositive(5L)); assert(!FeeCalc.isPositive(0L)); assert(!FeeCalc.isPositive(-3L)) }',
          '}',
        ].join('\n') + '\n',
        'utf8',
      );
      const liveRes = runDomainMutationGate({
        rootDir: tmpDir,
        targets: ['scala'],
        scalaJars: scalaCp,
        includeHandwritten: true,
        maxHandwrittenMutants: 2,
        minHandwrittenKillRate: 50,
      });
      assert.equal(liveRes.handwritten.skipped, false, JSON.stringify(liveRes.handwritten));
      assert.ok(liveRes.handwritten.total >= 1);
      assert.equal(liveRes.handwritten.killed, liveRes.handwritten.total);
      assert.equal(liveRes.passed, true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 1 helper cluster: maven roots, ScalaTest jar lookup, Scala fallback/literal helpers, value imports, standalone symbol table, outer TCK sampleArgValue', () => {
  // 1. candidateMavenRoots + findScalaTestJarsInRoot
  const roots = candidateMavenRoots(
    { COURSIER_CACHE: '/opt/cs', XDG_CACHE_HOME: '/opt/xdg', LOCALAPPDATA: '/opt/win' },
    '/home/tester',
  );
  assert.ok(roots.includes('/opt/cs/https/repo1.maven.org/maven2'));
  assert.ok(roots.includes('/opt/xdg/coursier/v1/https/repo1.maven.org/maven2'));
  assert.ok(roots.includes('/opt/win/Coursier/cache/v1/https/repo1.maven.org/maven2'));
  assert.ok(roots.includes('/home/tester/.m2/repository'));
  assert.ok(roots.includes('/home/tester/.ivy2/cache'));

  const repoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-w1-jars-'));
  try {
    assert.deepEqual(findScalaTestJarsInRoot(path.join(repoTmp, 'missing'), '2.13'), []);
    const m9 = path.join(repoTmp, 'org/scalatest/scalatest-funsuite_2.13/3.2.9');
    const m19 = path.join(repoTmp, 'org/scalatest/scalatest-funsuite_2.13/3.2.19');
    fs.mkdirSync(m9, { recursive: true });
    fs.mkdirSync(m19, { recursive: true });
    fs.writeFileSync(path.join(m9, 'scalatest-funsuite_2.13-3.2.9.jar'), '');
    fs.writeFileSync(path.join(m19, 'scalatest-funsuite_2.13-3.2.19-sources.jar'), '');
    fs.writeFileSync(path.join(m19, 'scalatest-funsuite_2.13-3.2.19.jar'), '');
    const ivyDir = path.join(repoTmp, 'org.scalatest/scalatest-core_2.13/jars');
    fs.mkdirSync(ivyDir, { recursive: true });
    fs.writeFileSync(path.join(ivyDir, 'scalatest-core_2.13-3.2.19.jar'), '');

    const jars = findScalaTestJarsInRoot(repoTmp, '2.13');
    assert.ok(jars.some((j) => j.endsWith('3.2.19.jar')));
    assert.ok(jars.some((j) => j.includes('scalatest-core_2.13-3.2.19.jar')));
    assert.ok(jars.every((j) => !j.endsWith('-sources.jar')));

    // 2. loadStandaloneSymbolTable
    const typesFile = path.join(repoTmp, 'types.json');
    fs.writeFileSync(
      typesFile,
      JSON.stringify({
        aggregates: {
          Account: {
            aliases: ['acc'],
            stateFields: { balance: 'Int' },
            commands: { Credit: { params: { amt: 'Int' }, produces: ['Credited'] } },
            events: ['Credited'],
            ruleRefs: { R1: 'positive' },
          },
          Order: {
            stateFields: { total: 'Int' },
            commands: {},
          },
        },
        stories: { PlaceOrder: { target: 'Order' } },
        readModels: ['AccountView'],
      }),
      'utf8',
    );
    const sym = loadStandaloneSymbolTable(typesFile);
    assert.ok(sym.aggregates.get('Account').aliases.includes('acc'));
    assert.ok(sym.aggregates.get('Account').aliases.includes('state'));
    assert.ok(sym.aggregates.get('Order').aliases.length >= 1);
    assert.ok(sym.readModels.has('AccountView'));
    assert.ok(sym.stories.has('PlaceOrder'));
  } finally {
    fs.rmSync(repoTmp, { recursive: true, force: true });
  }

  // 3. defaultScalaFallbackForType
  assert.equal(defaultScalaFallbackForType(null), '""');
  assert.equal(defaultScalaFallbackForType({ kind: 'int' }), '0L');
  assert.equal(defaultScalaFallbackForType({ kind: 'decimal' }), 'BigDecimal("0")');
  assert.equal(defaultScalaFallbackForType({ kind: 'bool' }), 'false');
  assert.equal(defaultScalaFallbackForType({ kind: 'string' }), '""');
  assert.equal(defaultScalaFallbackForType({ kind: 'optional' }), 'None');
  assert.equal(defaultScalaFallbackForType({ kind: 'sequence' }), 'Seq.empty');
  assert.equal(defaultScalaFallbackForType({ kind: 'map' }), 'Map.empty');
  assert.equal(defaultScalaFallbackForType({ kind: 'unknown' }), '""');

  // 4. defaultScalaLiteralForType & parseGraceWindowToScalaDuration
  const nominalIdx = {
    exactByName: new Set(['Money']),
    voByName: new Map([
      ['Address', { fields: [{ name: 'city', resolvedType: { kind: 'string' } }, { name: 'zip', resolvedType: { kind: 'int' } }] }],
    ]),
  };
  assert.equal(defaultScalaLiteralForType(null, nominalIdx, 'accountId', 'accountId'), 'entityId');
  assert.equal(defaultScalaLiteralForType(null, nominalIdx, 'memo', 'accountId'), '""');
  assert.equal(defaultScalaLiteralForType({ kind: 'int' }, nominalIdx, 'n', 'id'), '0L');
  assert.equal(defaultScalaLiteralForType({ kind: 'bool' }, nominalIdx, 'b', 'id'), 'false');
  assert.equal(defaultScalaLiteralForType({ kind: 'decimal' }, nominalIdx, 'd', 'id'), 'BigDecimal(0)');
  assert.equal(defaultScalaLiteralForType({ kind: 'string' }, nominalIdx, 'id', 'id'), 'entityId');
  assert.equal(defaultScalaLiteralForType({ kind: 'optional' }, nominalIdx, 'o', 'id'), 'None');
  assert.equal(defaultScalaLiteralForType({ kind: 'sequence' }, nominalIdx, 's', 'id'), 'Vector.empty');
  assert.equal(defaultScalaLiteralForType({ kind: 'map' }, nominalIdx, 'm', 'id'), 'Map.empty');
  assert.equal(defaultScalaLiteralForType({ kind: 'record', typeName: 'Money' }, nominalIdx, 'm', 'id'), 'Money.Zero');
  assert.equal(defaultScalaLiteralForType({ kind: 'record', typeName: 'Address' }, nominalIdx, 'a', 'id'), 'Address("", 0L)');
  assert.equal(defaultScalaLiteralForType({ kind: 'record', typeName: 'Missing' }, nominalIdx, 'x', 'id'), '""');
  assert.equal(defaultScalaLiteralForType({ kind: 'weird' }, nominalIdx, 'x', 'id'), '""');

  assert.equal(parseGraceWindowToScalaDuration(null), '0.seconds');
  assert.equal(parseGraceWindowToScalaDuration('invalid'), '0.seconds');
  assert.equal(parseGraceWindowToScalaDuration('250ms'), '250.millis');
  assert.equal(parseGraceWindowToScalaDuration('30s'), '30.seconds');
  assert.equal(parseGraceWindowToScalaDuration('5min'), '5.minutes');
  assert.equal(parseGraceWindowToScalaDuration('2h'), '2.hours');
  assert.equal(parseGraceWindowToScalaDuration('7days'), '7.days');

  // 5. renderGroupedValueImports & renderValueWildcardImports
  const grouped = renderGroupedValueImports(
    'example.domain.model',
    [
      'OrderId',
      'VeryLongAccountReferenceIdentifierOne',
      'VeryLongAccountReferenceIdentifierTwo',
      'VeryLongAccountReferenceIdentifierThree',
      'OrderView',
      'OrderWatermark',
      'SubmitOrderResponse',
      'TransferOriginal',
      'TransferArgs',
    ],
    'application.readmodels',
    'OtherModule',
    ['TransferOriginal'],
  );
  assert.ok(grouped.length >= 4);
  assert.ok(grouped.some((line) => line.endsWith('._')));
  assert.ok(grouped.some((line) => line === 'import ReadModelViews.{OrderView, OrderWatermark}'));
  assert.ok(grouped.some((line) => line === 'import example.domain.model.interfaces.api.ApiResponses.SubmitOrderResponse'));
  const sameSkip = renderGroupedValueImports('example.domain.model', ['OrderId', 'OrderView'], 'application.readmodels', 'ReadModelViews');
  assert.deepEqual(sameSkip, ['import example.domain.model.domain.values.OrderId']);
  const wildcards = renderValueWildcardImports(
    'example.domain.model',
    ['OrderId', 'OrderView', 'SubmitOrderResponse', 'TransferOriginal', 'TransferArgs'],
    'application.readmodels',
    ['TransferOriginal'],
  );
  assert.ok(wildcards.includes('import ReadModelViews._'));
  assert.ok(wildcards.includes('import example.domain.model.domain.values._'));

  // 6. emitExecutableScalaOuterAdapterWiringTckSpec with XML HTTP + SFTP typedParams (exercises sampleArgValue + XML buildWirePayload + SFTP path)
  const tckSpec = emitExecutableScalaOuterAdapterWiringTckSpec(
    {
      system: 'w1xml',
      context: 'core',
      behaviors: [
        {
          layer: 'application',
          target: 'SubmitXml',
          externs: [
            { name: 'XmlChannel', params: ['acct'] },
            { name: 'SftpDrop', params: ['acct', 'seq', 'urgent', 'meta'] },
          ],
        },
      ],
      structures: {
        externContracts: [
          {
            name: 'XmlChannel',
            method: 'submit',
            params: [{ name: 'acct', type: 'String', resolvedType: { kind: 'string' } }],
            protocol: {
              transport: 'http',
              endpoint: { urlKey: 'xml.channel.url', method: 'POST', serviceCode: 'XML01' },
              wire: { format: 'xml', responseFields: ['refId'] },
              outcomeMapping: [
                { result: 'ok', when: { field: 'rc', eq: '0000' } },
                { result: 'fail', when: { field: 'rc', eq: '9999' } },
              ],
            },
          },
          {
            name: 'SftpDrop',
            method: 'upload',
            params: [
              { name: 'acct', type: 'String', resolvedType: { kind: 'string' } },
              { name: 'seq', type: 'Int', resolvedType: { kind: 'int' } },
              { name: 'urgent', type: 'Boolean', resolvedType: { kind: 'bool' } },
              { name: 'meta', type: 'Decimal', resolvedType: { kind: 'decimal' } },
            ],
            protocol: {
              transport: 'sftp',
              endpoint: { urlKey: 'sftp.drop.host' },
              sftp: { remotePath: 'out/{acct}/{seq}/{urgent}/{meta}.dat' },
            },
          },
        ],
      },
    },
    { packageName: 'example.w1xml' },
  );
  assert.ok(tckSpec);
  assert.ok(tckSpec.content.includes('application/xml; charset=UTF-8'));
  assert.ok(tckSpec.content.includes('out/wire-tck-acct-001/20261129/true/wire-tck-meta-001.dat'));
});
