---
name: coarising-post-release-fuzz
description: >-
  Run post-release fuzz and real-user verification drivers against a released
  co-arising 2.0 build, draft structured human-verdict Fix Issues with exact
  command -> expected read-back -> actual steps, and NEVER auto-merge fixes.
---

# Post-Release Fuzz Loop & Fix-Issue Drafter (`#24`)

Use this skill after a release (or when inspecting artifacts from `.github/workflows/post_release_fuzz.yml`) to exercise a build like a real user and turn every failure into a crisp, reproducible Fix Issue for human verdict.

## Non-Negotiable Stewardship Rules

1. **Draft Fix Issues Only — NEVER Auto-Merge**: The agent is the drafter and investigator; a human decides whether to fix, defer, or close. Never auto-merge a PR from this loop.
2. **Every Write Must Be Followed by a Read-Back**: Verify persistence and projection wiring by reading back through the real ReadModel query route (use `truthsrc where-read --event <Event>` to locate the read-back route and ReadModel `rationale` without re-reading the whole truth tree).
3. **Stop on Exact Breakpoint**: Record the exact failing command, expected read-back (and its ReadModel rationale when available), actual response/status, and a 1-command reproduction.

## Procedure

1. **Run the deterministic fuzz & smoke drivers**:
   - `node tools/diff-fuzz-v2.mjs`
   - `node tools/stateful-trace-fuzz-v2.mjs`
   - `node tools/e2e-play-smoke.mjs --gen-only` (or `--require-sbt` against a live Play build)
2. **Aggregate failures into Fix Issue drafts**:
   ```bash
   node tools/post-release-fuzz-report.mjs \
     --in runs.json \
     --out-dir /tmp/post-release-fuzz/drafts \
     --release <release-tag>
   ```
3. **File each draft with `needs-human-verdict` label** (only after confirming non-duplicate against open issues):
   ```bash
   gh issue create --title "<draft.title>" --body-file /tmp/post-release-fuzz/drafts/<id>.issue.md
   ```
4. **Ring 5 Follow-Up (After Human Approves a Fix)**: Fix the root cause AND add a permanent regression probe in `metarch-truthsrc` so the failure class can never silently return.
