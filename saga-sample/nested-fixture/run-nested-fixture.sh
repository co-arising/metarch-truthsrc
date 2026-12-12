#!/usr/bin/env bash
# Nested-record fixture: generate a verified saga whose args/context
# carry a nested recipient record (Recipient{Address{GeoPoint}}) from
# the sample truth into a temp dir (not the sample mainline), compile
# it, and run NestedProbe against the generated wiring: start ->
# Succeeded, args/receipt codecs carry the nested record, the
# reconciliation row extracts recipient leaves by path, and the proto
# journal converter roundtrips the nested PO.
set -euo pipefail
cd "$(dirname "$0")/../.."

work="$(mktemp -d)"
echo "=== nested fixture ($work)"
mkdir -p "$work/truth" "$work/probe"
cp -R saga-sample/truth/behaviors "$work/truth/"
node saga-sample/nested-fixture/patch-truth.mjs "$work/truth"
node bin/truthsrc.js compile-v2 --truth-root "$work/truth" \
  --out "$work/canonical.json" --db "$work/knowledge.sqlite" > "$work/compile.log" 2>&1
node bin/truthsrc.js generate-v2 --in "$work/canonical.json" \
  --out "$work/project" --target scala-cqrs-play-service-v2 \
  --package example.transfer > "$work/generate.log" 2>&1
# Generated surfaces carry the nested record explicitly.
grep -q "recipient: Option\[Recipient\]" \
  "$work/project/generated-scaffold/scala/example/transfer/application/process/MoneyTransferReceipts.scala"
grep -q "recipientName = e.reservation.recipient.name" \
  "$work/project/generated-scaffold/scala/example/transfer/application/projection/MoneyTransferReconciliation.scala"
grep -q "message RecipientPO" "$work/project/generated-scaffold/protobuf/shared_value_objects.proto"
cp saga-sample/nested-fixture/NestedProbe.scala "$work/probe/"
(cd "$work/project/generated-scaffold" && sbt -batch \
  "set Test / unmanagedSourceDirectories += file(\"$work/probe\")" \
  "Test / runMain example.transfer.probe.NestedProbe") 2>&1 | tee "$work/probe.log" | grep -E "PASS|FAIL|NESTED|warn|error" || true
grep -q "NESTED-PROBE-ALL-PASS" "$work/probe.log"
echo "NESTED-FIXTURE-ALL-PASS"
