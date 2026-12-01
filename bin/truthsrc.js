#!/usr/bin/env node
// truthsrc — CLI dispatcher. No application imports before help/runtime preflight.
import { writeFileSync, mkdirSync, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertNodeRuntime, MIN_NODE_VERSION } from '../lib/node-runtime.mjs';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? resolve(process.argv[i + 1]) : dflt;
};
const [cmd, ...args] = process.argv.slice(2);
const projectCommands = ['init', 'compile-project', 'generate-project', 'status-project', 'query-project', 'verify-project', 'view-project'];

const USAGE = `truthsrc ${version} — git-native knowledge → code → source
Requires Node >=${MIN_NODE_VERSION}. Start with: truthsrc init counter-lab --format human

  truthsrc --help | help [command] | <command> --help
  truthsrc --version
  Project commands accept --format human|json (default: existing JSON).
  Help and version do not import SQLite or write project files.


  truthsrc compile   --tree <dir> [--out canonical.json]   tree → canonical projection
  truthsrc compile-products --request <files-manifest> --out <new-product-set>
                                                           static reference/decision products; no code generation
  truthsrc generate-products --request <files-manifest> --generator <shipped-dir> --out <owned-dir>
                             --options-json <file> [--plan]
                                                           typed source plan; --plan never writes the target
  truthsrc compile-execution --tree <dir> | --in <canonical> [--binding <file>] --out <ir>
  truthsrc compile-sagas     --tree <dir> | --in <canonical> [--binding <file>] --out <ir>
                                                           strict contract compilation; never runtime certification
  truthsrc decompose --canonical <file> --tree <dir>       canonical → tree atoms
  truthsrc validate  [--tree <dir>]                        V* structure + R* relations + ES/CS/AG/RF/SM stage rules
  truthsrc roundtrip [--tree <dir>]                        compile∘decompose∘compile identity gate
  truthsrc graph     --tree <dir> | --canonical <file> --out <db>
                                                           build the local SQLite-class graph store
                                                           (node:sqlite single file; Node >= ${MIN_NODE_VERSION}; pure
                                                           cache — delete and rebuild any time; all
                                                           query verbs apply)
  truthsrc compact-yaml --tree <author-tree> [--plan | --out <new-tree> | --in-place]
                                                           opt-in lossless micro-grammar author migration
  truthsrc compact-author --tree <author-tree> --groups <selection.json> [--plan | --out <new-tree> | --in-place]
                                                           source-bound finite structural compression
  truthsrc init      <new-project-dir>                     scaffold tree + truthsrc.project.json; refuses existing directory
  truthsrc compile-project --project <config>                derive and compile locally; JSON result, no writes
  truthsrc generate-project --project <config> --out <owned-dir> [--plan] [--update]
                                                           formal source generation; update admits unchanged owned files
  truthsrc status-project --project <config> --out <owned-dir>
                                                           separate current inputs, code edits and missing evidence
  truthsrc query-project --project <config> --out <owned-dir> --knowledge <identity-or-source>
  truthsrc query-project --project <config> --out <owned-dir> --file <relative-file> [--symbol <name> | --line <n>]
                                                           knowledge ↔ source provenance; verified lines return exact spans
  truthsrc verify-project --project <config> --out <owned-dir> [--requirements <json>]
                                                           read-only anchor verification; passed=false exits 2
  truthsrc view-project --project <config> --out <owned-dir> --html <new-file>
                       [--tour <json>] [--knowledge <selector>]
                                                           export a local read-only snapshot view; not a live service
  truthsrc migrate-author --tree <legacy-tree> --format <truthsrc/v1|metarch.truth.v1>
                          --out <new-system-root> --system <id> --context <id>
                          --name <name> --responsibility <text> [--plan] [--ignore-os-metadata]
                          [--legacy-stage-policy bc-seven-legacy-carrier/v1]
                                                           explicit lossless author migration; blocked BC plan reports JSON/exit 2
  truthsrc export-metarch --tree <new-author-root> --out <new-product-bundle>
                                                           five source-bound BC products; no active-source switch
  truthsrc generate  --in <canonical> --generator <dir> --out <dir> [--option k=v]
                                                           run a generator (ledger + anchors emitted)
                     [--options-json <file>]                explicit producer options, including nested bindings/IR
                     [--concern <name>] [--families A,B] [--concerns <file>]
                                                           incremental regeneration: only the faces the
                                                           concern scope selects are rewritten (engine: core;
                                                           presets: project-level registry, default ./concerns.json)
  truthsrc init-generator <dir>                            scaffold a custom generator
  truthsrc check-spec --in <file-or-dir> [--project <config>] [--types <file>] [--solver z3|cvc5]
                      [--bmc-steps <k>] [--no-gap-check] [--strict-rules] [--format human|json]
                                                           co-arising EARS 1.0 parse, bind & SMT-LIB 2 check (exit 2 on findings)
  truthsrc project-spec --in <file-or-dir> [--project <config>] [--types <file>]
                        [--out-ac <dir>] [--out-tables <dir>] [--lang zh|en]
                                                           deterministic read-only Style E AC & Style B DMN table projections
  truthsrc emit-tests --in <file-or-dir> [--project <config>] [--types <file>] [--solver z3|cvc5]
                      [--out-features <dir>] [--out-scala <dir>] [--package <pkg>] [--manifest <file>]
                                                           compile TestIR to locked Gherkin & ScalaTest oracles + SHA-256 manifest
  truthsrc compile-v2 (--truth-root <dir> | --structures <dir> --behaviors <dir>) [--out <canonical-v2.json>]
                      [--db <knowledge.sqlite>] [--bindings <dir>] [--specs <dir>] [--solver z3|cvc5]
                      [--bmc-steps <k>] [--no-gap-check] [--no-bilingual-check] [--strict-lineage]
                      [--strict-extern-protocol] [--out-ac <dir>] [--out-tables <dir>] [--lang zh|en]
                      [--format human|json]
                                                           co-arising 2.0 EARS-native compiler + SMT hard gate + projections (exit 2 if blocked)
  truthsrc generate-v2 --in <canonical-v2.json> --out <dir> [--target typescript,scala] [--package <pkg>]
                       [--with-scaffold] [--force-scaffold] [--overwrite-cloze]
                                                           direct EARS-IR Onion 5-layer codegen (domain/application/interfaces/infrastructure/modules) + @cloze skeletons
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
  truthsrc check-v2 [--root <dir>] [--project <truthsrc.v2.json>] [--target typescript,scala] [--strict | --no-strict]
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
                                                           compute 2D EventStorming Event Matrix + Hotspots (also recovers moved event-es-* from v1 aggregates/*/notes/)
  truthsrc atlas-v2 (--canonical <file> | --canonicals <a.json,b.json> | --v1-tree <dir> | --ingest <file.json>)
                    [--domain-map <domain-map.yaml>] --out <atlas.html> [--out-dir <diagrams-dir>] [--title <text>]
                                                           export unified offline HTML Atlas viewer covering ALL Problem-Space & Solution-Space diagrams (+ Mermaid/CSV/CML)
  truthsrc scorecard-v2 [--root <dir>] [--canonical <file>] [--verify <file>] [--scoverage <xml>] [--junit-dir <dir>]
                        [--out-json <file>] [--out-md <file>] [--format human|json]
                                                           compute and gate the 4 executive quality-control KPIs (generated ratio, CI execution, aggregate axioms, handwritten coverage & mutation)
  truthsrc mock-externs-v2 [--root <dir>] [--canonical <file>] [--fixtures <dir>] [--validate-drift]
                           [--host <ip>] [--port <n>] [--fault none|http-500|malformed|unknown-code]
                                                           standalone mock externs HTTP server & independent counterparty fixture drift validator
  truthsrc lsp-ears                                        LSP 3.17 stdio server for .ears (live diagnostics, go-to-definition, hover)
  truthsrc export-capabilities [--out <file>]              export single-source-of-truth capabilities.lock JSON
  truthsrc mcp                                         MCP stdio server: query verbs as tools
                                                       (stdio JSON-RPC; configure your MCP client with
                                                       "command": "truthsrc", "args": ["mcp"])
`;

