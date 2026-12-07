import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auditScalaBannedPatterns,
  BANNED_PATTERNS_CATALOG,
  detectScalaLayer,
  scanScalaFileForBannedPatterns,
} from '../lib/v2/banned-patterns.mjs';

test('detectScalaLayer classifies all 5 Onion layers and other paths', () => {
  assert.equal(detectScalaLayer('app/com/acme/domain/Order.scala'), 'domain');
  assert.equal(detectScalaLayer('handwritten/scala/application/OrderService.scala'), 'application');
  assert.equal(detectScalaLayer('app/interfaces/http/OrderController.scala'), 'interfaces');
  assert.equal(detectScalaLayer('app/infrastructure/JdbcRepo.scala'), 'infrastructure');
  assert.equal(detectScalaLayer('app/modules/BootstrapModule.scala'), 'modules');
  assert.equal(detectScalaLayer('build.sbt'), 'other');
});

test('scanScalaFileForBannedPatterns catches all 4 banned patterns while respecting @cloze / MANUAL zones and comments', () => {
  assert.equal(BANNED_PATTERNS_CATALOG.length, 4);

  const domainSrc = [
    'package com.acme.domain',
    'import java.sql.Connection',
    'object Order {',
    '// ??? comment starting at column 0 ignored',
    '  def badStub(): Unit = ???',
    '  // @cloze:start',
    '  def manualStub(): Unit = ???',
    '  // @cloze:end',
    '  def postManualStub(): Unit = ???',
    '  def badThrow(): Unit = throw new IllegalArgumentException("boom")',
    '  def badRequire(x: Int): Unit = require(x > 0)',
    '}',
  ].join('\n');

  const strictFindings = scanScalaFileForBannedPatterns('app/domain/Order.scala', domainSrc);
  assert.deepEqual(
    strictFindings.map(f => `${f.line}:${f.rule}:${f.severity}`),
    [
      '2:banned/no-db-access-in-domain:error',
      '5:banned/no-unimplemented-outside-manual:error',
      '9:banned/no-unimplemented-outside-manual:error',
      '10:banned/no-throw-or-require-in-domain-app:error',
      '11:banned/no-throw-or-require-in-domain-app:error',
    ],
  );

  // Brownfield mode downgrades throw/require to warning while keeping DB access & ??? as hard errors
  const brownfieldFindings = scanScalaFileForBannedPatterns('app/domain/Order.scala', domainSrc, { strictPurity: false });
  assert.equal(brownfieldFindings.filter(f => f.severity === 'error').length, 3);
  assert.equal(brownfieldFindings.filter(f => f.severity === 'warning').length, 2);

  // Duplicate HTTP router banned in interfaces/modules, while DB access & throw are allowed in infrastructure
  const ifaceSrc = 'class LegacyBridge extends PlayHttpBridge\n';
  const ifaceFindings = scanScalaFileForBannedPatterns('app/interfaces/http/Bridge.scala', ifaceSrc);
  assert.equal(ifaceFindings.length, 1);
  assert.equal(ifaceFindings[0].rule, 'banned/single-http-adapter');

  const infraSrc = 'import java.sql.Connection\nobject Repo { def fail(): Nothing = throw new RuntimeException("io") }\n';
  assert.deepEqual(scanScalaFileForBannedPatterns('app/infrastructure/Repo.scala', infraSrc), []);

  // Application layer rejects throw/require
  const appSrc = 'object Svc { def check(v: Int): Unit = require(v > 0) }\n';
  const appFindings = scanScalaFileForBannedPatterns('app/application/Svc.scala', appSrc);
  assert.equal(appFindings.length, 1);
  assert.equal(appFindings[0].rule, 'banned/no-throw-or-require-in-domain-app');
  assert.equal(appFindings[0].layer, 'application');

  // Empty/null source handled gracefully
  assert.deepEqual(scanScalaFileForBannedPatterns('app/domain/Empty.scala', null), []);
});

test('auditScalaBannedPatterns walks Scala project trees and reports pass/fail cleanly', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-banned-'));
  try {
    mkdirSync(join(tmpDir, 'app', 'domain'), { recursive: true });
    mkdirSync(join(tmpDir, 'handwritten', 'application'), { recursive: true });
    mkdirSync(join(tmpDir, 'app', 'target'), { recursive: true });

    writeFileSync(join(tmpDir, 'app', 'domain', 'Clean.scala'), 'object Clean { def ok: Either[String, Int] = Right(1) }\n', 'utf8');
    writeFileSync(join(tmpDir, 'app', 'target', 'Ignored.scala'), 'object Ignored { def x = ??? }\n', 'utf8');

    const cleanRes = auditScalaBannedPatterns(tmpDir);
    assert.equal(cleanRes.schemaVersion, 'co-arising.banned-patterns-gate/v1');
    assert.equal(cleanRes.passed, true);
    assert.equal(cleanRes.filesChecked, 1);
    assert.equal(cleanRes.catalogSize, 4);
    assert.deepEqual(cleanRes.errors, []);

    writeFileSync(
      join(tmpDir, 'handwritten', 'application', 'Risky.scala'),
      'object Risky {\n  // MANUAL:START\n  def okStub = ???\n  // MANUAL:END\n  def bad(): Unit = throw new Exception("x")\n}\n',
      'utf8',
    );
    const strictFail = auditScalaBannedPatterns(tmpDir);
    assert.equal(strictFail.passed, false);
    assert.equal(strictFail.filesChecked, 2);
    assert.equal(strictFail.errors.length, 1);

    const warnPass = auditScalaBannedPatterns(tmpDir, { strictPurity: false });
    assert.equal(warnPass.passed, true);
    assert.equal(warnPass.warnings.length, 1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
