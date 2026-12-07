#!/usr/bin/env node
// Post-release fuzz report & human-verdict Fix Issue drafter (#24).
// Aggregates results from diff-fuzz-v2, stateful-trace-fuzz-v2, and e2e-play-smoke
// into structured Fix Issue drafts (command -> expected read-back -> actual).
// Stewardship rule: NEVER auto-merges; every draft requires human verdict.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function extractFailuresFromRun(run) {
  if (run.passed !== false && (!Array.isArray(run.failures) || run.failures.length === 0)) return [];
  if (Array.isArray(run.failures) && run.failures.length > 0) {
    return run.failures.map((f, idx) => ({
      id: `${run.driver || 'fuzz'}-${idx + 1}`,
      driver: run.driver || 'fuzz',
      step: f.step || f.command || f.scenario || `step-${idx + 1}`,
      expected: f.expected || 'consistent state / non-500 read-back',
      actual: f.actual || f.error || 'divergence or failure',
      reproCommand: f.reproCommand || run.reproCommand || '',
      readModelRationale: f.rationale || null,
    }));
  }
  return [{
    id: `${run.driver || 'fuzz'}-1`,
    driver: run.driver || 'fuzz',
    step: run.step || run.driver || 'release-smoke',
    expected: 'driver exits 0 with all invariants passing',
    actual: run.error || `exitCode=${run.exitCode ?? 1}`,
    reproCommand: run.reproCommand || '',
    readModelRationale: null,
  }];
}

export function buildPostReleaseFuzzReport(runs, { releaseTag = 'unreleased', target = 'generated-service' } = {}) {
  const normalizedRuns = Array.isArray(runs) ? runs : [];
  const issueDrafts = [];
  for (const run of normalizedRuns) {
    for (const failure of extractFailuresFromRun(run)) {
      issueDrafts.push({
        title: `[post-release-fuzz][${releaseTag}] ${failure.driver}: ${failure.step}`,
        labels: ['post-release-fuzz', 'needs-human-verdict'],
        autoMergeAllowed: false,
        releaseTag,
        target,
        ...failure,
      });
    }
  }
  return {
    schemaVersion: 'co-arising.post-release-fuzz-report/v1',
    releaseTag,
    target,
    autoMergeAllowed: false,
    passed: issueDrafts.length === 0,
    runsEvaluated: normalizedRuns.length,
    failureCount: issueDrafts.length,
    issueDrafts,
  };
}

export function renderFixIssueMarkdown(draft) {
  const lines = [
    `## Post-Release Fuzz Failure (${draft.releaseTag})`,
    '',
    `- **Target**: \`${draft.target}\``,
    `- **Driver**: \`${draft.driver}\``,
    `- **Failing Step / Command**: \`${draft.step}\``,
    `- **Expected Read-Back / Invariant**: ${draft.expected}`,
    `- **Actual Observed Result**: ${draft.actual}`,
    ...(draft.readModelRationale ? [`- **ReadModel Rationale**: ${draft.readModelRationale}`] : []),
    '',
    '### Reproduction',
    '```bash',
    draft.reproCommand || '# Run the failing post-release driver locally',
    '```',
    '',
    '### Human Verdict Required (No Auto-Merge)',
    '- [ ] Confirmed bug — open fix PR + add Ring 5 regression probe',
    '- [ ] Environment / test-fixture issue',
    '- [ ] Won\'t fix / deferred',
    '',
  ];
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const inIdx = args.indexOf('--in');
  const outIdx = args.indexOf('--out-dir');
  const tagIdx = args.indexOf('--release');
  if (inIdx < 0 || !args[inIdx + 1]) {
    process.stderr.write('usage: post-release-fuzz-report.mjs --in <runs.json> [--out-dir <dir>] [--release <tag>]\n');
    process.exit(2);
  }
  const runs = JSON.parse(readFileSync(resolve(args[inIdx + 1]), 'utf8'));
  const report = buildPostReleaseFuzzReport(runs, {
    releaseTag: tagIdx >= 0 && args[tagIdx + 1] ? args[tagIdx + 1] : 'nightly',
  });
  if (outIdx >= 0 && args[outIdx + 1]) {
    const outDir = resolve(args[outIdx + 1]);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(resolve(outDir, 'fuzz-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    for (const draft of report.issueDrafts) {
      const mdPath = resolve(outDir, `${draft.id}.issue.md`);
      mkdirSync(dirname(mdPath), { recursive: true });
      writeFileSync(mdPath, renderFixIssueMarkdown(draft), 'utf8');
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.passed ? 0 : 1);
}
