import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanScalaMagicLiterals } from '../tools/check-magic-literals.mjs';

test('scanScalaMagicLiterals flags duplicate strings across files and repeated magic numbers while honoring allow.json and constants', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-magic-'));
  try {
    mkdirSync(join(tmpDir, 'app', 'domain'), { recursive: true });
    mkdirSync(join(tmpDir, 'app', 'application'), { recursive: true });

    writeFileSync(
      join(tmpDir, 'app', 'domain', 'A.scala'),
      [
        'package demo.domain',
        'object A {',
        '  final val MAX_DAYS = 28',
        '  def status(x: Int): String = {',
        '    if (x > 28) "PAID" else if (x == 28) "PAID" else if (x < 28) "UNPAID" else "OK"',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tmpDir, 'app', 'application', 'B.scala'),
      [
        'package demo.application',
        'object B {',
        '  def check(): String = "PAID"',
        '}',
      ].join('\n'),
      'utf8',
    );

    const res = scanScalaMagicLiterals(tmpDir, { dirs: ['app'] });
    assert.equal(res.schemaVersion, 'co-arising.magic-literals-gate/v1');
    assert.equal(res.passed, false);
    assert.equal(res.filesChecked, 2);
    assert.ok(res.duplicateStrings.some(d => d.literal === 'PAID' && d.fileCount === 2 && d.count === 3));
    assert.ok(res.repeatedNumbers.some(n => n.literal === '28' && n.count === 3));

    const allowFile = join(tmpDir, 'allow.json');
    writeFileSync(
      allowFile,
      JSON.stringify({ allowedStrings: ['PAID'], allowedNumbers: ['28'], ignorePaths: [] }),
      'utf8',
    );
    const allowedRes = scanScalaMagicLiterals(tmpDir, { dirs: ['app'], allowFile });
    assert.equal(allowedRes.passed, true);
    assert.equal(allowedRes.duplicateStrings.length, 0);
    assert.equal(allowedRes.repeatedNumbers.length, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
