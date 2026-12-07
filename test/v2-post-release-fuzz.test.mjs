import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPostReleaseFuzzReport,
  renderFixIssueMarkdown,
} from '../tools/post-release-fuzz-report.mjs';

test('buildPostReleaseFuzzReport produces clean pass report when all drivers pass', () => {
  const report = buildPostReleaseFuzzReport(
    [
      { driver: 'diff-fuzz-v2', passed: true, failures: [] },
      { driver: 'stateful-trace-fuzz-v2', passed: true },
    ],
    { releaseTag: 'v2.1.0', target: 'appssv-v2' },
  );
  assert.equal(report.schemaVersion, 'co-arising.post-release-fuzz-report/v1');
  assert.equal(report.passed, true);
  assert.equal(report.autoMergeAllowed, false);
  assert.equal(report.failureCount, 0);
  assert.deepEqual(report.issueDrafts, []);
});

test('buildPostReleaseFuzzReport drafts human-verdict fix issues for detailed and exit-code failures', () => {
  const report = buildPostReleaseFuzzReport(
    [
      {
        driver: 'stateful-trace-fuzz-v2',
        passed: false,
        reproCommand: 'node tools/stateful-trace-fuzz-v2.mjs',
        failures: [
          {
            step: 'POST /api/v1/enroll -> GET /api/v1/my-exam',
            expected: 'enrollment visible in my-exam-view',
            actual: 'HTTP 503 / empty row',
            rationale: 'Candidate verifies enrollment receipt after payment',
          },
        ],
      },
      {
        driver: 'e2e-play-smoke',
        passed: false,
        exitCode: 1,
        error: 'boot timeout',
        reproCommand: 'node tools/e2e-play-smoke.mjs --gen-only',
      },
    ],
    { releaseTag: 'v2.1.0', target: 'exam-app' },
  );
  assert.equal(report.passed, false);
  assert.equal(report.autoMergeAllowed, false);
  assert.equal(report.failureCount, 2);
  assert.deepEqual(report.issueDrafts[0].labels, ['post-release-fuzz', 'needs-human-verdict']);
  assert.equal(report.issueDrafts[0].autoMergeAllowed, false);

  const md = renderFixIssueMarkdown(report.issueDrafts[0]);
  assert.match(md, /## Post-Release Fuzz Failure \(v2\.1\.0\)/);
  assert.match(md, /POST \/api\/v1\/enroll -> GET \/api\/v1\/my-exam/);
  assert.match(md, /ReadModel Rationale/);
  assert.match(md, /Human Verdict Required \(No Auto-Merge\)/);
});
