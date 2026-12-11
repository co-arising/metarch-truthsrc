// Hardening Wave 2 group B permanent regression probes (H-08, H-09).
// Each probe was verified RED on 82ea2da before its fix, GREEN after.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { generateScalaCqrsPlayServiceV2 } from '../generators/scala-cqrs-play-service-v2/generate.mjs';
import { emitV1BlockD } from '../lib/v2/targets/scala-play/block-cd.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function makeCanonical() {
  return {
    schemaVersion: 'co-arising.canonical-v2/v1',
    system: 'wave2b',
    context: 'orders',
    canonicalSha256: 'wave2btestsha256',
    structures: {
      exactTypes: [],
      valueObjects: [],
      ports: [],
      aggregates: [{
        name: 'Order',
        aliases: ['order', 'state'],
        stateFields: [
          { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
          { name: 'amount', type: 'Long', resolvedType: { kind: 'long' } },
        ],
        commands: [{
          name: 'CreateOrder',
          parameters: [{ name: 'orderId', type: 'String', resolvedType: { kind: 'string' } }],
          produces: ['OrderCreated'],
        }],
        events: [{
          name: 'OrderCreated',
          fields: [
            { name: 'orderId', type: 'String', resolvedType: { kind: 'string' } },
            { name: 'amount', type: 'Long', resolvedType: { kind: 'long' } },
          ],
        }],
      }],
      stories: [{ name: 'OrderFulfillment', ports: [], responses: [] }],
      readModels: [{
        name: 'OrderSummaryView',
        sourceAggregate: 'Order',
        sourceEvents: ['OrderCreated'],
        fields: [
          { name: 'orderId', type: 'String', resolvedType: { kind: 'string' }, source: 'aggregateIdentity' },
          { name: 'amount', type: 'Long', resolvedType: { kind: 'long' }, source: 'stateField:amount' },
        ],
      }],
    },
    behaviors: [{
      layer: 'application',
      target: 'OrderFulfillment',
      rules: [{
        id: 'P1',
        triggerKind: 'event',
        command: 'Order.OrderCreated',
        actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'Order.CreateOrder' }],
      }],
    }],
  };
}

const blockDFiles = () => emitV1BlockD(makeCanonical(), { packageName: 'example.wave2b' }).files;
const bySuffix = (files, suffix) => {
  const hit = Object.entries(files).find(([k]) => k.endsWith(suffix));
  assert.ok(hit, `expected emitted file ending ${suffix}; got ${Object.keys(files).join(', ')}`);
  return hit[1];
};

