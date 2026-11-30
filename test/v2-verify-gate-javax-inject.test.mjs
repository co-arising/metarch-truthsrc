import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { partitionStandaloneScalaFiles } from '../lib/v2/verify-gate.mjs';

describe('GL-27 verify-gate standalone partition with javax.inject', () => {
  it('keeps javax.inject-only files in standalone oracle partition when allowJavaxInject is true', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gl27-javax-part-'));
    try {
      const fInject = join(dir, 'ConnectorImpl.scala');
      const fAkka = join(dir, 'ActorImpl.scala');
      writeFileSync(fInject, 'package demo\nimport javax.inject.{Inject, Singleton}\n@Singleton class ConnectorImpl @Inject()()\n', 'utf8');
      writeFileSync(fAkka, 'package demo\nimport javax.inject.Inject\nimport akka.actor.typed.ActorSystem\nclass ActorImpl\n', 'utf8');

      const withAllow = partitionStandaloneScalaFiles([fInject, fAkka], { allowJavaxInject: true });
      assert.deepEqual(withAllow.standalone, [fInject]);
      assert.deepEqual(withAllow.sbtFramework, [fAkka]);

      const withoutAllow = partitionStandaloneScalaFiles([fInject, fAkka], { allowJavaxInject: false });
      assert.deepEqual(withoutAllow.standalone, []);
      assert.deepEqual(withoutAllow.sbtFramework, [fInject, fAkka]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
