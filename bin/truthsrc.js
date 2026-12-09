#!/usr/bin/env node
// truthsrc — co-arising 2.0 CLI dispatcher. No application imports before help/runtime preflight.
import { readFileSync } from 'node:fs';

const MIN_NODE_VERSION = '22.13.0';

function assertNodeRuntime() {
  const [maj = 0, min = 0, pat = 0] = process.versions.node.split('.').map(Number);
  const [reqMaj, reqMin, reqPat] = MIN_NODE_VERSION.split('.').map(Number);
  const ok = maj > reqMaj || (maj === reqMaj && (min > reqMin || (min === reqMin && pat >= reqPat)));
  if (!ok) {
    throw new Error(`truthsrc requires Node.js >= ${MIN_NODE_VERSION} (detected ${process.versions.node})`);
  }
}

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const [cmd, ...args] = process.argv.slice(2);

const USAGE = `truthsrc ${version} — co-arising 2.0 EARS-native & git-native compiler
Requires Node >=${MIN_NODE_VERSION}. Start with: truthsrc init-v2 my-service --target typescript,scala

  truthsrc --help | help [command] | <command> --help
  truthsrc --version

  truthsrc check-spec --in <file-or-dir> [--types <file>] [--solver z3|cvc5]
                      [--bmc-steps <k>] [--no-gap-check] [--strict-rules] [--format human|json]
                                                           co-arising EARS 1.0 parse, bind & SMT-LIB 2 check (exit 2 on findings)
  truthsrc project-spec --in <file-or-dir> [--types <file>]
                        [--out-ac <dir>] [--out-tables <dir>] [--lang zh|en]
                                                           deterministic read-only Style E AC & Style B DMN table projections
  truthsrc emit-tests --in <file-or-dir> [--types <file>] [--solver z3|cvc5]
                      [--out-features <dir>] [--out-scala <dir>] [--package <pkg>] [--manifest <file>]
                                                           compile TestIR to locked Gherkin & ScalaTest oracles + SHA-256 manifest
  truthsrc compile-v2 (--truth-root <dir> | --structures <dir> --behaviors <dir>) [--out <canonical-v2.json>]
                      [--db <knowledge.sqlite>] [--bindings <dir>] [--specs <dir>] [--solver z3|cvc5]
                      [--bmc-steps <k>] [--no-gap-check] [--no-bilingual-check] [--strict-lineage]
                      [--strict-extern-protocol] [--strict-prd-coverage] [--root <dir>]
                      [--out-ac <dir>] [--out-tables <dir>] [--out-signoff <dir>] [--lang zh|en]
                      [--format human|json]
                                                           co-arising 2.0 EARS-native compiler + SMT hard gate + projections (exit 2 if blocked)
  truthsrc generate-v2 --in <canonical-v2.json> --out <dir> [--target typescript,scala] [--package <pkg>]
                       [--bc <name> --canonicals <a.json,b.json> --packaging monolith|context-map|subdomain-isolated]
                       [--package-isolation] [--root-build] [--build-sbt-mode standard|omit|shim]
                       [--with-scaffold] [--force-scaffold] [--overwrite-cloze] [--sync-coverage-manifest]
                                                           direct EARS-IR Onion 5-layer codegen (domain/application/interfaces/infrastructure/modules) + @cloze skeletons
                                                           (--sync-coverage-manifest, strict Scala only: re-align the generated-file entries of governance/coverage-manifest.json; handwritten entries are never touched)
  truthsrc emit-tests-v2 --in <canonical-v2.json> --out <dir> [--target typescript,scala] [--package <pkg>]
                                                           emit locked executable BDD oracles (domain/application/interfaces HTTP) + Gherkin + SHA-256 manifest
  truthsrc context-pack-v2 --in <canonical-v2.json> --slot <slot-id> [--db <knowledge.sqlite>]
                           [--workspace <dir>] [--out-md <file>] [--out-json <file>]
                                                           export Sandwich Context Pack for a Channel 4B @cloze slot
  truthsrc verify-v2 --root <dir> [--target typescript,scala] [--canonical <file>] [--db <knowledge.sqlite>]
                     [--strict | --no-strict] [--scala-classpath <jars>]
                                                           Stop Hook gate: manifest tamper + live domain/application/interfaces oracles + Onion DIP + provenance
  truthsrc audit-coverage-v2 --root <dir> --manifest <coverage-manifest.json> [--binding <effect-binding.yaml>]
                             [--db <knowledge.sqlite>]
                                                           100% full-coverage & E1-E4 evidence ledger audit (exit 2 on gray-zone/stale signoff)
  truthsrc audit-system-lineage-v2 --canonicals <a.json,b.json> [--domain-map <domain-map.yaml>]
                                   [--db <lineage.sqlite>] [--out <report.json>] [--out-md <signoff.md>] [--strict-lineage]
                                                           multi-subdomain SQLite recursive field lineage, cross-subdomain PII taint & cycle gate (exit 2 on fail)
  truthsrc run-tck-v2 --adapter <module.ts|mjs> [--export createEffectAdapter]
                      [--protocol three-phase-reconcile|transactional-outbox|saga-compensation|idempotent-consumer]
                      [--scala-src <dir> --jvm-class <MainClass>] [--scala-classpath <jars>]
                                                           run S1 fault-injection TCK suites (TS/Node ESM or Scala/JVM runner)
  truthsrc guard-write [--root <dir>] [--active-cloze <slot-id>] [--payload <json>]
                                                           PreToolUse anti-cheat guard: blocks locked territories & outside-@cloze edits (exit 2)
  truthsrc init-hooks [--root <dir>] [--target typescript,scala] [--bin truthsrc] [--force]
                                                           scaffold .claude/settings.json PreToolUse/Stop hooks & .truthsrc/hooks-policy.json
  truthsrc init-v2 <dir> [--system <id>] [--context <id>] [--target typescript,scala] [--package <pkg>] [--force]
                                                           scaffold ready-to-run co-arising 2.0 Onion 5-layer bounded-context project
  truthsrc adopt-v2 [<dir>] [--root <dir>] [--system <id>] [--context <id>] [--roots <dir1,dir2>]
                    [--extensions <.scala,.java,.ts>] [--baseline <file>] [--force] [--format human|json]
                                                           onboard an existing Brownfield CQRS/ES repo (stage-0-raw manifest + initial debt baseline)
  truthsrc check-v2 [--root <dir>] [--project <truthsrc.v2.json>] [--target typescript,scala] [--strict | --no-strict]
                    [--mutation-gate] [--handwritten-mutation-gate] [--baseline <file>] [--update-baseline <file>] [--ratchet]
                    [--sync] [--skip-coverage] [--scala-classpath <jars>] [--format human|json]
                                                           single-command v2 gate: compile-v2 + verify-v2 + audit-coverage-v2 (exit 2 on fail)
  truthsrc tasks-v2 [--root <dir>] [--project <truthsrc.v2.json>] [--next] [--include-done]
                    [--record-review --slot <id> --verdict PASS|FAIL [--reviewer <name>]] [--format human|json]
                                                           derived @cloze & S1 task queue with dirty invalidation & blind-review recording
  truthsrc view-v2 --out <workshop.html> [--root <dir>] [--project <truthsrc.v2.json>] [--db <knowledge.sqlite>]
                   [--path-prefix <prefix>] [--title <text>] [--subtitle <text>] [--chapters <json>]
                                                           export self-contained strict-CSP offline visual workbench (truth <-> Onion code <-> tests)
  truthsrc event-matrix-v2 (--canonical <file> | --v1-tree <dir> | --ingest <file.json>)
                           [--out-md <event-matrix.md>] [--out-yaml <event-flow.yaml>] [--out-json <matrix.json>]
                                                           compute 2D EventStorming Event Matrix + Hotspots
  truthsrc atlas-v2 (--canonical <file> | --canonicals <a.json,b.json> | --v1-tree <dir> | --ingest <file.json>)
                    [--domain-map <domain-map.yaml>] --out <atlas.html> [--out-dir <diagrams-dir>] [--title <text>]
                                                           export unified offline HTML Atlas viewer covering ALL Problem-Space & Solution-Space diagrams
  truthsrc scorecard-v2 [--root <dir>] [--canonical <file>] [--verify <file>] [--scoverage <xml>] [--junit-dir <dir>]
                        [--drift <file>] [--require-evidence] [--allow-unverified-externs] [--out-json <file>] [--out-md <file>] [--format human|json]
                                                           compute and gate the 5 executive quality-control & release-readiness KPIs + PR evidence pack
  truthsrc completeness-v2 (--canonical <file> | --root <dir>) [--out-json <file>] [--out-md <file>] [--format human|json]
                                                           read-only Layer 1 completeness report across commands, events, state fields, stories, readModels, waivers & debt (exit 0)
  truthsrc back-translate-v2 (--canonical <file> | --root <dir>) [--diff-prd <prd.md> [--blind-prd <blind.md>]]
                             [--out-json <file>] [--out-md <file>] [--format human|json]
                                                           read-only Layer 2 blind back-translation: emit PRD-stripped reverse-PRD draft OR clause-by-clause PRD delta worksheet (exit 0)
  truthsrc state-matrix-v2 (--canonical <file> | --root <dir>) [--out-json <file>] [--out-md <file>] [--fail-on-unhandled-reachable] [--fail-on-missing-fold] [--format human|json]
                                                           Layer 3 exhaustive State x Command / Event lifecycle matrix, reachability & trap audit (default read-only exit 0; opt-in strict CI flags)
  truthsrc glossary-v2 (--canonical <file> | --root <dir>) [--glossary <glossary.json>] [--prd <prd.md>] [--strict] [--out-json <file>] [--out-md <file>] [--format human|json]
                                                           U02 ubiquitous-language drift gate across aggregates, commands, events, VOs, ReadModels & PRD (exit 1 on --strict errors)
  truthsrc review-pack-v2 (--canonical <file> | --root <dir>) [--legacy-manifest <manifest.json>] [--out-json <file>] [--out-md <file>] [--format human|json]
                                                           U03/U07 read-only adversarial ADR human-verdict card pack & brownfield parity ledger (exit 0)
  truthsrc feature-map-v2 (--canonical <file> | --root <dir>) [--out-json <file>] [--out-md <file>] [--out-html <file>]
                          [--out-screen-spec <file>] [--format human|json]
                                                           read-only Role x Stage Feature Map, cross-story wiring, screen spec & write-then-read demo plan (exit 0)
  truthsrc where-read --event <Event> [--canonical <file> | --root <dir>] [--format line|json]
                                                           single-line lookup: event -> read models, folded fields, HTTP routes, producers & policies
  truthsrc which-aggregates (--policy <Name> | --story <Name>) [--canonical <file> | --root <dir>] [--format line|json]
                                                           single-line lookup: story or policy -> touched aggregates, triggers & dispatched commands
  truthsrc which-stories --aggregate <Agg> [--canonical <file> | --root <dir>] [--format line|json]
                                                           single-line lookup: aggregate -> stories & policies (write/read/react) + HTTP routes
  truthsrc mock-externs-v2 [--root <dir>] [--canonical <file>] [--fixtures <dir>] [--validate-drift]
                           [--host <ip>] [--port <n>] [--fault none|http-500|malformed|unknown-code]
                                                           standalone mock externs HTTP server & independent counterparty fixture drift validator
  truthsrc api-contracts-v2 (--canonical <file> | --root <dir>) [--out-openapi <openapi.json>] [--out-asyncapi <asyncapi.json>]
                            [--baseline-openapi <prev.json>] [--baseline-asyncapi <prev.json>] [--format human|json]
                                                           deterministic OpenAPI 3.1 / AsyncAPI 3.0 contract export & breaking-change compatibility gate
  truthsrc locate-v2 --file <path[:line]> [--line <N>] [--root <dir>] [--db <knowledge.sqlite>]
                     [--canonical <canonical-v2.json>] [--refresh-index] [--format human|json]
                                                           bidirectional source-line locator (any code file:line -> Knowledge Node + truth/ file:line, or truth/ -> code)
  truthsrc lsp-ears                                        LSP 3.17 stdio server for .ears (live diagnostics, go-to-definition, hover)
  truthsrc export-capabilities [--out <file>]              export single-source-of-truth capabilities.lock JSON
  truthsrc mcp                                             MCP stdio server exposing co-arising 2.0 tools over JSON-RPC 2.0
`;