describe('H-08 conf/build reconciliation + validate fail-fast + dev.conf out of prod path', () => {
  test('conf references (mongo journal, postgresql driver by default, scalikejdbc PlayModule) all have build deps', () => {
    const files = blockDFiles();
    const conf = Object.entries(files)
      .filter(([k]) => k.startsWith('conf/'))
      .map(([, v]) => v).join('\n');
    const build = bySuffix(files, 'build.sbt');
    assert.match(conf, /akka-contrib-mongodb-persistence-journal/);
    assert.match(conf, /org\.postgresql\.Driver/); // H-08 decided 2026-12-11: bindings sqlDialect, default postgresql
    assert.match(conf, /scalikejdbc\.PlayModule/);
    assert.match(build, /akka-persistence-mongo-scala/, 'mongo journal plugin has no build dependency');
    assert.match(build, /"org\.postgresql" % "postgresql"/, 'postgresql driver has no build dependency');
    assert.match(build, /scalikejdbc-play-initializer/, 'scalikejdbc.PlayModule has no build dependency');
  });

  test('generation-time reconciliation gate exists and rejects conf/build mismatch', async () => {
    const mod = await import('../lib/v2/targets/scala-play/conf-build-reconcile.mjs');
    assert.equal(typeof mod.assertConfBuildConsistent, 'function');
    assert.throws(
      () => mod.assertConfBuildConsistent({
        'conf/persistence.conf': 'journal.plugin = "akka-contrib-mongodb-persistence-journal"',
        'build.sbt': 'libraryDependencies ++= Seq()',
      }),
      /CONF_BUILD_MISMATCH.*akka-persistence-mongo-scala/s,
    );
    assert.throws(
      () => mod.assertConfBuildConsistent({
        'conf/application.conf': 'play.modules.enabled += "scalikejdbc.PlayModule"',
        'conf/service.conf': 'db.default.driver = "com.mysql.cj.jdbc.Driver"',
        'build.sbt': 'libraryDependencies ++= Seq("org.scalikejdbc" %% "scalikejdbc" % "3.5.0")',
      }),
      /CONF_BUILD_MISMATCH/,
    );
  });

  test('validate is a real fail-fast implementation, not Unit = ()', () => {
    const files = blockDFiles();
    const cfg = bySuffix(files, 'OrdersServiceConfiguration.scala');
    assert.ok(!/def validate\(config: Configuration\): Unit = \(\)/.test(cfg), 'validate still empty');
    assert.match(cfg, /IllegalStateException/);
    assert.match(cfg, /play\.http\.secret\.key/);
    assert.match(cfg, /Class\.forName/);
  });

  test('dev.conf is not emitted into the production conf path', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2b-h08-'));
    try {
      generateScalaCqrsPlayServiceV2(makeCanonical(), { outDir: tmpDir, packageName: 'example.wave2b' });
      assert.equal(
        fs.existsSync(path.join(tmpDir, 'generated-scaffold/conf/dev.conf')), false,
        'dev.conf (hardcoded secret, wildcard hosts) must not ship in generated-scaffold/conf');
      assert.equal(
        fs.existsSync(path.join(tmpDir, 'handwritten/local/dev.conf')), true,
        'dev.conf should land in handwritten/local/ (never overwritten)');
      const prodConf = fs.readdirSync(path.join(tmpDir, 'generated-scaffold/conf'))
        .map(f => fs.readFileSync(path.join(tmpDir, 'generated-scaffold/conf', f), 'utf8')).join('\n');
      assert.ok(!prodConf.includes('dev-local'), 'hardcoded dev secret leaked into production conf');
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });
});

