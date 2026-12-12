// Counterexample gate (Barry route, Wave 2): the A/B-group counterexamples
// generalized into a must-run script. Wired into tools/lint.mjs alongside
// check-hardening-wave2c.mjs (ring1 must-run path via npm run lint).
// Division of labor (three defense layers, do not conflate):
// - Type layer: Decision/Emit-nonempty/Disposition/CommandMeta in
//   common-core + generator templates (compile-time shape).
// - TCK/probe layer: test/v2-hardening-wave*.test.mjs behavioral probes.
// - This script layer: static syntax forms + assembly reconciliation that
//   neither types nor probes can see across template files. It does not
//   substitute for the first two layers.
//
// Static zero-tolerance forms (generated-code templates):
// - case _ => ()            silent swallow of a failure
// - Right(Nil)              empty success disguised as applied
// - Accepted(Vector.empty)  without Disposition.AlreadyApplied on the line
// - = X.Noop                production default wired to a fake
// - object Noop/NoopStages  fake in production source set, unless every
//                           method fails closed (Future.failed/throw)
// Assembly reconciliation:
// - AuthorizationPort bind must be guarded by hasExternalPdpRoute
//   (H-04 residual: bind target emitted only with external-pdp).
// - EffectFace.Port / ConnectorPort / ServerSnapshotProvider bindings must
//   exist in block-d bootstrap (effect without executor = silent drop).
// - Coverage-manifest sync entry (--sync-coverage-manifest) must exist so
//   endpoints/files can be registered (H-27 owns the sync itself).
// - TxContext unpacking (Barry 2026-12-11 17:25): saga wiring templates
//   must pass TxContext[Payload] whole into the participant command;
//   context.payload.* field unpacking makes the type constraint fake.
// - TxContext in domain layer (Barry 2026-12-11 18:28): TxContext is a
//   saga coordination type; domain params/event/state templates must
//   not reference it — they carry the domain reservation instead.
// - Participant phase guards (L2, Barry 2026-12-12): every participant
//   phase command's decide entry carries the generated AlreadyApplied
//   state guard (prepare held / confirm+cancel absent); the guard
//   derivation and both renderings must stay wired in scala-domain.
// - State derived functions (2026-12-12): the SMT encoder must inline
//   stateFunction calls (never an uninterpreted function) and give
//   map-projection sums a put/remove transition relation; the Scala
//   renderer must render sum(map.values.field where ...) as a filtered
//   fold, never the legacy BigDecimal(b.toString) over a Map.
// - Participant saga assembly (H-22): orchestration must route complete
//   participant declarations to the real SagaDefinition/PhasePort/
//   reconciliation emission, never the string-fold shadow module; the
//   reconciliation subscription set must stay derived from metadata.
// Ratchet (only down): silent numeric defaults getOrElse(BigDecimal(0)) /
// getOrElse(0...) in read-side decode; column-null semantics belong to
// H-14, baseline recorded here, raising it needs a hardening-plan entry.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCAN_DIRS = ["lib/v2/targets", "generators", "lib/v2/codegen"];
const BASELINES = Object.freeze({ silentNumericDefaults: 3 });

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

// Domain-layer templates must not depend on saga TxContext.
function auditDomainTxContext(root) {
  const violations = [];
  for (const rel of [
    "lib/v2/targets/scala-play/families/domain-entity.mjs",
    "lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs",
    "lib/v2/targets/scala-play/families/proto-converter.mjs",
  ]) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, "utf8").split("\n")
      .filter(l => !l.trim().startsWith("//")).join("\n");
    if (/TxContext|tx-context/.test(text)) {
      violations.push({ rule: "counterexample/txcontext-in-domain", message: `${rel} references TxContext; domain params/event/state must carry the domain reservation, TxContext stays at the protocol boundary` });
    }
  }
  return violations;
}

// Participant phase guard coverage (L2): derivation + both renderings.
function auditParticipantPhaseGuard(root) {
  const violations = [];
  const shapes = path.join(root, "lib/v2/saga-phase-guards.mjs");
  const domain = path.join(root, "lib/v2/targets/scala-play/scala-domain.mjs");
  if (!fs.existsSync(shapes) || !fs.existsSync(domain)) return violations;
  const shapesText = fs.readFileSync(shapes, "utf8");
  const domainText = fs.readFileSync(domain, "utf8");
  for (const [text, needle, label] of [
    [shapesText, "deriveParticipantPhaseGuards", "phase guard derivation for all participant phases"],
    [domainText, "participantGuardAlreadyAppliedScala", "AlreadyApplied guard rendering (multi-branch + cloze/host decide)"],
    [domainText, "participantGuardProceedScala", "AlreadyApplied guard rendering (single-branch rules)"],
  ]) {
    if (!text.includes(needle)) violations.push({ rule: "counterexample/participant-phase-guard", message: `missing ${label} (${needle}); participant phase commands would lose the L2 AlreadyApplied state guard` });
  }
  return violations;
}

