#!/usr/bin/env bash
# Runtime probes for the saga-sample. Probe sources live in probe/ and
# are compiled in Test scope only: they are evidence harnesses, not
# shipped code, and the generated build.sbt is not modified.
# Probe-only dependencies (embedded LevelDB journal, embedded
# PostgreSQL) are injected via sbt `set`, never into build.sbt.
set -euo pipefail
cd "$(dirname "$0")/../generated-scaffold"

SBT_SETS=(
  'set Test / unmanagedSourceDirectories += baseDirectory.value.getParentFile / "probe"'
  'set libraryDependencies ++= Seq("org.fusesource.leveldbjni" % "leveldbjni-all" % "1.8" % Test, "io.zonky.test" % "embedded-postgres" % "2.0.7" % Test)'
)

run_probe() {
  echo "=== $1"
  sbt -batch "${SBT_SETS[@]}" "Test / runMain example.transfer.probe.$1"
}

if [ "$#" -gt 0 ]; then
  for probe in "$@"; do run_probe "$probe"; done
else
  run_probe StrictProbe
  run_probe AlreadyAppliedProbe
  run_probe ReconciliationProbe
  run_probe ReconcileRecoveryProbe
  run_probe PlayAssemblyProbe
fi
echo "ALL-PROBES-PASS"
