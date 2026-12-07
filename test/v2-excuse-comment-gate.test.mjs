import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditExcuseComments,
  BANNED_EXCUSE_PATTERNS,
  scanSourceForExcuseComments,
} from '../tools/check-excuse-comments.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('scanSourceForExcuseComments catches Chinese, English, and bare TODO excuses while allowing allow-listed annotations', () => {
  assert.ok(BANNED_EXCUSE_PATTERNS.length >= 3);
  const src = [
    '// 暂时跳过校验，以后再说',
    'const a = 1; // workaround for broken parser',
    '/* hack for now until v3 */',
    ' * TODO clean up later',
    'const url = "https://example.com/workaround"; // clean comment',
    '// @knowledge:foo workaround explanation allowed in knowledge trace',
    '// @cloze:start TODO(intent) implement custom FX rounding',
    '// TODO #23 tracked against an explicit GitHub issue',
    '// TODO(intent): handwritten rounding rule',
  ].join('\n');

  const violations = scanSourceForExcuseComments(src, 'sample.mjs');
  assert.equal(violations.length, 4);
  assert.deepEqual(
    violations.map(v => `${v.line}:${v.rule}`),
    [
      '1:excuse/zh-temporary',
      '2:excuse/en-workaround',
      '3:excuse/en-workaround',
      '4:excuse/unlinked-todo',
    ],
  );
  assert.ok(violations[0].remediation.includes('Fix the root cause'));
});

test('auditExcuseComments passes with 0 violations on current metarch-truthsrc repo and fails on injected excuse', () => {
  const repoResult = auditExcuseComments(REPO_ROOT);
  assert.equal(repoResult.schemaVersion, 'co-arising.excuse-comment-gate/v1');
  assert.equal(repoResult.passed, true);
  assert.equal(repoResult.violations.length, 0);
  assert.ok(repoResult.filesChecked > 100);

  const tmpDir = mkdtempSync(join(tmpdir(), 'truthsrc-excuse-'));
  try {
    mkdirSync(join(tmpDir, 'lib'), { recursive: true });
    writeFileSync(join(tmpDir, 'lib', 'bad.mjs'), 'export const x = 1; // 先绕过门禁\n', 'utf8');
    const bad = auditExcuseComments(tmpDir, { dirs: ['lib'] });
    assert.equal(bad.passed, false);
    assert.equal(bad.violations.length, 1);
    assert.equal(bad.violations[0].rule, 'excuse/zh-temporary');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