function auditSagaWiring(root) {
  const violations = [];
  const orch = path.join(root, "lib/v2/targets/scala-play/orchestration.mjs");
  const sagaDef = path.join(root, "lib/v2/targets/scala-play/saga-definition.mjs");
  if (fs.existsSync(orch) && fs.existsSync(sagaDef)) {
    const orchText = fs.readFileSync(orch, "utf8");
    const sagaText = fs.readFileSync(sagaDef, "utf8");
    if (!orchText.includes("emitParticipantSaga")) {
      violations.push({ rule: "counterexample/saga-shadow-module", message: "orchestration.mjs no longer routes participant sagas to emitParticipantSaga; participant sagas would fall back to the string-fold shadow module (H-22)" });
    }
    const sharedWiring = path.join(root, "lib/v2/targets/scala-play/saga-wiring-shared.mjs");
    const sharedText = fs.existsSync(sharedWiring) ? fs.readFileSync(sharedWiring, "utf8") : "";
    const retryDef = path.join(root, "lib/v2/targets/scala-play/saga-retry-definition.mjs");
    const retryText = fs.existsSync(retryDef) ? fs.readFileSync(retryDef, "utf8") : "";
    if (/(?<![\w.])context\.payload\./.test(sagaText + sharedText + retryText)) {
      violations.push({ rule: "counterexample/txcontext-unpacked", message: "saga-definition.mjs unpacks TxContext via context.payload.* instead of passing the context whole into the participant command" });
    }
    for (const [needle, label] of [
      ["RetrySagaDefinition(", "retry-mode SagaDefinition assembly (two recovery modes)"],
      ["RetryPhasePort(request =>", "retry port assembled from ask + mapReply"],
      ["RetryOutcome.Confirmed", "AlreadyApplied guard answers Confirmed in retry mapReply"],
      ["nestedRecordFormats", "nested record JSON formats for the retry args codec"],
    ]) {
      if (!retryText.includes(needle)) violations.push({ rule: "counterexample/saga-retry-wiring", message: `saga-retry-definition.mjs missing ${label} (${needle})` });
    }
    if (/ReceiptHelper|reservationQuery|ReconcileAuthorizer/.test(retryText.replace(/^\/\/.*$/gm, ""))) {
      violations.push({ rule: "counterexample/saga-retry-wiring", message: "saga-retry-definition.mjs references verified apparatus (receipt/query/authorizer); retry mode must not generate it" });
    }
    for (const [needle, label] of [
      ["StrictSaga.builder", "strict DSL SagaDefinition generation (scheme C)"],
      ["StrictPhase.${ph.builder}(", "strict phase declaration generation (phase-fixed entries)"],
      ["CoordinatorEntityKey", "strict coordinator entity wiring"],
      ["SubscribedEvents", "reconciliation subscription derived from reconcileOn metadata"],
      ["TxContext[", "generic transaction context in generated wiring"],
      ["nestedRecordFormats", "nested record JSON formats for the args codec (args/context records)"],
    ]) {
      if (!(sagaText + sharedText).includes(needle)) violations.push({ rule: "counterexample/saga-shadow-module", message: `saga-definition.mjs missing ${label} (${needle})` });
    }
  }
  return violations;
}

// State derived function wiring: inline expansion + aggregate-sum
// transition in SMT, filtered-fold rendering in Scala.
function auditStateFunctions(root) {
  const violations = [];
  const smt = path.join(root, "lib/ears/smt-encoder.mjs");
  const simplify = path.join(root, "lib/v2/targets/scala-play/ears-simplify.mjs");
  if (!fs.existsSync(smt) || !fs.existsSync(simplify)) return violations;
  const smtText = fs.readFileSync(smt, "utf8");
  const simplifyText = fs.readFileSync(simplify, "utf8");
  for (const [text, needle, label] of [
    [smtText, "expandStateFunctionCalls", "stateFunction call inline expansion in SMT"],
    [smtText, "encodeAggSumTransitions", "map-projection sum put/remove transition relation"],
    [simplifyText, ".values", "sum map.values projection rendering"],
    [simplifyText, ".filter(v =>", "sum where-filter rendering"],
  ]) {
    if (!text.includes(needle)) violations.push({ rule: "counterexample/state-function-wiring", message: `missing ${label} (${needle}); state derived functions would degrade to uninterpreted functions or broken Scala` });
  }
  if (/foldLeft\(BigDecimal\("0\.00"\)\)\(\(a, b\) => a \+ BigDecimal\(b\.toString\)\)/.test(simplifyText)) {
    violations.push({ rule: "counterexample/state-function-wiring", message: "ears-simplify.mjs restored the legacy sum rendering foldLeft(BigDecimal(b.toString)), which breaks on Map projections and hides the summand type" });
  }
  return violations;
}