const die = (msg) => { console.error(msg); process.exit(2); };
const commands = new Set([...USAGE.matchAll(/^  truthsrc ([a-z][a-z0-9-]*)/gm)].map(match => match[1]));
commands.delete('help');

function help(command) {
  if (!command) return USAGE;
  if (!commands.has(command)) die(`Unknown command: ${command}. Run truthsrc --help.`);
  const lines = USAGE.split('\n');
  const selected = [];
  let include = false;
  for (const line of lines) {
    if (line.startsWith('  truthsrc ')) include = line.startsWith(`  truthsrc ${command} `);
    if (include) selected.push(line);
  }
  return `truthsrc ${version}\n\n${selected.join('\n')}\n`;
}

if (!cmd || (['--help', '-h', 'help'].includes(cmd) && args.length === 0)) {
  process.stdout.write(help()); process.exit(0);
}
if (cmd === 'help') {
  if (args.length !== 1) die('usage: truthsrc help [command]');
  process.stdout.write(help(args[0])); process.exit(0);
}
if (['--version', '-v'].includes(cmd)) {
  if (args.length) die('usage: truthsrc --version');
  console.log(version); process.exit(0);
}
if (!commands.has(cmd)) die(`Unknown command: ${cmd}. Run truthsrc --help.`);
if (args.includes('--help') || args.includes('-h')) {
  if (args.length !== 1) die('Use <command> --help by itself; other arguments were not executed.');
  process.stdout.write(help(cmd)); process.exit(0);
}
try { assertNodeRuntime(); } catch (error) { die(`[FAIL] ${error.message}`); }

