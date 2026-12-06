import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runSbtScoverage } from '../lib/v2/verify-gate.mjs';
import { buildSubdomainMapDiagram } from '../lib/v2/diagrams.mjs';
import { compileExecution } from '../lib/execution/compile.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'truthsrc-wave4-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Wave4 coverage: runSbtScoverage handles missing build.sbt, sbtDir discovery, and spawn outcomes', () => {
  withTempDir(dir => {
    const missing = runSbtScoverage(dir, {
      spawnFn: () => { throw new Error('must not invoke spawnFn when build.sbt missing'); },
    });
    assert.equal(missing.ran, false);
    assert.equal(missing.passed, false);
    assert.match(missing.error, /no build\.sbt found/u);

    mkdirSync(join(dir, 'play-scaffold'), { recursive: true });
    writeFileSync(join(dir, 'play-scaffold/build.sbt'), 'name := "play-demo"\n', 'utf8');
    const calls = [];
    const spawnErr = runSbtScoverage(dir, {
      spawnFn: (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts.cwd });
        return { error: new Error('spawn sbt ENOENT') };
      },
    });
    assert.equal(spawnErr.ran, true);
    assert.equal(spawnErr.passed, false);
    assert.equal(spawnErr.exitCode, null);
    assert.equal(spawnErr.error, 'spawn sbt ENOENT');
    assert.equal(calls[0].cwd, join(dir, 'play-scaffold'));

    mkdirSync(join(dir, 'generated-scaffold'), { recursive: true });
    writeFileSync(join(dir, 'generated-scaffold/build.sbt'), 'name := "gen-demo"\n', 'utf8');
    const stderrFail = runSbtScoverage(dir, {
      spawnFn: (_cmd, _args, opts) => {
        calls.push({ cwd: opts.cwd });
        return { status: 1, stderr: '  scoverage plugin missing  \n', stdout: '' };
      },
    });
    assert.equal(stderrFail.ran, true);
    assert.equal(stderrFail.passed, false);
    assert.equal(stderrFail.exitCode, 1);
    assert.equal(stderrFail.error, 'scoverage plugin missing');
    assert.equal(calls[1].cwd, join(dir, 'generated-scaffold'));

    writeFileSync(join(dir, 'build.sbt'), 'name := "root-demo"\n', 'utf8');
    const stdoutFail = runSbtScoverage(dir, {
      spawnFn: () => ({ status: 2, stderr: '', stdout: 'coverage threshold failed\n' }),
    });
    assert.equal(stdoutFail.passed, false);
    assert.equal(stdoutFail.error, 'coverage threshold failed');

    const fallbackFail = runSbtScoverage(dir, {
      spawnFn: () => ({ status: 3, stderr: '', stdout: '' }),
    });
    assert.equal(fallbackFail.passed, false);
    assert.equal(fallbackFail.error, 'sbt coverage failed');

    const ok = runSbtScoverage(dir, {
      spawnFn: (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts.cwd });
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(ok.ran, true);
    assert.equal(ok.passed, true);
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.sbtDir, dir);
    assert.deepEqual(calls[2].args, ['-batch', 'coverage', 'test', 'coverageReport']);
  });
});

test('Wave4 coverage: buildSubdomainMapDiagram normalizes nested and legacy domainMap integrations', () => {
  const canonicals = [
    { system: 'commerce', subdomain: 'orders', subdomainType: 'core', context: 'commerce-bc' },
    { system: 'commerce', subdomain: 'billing', subdomainType: 'supporting', context: 'finance-bc' },
    { system: 'commerce', subdomain: 'shipping', subdomainType: 'generic', context: 'fulfillment-bc' },
  ];
  const domainMap = {
    boundedContexts: [
      { name: 'commerce-bc', subdomains: ['orders'] },
      { name: 'finance-bc', subdomains: ['billing'] },
      { name: 'fulfillment-bc', subdomains: ['shipping'] },
    ],
    integrations: [
      {
        id: 'integ-nested-cmd',
        from: { subdomain: 'orders', event: 'OrderPlaced' },
        to: { subdomain: 'billing', command: 'CreateInvoice' },
        relation: 'Customer-Supplier',
        boundaryKind: 'cross-bc',
      },
      {
        id: 'integ-nested-port',
        from: { subdomain: 'billing', event: 'InvoicePaid' },
        to: { subdomain: 'shipping', port: 'ShipmentPort' },
      },
      {
        id: 'integ-legacy-flat',
        upstreamSubdomain: 'shipping',
        upstreamEvent: 'ParcelDispatched',
        downstreamSubdomain: 'orders',
        downstreamTarget: 'MarkShipped',
      },
    ],
  };

  const diagram = buildSubdomainMapDiagram(canonicals, domainMap, null);
  assert.equal(diagram.id, 'subdomain-map');
  assert.equal(diagram.structured.edges.length, 3);
  assert.match(diagram.mermaid, /Customer-Supplier: OrderPlaced → CreateInvoice/u);
  assert.match(diagram.mermaid, /U\/D-ACL: InvoicePaid → ShipmentPort/u);
  assert.match(diagram.mermaid, /U\/D-ACL: ParcelDispatched → MarkShipped/u);
  assert.match(diagram.cml, /ContextMap commerceContextMap/u);
  assert.match(diagram.cml, /BoundedContext commerce_bc implements orders/u);
});