describe('H-09 projection exactly-once skeleton', () => {
  test('readside + policy projections use exactlyOnce JdbcHandler, never atLeastOnce', () => {
    const files = blockDFiles();
    const proj = bySuffix(files, 'OrderSummaryReadsideProjection.scala');
    assert.match(proj, /JdbcProjection\.exactlyOnce\(/);
    assert.match(proj, /ExactlyOnceProjection/);
    const runner = bySuffix(files, 'PolicyOnCreateOrderRunner.scala');
    assert.match(runner, /JdbcProjection\.exactlyOnce\(/);
    assert.match(runner, /ExactlyOnceProjection/);
    const allScala = Object.entries(files).filter(([k]) => k.endsWith('.scala')).map(([, v]) => v).join('\n');
    assert.ok(!allScala.includes('atLeastOnce'), 'atLeastOnce still emitted');
    assert.ok(!allScala.includes('AtLeastOnceProjection'), 'AtLeastOnceProjection still emitted');
  });

  test('handlers are sync JdbcHandlers receiving the projection session', () => {
    const files = blockDFiles();
    const handler = bySuffix(files, 'OrderSummaryReadsideProjectionHandler.scala');
    assert.match(handler, /extends JdbcHandler\[EventEnvelope\[Any\], ScalikeJdbcProjectionSession\]/);
    assert.match(handler, /def process\(session: ScalikeJdbcProjectionSession, envelope: EventEnvelope\[Any\]\): Unit/);
    const policyHandler = bySuffix(files, 'PolicyOnCreateOrderHandler.scala');
    assert.match(policyHandler, /extends JdbcHandler\[EventEnvelope\[Any\], ScalikeJdbcProjectionSession\]/);
    assert.match(policyHandler, /def process\(session: ScalikeJdbcProjectionSession, envelope: EventEnvelope\[Any\]\): Unit/);
  });

  test('handler write path uses TxSession token, never self-opened transaction', () => {
    const files = blockDFiles();
    const handler = bySuffix(files, 'OrderSummaryReadsideProjectionHandler.scala');
    assert.ok(!handler.includes('DB.localTx') && !handler.includes('DB.autoCommit'));
    assert.ok(!handler.includes('repository.upsert('), 'handler must write via TxSession port, not async upsert');
    assert.match(handler, /repository\.upsertTx\(session,/);
    const repo = bySuffix(files, 'OrderSummaryReadsideRepository.scala');
    assert.match(repo, /def upsertTx\(tx: TxSession,/);
    assert.match(repo, /def findByIdTx\(tx: TxSession,/);
    const impl = bySuffix(files, 'OrderSummaryReadsideRepositoryImpl.scala');
    const upsertTxBody = impl.slice(impl.indexOf('def upsertTx'));
    assert.ok(!upsertTxBody.includes('DB.localTx'), 'upsertTx must not self-open a transaction');
    assert.match(upsertTxBody, /tx\.withTxConnection/);
    const txSession = bySuffix(files, 'application/projection/TxSession.scala');
    assert.match(txSession, /trait TxSession/);
    // scalikejdbc DBSession(conn) is auto-commit: it flips the projection
    // connection back to autoCommit=true and silently breaks exactly-once
    // atomicity. All Tx write sites must go through TxSession.dbSession.
    // The helper lives on ScalikeJdbcProjectionSession, not TxSession:
    // TxSession stays framework-free (java.sql only) so application-layer
    // ports referencing it compile in the standalone oracle partition.
    assert.doesNotMatch(txSession, /scalikejdbc/);
    const scalikeSession = bySuffix(files, 'application/projection/ScalikeJdbcProjectionSession.scala');
    assert.match(scalikeSession, /def dbSession\(conn: Connection\): DBSession = DBSession\(conn, Some\(new Tx\(conn\)\)\)/);
    assert.doesNotMatch(impl, /DBSession\(conn\)/);
    assert.match(impl, /ScalikeJdbcProjectionSession\.dbSession\(conn\)/);
  });

  test('incremental fold replay is idempotent by default (projection_applied ledger in same tx)', () => {
    const files = blockDFiles();
    const handler = bySuffix(files, 'OrderSummaryReadsideProjectionHandler.scala');
    assert.match(handler, /markAppliedTx\(session,/);
    const impl = bySuffix(files, 'OrderSummaryReadsideRepositoryImpl.scala');
    assert.match(impl, /projection_applied/);
    assert.match(impl, /ON CONFLICT.*DO NOTHING|INSERT IGNORE/);
    const schema = bySuffix(files, 'OrderSummaryReadsideSchema.scala');
    assert.match(schema, /projection_applied/);
  });

  test('policy DLQ bury writes through the projection session, not its own transaction', () => {
    const files = blockDFiles();
    const bury = bySuffix(files, 'PolicyDlqBury.scala');
    assert.match(bury, /def buryTx\(tx: TxSession,/);
    const buryTxBody = bury.slice(bury.indexOf('def buryTx'));
    assert.ok(!buryTxBody.includes('DB.localTx'), 'buryTx must not self-open a transaction');
    assert.match(buryTxBody, /tx\.withTxConnection/);
    assert.doesNotMatch(bury, /DBSession\(conn\)/);
    assert.match(bury, /ScalikeJdbcProjectionSession\.dbSession\(conn\)/);
  });

  test('Ring1 lint gate forbids atLeastOnce in projection templates', () => {
    const lint = read('tools/lint.mjs');
    assert.ok(!lint.includes("mustContain: ['JdbcProjection.atLeastOnceAsync'"),
      'lint still requires atLeastOnceAsync');
    assert.match(lint, /JdbcProjection\.exactlyOnce/);
    assert.match(lint, /atLeastOnce/);
  });
});
