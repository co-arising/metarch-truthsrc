#!/usr/bin/env node
// Zero-dependency static linter and generator architecture gate for metarch-truthsrc.
//
// Enforces:
//   1. Syntax validity across all .mjs / .js source files (`node --check`).
//   2. JS code hygiene: no `debugger`, no duplicate import sources, no `var `
//      in curated emitter/layout/tool modules, no `console.log` in library/emitter
//      modules, no tab indentation in emitter/layout modules.
//   3. Generator architecture rules:
//      - No hardcoded `'app/'` Scala path construction in `emitter/families/*.mjs`
//        (must route through `lib/layout/layout-strategy.mjs`).
//      - No direct package-to-path `.split('.').join('/')` or `.replaceAll('.', '/')`
//        path assembly in `emitter/families/*.mjs`.
//      - No hardcoded business identifiers or domain flip whitelists in `lib/`,
//        `bin/`, `generators/scala-cqrs-play-service/`, or production code of
//        `emitter/families/`.
//      - No hardcoded `net.imadz` / `net/imadz` runtime coordinates outside
//        `lib/runtime-profile.mjs` in `lib/`, `generators/scala-cqrs-play-service/`,
//        and active unified `emitter/families/`.
//   4. Wave-9 fail-fast generator invariants:
//      - No wildcard `'*'` role bypasses in v2 authz templates.
//      - No silent ReadSide column fallback to Zero/empty on corrupt non-empty rows.
//      - No PolicyDlqSink.Noop binding in GeneratedBindingsModule.
//      - Play runtime wiring invariants (JdbcProjection, CSRFFilter, Guice BootstrapModule,
//        fail-closed FORBIDDEN_PDP & PRINCIPAL_BINDING_MISSING, single HTTP adapter).

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditExcuseComments } from './check-excuse-comments.mjs';
import { auditModuleDependencies } from './check-module-deps.mjs';
import { auditHardeningWave2c } from './check-hardening-wave2c.mjs';
import { auditCounterexamples } from './check-counterexamples.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCAN_DIRS = ['lib', 'generators', 'tools', 'bin', 'mcp'];
const IGNORE_DIRS = new Set(['node_modules', '.git', 'target', 'cache', '_deprecated']);

function walkJsFiles(dir, out = []) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return out;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(rel, out);
    } else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) {
      out.push(rel);
    }
  }
  return out;
}

const files = SCAN_DIRS.flatMap(d => walkJsFiles(d)).sort();
const errors = [];

const report = (file, line, rule, message) => {
  errors.push({ file, line, rule, message });
};

// 1. Syntax check every JS/MJS file via `node --check`.
for (const rel of files) {
  try {
    execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
  } catch (err) {
    const stderr = String(err.stderr || err.message || '').trim().split('\n')[0];
    report(rel, 1, 'syntax', stderr || 'syntax error');
  }
}