switch (cmd) {
  case 'check-spec': {
    try {
      const { checkSpecCli, renderCheckSpecHuman } = await import('../lib/ears/cli.mjs');
      const result = checkSpecCli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderCheckSpecHuman(result) : JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'project-spec': {
    try {
      const { projectSpecCli } = await import('../lib/ears/cli.mjs');
      console.log(JSON.stringify(projectSpecCli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'emit-tests': {
    try {
      const { emitTestsCli } = await import('../lib/ears/cli.mjs');
      console.log(JSON.stringify(emitTestsCli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'compile-v2': {
    try {
      const { compileV2Cli, renderCompileV2Human } = await import('../lib/v2/cli.mjs');
      const result = compileV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderCompileV2Human(result) : JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'generate-v2': {
    try {
      const { generateV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(generateV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'emit-tests-v2': {
    try {
      const { emitTestsV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(emitTestsV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'context-pack-v2': {
    try {
      const { contextPackV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(contextPackV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'verify-v2': {
    try {
      const { verifyV2Cli } = await import('../lib/v2/cli.mjs');
      const result = verifyV2Cli(process.argv.slice(3));
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'audit-coverage-v2': {
    try {
      const { auditCoverageV2Cli } = await import('../lib/v2/cli.mjs');
      const result = auditCoverageV2Cli(process.argv.slice(3));
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'audit-system-lineage-v2': {
    try {
      const { auditSystemLineageV2Cli } = await import('../lib/v2/cli.mjs');
      const result = auditSystemLineageV2Cli(process.argv.slice(3));
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'run-tck-v2': {
    try {
      const { runTckV2Cli } = await import('../lib/v2/cli.mjs');
      const result = await runTckV2Cli(process.argv.slice(3));
      console.log(JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'guard-write': {
    try {
      const { guardWriteCli } = await import('../lib/v2/cli.mjs');
      const decision = guardWriteCli(process.argv.slice(3));
      if (!decision.allowed) {
        process.stderr.write(`[truthsrc guard-write][${decision.code}] ${decision.reason}\n`);
        process.exitCode = 2;
      }
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'init-hooks': {
    try {
      const { initHooksV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(initHooksV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'init-v2': {
    try {
      const { initV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(initV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'adopt-v2': {
    try {
      const { adoptV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderAdoptV2Human } = await import('../lib/v2/adopt-v2.mjs');
      const result = adoptV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderAdoptV2Human(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'check-v2': {
    try {
      const { checkV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderCheckV2Human } = await import('../lib/v2/check-v2.mjs');
      const result = checkV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderCheckV2Human(result) : JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'tasks-v2': {
    try {
      const { tasksV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderTasksV2Human } = await import('../lib/v2/tasks-v2.mjs');
      const result = tasksV2Cli(process.argv.slice(3));
      if (result.format === 'human' && result.schemaVersion === 'co-arising.tasks-v2/v1') {
        console.log(renderTasksV2Human(result));
      } else if (result.format === 'human' && result.contextPackMarkdown) {
        console.log(result.contextPackMarkdown);
      } else {
        console.log(JSON.stringify(result, null, 2));
      }
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'view-v2': {
    try {
      const { viewV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(viewV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'event-matrix-v2': {
    try {
      const { eventMatrixV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(eventMatrixV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'atlas-v2': {
    try {
      const { atlasV2Cli } = await import('../lib/v2/cli.mjs');
      console.log(JSON.stringify(atlasV2Cli(process.argv.slice(3)), null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'scorecard-v2': {
    try {
      const { scorecardV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderQualityScorecardMarkdown } = await import('../lib/v2/scorecard-v2.mjs');
      const result = scorecardV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderQualityScorecardMarkdown(result) : JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'completeness-v2': {
    try {
      const { completenessV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderCompletenessHumanV2 } = await import('../lib/v2/completeness.mjs');
      const result = completenessV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderCompletenessHumanV2(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'back-translate-v2': {
    try {
      const { backTranslateV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderBackTranslationHumanV2 } = await import('../lib/v2/back-translation.mjs');
      const result = backTranslateV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderBackTranslationHumanV2(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'state-matrix-v2': {
    try {
      const { stateMatrixV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderStateEventMatrixHumanV2 } = await import('../lib/v2/state-event-matrix.mjs');
      const result = stateMatrixV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderStateEventMatrixHumanV2(result) : JSON.stringify(result, null, 2));
      if (result.passed === false) process.exitCode = 1;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'glossary-v2': {
    try {
      const { glossaryV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderGlossaryHumanV2 } = await import('../lib/v2/glossary-gate.mjs');
      const result = glossaryV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderGlossaryHumanV2(result) : JSON.stringify(result, null, 2));
      if (result.passed === false) process.exitCode = 1;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'review-pack-v2': {
    try {
      const { reviewPackV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderReviewPackHumanV2 } = await import('../lib/v2/review-pack.mjs');
      const result = reviewPackV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderReviewPackHumanV2(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'feature-map-v2': {
    try {
      const { featureMapV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderFeatureMapHumanV2 } = await import('../lib/v2/feature-map.mjs');
      const result = featureMapV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderFeatureMapHumanV2(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'where-read': {
    try {
      const { whereReadV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderWhereReadLineV2 } = await import('../lib/v2/query-cli.mjs');
      const result = whereReadV2Cli(process.argv.slice(3));
      console.log(result.format === 'line' ? renderWhereReadLineV2(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'which-aggregates': {
    try {
      const { whichAggregatesV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderWhichAggregatesLineV2 } = await import('../lib/v2/query-cli.mjs');
      const result = whichAggregatesV2Cli(process.argv.slice(3));
      console.log(result.format === 'line' ? renderWhichAggregatesLineV2(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'which-stories': {
    try {
      const { whichStoriesV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderWhichStoriesLineV2 } = await import('../lib/v2/query-cli.mjs');
      const result = whichStoriesV2Cli(process.argv.slice(3));
      console.log(result.format === 'line' ? renderWhichStoriesLineV2(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'mock-externs-v2': {
    try {
      const { mockExternsV2Cli } = await import('../lib/v2/cli.mjs');
      const result = await mockExternsV2Cli(process.argv.slice(3));
      if (result.action === 'validate-drift') {
        console.log(JSON.stringify(result, null, 2));
        if (!result.passed) process.exitCode = 2;
      } else {
        console.log(JSON.stringify(result.summary, null, 2));
        const shutdown = async () => {
          await result.running.close();
          process.exit(0);
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      }
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'api-contracts-v2': {
    try {
      const { apiContractsV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderApiContractsV2Human } = await import('../lib/v2/api-contracts-v2.mjs');
      const result = apiContractsV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderApiContractsV2Human(result) : JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'locate-v2': {
    try {
      const { locateV2Cli } = await import('../lib/v2/cli.mjs');
      const { renderLocateV2Human } = await import('../lib/v2/locate-v2.mjs');
      const result = locateV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderLocateV2Human(result) : JSON.stringify(result, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'lsp-ears': {
    const { runEarsLspServer } = await import('../lib/v2/ears-lsp.mjs');
    runEarsLspServer();
    break;
  }
  case 'export-capabilities': {
    try {
      const { fileURLToPath } = await import('node:url');
      const { exportCapabilitiesLock } = await import('../lib/v2/surface-registry.mjs');
      const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
      const outIdx = args.indexOf('--out');
      const outFile = outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : null;
      const lock = exportCapabilitiesLock(pkgRoot, { outFile });
      console.log(JSON.stringify(lock, null, 2));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'mcp': {
    const { runMcpServer } = await import('../mcp/server.mjs');
    runMcpServer();
    break;
  }
  default:
    process.stdout.write(USAGE);
    process.exit(cmd ? 2 : 0);
}