export function auditCounterexamples(root) {
  const violations = [];
  let silentNumericDefaults = 0;
  const files = SCAN_DIRS.flatMap(d => walk(path.join(root, d)));
  for (const full of files) {
    const rel = path.relative(root, full);
    const lines = fs.readFileSync(full, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (line.trim().startsWith("//")) return;
      const at = `${rel}:${i + 1}`;
      if (/case _ => \(\)/.test(line)) violations.push({ rule: "counterexample/silent-swallow", message: `${at} case _ => () silently swallows a failure: ${line.trim()}` });
      if (/Right\(Nil\)/.test(line)) violations.push({ rule: "counterexample/empty-success", message: `${at} Right(Nil) empty success; use Decision.AlreadyApplied: ${line.trim()}` });
      if (/Accepted\(Vector\.empty/.test(line) && !line.includes("Disposition.AlreadyApplied")) violations.push({ rule: "counterexample/empty-accepted", message: `${at} Accepted(Vector.empty) without AlreadyApplied disposition: ${line.trim()}` });
      if (/=\s*[\w.]+\.Noop\b/.test(line)) violations.push({ rule: "counterexample/noop-default", message: `${at} production default wired to Noop fake: ${line.trim()}` });
      silentNumericDefaults += [...line.matchAll(/getOrElse\((?:BigDecimal\()?0/g)].length;
    });
    const text = lines.filter(l => !l.trim().startsWith("//")).join("\n");
    for (const m of text.matchAll(/object (Noop\w*)\b/g)) {
      const window = text.slice(m.index, m.index + 1200);
      if (!/Future\.failed|throw new/.test(window)) {
        violations.push({ rule: "counterexample/noop-in-production", message: `${rel} object ${m[1]} is a fake in the production source set and does not fail closed` });
      }
    }
    if (text.includes("bind(classOf[AuthorizationPort])") && !text.includes("hasExternalPdpRoute")) {
      violations.push({ rule: "counterexample/unconditional-authz-bind", message: `${rel} binds AuthorizationPort without hasExternalPdpRoute guard (H-04 residual)` });
    }
  }
  // Assembly reconciliation (only when the bootstrap template exists).
  const blockD = path.join(root, "lib/v2/targets/scala-play/block-d-bootstrap.mjs");
  if (fs.existsSync(blockD)) {
    const text = fs.readFileSync(blockD, "utf8");
    for (const [needle, label] of [
      ["EffectFace.Port", "effect executor binding"],
      ["ConnectorPort", "connector executor binding"],
      ["ServerSnapshotProvider", "snapshot provider binding"],
    ]) {
      if (!text.includes(needle)) violations.push({ rule: "counterexample/effect-without-executor", message: `block-d-bootstrap.mjs missing ${label} (${needle})` });
    }
  }
  const genCli = path.join(root, "generators/scala-cqrs-play-service-v2/generate.mjs");
  if (fs.existsSync(genCli) && !fs.readFileSync(genCli, "utf8").includes("sync-coverage-manifest")) {
    violations.push({ rule: "counterexample/manifest-sync-missing", message: "generate.mjs lost --sync-coverage-manifest; endpoints/files cannot be registered (H-27)" });
  }
  violations.push(...auditSagaWiring(root));
  violations.push(...auditParticipantPhaseGuard(root));
  violations.push(...auditDomainTxContext(root));
  violations.push(...auditStateFunctions(root));
  if (silentNumericDefaults > BASELINES.silentNumericDefaults) {
    violations.push({ rule: "counterexample/silent-numeric-default", message: `silent numeric defaults ${silentNumericDefaults} > baseline ${BASELINES.silentNumericDefaults} (ratchet, only down; H-14)` });
  }
  return { violations, counts: { silentNumericDefaults } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rootArg = process.argv.indexOf("--root");
  const root = rootArg >= 0 ? path.resolve(process.argv[rootArg + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { violations, counts } = auditCounterexamples(root);
  for (const v of violations) process.stderr.write(`[${v.rule}] ${v.message}\n`);
  process.stdout.write(`counterexample gate: ${violations.length} violation(s), silentNumericDefaults=${counts.silentNumericDefaults}/${BASELINES.silentNumericDefaults}\n`);
  process.exit(violations.length > 0 ? 1 : 0);
}
