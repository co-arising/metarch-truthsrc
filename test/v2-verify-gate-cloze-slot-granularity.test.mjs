import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileV2Provenance } from '../lib/v2/verify-gate.mjs';

// One handwritten file carrying several @cloze slots (the layout emitted for readModels with
// multiple `source: derived:*` fields). The filled slot sits right beside two unfilled siblings.
const MULTI_SLOT_IMPL = `package demo.infrastructure.projection

final class TallyReadsideDerivedSemanticsImpl {
  def deriveFailureCount(current: Long): Long = {
    // @cloze:start(readside:tally-view:failureCount)
    current + 1L
    // @cloze:end(readside:tally-view:failureCount)
  }

  def deriveSuccessCount(current: Long): Long = {
    // @cloze:start(readside:tally-view:successCount)
    throw new UnsupportedOperationException("CLOZE_NOT_IMPLEMENTED: readside:tally-view:successCount (derived:count-of-success)")
    // @cloze:end(readside:tally-view:successCount)
  }

  def deriveTotalAmount(current: BigDecimal): BigDecimal = {
    // @cloze:start(readside:tally-view:totalAmount)
    throw new UnsupportedOperationException("CLOZE_NOT_IMPLEMENTED: readside:tally-view:totalAmount (derived:sum-of-amounts)")
    // @cloze:end(readside:tally-view:totalAmount)
  }
}
`;

const SINGLE_SLOT_IMPL = `package demo.infrastructure.api

final class SnapshotProviderImpl {
  def snapshot(key: String): Map[String, Any] = {
    // @cloze:start(server-snapshot-provider)
    Map.empty
    // @cloze:end(server-snapshot-provider)
  }
}
`;

const UNBALANCED_IMPL = `package demo.infrastructure.api

final class BrokenImpl {
  def run(): Unit = {
    // @cloze:start(broken-slot)
    ()
  }
}
`;

describe('reconcileV2Provenance @cloze slot granularity', () => {
  it('judges `unimplemented` per slot body, so a filled slot is not contaminated by unfilled siblings in the same file', () => {
    const root = mkdtempSync(join(tmpdir(), 'truthsrc-cloze-granularity-'));
    try {
      const write = (rel, content) => {
        mkdirSync(join(root, rel, '..'), { recursive: true });
        writeFileSync(join(root, rel), content, 'utf8');
      };
      write('handwritten/scala/demo/infrastructure/projection/TallyReadsideDerivedSemanticsImpl.scala', MULTI_SLOT_IMPL);
      write('handwritten/scala/demo/infrastructure/api/SnapshotProviderImpl.scala', SINGLE_SLOT_IMPL);

      const res = reconcileV2Provenance(root);
      assert.equal(res.passed, true);
      assert.deepEqual(res.errors, []);
      // Handwritten files are walked in sorted order: api/ before projection/.
      assert.deepEqual(res.clozeSlots, [
        { slotId: 'server-snapshot-provider', file: 'handwritten/scala/demo/infrastructure/api/SnapshotProviderImpl.scala', unimplemented: false },
        { slotId: 'readside:tally-view:failureCount', file: 'handwritten/scala/demo/infrastructure/projection/TallyReadsideDerivedSemanticsImpl.scala', unimplemented: false },
        { slotId: 'readside:tally-view:successCount', file: 'handwritten/scala/demo/infrastructure/projection/TallyReadsideDerivedSemanticsImpl.scala', unimplemented: true },
        { slotId: 'readside:tally-view:totalAmount', file: 'handwritten/scala/demo/infrastructure/projection/TallyReadsideDerivedSemanticsImpl.scala', unimplemented: true },
      ]);
      assert.equal(res.clozeSlots.filter(s => s.unimplemented).length, 2, 'exactly the two throwing slots count as unimplemented');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still reports unbalanced / mismatched markers as errors', () => {
    const root = mkdtempSync(join(tmpdir(), 'truthsrc-cloze-unbalanced-'));
    try {
      mkdirSync(join(root, 'handwritten/scala/demo/infrastructure/api'), { recursive: true });
      writeFileSync(join(root, 'handwritten/scala/demo/infrastructure/api/BrokenImpl.scala'), UNBALANCED_IMPL, 'utf8');
      const res = reconcileV2Provenance(root);
      assert.equal(res.passed, false);
      // Pre-existing reporting: the missing end yields both the file-level and the pair-level error.
      assert.ok(res.errors.length >= 1);
      assert.ok(res.errors.some(e => /unbalanced @cloze markers in handwritten\/scala\/demo\/infrastructure\/api\/BrokenImpl\.scala/u.test(e)));
      assert.ok(res.errors.every(e => /BrokenImpl\.scala/u.test(e)));
      assert.deepEqual(res.clozeSlots, [], 'a file with broken markers contributes no slots');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