// 2. Static hygiene + generator architecture rules.
const FORBIDDEN_BUSINESS_NAMES = /\b(bankwealth|CreditBalance|FundOrder|SipPlan|BankPayment|BankRefund|BankService|BankTa|BankSip|RULES_FLIP_AGGREGATES|EFFECT_FACE_FLIPS|PIPELINE_INVOCATION_FLIPS|[A-Z_]+_FLIP_CONTEXTS)\b|bank-(?:sip-dispatch|ta-effect|ta-submission|cash-payment|independent-refund|payment-host|refund-host)|(?:Payment|Refund)(?:Original|Bindings)|mock-ta|cash-contract|repo\s*===\s*['"]bank['"]/u;
const FORBIDDEN_RUNTIME_LITERAL = /\bnet(?:\\\.|[./])imadz\b/u;
const FORBIDDEN_WILDCARD_AUTHZ = /(?:Set\s*\(\s*['"]\*['"]\s*\)|\.contains\s*\(\s*['"]\*['"]\s*\))/u;
const FORBIDDEN_SILENT_READSIDE_FALLBACK = /scala\.util\.Try\s*\([\s\S]*?\)\.getOrElse\s*\(\s*(?:BigDecimal\s*\(\s*0\s*\)|0L?|Seq\.empty|Map\.empty|Vector\.empty|Nil|""|'')/u;
const FORBIDDEN_NOOP_DLQ_BINDING = /bind\s*\(\s*classOf\s*\[\s*PolicyDlqSink\s*\]\s*\)\.toInstance\s*\(\s*PolicyDlqSink\.Noop\s*\)/u;
const FORBIDDEN_ORPHAN_HANDWRITTEN_APP = /handwrittenFiles\s*\[\s*['"`]app\//u;
const ACTIVE_UNIFIED_EMITTERS = new Set([
  'lib/v2/targets/scala-play/families/value-object.mjs',
  'lib/v2/targets/scala-play/families/domain-entity.mjs',
  'lib/v2/targets/scala-play/families/aggregate-invariant-rules.mjs',
  'lib/v2/targets/scala-play/families/event-handler.mjs',
  'lib/v2/targets/scala-play/families/protocol-layer.mjs',
  'lib/v2/targets/scala-play/families/aggregate-layer.mjs',
  'lib/v2/targets/scala-play/families/aggregate-repository.mjs',
  'lib/v2/targets/scala-play/families/aggregate-bootstrap.mjs',
  'lib/v2/targets/scala-play/families/external-event-bridge.mjs',
  'lib/v2/targets/scala-play/families/proto-schema.mjs',
  'lib/v2/targets/scala-play/families/proto-converter.mjs',
  'lib/v2/targets/scala-play/families/serialization-adapter.mjs',
  'lib/v2/targets/scala-play/families/service-runtime.mjs',
  'lib/v2/targets/scala-play/families/project-scaffold.mjs',
  'lib/v2/targets/scala-play/families/projection-apply-event.mjs',
]);

function checkLineHygiene(rel, lineNo, raw, trimmed, { seenImports, isEmitterFamily, isLayoutModule, isLibrary }) {
  if (/^debugger\s*;?$/u.test(trimmed)) {
    report(rel, lineNo, 'no-debugger', 'debugger statement is forbidden');
  }
  if (/^import\s+.*?\s+from\s+['"]([^'"]+)['"]/u.test(trimmed)) {
    const m = trimmed.match(/from\s+['"]([^'"]+)['"]/u);
    if (m) {
      if (seenImports.has(m[1])) {
        report(rel, lineNo, 'no-duplicate-imports', `duplicate import source ${JSON.stringify(m[1])}`);
      }
      seenImports.add(m[1]);
    }
  }
  if (isEmitterFamily || isLayoutModule || rel === 'tools/lint.mjs') {
    if (/^(?:export\s+)?var\s+[A-Za-z_$]/u.test(trimmed)) {
      report(rel, lineNo, 'no-var', 'use const/let instead of var');
    }
    if (/^\t/u.test(raw)) {
      report(rel, lineNo, 'no-tabs', 'use spaces instead of tabs');
    }
  }
  if (isLibrary && /\bconsole\.log\s*\(/u.test(trimmed)) {
    report(rel, lineNo, 'no-console-log', 'avoid console.log in library/emitter modules');
  }
}

function checkEmitterAndGenericArch(rel, lineNo, trimmed, { isEmitterFamily, isGenericCore, isActiveUnifiedEmitter, inNegativesBattery }) {
  if (isEmitterFamily) {
    const isGoldenMeta = trimmed.includes('test/reference/') || trimmed.includes('EMISSION_FILES') ||
      (rel === 'lib/v2/targets/scala-play/families/proto-schema.mjs' && trimmed.includes("startsWith('app/protobuf/')"));
    if (!isGoldenMeta && /['"`]app\//u.test(trimmed)) {
      report(rel, lineNo, 'arch/no-hardcoded-app-path', 'route Scala/Proto paths through lib/layout/layout-strategy.mjs instead of hardcoding app/');
    }
  }
  const checkGeneric = isGenericCore || (isActiveUnifiedEmitter && !inNegativesBattery);
  if (checkGeneric && FORBIDDEN_BUSINESS_NAMES.test(trimmed)) {
    report(rel, lineNo, 'arch/no-business-names', 'generic generator/emitter code must not hardcode business identifiers or domain flip whitelists');
  }
  if (checkGeneric && rel !== 'lib/runtime-profile.mjs' && FORBIDDEN_RUNTIME_LITERAL.test(trimmed)) {
    report(rel, lineNo, 'arch/no-hardcoded-runtime', 'route runtime package/organization coordinates through lib/runtime-profile.mjs');
  }
}

function checkWave9AndSingleSourceRules(rel, lineNo, trimmed) {
  if ((rel === 'lib/v2/targets/scala-play/api-auth.mjs' || rel.startsWith('generators/scala-cqrs-play-service-v2/')) &&
      FORBIDDEN_WILDCARD_AUTHZ.test(trimmed)) {
    report(rel, lineNo, 'arch/no-wildcard-authz', 'wildcard "*" role bypass is forbidden in authz templates (fail closed)');
  }
  if (rel === 'lib/v2/targets/scala-play/readside.mjs' && FORBIDDEN_SILENT_READSIDE_FALLBACK.test(trimmed)) {
    report(rel, lineNo, 'arch/no-silent-readside-fallback', 'corrupt ReadSide columns must throw IllegalStateException instead of silently falling back to Zero/empty');
  }
  if (rel === 'lib/v2/targets/scala-play/block-d-bootstrap.mjs' && FORBIDDEN_NOOP_DLQ_BINDING.test(trimmed)) {
    report(rel, lineNo, 'arch/no-noop-policy-dlq', 'PolicyDlqSink must bind to PolicyDlqBury rather than PolicyDlqSink.Noop');
  }
  if (rel.startsWith('lib/v2/') && FORBIDDEN_ORPHAN_HANDWRITTEN_APP.test(trimmed)) {
    report(rel, lineNo, 'arch/no-orphan-handwritten-app-path', 'handwrittenFiles entries must target handwritten/scala/... rather than orphan app/...');
  }
  if (rel.startsWith('lib/v2/') && rel !== 'lib/v2/codegen/scala-type-system.mjs' && /^function\s+(?:buildNominalIndex|defaultScalaExpr|toV1TypeTree)\s*\(/u.test(trimmed)) {
    report(rel, lineNo, 'arch/single-source-scala-types', 'import Scala type helpers from lib/v2/codegen/scala-type-system.mjs instead of duplicating (T01)');
  }
  if (rel.startsWith('lib/v2/') && rel !== 'lib/v2/scala-framework-filter.mjs' && /^const\s+SBT_FRAMEWORK_IMPORT_RE/u.test(trimmed)) {
    report(rel, lineNo, 'arch/single-source-framework-filter', 'import framework import filters from lib/v2/scala-framework-filter.mjs instead of duplicating (T04)');
  }
  if (rel === 'generators/scala-cqrs-play-service-v2/generate.mjs' && /^function\s+dedupBy\s*\(/u.test(trimmed)) {
    report(rel, lineNo, 'arch/no-silent-bc-merge-dedup', 'mergeCanonicalsForBc must use dedupStructuralChecked so conflicting definitions fail closed (T11)');
  }
}

for (const rel of files) {
  const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const lines = source.split('\n');
  const fileCtx = {
    seenImports: new Set(),
    isEmitterFamily: rel.startsWith('lib/v2/targets/scala-play/families/') && rel !== 'lib/v2/targets/scala-play/families/project-scaffold.mjs',
    isLayoutModule: rel.startsWith('lib/layout/') || rel === 'lib/derivation/value-object-package.mjs',
    isGenericCore: rel.startsWith('lib/') || rel.startsWith('bin/') || rel.startsWith('generators/scala-cqrs-play-service-v2/'),
    isActiveUnifiedEmitter: ACTIVE_UNIFIED_EMITTERS.has(rel),
    isLibrary: (rel.startsWith('lib/') || rel.startsWith('generators/scala-cqrs-play-service-v2/')) && !rel.startsWith('lib/workshop/client.js'),
    inNegativesBattery: false,
  };

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const trimmed = raw.trim();
    const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
    if (fileCtx.isActiveUnifiedEmitter && (/^(?:export\s+)?function\s+runNegatives\b/u.test(trimmed) || /^const\s+NEGATIVES\s*=/u.test(trimmed))) {
      fileCtx.inNegativesBattery = true;
    }
    if (isComment) return;
    checkLineHygiene(rel, lineNo, raw, trimmed, fileCtx);
    checkEmitterAndGenericArch(rel, lineNo, trimmed, fileCtx);
    checkWave9AndSingleSourceRules(rel, lineNo, trimmed);
  });
}

// 3. Whole-file Wave-9 Play runtime wiring invariants.
//    The HTTP surface of scala-cqrs-play-service-v2 is ONE adapter: the Play controller family delegating to the
//    framework-free story cores. The onion router / Play bridge / onion bootstrap were removed; mustNotContain keeps
//    them from coming back as a second, differently-tested HTTP entry. The GetState API (family #34) is opt-in through
//    truth `stateApi` and follows the same chain, so its emitter is held to the same invariants.
const PLAY_RUNTIME_INVARIANTS = [
  {
    // H-09: exactly-once projection skeleton (gold sample 8/8 exactlyOnce).
    // atLeastOnce and handler self-opened transactions are forbidden forms.
    file: 'lib/v2/targets/scala-play/readside.mjs',
    mustContain: ['JdbcProjection.exactlyOnce', 'JdbcHandler[EventEnvelope[Any], ScalikeJdbcProjectionSession]', 'markAppliedTx', 'IllegalStateException'],
    mustNotContain: ['atLeastOnce', 'AtLeastOnceProjection', 'DB.localTx', 'DBSession(conn)'],
    reason: 'ReadSide projection must be exactly-once JdbcHandler writing through the projection TxSession, never atLeastOnce or self-opened transactions',
  },
  {
    file: 'lib/v2/targets/scala-play/policy.mjs',
    mustContain: ['JdbcProjection.exactlyOnce', 'JdbcHandler[EventEnvelope[Any], ScalikeJdbcProjectionSession]', 'buryTx'],
    mustNotContain: ['atLeastOnce', 'AtLeastOnceProjection', 'DB.localTx', 'DBSession(conn)'],
    reason: 'Policy projection must be exactly-once JdbcHandler with DLQ bury through the projection TxSession, never atLeastOnce or self-opened transactions',
  },
  {
    file: 'lib/v2/targets/scala-play/readside-tx.mjs',
    mustContain: ['ScalikeJdbcProjectionSession.dbSession(conn)'],
    mustNotContain: ['DBSession(conn)'],
    reason: 'ReadSide Tx write sites must wrap the projection connection via ScalikeJdbcProjectionSession.dbSession; scalikejdbc DBSession(conn) is auto-commit and breaks exactly-once atomicity',
  },
  {
    file: 'lib/v2/targets/scala-play/saga-reconciliation-runtime.mjs',
    mustContain: ['ScalikeJdbcProjectionSession.dbSession(conn)'],
    mustNotContain: ['DBSession(conn)'],
    reason: 'Saga reconciliation upsertTx must wrap the projection connection via ScalikeJdbcProjectionSession.dbSession; scalikejdbc DBSession(conn) is auto-commit and breaks exactly-once atomicity',
  },
  {
    file: 'lib/v2/targets/scala-play/interfaces-authz-play.mjs',
    mustContain: ['def decide(spec: EndpointAuthzSpec', 'FORBIDDEN_PDP', 'PRINCIPAL_BINDING_MISSING'],
    mustNotContain: ['interfaces/web/PlayHttpBridge', 'interfaces/http/HttpRouter', 'modules/OnionBootstrap'],
    reason: 'Shared HTTP contract of the single adapter must keep the pure authn/authz gate, fail-closed PDP and principal binding; the onion router, Play bridge and onion bootstrap must stay removed',
  },
  {
    file: 'lib/v2/targets/scala-play/endpoint-authz-spec.mjs',
    mustContain: ['export function buildEndpointAuthzSpec', 'export function buildAuthCoreEndpointCall'],
    reason: 'The authn/authz contract of a route and the Endpoint DSL call enforcing it must have exactly one source for the business routes, the GetState API, the locked oracle and the tools',
  },
  {
    file: 'lib/v2/targets/scala-play/api-auth.mjs',
    mustContain: ['EndpointAuthz.decide', 'withRequest', 'core.handle(', 'controllers.HealthController', 'deriveStateApiRoutes', 'emitAggregateStateApi'],
    // AuthEndpointDsl is the one place allowed to read the gateway headers; nothing else may ask the aggregate for state.
    mustNotContain: ['Protocol.GetState(', 'AggregateStateApiController'],
    reason: 'Play shell must merge POST query+body, delegate every authn/authz decision to the shared pure gate, hand over to the framework-free HTTP core and serve /health itself; the opt-in GetState API is mounted from its own emitter and no state read is re-implemented beside the story shells',
  },
  {
    file: 'lib/v2/targets/scala-play/aggregate-state-api.mjs',
    mustContain: ['if (stateRoutes.length === 0) return null', 'buildAuthCoreEndpointCall(r)', 'Protocol.GetState(replyTo)', 'interfaces/http/AggregateStateController.scala', 'ApiJson.fromHttpResponse'],
    mustNotContain: ['X-User-Id'],
    reason: 'The GetState API must stay opt-in (nothing is emitted unless truth declares stateApi), gate every route through the Endpoint DSL, ask the aggregate through the typed <Agg>Protocol.GetState behind a framework-free core and never re-implement authn',
  },
  {
    file: 'lib/v2/test-emitter/interfaces-http.mjs',
    mustContain: ['emitExecutableScalaStrictInterfacesSpec', 'EndpointAuthz.decide(spec, None, csrfPresent = true)', 'LOCKED_HTTP_SPY_HANDLER', 'emitStateApiTests', 'LOCKED_STATE_SPY_FAILURE', 'new AggregateStateController('],
    reason: 'Locked strict HTTP oracle must drive the same pure gate and story cores production uses, prove denials never reach the handler, and prove the opt-in GetState core with spy loaders',
  },
  {
    file: 'lib/v2/targets/scala-play/block-d-bootstrap.mjs',
    mustContain: ['play.filters.csrf.CSRFFilter', 'play.modules.enabled', 'BootstrapModule', 'ConnectorBackedOutboundConnectors', 'assertConfBuildConsistent', 'handwritten/local/dev.conf'],
    mustNotContain: ['provideHttpRouter', 'interfaces.http.HttpRouter', "files['conf/dev.conf']"],
    reason: 'Play v2 generator must boot via Guice BootstrapModule, enable CSRFFilter in service.conf, bind real ConnectorBackedOutboundConnectors by default and never rebind an onion router',
  },
];

for (const inv of PLAY_RUNTIME_INVARIANTS) {
  const fullPath = path.join(ROOT, inv.file);
  if (!fs.existsSync(fullPath)) continue;
  const content = fs.readFileSync(fullPath, 'utf8');
  for (const token of inv.mustContain ?? []) {
    if (!content.includes(token)) {
      report(inv.file, 1, 'arch/play-runtime-wiring-invariants', `missing required runtime invariant ${JSON.stringify(token)}: ${inv.reason}`);
    }
  }
  for (const token of inv.mustNotContain ?? []) {
    if (content.includes(token)) {
      report(inv.file, 1, 'arch/play-runtime-wiring-invariants', `forbidden runtime regression ${JSON.stringify(token)}: ${inv.reason}`);
    }
  }
}

// 4. Phase 2 single-track gate: forbid resurrection of archived v1 legacy directories.
for (const retiredDir of ['emitter', 'src', 'scaffold', 'lib/v2/bridge']) {
  if (fs.existsSync(path.join(ROOT, retiredDir))) {
    report(retiredDir, 1, 'arch/no-v1-legacy-resurrection', `retired v1 directory "${retiredDir}/" must not be reintroduced (v1 is frozen on branch/tag v1-legacy-lts)`);
  }
}

// 5. Excuse-comment ban (#23) and lib/ dependency layering & zero-cycle gate (#19).
const excuseAudit = auditExcuseComments(ROOT);
for (const v of excuseAudit.violations) {
  report(v.file, v.line, v.rule, `${v.label}: ${v.excerpt}`);
}
const wave2cAudit = auditHardeningWave2c(ROOT);
for (const v of wave2cAudit.violations) {
  report('tools/check-hardening-wave2c.mjs', 1, v.rule, v.message);
}
// Counterexample gate (Wave 2, Barry route): static forms + assembly
// reconciliation, parallel to the wave2c ratchet above; both run in the
// ring1 must-run lint path.
const counterexampleAudit = auditCounterexamples(ROOT);
for (const v of counterexampleAudit.violations) {
  report('tools/check-counterexamples.mjs', 1, v.rule, v.message);
}
const depAudit = auditModuleDependencies(ROOT);
for (const c of depAudit.cycles) {
  report(c[0], 1, 'arch/no-import-cycle', `import cycle detected: ${c.join(' -> ')}`);
}
for (const v of depAudit.layerViolations) {
  report(v.from, 1, v.rule, v.message);
}
for (const v of depAudit.encapsulationViolations ?? []) {
  report(v.from, 1, v.rule, v.message);
}
for (const v of depAudit.v2SublayerViolations ?? []) {
  report(v.from, 1, v.rule, v.message);
}
for (const v of depAudit.shapeViolations ?? []) {
  report(v.file, 1, v.rule, v.message);
}

if (errors.length > 0) {
  for (const e of errors) {
    process.stderr.write(`${e.file}:${e.line} [${e.rule}] ${e.message}\n`);
  }
  process.stderr.write(`\nlint failed: ${errors.length} issue(s) across ${files.length} checked JS/MJS files.\n`);
  process.exit(1);
}

process.stdout.write(`lint ok: ${files.length} JS/MJS files checked, 0 issues.\n`);
