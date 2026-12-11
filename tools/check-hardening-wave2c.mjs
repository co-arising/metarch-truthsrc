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
const BASELINES = Object.freeze({
  mapAnyApplication: 67,
  weakAssertions: 0,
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
