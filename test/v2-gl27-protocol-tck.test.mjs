import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { emitV1OrchestrationSuite } from '../lib/v2/bridge/v1-strict-orchestration.mjs';
import { emitExecutableScalaConnectorProtocolTckSpecs } from '../lib/v2/test-emitter/connector-protocol-tck.mjs';
import { emitV1ReadsideSuite } from '../lib/v2/bridge/v1-strict-readside.mjs';
import { emitV1BlockD } from '../lib/v2/bridge/v1-strict-block-cd.mjs';
import { loadV2Structures } from '../lib/v2/structure-loader.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SAMPLE_YAML_OK = `schemaVersion: co-arising.structure/v2
system: appssv
context: savings-plan
ports:
  - name: PurchasePipelinePort
    kind: inbound
    operations:
      - name: confirmStage
        params:
          - name: fileName
            type: String
          - name: filePath
            type: String
externContracts:
  - name: eamsPurchaseNotifyAccepted
    ownerPort: PurchasePipelinePort
    params:
      - name: fileName
        type: String
      - name: filePath
        type: String
    protocol:
      transport: http
      endpoint:
        urlKey: eams.server.url
        method: POST
        serviceCode: "F0100019"
      wire:
        format: xml
        envelope: [serviceCode, channel, channelSerialNumber, transDate, transTime]
        bodyFields: [appSsvFileName, appSsvFilePath]
      outcomeMapping:
        - when: { field: returnCode, eq: "000000" }
          result: true
        - when: { field: returnCode, in: ["EA000577", "EXIST"] }
          result: true
          semantics: idempotent-duplicate
        - when: { default: true }
          result: unknown
      idempotencyKey: channelSerialNumber
      timeout: 15s
      retries: { max: 3, backoff: exp }
      legacyAnchor: "EamsSystemServices.java:104 / PurchaseNotifyXml.java:29"
  - name: p2bPurchaseFlowRecorded
    ownerPort: PurchasePipelinePort
    params:
      - name: itemNumber
        type: String
    protocol:
      transport: http
      endpoint:
        urlKey: p2b.notify.flow.url
        method: POST
      wire:
        format: json
        envelope: []
        bodyFields: [seq]
      outcomeMapping:
        - when: { field: success, eq: "1" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: seq
      timeout: 15s
  - name: ftpRequestFileTransferred
    ownerPort: PurchasePipelinePort
    params:
      - name: batchNumber
        type: String
    protocol:
      transport: sftp
      endpoint:
        urlKey: ftp.host
      wire:
        format: file
      sftp:
        op: upload
        remotePath: "purchase/request/{batchNumber}.txt"
      timeout: 30s
  - name: quotaHeartbeatVerified
    ownerPort: PurchasePipelinePort
    params:
      - name: quotaToken
        type: String
    protocol:
      transport: http
      endpoint:
        urlKey: quota.server.url
        method: GET
      wire:
        format: json
        envelope: []
        bodyFields: []
      outcomeMapping:
        - when: { field: returnCode, eq: "000000" }
          result: true
        - when: { default: true }
          result: unknown
      timeout: 2s
`;

const SAMPLE_YAML_BAD = `schemaVersion: co-arising.structure/v2
system: appssv
context: savings-plan
ports:
  - name: PurchasePipelinePort
    kind: inbound
    operations: []
externContracts:
  - name: literalUrlExtern
    ownerPort: PurchasePipelinePort
    params:
      - name: fileName
        type: String
    protocol:
      transport: http
      endpoint:
        urlKey: "https://prod.bank.internal/eams"
      outcomeMapping:
        - when: { field: returnCode, eq: "000000" }
          result: true
  - name: invalidPathExtern
    ownerPort: PurchasePipelinePort
    params:
      - name: fileName
        type: String
    protocol:
      transport: http
      endpoint:
        urlKey: "bad key with spaces!"
      outcomeMapping:
        - when: { default: true }
          result: unknown
`;

describe('GL-27 P1/P2/P3-b: externContracts[].protocol loader, codegen & full HTTP+SFTP TCK', () => {
  it('P1: normalizes HTTP+SFTP protocols and enforces literal-URL, HOCON-path & default-arm gates', () => {
    const dirOk = mkdtempSync(join(tmpdir(), 'gl27-ok-'));
    const dirBad = mkdtempSync(join(tmpdir(), 'gl27-bad-'));
    try {
      writeFileSync(join(dirOk, 'purchase.yaml'), SAMPLE_YAML_OK, 'utf8');
      const okRes = loadV2Structures(dirOk);
      const protoErrors = okRes.diagnostics.filter(d => d.code?.startsWith('V2_EXTERN_PROTOCOL'));
      assert.equal(protoErrors.length, 0, `unexpected protocol diagnostics: ${JSON.stringify(protoErrors)}`);
      assert.equal(okRes.structures.externContracts.length, 4);
      assert.equal(okRes.structures.externContracts[0].protocol.timeoutMs, 15000);
      assert.equal(okRes.structures.externContracts[2].protocol.transport, 'sftp');
      assert.equal(okRes.structures.externContracts[3].protocol.timeoutMs, 2000);

      writeFileSync(join(dirBad, 'bad.yaml'), SAMPLE_YAML_BAD, 'utf8');
      const badRes = loadV2Structures(dirBad);
      const codes = new Set(badRes.diagnostics.map(d => d.code));
      assert.ok(codes.has('V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT'), 'must reject literal URL in urlKey');
      assert.ok(codes.has('V2_EXTERN_PROTOCOL_INVALID_URL_KEY'), 'must reject unsafe HOCON path in urlKey');
      assert.ok(codes.has('V2_EXTERN_PROTOCOL_MISSING_DEFAULT'), 'must reject outcomeMapping without default arm');
    } finally {
      rmSync(dirOk, { recursive: true, force: true });
      rmSync(dirBad, { recursive: true, force: true });
    }
  });

  it('P2: emits bare HOCON urlKey in service.conf, conditional sshd-sftp (Compile) in build.sbt & cloze guidance', () => {
    const dirOk = mkdtempSync(join(tmpdir(), 'gl27-p2-'));
    try {
      writeFileSync(join(dirOk, 'purchase.yaml'), SAMPLE_YAML_OK, 'utf8');
      const { structures } = loadV2Structures(dirOk);
      const canonical = {
        system: 'appssv',
        context: 'savings-plan',
        canonicalSha256: '0123456789abcdef',
        structures,
        behaviors: [],
        eventFolds: [],
      };
      const orch = emitV1OrchestrationSuite(canonical, { packageName: 'com.yiguanjinrong.appssv' });
      const hwCode = orch.handwrittenFiles['handwritten/scala/com/yiguanjinrong/appssv/infrastructure/connectors/PurchasePipelinePortConnectorImpl.scala'];
      assert.ok(hwCode.includes('[GL-27 protocol] transport=http urlKey=eams.server.url method=POST serviceCode=F0100019'));
      assert.ok(hwCode.includes('[GL-27 protocol] transport=sftp urlKey=ftp.host'));

      const cd = emitV1BlockD(canonical, { packageName: 'com.yiguanjinrong.appssv' });
      const svcConf = cd.files['conf/service.conf'];
      assert.ok(svcConf.includes('eams.server.url = ${EAMS_SERVER_URL}'), `service.conf missing bare eams.server.url:\n${svcConf}`);
      assert.ok(svcConf.includes('ftp.host = ${FTP_HOST}'), `service.conf missing bare ftp.host:\n${svcConf}`);
      assert.ok(!svcConf.includes('extern.endpoints.'), 'must emit bare HOCON path matching sys.props');

      const buildSbt = cd.files['build.sbt'];
      assert.ok(buildSbt.includes('"org.apache.sshd" % "sshd-sftp" % "2.12.1",'), 'build.sbt must include sshd-sftp in Compile scope when sftp protocol exists');
      assert.ok(!buildSbt.includes('"sshd-sftp" % "2.12.1" % Test'), 'sshd-sftp must not be restricted to Test scope');
    } finally {
      rmSync(dirOk, { recursive: true, force: true });
    }
  });

  it('P3-b: emits Scala 2.12/2.13 portable TCK with 5 HTTP groups, embedded sshd-sftp & cancelOnClozeNotImplemented', () => {
    const dirOk = mkdtempSync(join(tmpdir(), 'gl27-p3-'));
    try {
      writeFileSync(join(dirOk, 'purchase.yaml'), SAMPLE_YAML_OK, 'utf8');
      const { structures } = loadV2Structures(dirOk);
      const canonical = {
        system: 'appssv',
        context: 'savings-plan',
        canonicalSha256: '0123456789abcdef',
        structures,
        behaviors: [],
      };
      const specs = emitExecutableScalaConnectorProtocolTckSpecs(canonical, { packageName: 'com.yiguanjinrong.appssv' });
      assert.equal(specs.length, 1);
      const code = specs[0].content;
      // Portability & GL-24 alignment
      assert.ok(!code.includes('CollectionConverters'), 'must remain Scala 2.12/2.13 portable');
      assert.ok(!code.includes('.fold(sys.props.remove'), 'must avoid Option.fold type mismatch');
      assert.ok(code.includes('cancelOnClozeNotImplemented'), 'must cancel on CLOZE_NOT_IMPLEMENTED');
      // Full 5 HTTP groups
      assert.ok(code.includes('wire.envelope field channel'));
      assert.ok(code.includes('EA000577'));
      assert.ok(code.includes('4b/5 adversarial malformed wire body'));
      assert.ok(code.includes('4c/5 adversarial partial-success batch'));
      // 5/5 clamp: emitted ONLY when delay can exceed the configured timeout —
      // a clamped delay below the declared timeout would wrongly fail honest connectors
      assert.ok(code.includes('5/5 timeout clamp under delayed server (2400ms > 2000ms)'), '2s contract must emit a runtime clamp test (delay > declared timeout)');
      assert.ok(code.includes('delayMs = 2400L'));
      assert.ok(code.includes('5/5 timeout clamp deferred to S1 chaos TCK'), '15s/30s contracts must defer the clamp to the S1 chaos TCK');
      assert.ok(!code.includes('delayMs = 2500L'), 'must not clamp long timeouts below their declared value');
      // Embedded in-process Apache MINA sshd-sftp (zero Docker)
      assert.ok(code.includes('SshServer.setUpDefaultServer()'));
      assert.ok(code.includes('VirtualFileSystemFactory'));
      assert.ok(code.includes('sftp embedded sshd-sftp harness smoke'));
      // sftp.op + remotePath semantic cases: template substituted, positive & negative
      assert.ok(code.includes('sftp semantic (upload) remote file present -> true'));
      assert.ok(code.includes('sftp semantic (upload) remote file absent -> false'));
      assert.ok(code.includes('rootDir.resolve("purchase/request/tck-batchNumber-001.txt")'));
      assert.ok(!code.includes('res || !res'), 'SFTP test must not carry a tautological assertion');
      assert.ok(!code.includes('"fs.root.dir"'), 'SFTP TCK harness must not publish fs.root.dir (forces real SSH/SFTP client protocol)');

      // build.sbt must put sshd-sftp in Compile scope when SFTP contracts exist
      const blockD = emitV1BlockD(canonical, { packageName: 'com.yiguanjinrong.appssv' });
      const buildSbt = blockD.files?.['build.sbt'] ?? '';
      assert.ok(buildSbt.includes('"org.apache.sshd" % "sshd-sftp" % "2.12.1",'), 'sshd-sftp must be Compile scope for real SshClient');
      assert.ok(!buildSbt.includes('"sshd-sftp" % "2.12.1" % Test'), 'sshd-sftp must not be restricted to Test scope');
    } finally {
      rmSync(dirOk, { recursive: true, force: true });
    }
  });

  it('validates readModels[].queries and emits secondary repository/query/SQL methods', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gl27-rm-queries-'));
    try {
      writeFileSync(join(dir, 'rm.yaml'), `
schemaVersion: co-arising.structures/v2
system: demo
context: billing
aggregates:
  - name: BatchExec
    stateFields:
      - jobNumber: String = ""
      - phase: String = "new"
    commands:
      - name: StartBatch
        parameters:
          - jobNumber: String
        produces: [BatchStarted]
    events:
      - name: BatchStarted
        fields:
          - jobNumber: String
readModels:
  - name: batch-view
    sourceAggregate: BatchExec
    sourceEvents: [BatchStarted]
    fields:
      - name: batchId
        type: String
        source: aggregateIdentity
      - name: jobNumber
        type: String
        source: stateField:jobNumber
    queries:
      - name: findByJobNumber
        by: jobNumber
`, 'utf8');
      const ok = loadV2Structures(dir);
      assert.equal(ok.diagnostics.filter(d => d.severity === 'error').length, 0, JSON.stringify(ok.diagnostics));
      assert.deepEqual(ok.structures.readModels[0].queries, [{ name: 'findByJobNumber', by: 'jobNumber' }]);

      const canonical = {
        meta: { system: 'demo', context: 'billing', canonicalSha256: 'deadbeef' },
        structures: ok.structures,
        behaviors: [],
      };
      const rsFiles = emitV1ReadsideSuite(canonical, { packageName: 'com.demo.billing' }).files ?? {};
      const repoTrait = Object.entries(rsFiles).find(([k]) => k.endsWith('BatchReadsideRepository.scala'))?.[1] ?? '';
      const querySvc = Object.entries(rsFiles).find(([k]) => k.endsWith('BatchViewQueryService.scala'))?.[1] ?? '';
      const repoImpl = Object.entries(rsFiles).find(([k]) => k.endsWith('BatchReadsideRepositoryImpl.scala'))?.[1] ?? '';
      assert.ok(repoTrait.includes('def findByJobNumber(jobNumber: String): Future[Seq[BatchView]]'));
      assert.ok(querySvc.includes('def findByJobNumber(jobNumber: String): Future[Seq[BatchView]] ='));
      assert.ok(repoImpl.includes('override def findByJobNumber(jobNumber: String): Future[Seq[BatchView]] = Future {'));
      assert.ok(repoImpl.includes('WHERE job_number = $jobNumber'));

      // Invalid query field & reserved name must emit diagnostics
      writeFileSync(join(dir, 'rm.yaml'), `
schemaVersion: co-arising.structures/v2
system: demo
context: billing
readModels:
  - name: batch-view
    fields:
      - name: batchId
        type: String
        source: aggregateIdentity
    queries:
      - name: findByMissing
        by: nonExistentField
      - name: findById
        by: batchId
`, 'utf8');
      const bad = loadV2Structures(dir);
      const codes = bad.diagnostics.map(d => d.code);
      assert.ok(codes.includes('V2_READMODEL_QUERY_UNKNOWN_FIELD'), JSON.stringify(codes));
      assert.ok(codes.includes('V2_READMODEL_QUERY_INVALID_NAME'), JSON.stringify(codes));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