const die = (msg) => { console.error(msg); process.exit(2); };
const commands = new Set([...USAGE.matchAll(/^  truthsrc ([a-z][a-z0-9-]*)/gm)].map(match => match[1]));
commands.delete('help');
function help(command) {
  if (!command) return USAGE;
  if (!commands.has(command)) die(`Unknown command: ${command}. Run truthsrc --help.`);
  const lines = USAGE.split('\n'), selected = [];
  let include = false;
  for (const line of lines) {
    if (line.startsWith('  truthsrc ')) include = line.startsWith(`  truthsrc ${command} `);
    if (include) selected.push(line);
  }
  return `truthsrc ${version}\n\n${selected.join('\n')}\n`
    + (projectCommands.includes(command) ? '\n  --format human|json    Presentation only; default JSON stays unchanged.\n' : '')
    + (command === 'init' ? '\nCreates and validates a Counter author project; does not generate code.\nUse an absent destination. Next: generate-project --project <dir>/truthsrc.project.json --out <dir>/generated --plan\n' : '');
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

// Legacy tree defaults are intentionally retained, but evaluated only after preflight.
const strictCompilation = [...projectCommands, 'compact-yaml', 'compact-author', 'migrate-author', 'export-metarch', 'generate-products', 'compile-products', 'compile-execution', 'compile-sagas', 'generate', 'check-spec', 'project-spec', 'emit-tests', 'compile-v2', 'generate-v2', 'emit-tests-v2', 'context-pack-v2', 'verify-v2', 'audit-coverage-v2', 'audit-system-lineage-v2', 'run-tck-v2', 'guard-write', 'init-hooks', 'init-v2', 'check-v2', 'tasks-v2', 'lsp-ears', 'export-capabilities'].includes(cmd);
const TREE = strictCompilation ? undefined : arg('--tree', resolve('tree'));
const OUT = strictCompilation ? undefined : arg('--out', resolve('canonical.json'));

switch (cmd) {
  case 'compact-yaml':
  case 'compact-author': {
    try {
      const { compactAuthorCli } = await import('../lib/author-compact-cli.mjs');
      console.log(JSON.stringify(compactAuthorCli(process.argv.slice(3), { micro: cmd === 'compact-yaml' })));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'export-metarch': {
    try {
      const flags = new Map(), args = process.argv.slice(3);
      for (let i = 0; i < args.length; i += 2) {
        if (!['--tree', '--out'].includes(args[i]) || flags.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('explicit unique --tree and --out required');
        flags.set(args[i], args[i + 1]);
      }
      if (flags.size !== 2) throw new Error('explicit --tree and --out required');
      const { writeMetarchBundle } = await import('../lib/compat/metarch-bundle.mjs');
      console.log(JSON.stringify(writeMetarchBundle({ treeDir: flags.get('--tree'), outDir: flags.get('--out') })));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'migrate-author': {
    try {
      const { migrateAuthorCli } = await import('../lib/author-migrate.mjs');
      const result = await migrateAuthorCli(process.argv.slice(3));
      console.log(JSON.stringify(result));
      if (result.status === 'blocked') process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'init':
  case 'query-project':
  case 'status-project':
  case 'compile-project':
  case 'generate-project':
  case 'verify-project':
  case 'view-project': {
    const { projectFormatArgs, renderProjectResult, renderProjectError } = await import('../lib/cli-presentation.mjs');
    let format = 'json';
    try {
      const parsed = projectFormatArgs(args);
      format = parsed.format;
      let result;
      if (cmd === 'init') {
        const { initProject } = await import('../lib/project/init.mjs');
        result = initProject(parsed.args);
      } else if (cmd === 'verify-project') {
        const { verifyProjectCli } = await import('../lib/project/verify.mjs');
        result = await verifyProjectCli(parsed.args);
      } else if (cmd === 'view-project') {
        const { viewProjectCli } = await import('../lib/project/view.mjs');
        result = await viewProjectCli(parsed.args);
      } else if (cmd === 'query-project' || cmd === 'status-project') {
        const { projectQueryCli } = await import('../lib/project/query.mjs');
        result = await projectQueryCli(cmd, parsed.args);
      } else {
        const { projectCli } = await import('../lib/project/cli.mjs');
        result = await projectCli(cmd, parsed.args);
      }
      console.log(format === 'json' ? JSON.stringify(result) : renderProjectResult(cmd, result, parsed.args));
      if (cmd === 'verify-project' && result.passed === false) process.exitCode = 2;
    } catch (error) { die(format === 'human' ? renderProjectError(cmd, error) : `[FAIL] ${error.message}`); }
    break;
  }
  case 'generate-products': {
    try {
      const { generateProductCli } = await import('../lib/products/generate-cli.mjs');
      console.log(JSON.stringify(await generateProductCli(process.argv.slice(3))));
    } catch (error) {
      const code = error.diagnostic?.code;
      die(`[FAIL] ${typeof code === 'string' && code.length ? code + ': ' : ''}${error.message}`);
    }
    break;
  }
  case 'compile-products': {
    try {
      const { compileProductCli } = await import('../lib/products/cli.mjs');
      console.log(JSON.stringify(compileProductCli(process.argv.slice(3))));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'compile-execution':
  case 'compile-sagas': {
    try {
      const { compileContractCli } = await import('../lib/execution/cli.mjs');
      const result = await compileContractCli(cmd === 'compile-execution' ? 'execution' : 'saga', process.argv.slice(3));
      console.log(`✅ ${cmd} → ${result.output} (contract-only; runtime not verified)`);
    } catch (error) {
      die(`[FAIL] ${error.message}`);
    }
    break;
  }
  case 'compile': {
    const { compileTree } = await import('../lib/compile.mjs');
    writeFileSync(OUT, compileTree(TREE));
    console.log(`✅ ${TREE} → ${OUT}`);
    break;
  }
  case 'decompose': {
    const { decomposeCanonical } = await import('../lib/decompose.mjs');
    const c = arg('--canonical', OUT);
    if (!existsSync(c)) die(`canonical not found: ${c}`);
    const n = decomposeCanonical(readFileSync(c, 'utf8'), TREE);
    console.log(`✅ ${c} → ${TREE} (${n} atoms)`);
    break;
  }
  case 'validate': {
    const { validateTree } = await import('../lib/validate.mjs');
    const { hard, notices } = validateTree(TREE);
    for (const h of hard) console.error('🔴 ' + h);
    for (const n of notices) console.warn('🟡 ' + n);
    console.log(hard.length ? `❌ ${hard.length} hard · ${notices.length} notice` : `✅ 0 hard · ${notices.length} notice`);
    process.exit(hard.length ? 1 : 0);
    break;
  }
  case 'roundtrip': {
    const { roundtrip } = await import('../lib/roundtrip.mjs');
    const r = roundtrip(TREE);
    if (!r.ok) die(`❌ roundtrip red (${r.stage}): ${r.msg}`);
    console.log(`✅ roundtrip identity — ${r.atoms} atoms, canonical byte-stable`);
    break;
  }
  case 'graph': {
    // graph --tree <dir> | --canonical <file> --out <db> — local embedded graph store.
    // Pure cache: the db is derivable from canonical bytes and carries no truth of its own.
    const source = arg('--canonical', arg('--tree', null));
    const out = process.argv.includes('--out') ? resolve(process.argv[process.argv.indexOf('--out') + 1]) : null;
    if (!source) die('usage: truthsrc graph --tree <dir> | --canonical <file> --out <db>');
    if (!out) die('truthsrc graph requires an explicit --out <db> (never write canonical.json by accident)');
    try {
      const { compileTree } = await import('../lib/compile.mjs');
      const canonical = process.argv.includes('--canonical')
        ? JSON.parse(readFileSync(source, 'utf8'))
        : JSON.parse(compileTree(source));
      const { buildGraphStore } = await import('../lib/graphstore.mjs');
      const s = buildGraphStore(canonical, { file: out });
      console.log(`✅ graph store ${s.file} — ${s.nodeCount} nodes · ${s.edgeCount} edges · workshop ${s.workshop} · canonical ${s.canonicalSha256.slice(0, 19)}…`);
    } catch (error) {
      die(`[FAIL] ${error.message}`);
    }
    break;
  }
  case 'generate': {
    // generate --in <canonical.json> --generator <dir> --out <target> [--option k=v ...]
    //          [--concern <name>] [--families A,B] [--concerns <file>]
    let parsed;
    try {
      const { generatorCliArgs } = await import('../lib/execution/generate-cli.mjs');
      parsed = generatorCliArgs(process.argv.slice(3));
    } catch (error) { die(`[FAIL] ${error.message}`); }
    const { values, options } = parsed;
    const gen = values['--generator'];
    const c = values['--in'];
    const o = values['--out'];
    const CONCERN = values['--concern'] ?? null;
    const FAMILIES = values['--families'] ?? null;
    const concern = CONCERN ? { name: CONCERN, families: FAMILIES, registryFile: values['--concerns'] ?? resolve('concerns.json') } : null;
    if (concern && !existsSync(concern.registryFile)) die(`concerns registry not found: ${concern.registryFile} (--concerns <file>; default ./concerns.json)`);
    if (process.argv.includes('--plan')) {
      const { plan, mergedRows, scopeOf } = await import('../src/core/generate.mjs');
      let planResult;
      try { planResult = await plan({ canonicalFile: c, generatorDir: gen, options }); }
      catch (error) { die(`[FAIL] ${error.message}`); }
      const { manifest, entries } = planResult;
      if (concern) {
        const rows = mergedRows(o ?? resolve('.'), entries);
        const s = scopeOf(rows, concern);
        console.log(`  🎛 concern=${CONCERN}（families: ${FAMILIES ?? 'all'}｜in-scope ${s.set.size} = predicate ${s.base.size} + closure ${s.set.size - s.base.size}）`);
      }
      for (const e of entries) console.log(`  ${e.kind.padEnd(16)} ${e.path}`);
      console.log(`✅ plan [${manifest.name}] — ${entries.length} files (nothing written)`);
      break;
    }
    let r;
    try {
      const { apply } = await import('../src/core/generate.mjs');
      r = await apply({ canonicalFile: c, generatorDir: gen, outDir: o, options, concern });
    } catch (e) {
      die(`[FAIL] ${e.message}`);
    }
    console.log(`✅ generate [${r.name}] — ${r.total} planned · ${r.written} written · ${r.identical} identical`
      + (r.merged ? ` · ${r.merged} merged (MANUAL blocks preserved)` : '')
      + (r.routesNoTarget ? ` · ${r.routesNoTarget} routes block awaiting a target conf/routes` : '')
      + (concern ? ` · ${r.kept} kept (out-of-scope) · in-scope ${r.inScope} (closure +${r.closureAdded})` + (r.globalFlowed ? ` · ${r.globalFlowed} global flowed` : '') : ''));
    console.log(`   ledger → ${r.ledger}\n   anchors → ${r.anchors}`);
    break;
  }
  case 'init-generator': {
    const dir = process.argv[3];
    if (!dir) die('usage: truthsrc init-generator <dir>');
    const root = resolve(dir);
    mkdirSync(root, { recursive: true });
    for (const f of ['generator.json', 'generate.mjs'])
      copyFileSync(new URL(`../generators/_template/${f}`, import.meta.url), join(root, f));
    writeFileSync(join(root, 'generator.json'),
      readFileSync(join(root, 'generator.json'), 'utf8').replace('"name": "_template"', `"name": "${root.split('/').pop()}"`));
    console.log(`✅ generator scaffolded at ${root} — edit generate.mjs, then: truthsrc generate --generator ${root} --in <canonical> --out <dir>`);
    break;
  }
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
  case 'check-v2': {
    try {
      const { checkV2Cli, renderCheckV2Human } = await import('../lib/v2/cli.mjs');
      const result = checkV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderCheckV2Human(result) : JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
    } catch (error) { die(`[FAIL] ${error.message}`); }
    break;
  }
  case 'tasks-v2': {
    try {
      const { tasksV2Cli, renderTasksV2Human } = await import('../lib/v2/cli.mjs');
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
      const { scorecardV2Cli, renderQualityScorecardMarkdown } = await import('../lib/v2/cli.mjs');
      const result = scorecardV2Cli(process.argv.slice(3));
      console.log(result.format === 'human' ? renderQualityScorecardMarkdown(result) : JSON.stringify(result, null, 2));
      if (!result.passed) process.exitCode = 2;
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