test('Wave4 coverage: compileExecution v2 validateVersionedRunSpec enforces versions, managed mode, and operations', () => {
  const monarchRefText = readFileSync(join(REPO_ROOT, 'skills/coarising_saga_monarch/references/monarch_execution_schema.md'), 'utf8');
  const execJsonBlocks = [...monarchRefText.matchAll(/```json\n([\s\S]*?)```/gu)].map((m) => JSON.parse(m[1]));
  const portPipeline = structuredClone(execJsonBlocks.find((obj) => obj.id === 'external-dispatch-run'));
  assert.ok(portPipeline, 'expected external-dispatch-run example');
  portPipeline.execution.schemaVersion = 'truthsrc.execution/v2';

  const stepId = portPipeline.steps[0].id;
  const planVersion = portPipeline.execution.recovery.planVersion;
  const canonical = {
    schemaVersion: 'truthsrc/v1',
    workshop: 'wave4-exec-v2',
    pipelines: [portPipeline],
  };

  const makeBinding = (runOverrides = {}) => ({
    schemaVersion: 'truthsrc.execution-binding/v2',
    pipelines: [
      {
        pipelineId: 'external-dispatch-run',
        engine: 'monarch-persistence/0.3.0',
        module: 'wallet.execution.ExternalDispatchRun',
        codec: { id: 'external-dispatch-codec', version: 'c1', compatibleVersions: ['c1'] },
        run: {
          definitionId: 'external-dispatch-run',
          definitionVersion: planVersion,
          codecVersion: 'c1',
          mode: 'managed',
          identity: 'caller-supplied-exact',
          operations: [
            {
              stepId,
              connectorId: 'external-gateway',
              connectorVersion: '1.0.0',
              ledgerEpoch: 'e1',
              requestCodec: { id: 'external-req-codec', version: 'r1', compatibleVersions: ['r1'] },
              identity: 'original-run-step',
              query: 'read-only-original-request',
            },
          ],
          ...runOverrides,
        },
        types: [
          { id: 'OperationId', implementation: 'wallet.model.OperationId' },
          { id: 'PayloadId', implementation: 'wallet.model.PayloadId' },
          { id: 'ReceiptId', implementation: 'wallet.model.ReceiptId' },
        ],
        ports: [
          {
            id: 'SubmitExternalRequest',
            implementation: 'wallet.ports.ExternalGatewayPort',
            effect: 'external',
            confirmation: 'durable-ack',
            idempotency: { mode: 'keyed', key: 'operationId' },
            inputs: [
              { slot: 'operationId', type: 'OperationId' },
              { slot: 'payloadRef', type: 'PayloadId' },
            ],
            outputs: [
              { slot: 'receiptId', type: 'ReceiptId' },
            ],
            outcomes: [
              { code: 'Accepted', kind: 'success' },
              { code: 'Refused', kind: 'business-rejection' },
              { code: 'Unavailable', kind: 'infrastructure-failure' },
              { code: 'Unknown', kind: 'unknown-effect' },
            ],
          },
        ],
      },
    ],
  });

  const ok = compileExecution(canonical, makeBinding());
  assert.deepEqual(ok.diagnostics, [], `expected clean v2 execution compile, got: ${JSON.stringify(ok.diagnostics)}`);
  assert.equal(ok.ir.schemaVersion, 'truthsrc.execution/v2');

  const badVersion = compileExecution(canonical, makeBinding({ definitionVersion: 'mismatch-v99' }));
  assert.ok(badVersion.diagnostics.some(d => d.code === 'EXEC_RUN_VERSION'));

  const badModeAndMissingOp = compileExecution(canonical, makeBinding({ mode: 'versioned', operations: [] }));
  assert.ok(badModeAndMissingOp.diagnostics.some(d => d.code === 'EXEC_RUN_MODE'));
  assert.ok(badModeAndMissingOp.diagnostics.some(d => d.code === 'EXEC_OPERATION_MISSING'));

  const badOrphanAndCodec = compileExecution(canonical, makeBinding({
    operations: [
      {
        stepId: 'orphan-step',
        connectorId: 'external-gateway',
        connectorVersion: '1.0.0',
        ledgerEpoch: 'e1',
        requestCodec: { id: 'external-req-codec', version: 'r2', compatibleVersions: ['r1'] },
        identity: 'original-run-step',
        query: 'read-only-original-request',
      },
    ],
  }));
  assert.ok(badOrphanAndCodec.diagnostics.some(d => d.code === 'EXEC_OPERATION_ORPHAN'));
  assert.ok(badOrphanAndCodec.diagnostics.some(d => d.code === 'EXEC_CODEC_VERSION'));
});
