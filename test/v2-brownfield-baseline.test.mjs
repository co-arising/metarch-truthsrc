import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO_ROOT, 'bin/truthsrc.js');

function runCli(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

function createLegacyCqrsRepo(tmp) {
  const domDir = path.join(tmp, 'app/com/legacy/domain');
  const appDir = path.join(tmp, 'app/com/legacy/application');
  const infraDir = path.join(tmp, 'app/com/legacy/infrastructure');
  fs.mkdirSync(domDir, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(infraDir, { recursive: true });

  fs.writeFileSync(path.join(domDir, 'Order.scala'), [
    'package com.legacy.domain',
    'import play.api.libs.json.Json',
    'import java.time.Instant',
    'import java.util.UUID',
    'object Order {',
    '  def nextId(): String = UUID.randomUUID().toString',
    '  def createdAt(): Long = Instant.now().toEpochMilli',
    '}',
    '',
  ].join('\n'), 'utf8');

  fs.writeFileSync(path.join(appDir, 'OrderService.scala'), [
    'package com.legacy.application',
    'import scala.concurrent.Await',
    'object OrderService {',
    '  def syncCall(): Unit = { Await.result(null, null) }',
    '}',
    '',
  ].join('\n'), 'utf8');

  fs.writeFileSync(path.join(infraDir, 'OrderRepo.scala'), [
    'package com.legacy.infrastructure',
    'object OrderRepo { val ok = true }',
    '',
  ].join('\n'), 'utf8');
}

describe('G6 Brownfield adopt-v2 & check-v2 --baseline debt ratchet', () => {
  test('adopts zero-truth legacy CQRS repo, freezes debt, blocks net-new debt, and ratchets downward when fixed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-brownfield-'));
    try {
      createLegacyCqrsRepo(tmp);
      fs.writeFileSync(path.join(tmp, 'build.sbt'), 'name := "legacy-billing"\nscalaVersion := "2.13.14"\n', 'utf8');

      // 1. Day-1 adopt-v2 scans app/, registers 3 stage-0-raw files, freezes 4 pre-existing violations
      const adopt = runCli(['adopt-v2', tmp, '--system', 'legacy-billing', '--context', 'orders', '--format', 'json']);
      assert.equal(adopt.status, 0, adopt.stderr || adopt.stdout);
      const adopted = JSON.parse(adopt.stdout);
      assert.equal(adopted.registeredFiles, 3);
      assert.equal(adopted.stage0RawCount, 3);
      assert.equal(adopted.frozenDebtCount, 4);
      assert.deepEqual(adopted.targets, ['scala-strict']);
      assert.equal(adopted.sbtMountHint?.length, 3);
      const projCfg = JSON.parse(fs.readFileSync(path.join(tmp, 'truthsrc.v2.json'), 'utf8'));
      assert.deepEqual(projCfg.targets, ['scala-strict']);
      assert.ok(fs.existsSync(path.join(tmp, 'truthsrc.v2.json')));
      assert.ok(fs.existsSync(path.join(tmp, 'governance/coverage-manifest.json')));
      assert.ok(fs.existsSync(path.join(tmp, '.truthsrc/baseline.json')));

      // Without --baseline, strict check-v2 still fails on the 4 pre-existing violations
      const noBase = runCli(['check-v2', '--root', tmp, '--format', 'json']);
      assert.equal(noBase.status, 2);

      // With --baseline, Day-1 CI is GREEN
      const day1 = runCli(['check-v2', '--root', tmp, '--baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(day1.status, 0, day1.stderr || day1.stdout);
      const day1Res = JSON.parse(day1.stdout);
      assert.equal(day1Res.passed, true);
      assert.equal(day1Res.brownfieldMode, true);
      assert.equal(day1Res.baseline.grandfatheredCount, 4);
      assert.equal(day1Res.baseline.newDebtCount, 0);

      // 2. Line-shift immunity: inserting comments at top of Order.scala keeps all fingerprints intact
      const orderPath = path.join(tmp, 'app/com/legacy/domain/Order.scala');
      const orderOrig = fs.readFileSync(orderPath, 'utf8');
      fs.writeFileSync(orderPath, `// header comment 1\n// header comment 2\n// header comment 3\n${orderOrig}`, 'utf8');
      const shifted = runCli(['check-v2', '--root', tmp, '--baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(shifted.status, 0, shifted.stderr || shifted.stdout);

      // 3. Zero net-new debt: adding 1 new wall-clock call fails immediately (exit 2)
      const svcPath = path.join(tmp, 'app/com/legacy/application/OrderService.scala');
      const svcOrig = fs.readFileSync(svcPath, 'utf8');
      fs.writeFileSync(svcPath, `${svcOrig}\nobject BadNew { val t = System.currentTimeMillis() }\n`, 'utf8');
      const netNew = runCli(['check-v2', '--root', tmp, '--baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(netNew.status, 2);
      const netNewRes = JSON.parse(netNew.stdout);
      assert.equal(netNewRes.passed, false);
      assert.equal(netNewRes.failedStage, 'baseline');
      assert.equal(netNewRes.baseline.newDebtCount, 1);
      assert.equal(netNewRes.baseline.newDebt[0].code, 'V2_BROWNFIELD_WALL_CLOCK');
      fs.writeFileSync(svcPath, svcOrig, 'utf8');

      // Also adding an unregistered new source file is blocked (V2_UNCOVERED_FILE)
      const rogueFile = path.join(tmp, 'app/com/legacy/domain/Rogue.scala');
      fs.writeFileSync(rogueFile, 'package com.legacy.domain\nobject Rogue\n', 'utf8');
      const rogue = runCli(['check-v2', '--root', tmp, '--baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(rogue.status, 2);
      const rogueRes = JSON.parse(rogue.stdout);
      assert.equal(rogueRes.baseline.newDebt[0].code, 'V2_UNCOVERED_FILE');
      fs.unlinkSync(rogueFile);

      // 4. Ratchet tightening: fix the Play import in Order.scala
      fs.writeFileSync(orderPath, orderOrig.replace('import play.api.libs.json.Json\n', ''), 'utf8');
      const relaxed = runCli(['check-v2', '--root', tmp, '--baseline', '.truthsrc/baseline.json', '--format', 'human']);
      assert.equal(relaxed.status, 0, relaxed.stderr || relaxed.stdout);
      assert.match(relaxed.stdout, /\[RATCHET\] 1 historical debt item\(s\) resolved/u);

      const strictRatchet = runCli(['check-v2', '--root', tmp, '--baseline', '.truthsrc/baseline.json', '--ratchet', '--format', 'json']);
      assert.equal(strictRatchet.status, 2);
      const ratchetRes = JSON.parse(strictRatchet.stdout);
      assert.equal(ratchetRes.baseline.ratchetViolation, true);
      assert.equal(ratchetRes.baseline.resolvedDebtCount, 1);

      // Tighten baseline permanently (4 -> 3)
      const tightened = runCli(['check-v2', '--root', tmp, '--update-baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(tightened.status, 0, tightened.stderr || tightened.stdout);
      assert.equal(JSON.parse(tightened.stdout).baseline.baselineCount, 3);

      // Re-introducing the previously fixed Play import is now permanently blocked!
      fs.writeFileSync(orderPath, orderOrig, 'utf8');
      const regressed = runCli(['check-v2', '--root', tmp, '--baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(regressed.status, 2);
      assert.equal(JSON.parse(regressed.stdout).baseline.newDebt[0].code, 'V2_BROWNFIELD_ONION_DOMAIN_NO_OUTER');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('security red-line: baseline NEVER waives anti-tamper manifest lock failures', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-baseline-redline-'));
    const proj = path.join(tmp, 'greenfield');
    try {
      const init = runCli(['init-v2', proj, '--target', 'typescript', '--package', 'demo.redline']);
      assert.equal(init.status, 0, init.stderr || init.stdout);

      // Freeze clean baseline (0 items)
      const base = runCli(['check-v2', '--root', proj, '--update-baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(base.status, 0, base.stderr || base.stdout);

      // Tamper with a locked test file
      const manifestPath = path.join(proj, 'generated-tests/manifest.sha256.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const firstEntry = manifest.files[0];
      fs.appendFileSync(path.join(path.dirname(manifestPath), firstEntry.path), '\n// tampered\n', 'utf8');

      // Neither --baseline nor --update-baseline can ever waive manifest tamper!
      const chk = runCli(['check-v2', '--root', proj, '--baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(chk.status, 2);
      const chkRes = JSON.parse(chk.stdout);
      assert.equal(chkRes.passed, false);
      assert.equal(chkRes.verify.manifestCheck.passed, false);

      const upd = runCli(['check-v2', '--root', proj, '--update-baseline', '.truthsrc/baseline.json', '--format', 'json']);
      assert.equal(upd.status, 2);
      assert.equal(JSON.parse(upd.stdout).passed, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
