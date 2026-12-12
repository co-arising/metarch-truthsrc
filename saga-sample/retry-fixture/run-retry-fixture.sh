#!/usr/bin/env bash
# Retry-mode fixture: generate a recovery: retry project from the
# sample truth into a temp dir (not the sample mainline), compile it,
# and run RetryProbe against the generated wiring. Two scenarios:
# unknown-retry (Unknown classified by errorRules, retried to success,
# effect exactly once), terminal-compensate (nonRetryable refusal,
# confirmed prepare compensated) and single-step-admin (singleStep
# start pauses, proceed advances one step at a time through the
# generated admin face; fixStep/retryPhase denied while not suspended).
# Suspended fixStep/retryPhase driving is covered at saga-core spec
# level with scripted ports (RetrySagaSpec).
set -euo pipefail
cd "$(dirname "$0")/../.."

for variant in unknown-retry terminal-compensate single-step-admin; do
  work="$(mktemp -d)"
  echo "=== retry fixture: $variant ($work)"
  mkdir -p "$work/truth" "$work/probe"
  cp -R saga-sample/truth/behaviors "$work/truth/"
  node saga-sample/retry-fixture/patch-truth.mjs "$variant" "$work/truth"
  node bin/truthsrc.js compile-v2 --truth-root "$work/truth" \
    --out "$work/canonical.json" --db "$work/knowledge.sqlite" > "$work/compile.log" 2>&1
  node bin/truthsrc.js generate-v2 --in "$work/canonical.json" \
    --out "$work/project" --target scala-cqrs-play-service-v2 \
    --package example.transfer > "$work/generate.log" 2>&1
  # Retry mode emits none of the verified apparatus.
  test ! -e "$work/project/generated-scaffold/scala/example/transfer/application/process/MoneyTransferReceipts.scala"
  if grep -rq "QueryTransferOutReservation" "$work/project/generated-scaffold/scala"; then
    echo "verification command leaked into retry fixture" >&2; exit 1
  fi
  if find "$work/project/handwritten" -name "*ReconcileAuthorizer*" | grep -q .; then
    echo "authorizer cloze leaked into retry fixture" >&2; exit 1
  fi
  cp saga-sample/retry-fixture/RetryProbe.scala "$work/probe/"
  (cd "$work/project/generated-scaffold" && sbt -batch \
    "set Test / unmanagedSourceDirectories += file(\"$work/probe\")" \
    "Test / runMain example.transfer.probe.RetryProbe $variant") 2>&1 | tee "$work/probe.log" | grep -E "PASS|FAIL|RETRY-PROBE|warn|error" || true
  grep -q "RETRY-PROBE-ALL-PASS $variant" "$work/probe.log"
done
echo "RETRY-FIXTURE-ALL-PASS"
