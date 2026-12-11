// Ring1 ratchet gate for Hardening Wave 2 group C (H-10/H-12).
// Wired into tools/lint.mjs (must-run path). Counts are measured on the
// generator template sources; baselines may only move down. Raising a
// baseline requires a hardening-plan entry, not a silent edit here.
//
// Baseline history:
// - H-10 (2026-12-11): application-layer Map[String, Any] template count
//   68 before -> 67 after (typed-pilot-http.mjs included in the scan so
//   moving templates cannot game the count). The pilot chain itself emits
//   zero Map[String, Any]; remaining occurrences are the legacy pipeline
//   plus generated boundary adapters. Full removal is H-14/H-26.
// - Weak oracle assertions (non-null / snapshot type-only): 6 -> 0, locked.
import fs from 'node:fs';
import path from 'node:path';

const APPLICATION_TEMPLATE_FILES = [
  'lib/v2/targets/scala-play/interfaces-authz-play.mjs',
  'lib/v2/targets/scala-play/scala-domain.mjs',
  'lib/v2/targets/scala-play/api-auth.mjs',
  'lib/v2/targets/scala-play/typed-pilot-http.mjs',
  'lib/v2/targets/scala-play/scala-domain/_internal/application-port-lines.mjs',
];
const ORACLE_EMITTER_FILES = [
  'lib/v2/test-emitter/scala-scalatest.mjs',
  'lib/v2/test-emitter/scala-strict-scalatest.mjs',
];
const BARE_STATUS_TEMPLATE_FILES = [
  'lib/v2/targets/scala-play/orchestration.mjs',
  'lib/v2/targets/scala-play/interfaces-authz-play.mjs',
  'lib/v2/targets/scala-play/typed-pilot-http.mjs',
];
const BASELINES = Object.freeze({
  mapAnyApplication: 67,
  weakAssertions: 0,
  // H-12: bare `phase: String` / `status: String` in generator templates.
  // Remaining 3 are orchestration/OkReceipt shapes whose wire format is
  // owned by H-03/H-16; sealed phase/status is opt-in per aggregate until
  // Barry decides naming + wire migration. Ratchet: only down.
  bareStatusLiterals: 3,
});
const WEAK_ASSERTION_RE = /expected non-null dispatched field|snapshot-derived|exists\(v => v != null\)/gu;

function readNonCommentLines(root, rel) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) return '';
  return fs.readFileSync(full, 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('//'))
    .join('\n');
}

function countMatches(text, re) {
  return [...text.matchAll(re)].length;
}

export function auditHardeningWave2c(root) {
  const counts = {
    mapAnyApplication: APPLICATION_TEMPLATE_FILES
      .reduce((sum, rel) => sum + countMatches(readNonCommentLines(root, rel), /Map\[String, Any\]/gu), 0),
    weakAssertions: ORACLE_EMITTER_FILES
      .reduce((sum, rel) => sum + countMatches(readNonCommentLines(root, rel), WEAK_ASSERTION_RE), 0),
    bareStatusLiterals: BARE_STATUS_TEMPLATE_FILES
      .reduce((sum, rel) => sum + countMatches(readNonCommentLines(root, rel), /\b(?:phase|status): String\b/gu), 0),
  };
  const violations = [];
  for (const [key, baseline] of Object.entries(BASELINES)) {
    if (counts[key] > baseline) {
      violations.push({
        rule: `hardening-wave2c/${key}`,
        message: `${key} count ${counts[key]} exceeds ratchet baseline ${baseline} (only-down; see tools/check-hardening-wave2c.mjs)`,
      });
    }
  }
  return { counts, baselines: { ...BASELINES }, violations };
}

// H-12: value objects without a declared invariant are counted and warned,
// not rejected -- whether they are demoted to DTOs or rejected at Ring0 is
// pending Barry's decision (hardening plan H-12 / target-shapes A group).
export function auditValueObjectInvariants(canonicalV2) {
  return (canonicalV2?.structures?.valueObjects ?? [])
    .filter(vo => !vo.invariant)
    .map(vo => ({
      name: vo.name,
      rule: 'hardening-wave2c/value-object-without-invariant',
      message: `value object "${vo.name}" declares no invariant (warning only, disposition pending Barry decision)`,
    }));
}
