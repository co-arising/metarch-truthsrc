// CLI entrypoints for co-arising 2.0:
// compile-v2, generate-v2, emit-tests-v2, context-pack-v2, verify-v2,
// audit-coverage-v2, run-tck-v2, guard-write, init-hooks, init-v2, check-v2.
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileCanonicalV2 } from './compiler.mjs';
import { getCodegenPlugin } from './codegen/interface.mjs';
import './codegen/typescript.mjs';
import './codegen/scala.mjs';
import './targets/scala-play/scala-domain.mjs';
import { generateScalaCqrsPlayServiceV2ForBc } from '../../generators/scala-cqrs-play-service-v2/generate.mjs';
import { parseStructuredDoc } from './yaml-parser.mjs';
import { emitV2ExecutableTests } from './test-emitter/emit.mjs';
import { buildSandwichContextPack } from './context-pack.mjs';
import { runV2VerifyGate } from './verify-gate.mjs';
import { auditFullCoverageV2 } from './coverage-audit.mjs';
import { auditSystemLineageV2 } from './system-lineage.mjs';
import {
  buildEventMatrixFromCanonical,
  extractEventMatrixFromIngestJson,
  extractEventMatrixFromV1Tree,
  renderEventFlowYamlSnippet,
  renderEventMatrixMarkdown,
} from './event-matrix.mjs';
import { exportAtlasV2 } from './atlas-viewer.mjs';
import { runEffectTckByProtocol, runJvmEffectTck } from './effect-tck.mjs';
import { evaluateWriteGuard, initHooksV2 } from './guard-write.mjs';
import { initV2Project } from './init-v2.mjs';
import { renderCheckV2Human, runCheckV2 } from './check-v2.mjs';
import {
  deriveClozeTasksV2,
  getNextTaskWithContextPack,
  recordTaskBlindReviewV2,
  renderTasksV2Human,
} from './tasks-v2.mjs';
import { exportV2WorkshopHtml } from './view-v2.mjs';
import { buildQualityScorecardV2, renderQualityScorecardMarkdown } from './scorecard-v2.mjs';
import { renderApiContractsV2Human, runApiContractsV2 } from './api-contracts-v2.mjs';
import { adoptBrownfieldV2, renderAdoptV2Human } from './adopt-v2.mjs';
import { locateCodeLineV2, renderLocateV2Human } from './locate-v2.mjs';
import {
  buildCompletenessReportV2,
  renderCompletenessHumanV2,
  writeCompletenessReportFiles,
} from './completeness.mjs';
import {
  buildBlindBackTranslationPacketV2,
  diffOriginalPrdAgainstBlindV2,
  renderBackTranslationHumanV2,
  renderBlindBackTranslationMarkdownV2,
  writeBackTranslationFiles,
} from './back-translation.mjs';
import {
  renderWhereReadLineV2,
  renderWhichAggregatesLineV2,
  renderWhichStoriesLineV2,
  whereReadByEventV2,
  whichAggregatesByTargetV2,
  whichStoriesByAggregateV2,
} from './query-cli.mjs';
import {
  buildFeatureMapV2,
  renderFeatureMapHumanV2,
  writeFeatureMapFiles,
} from './feature-map.mjs';
import {
  loadCounterpartyFixtures,
  startMockExternsServer,
  validateCounterpartyFixtureDrift,
} from './mock-externs-v2.mjs';

const BOOL_FLAGS = new Set([
  '--no-gap-check',
  '--no-bilingual-check',
  '--strict-lineage',
  '--include-zh',
  '--overwrite-cloze',
  '--sync-coverage-manifest',
  '--with-scaffold',
  '--force-scaffold',
  '--strict',
  '--no-strict',
  '--force',
  '--sync',
  '--skip-coverage',
  '--skip-compile',
  '--no-hooks',
  '--next',
  '--include-done',
  '--record-review',
  '--require-scoverage',
  '--sbt-coverage',
  '--mutation-gate',
  '--no-mutation-gate',
  '--handwritten-mutation-gate',
  '--no-handwritten-mutation-gate',
  '--validate-drift',
  '--strict-extern-protocol',
  '--strict-prd-coverage',
  '--refresh-index',
  '--allow-unverified-externs',
  '--require-evidence',
  '--progress',
  '--ratchet',
]);

function parseFlags(argv, { allowPositional = false } = {}) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) {
      if (allowPositional) {
        positionals.push(tok);
        continue;
      }
      throw new Error(`unexpected positional argument: ${tok}`);
    }
    if (BOOL_FLAGS.has(tok)) {
      flags[tok] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`missing value for flag ${tok}`);
    flags[tok] = next;
    i += 1;
  }
  return allowPositional ? { flags, positionals } : flags;
}

function resolveStrictFlag(flags) {
  if (flags['--strict']) return true;
  if (flags['--no-strict']) return false;
  return Boolean(process.env.CI);
}

function flagStr(flags, key, fallback = null) {
  return flags[key] ?? fallback;
}

function flagNum(flags, key, fallback) {
  return flags[key] !== undefined ? Number(flags[key]) : fallback;
}

function flagCsv(flags, key, fallback = null) {
  return flags[key] ? flags[key].split(',').map(s => s.trim()).filter(Boolean) : fallback;
}

function parseOutputFormat(flags) {
  const format = flagStr(flags, '--format', 'json');
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  return format;
}

export function compileV2Cli(argv) {
  const flags = parseFlags(argv);
  const truthRoot = flagStr(flags, '--truth-root');
  const behaviorsPath = flagStr(flags, '--behaviors', flagStr(flags, '--specs'));
  if (!truthRoot && !flags['--structures']) throw new Error('compile-v2 requires --truth-root <dir> or --structures <dir>');
  if (!truthRoot && !behaviorsPath) throw new Error('compile-v2 requires --truth-root <dir> or --behaviors <file-or-dir> (or legacy alias --specs)');
  const format = parseOutputFormat(flags);
  const bindingsPath = flagStr(flags, '--bindings', flagStr(flags, '--readside-binding', flagStr(flags, '--testing-binding')));

  const result = compileCanonicalV2({
    truthRoot,
    structuresDir: flagStr(flags, '--structures'),
    specsPath: behaviorsPath,
    bindingsPath,
    outFile: flagStr(flags, '--out'),
    dbFile: flagStr(flags, '--db'),
    solver: flagStr(flags, '--solver', 'z3'),
    bmcSteps: flagNum(flags, '--bmc-steps', 4),
    checkGaps: !flags['--no-gap-check'],
    includeZh: Boolean(flags['--include-zh']),
    checkBilingual: !flags['--no-bilingual-check'],
    outAcDir: flagStr(flags, '--out-ac'),
    outTablesDir: flagStr(flags, '--out-tables'),
    outSignoffDir: flagStr(flags, '--out-signoff'),
    projectionLang: flagStr(flags, '--lang', 'zh'),
    strictLineage: Boolean(flags['--strict-lineage']),
    strictExternProtocol: Boolean(flags['--strict-extern-protocol']),
    strictPrdCoverage: Boolean(flags['--strict-prd-coverage']),
    projectRoot: flagStr(flags, '--root'),
  });
  return { ...result, format };
}

function renderCompileV2PassedLines(res) {
  const s = res.canonical.verificationSummary;
  const lines = [
    `[PASS] Canonical Model v2 compiled (${res.canonical.system}/${res.canonical.context}, sha256=${res.canonical.canonicalSha256.slice(0, 12)})`,
    `  behaviors: ${s.behaviorCount} (Channel 4A deterministic: ${s.deterministicCount}, Channel 4B @cloze TDD: ${s.clozeCount})`,
  ];
  if (res.outFile) lines.push(`  canonical -> ${res.outFile}`);
  if (res.dbInfo) lines.push(`  sqlite    -> ${res.dbInfo.file} (${res.dbInfo.nodeCount} nodes, ${res.dbInfo.edgeCount} edges)`);
  if ((res.projections ?? []).length > 0) lines.push(`  projections -> ${res.projections.length} file(s) emitted`);
  if ((res.bilingualChecks ?? []).length > 0) lines.push(`  bilingual -> ${res.bilingualChecks.length} EN/ZH pair(s) verified equivalent`);
  if (res.openDebt && res.openDebt.totalCount > 0) {
    lines.push(`  open-debt -> openHotspots=${res.openDebt.openHotspots.length}, unverifiedExterns=${res.openDebt.unverifiedExterns.length}, narrativeOnlyStories=${res.openDebt.narrativeOnlyStories.length}`);
  }
  return lines;
}

function renderCompileV2BlockedLines(res) {
  const lines = ['[BLOCKED] Canonical Model v2 emission refused by compiler/SMT gate'];
  for (const d of res.diagnostics) {
    const loc = d.location ? ` (${d.location})` : '';
    lines.push(`  - [${d.severity.toUpperCase()}] ${d.code}${loc}: ${d.message}`);
    if (d.snippet) lines.push(d.snippet);
  }
  for (const card of res.clarificationCards ?? []) {
    lines.push('');
    lines.push(card.markdown);
  }
  return lines;
}

export function renderCompileV2Human(res) {
  const lines = res.passed ? renderCompileV2PassedLines(res) : renderCompileV2BlockedLines(res);
  return lines.join('\n');
}

function runGenerateV2BcPackaging(flags) {
  if (!flags['--canonicals']) throw new Error('generate-v2 BC packaging requires --canonicals <a.json,b.json,...>');
  const canonicalPaths = flags['--canonicals'].split(',').map(s => s.trim()).filter(Boolean);
  const canonicals = canonicalPaths.map(p => JSON.parse(readFileSync(resolve(p), 'utf8')));
  const domainMapPath = flags['--domain-map'] ?? flags['--context-map'] ?? null;
  const domainMap = domainMapPath ? parseStructuredDoc(readFileSync(resolve(domainMapPath), 'utf8'), domainMapPath) : null;
  const bcName = flags['--bc'] ?? domainMap?.boundedContexts?.[0]?.name ?? canonicals[0]?.system ?? canonicals[0]?.context ?? 'monolith';
  const res = generateScalaCqrsPlayServiceV2ForBc({
    domainMap,
    bcName,
    canonicals,
    outDir: flags['--out'],
    packageName: flags['--package'] ?? null,
    packaging: flags['--packaging'] ?? (domainMap ? 'context-map' : 'monolith'),
    overwriteCloze: Boolean(flags['--overwrite-cloze']),
    syncCoverageManifest: Boolean(flags['--sync-coverage-manifest']),
  });
  return {
    schemaVersion: 'co-arising.generate-v2-batch/v1',
    canonicalSha256: res.canonicalSha256,
    packaging: res.packaging,
    boundedContext: res.boundedContext,
    mergedCanonicalPath: res.mergedCanonicalPath,
    targets: ['scala-cqrs-play-service-v2'],
    results: [res],
  };
}

export function generateV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--out']) throw new Error('generate-v2 requires --out <dir>');
  const rawTarget = flags['--generator'] ?? flags['--target'] ?? 'typescript';
  const targets = rawTarget.split(',').map(s => s.trim()).filter(Boolean);

  // Multi-Subdomain -> Single Bounded Context packaging mode (`--bc` / `--canonicals` / `--packaging monolith`)
  if (flags['--bc'] || flags['--canonicals'] || flags['--packaging'] === 'monolith') {
    return runGenerateV2BcPackaging(flags);
  }

  if (!flags['--in']) throw new Error('generate-v2 requires --in <canonical-v2.json> (or --canonicals <a.json,b.json> --bc <bcName>)');
  const canonicalV2 = JSON.parse(readFileSync(resolve(flags['--in']), 'utf8'));
  const results = [];
  for (const target of targets) {
    const plugin = getCodegenPlugin(target);
    if (!plugin) throw new Error(`unknown v2 codegen target: ${target}`);
    results.push(plugin.generate(canonicalV2, {
      outDir: flags['--out'],
      packageName: flags['--package'] ?? 'example.v2',
      overwriteCloze: Boolean(flags['--overwrite-cloze']),
      syncCoverageManifest: Boolean(flags['--sync-coverage-manifest']),
      withScaffold: Boolean(flags['--with-scaffold']),
      forceScaffold: Boolean(flags['--force-scaffold']),
    }));
  }
  return {
    schemaVersion: 'co-arising.generate-v2-batch/v1',
    canonicalSha256: canonicalV2.canonicalSha256,
    targets,
    results,
  };
}

export function emitTestsV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--in']) throw new Error('emit-tests-v2 requires --in <canonical-v2.json>');
  if (!flags['--out']) throw new Error('emit-tests-v2 requires --out <dir>');
  const rawTarget = flags['--generator'] ?? flags['--target'] ?? 'typescript';
  const targets = rawTarget.split(',').map(s => s.trim()).filter(Boolean);
  const canonicalV2 = JSON.parse(readFileSync(resolve(flags['--in']), 'utf8'));
  return emitV2ExecutableTests(canonicalV2, {
    outDir: flags['--out'],
    targets,
    packageName: flags['--package'] ?? 'example.v2',
  });
}

export function contextPackV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--in']) throw new Error('context-pack-v2 requires --in <canonical-v2.json>');
  if (!flags['--slot']) throw new Error('context-pack-v2 requires --slot <slot-id>');
  const canonicalV2 = JSON.parse(readFileSync(resolve(flags['--in']), 'utf8'));
  const res = buildSandwichContextPack({
    canonicalV2,
    dbFile: flags['--db'] ? resolve(flags['--db']) : null,
    slotId: flags['--slot'],
    workspaceDir: flags['--workspace'] ?? null,
    outMd: flags['--out-md'] ?? null,
    outJson: flags['--out-json'] ?? null,
  });
  return {
    schemaVersion: 'co-arising.context-pack-cli/v1',
    slotId: flags['--slot'],
    outMd: res.outMd,
    outJson: res.outJson,
    lockedOracleCount: res.pack.bottomBread.lockedOracles.length,
  };
}

function resolveTriStateBoolFlag(flags, posFlag, negFlag) {
  if (flags[posFlag]) return true;
  if (flags[negFlag]) return false;
  return null;
}

export function verifyV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--root']) throw new Error('verify-v2 requires --root <dir>');
  const rawTarget = flags['--generator'] ?? flags['--target'] ?? null;
  const targets = rawTarget ? rawTarget.split(',').map(s => s.trim()).filter(Boolean) : null;
  return runV2VerifyGate({
    rootDir: flags['--root'],
    targets,
    canonicalFile: flags['--canonical'] ?? null,
    dbFile: flags['--db'] ?? null,
    provenanceOut: flags['--provenance-out'] ?? null,
    strict: resolveStrictFlag(flags),
    scalaClasspath: flags['--scala-classpath'] ?? null,
    minCoverage: flags['--min-coverage'] !== undefined ? Number(flags['--min-coverage']) : null,
    minBranchCoverage: flags['--min-branch-coverage'] !== undefined ? Number(flags['--min-branch-coverage']) : null,
    scoverageFile: flags['--scoverage'] ?? null,
    requireScoverage: Boolean(flags['--require-scoverage']),
    sbtCoverage: Boolean(flags['--sbt-coverage']),
    mutationGate: resolveTriStateBoolFlag(flags, '--mutation-gate', '--no-mutation-gate'),
    maxMutants: flags['--max-mutants'] !== undefined ? Number(flags['--max-mutants']) : 12,
    handwrittenMutationGate: resolveTriStateBoolFlag(flags, '--handwritten-mutation-gate', '--no-handwritten-mutation-gate') ?? false,
    maxHandwrittenMutants: flags['--max-handwritten-mutants'] !== undefined ? Number(flags['--max-handwritten-mutants']) : 24,
    minHandwrittenKillRate: flags['--min-handwritten-kill-rate'] !== undefined ? Number(flags['--min-handwritten-kill-rate']) : 85,
    mutationConcurrency: flags['--mutation-concurrency'] !== undefined ? Number(flags['--mutation-concurrency']) : null,
    progress: !flags['--quiet'],
  });
}

export function auditCoverageV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--root']) throw new Error('audit-coverage-v2 requires --root <dir>');
  if (!flags['--manifest']) throw new Error('audit-coverage-v2 requires --manifest <coverage-manifest.json>');
  return auditFullCoverageV2({
    rootDir: flags['--root'],
    manifestFile: flags['--manifest'],
    effectBindingFile: flags['--binding'] ?? null,
    dbFile: flags['--db'] ?? null,
  });
}

export function auditSystemLineageV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--canonicals']) throw new Error('audit-system-lineage-v2 requires --canonicals <a.json,b.json,...>');
  const canonicals = flags['--canonicals'].split(',').map(s => s.trim()).filter(Boolean);
  return auditSystemLineageV2({
    canonicals,
    domainMapPath: flags['--domain-map'] ?? flags['--context-map'] ?? null,
    dbFile: flags['--db'] ?? ':memory:',
    outJson: flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
    strictLineage: Boolean(flags['--strict-lineage']),
  });
}

export async function runTckV2Cli(argv) {
  const flags = parseFlags(argv);
  const protocol = flags['--protocol'] ?? 'three-phase-reconcile';
  if (flags['--scala-src']) {
    if (!flags['--jvm-class']) throw new Error('run-tck-v2 with --scala-src requires --jvm-class <MainClass>');
    return runJvmEffectTck({
      scalaSource: flags['--scala-src'],
      mainClass: flags['--jvm-class'],
      protocol,
      classpath: flags['--scala-classpath'] ?? null,
    });
  }
  if (!flags['--adapter']) throw new Error('run-tck-v2 requires --adapter <module-path> (or --scala-src <dir> --jvm-class <MainClass>)');
  const exportName = flags['--export'] ?? 'createEffectAdapter';
  const mod = await import(pathToFileURL(resolve(flags['--adapter'])).href);
  const factory = mod[exportName];
  if (typeof factory !== 'function') {
    throw new Error(`V2_TCK_INVALID_ADAPTER: module "${flags['--adapter']}" does not export function "${exportName}"`);
  }
  return runEffectTckByProtocol(protocol, factory);
}

export function guardWriteCli(argv) {
  const flags = parseFlags(argv);
  const rootDir = flags['--root'] ? resolve(flags['--root']) : process.cwd();
  const activeCloze = flags['--active-cloze'] ?? process.env.COARISING_ACTIVE_CLOZE ?? '';
  let raw;
  if (flags['--payload']) {
    raw = flags['--payload'];
  } else {
    try {
      raw = readFileSync(0, 'utf8').trim();
    } catch {
      return { allowed: true };
    }
  }
  if (!raw) return { allowed: true };
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    return { allowed: false, code: 'INVALID_HOOK_JSON', reason: `invalid hook JSON: ${err.message}` };
  }
  return evaluateWriteGuard(payload, { rootDir, activeCloze });
}

export function initHooksV2Cli(argv) {
  const flags = parseFlags(argv);
  const rootDir = flags['--root'] ?? process.cwd();
  const rawTarget = flags['--generator'] ?? flags['--target'] ?? 'typescript';
  const targets = rawTarget.split(',').map(s => s.trim()).filter(Boolean);
  return initHooksV2({
    rootDir,
    bin: flags['--bin'] ?? 'truthsrc',
    targets,
    force: Boolean(flags['--force']),
  });
}

export function initV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const targetDir = positionals[0] ?? flags['--dir'];
  if (!targetDir) throw new Error('init-v2 requires <dir> (or --dir <dir>)');
  const rawTarget = flags['--generator'] ?? flags['--target'] ?? 'typescript';
  const targets = rawTarget.split(',').map(s => s.trim()).filter(Boolean);
  return initV2Project({
    targetDir,
    system: flags['--system'] ?? null,
    context: flags['--context'] ?? 'core',
    targets,
    packageName: flags['--package'] ?? 'example.v2',
    solver: flags['--solver'] ?? 'z3',
    force: Boolean(flags['--force']),
    skipCompile: Boolean(flags['--skip-compile']),
    initHooks: !flags['--no-hooks'],
  });
}

export function checkV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = parseOutputFormat(flags);
  const targets = flagCsv(flags, '--target');
  const res = runCheckV2({
    rootDir: flagStr(flags, '--root', process.cwd()),
    projectFile: flagStr(flags, '--project'),
    truthRoot: flagStr(flags, '--truth-root'),
    structuresDir: flagStr(flags, '--structures'),
    behaviorsPath: flagStr(flags, '--behaviors', flagStr(flags, '--specs')),
    bindingsPath: flagStr(flags, '--bindings'),
    coverageManifest: flagStr(flags, '--manifest'),
    effectBindingFile: flagStr(flags, '--binding'),
    targets,
    packageName: flagStr(flags, '--package'),
    solver: flagStr(flags, '--solver', 'z3'),
    bmcSteps: flagNum(flags, '--bmc-steps', 4),
    checkGaps: !flags['--no-gap-check'],
    strict: resolveStrictFlag(flags),
    scalaClasspath: flagStr(flags, '--scala-classpath'),
    minCoverage: flagNum(flags, '--min-coverage', null),
    minBranchCoverage: flagNum(flags, '--min-branch-coverage', null),
    scoverageFile: flagStr(flags, '--scoverage'),
    requireScoverage: Boolean(flags['--require-scoverage']),
    sbtCoverage: Boolean(flags['--sbt-coverage']),
    mutationGate: resolveTriStateBoolFlag(flags, '--mutation-gate', '--no-mutation-gate'),
    maxMutants: flagNum(flags, '--max-mutants', 12),
    handwrittenMutationGate: resolveTriStateBoolFlag(flags, '--handwritten-mutation-gate', '--no-handwritten-mutation-gate') ?? false,
    maxHandwrittenMutants: flagNum(flags, '--max-handwritten-mutants', 24),
    minHandwrittenKillRate: flagNum(flags, '--min-handwritten-kill-rate', 85),
    mutationConcurrency: flagNum(flags, '--mutation-concurrency', null),
    progress: Boolean(flags['--progress']),
    sync: Boolean(flags['--sync']),
    skipCoverage: Boolean(flags['--skip-coverage']),
    baselineFile: flagStr(flags, '--baseline'),
    updateBaselineFile: flagStr(flags, '--update-baseline'),
    ratchet: Boolean(flags['--ratchet']),
  });
  return { ...res, format };
}

export function tasksV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = flags['--format'] ?? 'json';
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  const targets = flags['--target']
    ? flags['--target'].split(',').map(s => s.trim()).filter(Boolean)
    : null;
  const common = {
    rootDir: flags['--root'] ?? process.cwd(),
    projectFile: flags['--project'] ?? null,
    canonicalFile: flags['--canonical'] ?? null,
    dbFile: flags['--db'] ?? null,
    effectBindingFile: flags['--binding'] ?? null,
    targets,
    packageName: flags['--package'] ?? null,
  };
  if (flags['--record-review']) {
    return {
      ...recordTaskBlindReviewV2({
        ...common,
        slotId: flags['--slot'] ?? null,
        verdict: flags['--verdict'] ?? null,
        reviewer: flags['--reviewer'] ?? 'blind-reviewer',
        notes: flags['--notes'] ?? '',
      }),
      format,
    };
  }
  if (flags['--next']) {
    return { ...getNextTaskWithContextPack(common), format };
  }
  return {
    ...deriveClozeTasksV2({ ...common, includeDone: Boolean(flags['--include-done']) }),
    format,
  };
}

export function viewV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--out']) throw new Error('view-v2 requires --out <workshop.html>');
  return exportV2WorkshopHtml({
    rootDir: flags['--root'] ?? process.cwd(),
    outFile: flags['--out'],
    projectFile: flags['--project'] ?? null,
    dbFile: flags['--db'] ?? null,
    pathPrefix: flags['--path-prefix'] ?? '',
    title: flags['--title'] ?? null,
    subtitle: flags['--subtitle'] ?? null,
    chaptersFile: flags['--chapters'] ?? null,
  });
}

export function eventMatrixV2Cli(argv) {
  const flags = parseFlags(argv);
  let matrix;
  if (flags['--canonical']) {
    const canonical = JSON.parse(readFileSync(resolve(flags['--canonical']), 'utf8'));
    matrix = buildEventMatrixFromCanonical(canonical);
  } else if (flags['--v1-tree'] || flags['--tree']) {
    matrix = extractEventMatrixFromV1Tree(flags['--v1-tree'] ?? flags['--tree']);
  } else if (flags['--ingest']) {
    matrix = extractEventMatrixFromIngestJson(flags['--ingest']);
  } else {
    throw new Error('event-matrix-v2 requires --canonical <file> | --v1-tree <dir> | --ingest <.ingest/file.json>');
  }

  let outMd = null;
  if (flags['--out-md']) {
    outMd = resolve(flags['--out-md']);
    mkdirSync(dirname(outMd), { recursive: true });
    writeFileSync(outMd, renderEventMatrixMarkdown(matrix), 'utf8');
  }
  let outYaml = null;
  if (flags['--out-yaml']) {
    outYaml = resolve(flags['--out-yaml']);
    mkdirSync(dirname(outYaml), { recursive: true });
    writeFileSync(outYaml, renderEventFlowYamlSnippet(matrix), 'utf8');
  }
  let outJson = null;
  if (flags['--out-json'] || flags['--out']) {
    outJson = resolve(flags['--out-json'] ?? flags['--out']);
    mkdirSync(dirname(outJson), { recursive: true });
    writeFileSync(outJson, `${JSON.stringify(matrix, null, 2)}\n`, 'utf8');
  }
  return {
    ...matrix,
    ...(outMd ? { outMd } : {}),
    ...(outYaml ? { outYaml } : {}),
    ...(outJson ? { outJson } : {}),
  };
}

export function atlasV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--out']) throw new Error('atlas-v2 requires --out <atlas.html>');
  const canonicalFiles = flags['--canonicals']
    ? flags['--canonicals'].split(',').map(s => s.trim()).filter(Boolean)
    : null;
  if (!flags['--canonical'] && !canonicalFiles && !flags['--v1-tree'] && !flags['--tree'] && !flags['--ingest']) {
    throw new Error('atlas-v2 requires --canonical <file> | --canonicals <a,b> | --v1-tree <dir> | --ingest <file.json>');
  }
  return exportAtlasV2({
    canonicalFile: flags['--canonical'] ?? null,
    canonicalFiles,
    domainMapFile: flags['--domain-map'] ?? flags['--context-map'] ?? null,
    v1TreeDir: flags['--v1-tree'] ?? flags['--tree'] ?? null,
    ingestJsonPath: flags['--ingest'] ?? null,
    outFile: flags['--out'],
    outDir: flags['--out-dir'] ?? null,
    title: flags['--title'] ?? null,
  });
}

export function scorecardV2Cli(argv) {
  const flags = parseFlags(argv);
  const rootDir = flags['--root'] ?? process.cwd();
  const format = flags['--format'] ?? 'json';
  const res = buildQualityScorecardV2({
    rootDir,
    canonicalFile: flags['--canonical'] ?? null,
    verifyFile: flags['--verify'] ?? null,
    scoverageFile: flags['--scoverage'] ?? null,
    junitDir: flags['--junit-dir'] ?? null,
    ciWorkflowFile: flags['--ci-workflow'] ?? null,
    minGeneratedRatioPct: flags['--min-generated-ratio'] !== undefined ? Number(flags['--min-generated-ratio']) : 85,
    minHandwrittenCoveragePct: flags['--min-handwritten-coverage'] !== undefined ? Number(flags['--min-handwritten-coverage']) : 80,
    minDomainMutationKillRate: flags['--min-domain-kill-rate'] !== undefined ? Number(flags['--min-domain-kill-rate']) : 100,
    minHandwrittenMutationKillRate: flags['--min-handwritten-kill-rate'] !== undefined ? Number(flags['--min-handwritten-kill-rate']) : 85,
    allowUnverifiedExterns: Boolean(flags['--allow-unverified-externs']),
    requireEvidence: Boolean(flags['--require-evidence']),
    driftFile: flags['--drift'] ?? null,
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
  });
  return { ...res, format };
}

function resolveMockExternsInputs(flags) {
  const rootDir = flags['--root'] ? resolve(flags['--root']) : null;
  let canonicalPath = flags['--canonical'] ?? flags['--in'] ?? null;
  if (!canonicalPath && rootDir) {
    const candidate = join(rootDir, '.truthsrc', 'canonical-v2.json');
    if (existsSync(candidate)) canonicalPath = candidate;
  }
  let fixturesPath = flags['--fixtures'] ?? null;
  if (!fixturesPath && rootDir) {
    const candidate = join(rootDir, 'governance', 'counterparty-fixtures');
    if (existsSync(candidate)) fixturesPath = candidate;
  }
  const canonicalV2 = canonicalPath ? JSON.parse(readFileSync(resolve(canonicalPath), 'utf8')) : null;
  return { canonicalV2, fixturesPath };
}

export async function mockExternsV2Cli(argv) {
  const flags = parseFlags(argv);
  const { canonicalV2, fixturesPath } = resolveMockExternsInputs(flags);

  if (flags['--validate-drift']) {
    if (!canonicalV2) throw new Error('mock-externs-v2 --validate-drift requires --canonical <canonical-v2.json> or --root <dir>');
    if (!fixturesPath) throw new Error('mock-externs-v2 --validate-drift requires --fixtures <dir-or-file> or <root>/governance/counterparty-fixtures');
    const loaded = loadCounterpartyFixtures(fixturesPath);
    return {
      action: 'validate-drift',
      fixturesPath: resolve(fixturesPath),
      fixtureFiles: loaded.files,
      ...validateCounterpartyFixtureDrift(canonicalV2, loaded),
    };
  }

  const host = flags['--host'] ?? '127.0.0.1';
  const port = flags['--port'] !== undefined ? Number(flags['--port']) : 18090;
  const faultMode = flags['--fault'] ?? 'none';
  if (!canonicalV2 && !fixturesPath) {
    throw new Error('mock-externs-v2 requires at least one of --fixtures <dir>, --canonical <file>, or --root <dir>');
  }
  const running = await startMockExternsServer({
    canonicalV2,
    fixturesPath,
    host,
    port,
    faultMode,
  });
  return {
    action: 'serve',
    running,
    summary: {
      schemaVersion: 'co-arising.mock-externs-v2/v1',
      mode: running.mode,
      baseUrl: running.baseUrl,
      endpointCount: running.endpoints.length,
      faultMode,
      urlOverrides: running.urlOverrides,
      jvmArgs: running.jvmArgs,
      driftReport: running.driftReport,
      controlEndpoints: {
        health: `${running.baseUrl}/__truthsrc/health`,
        requests: `${running.baseUrl}/__truthsrc/requests`,
        reset: `${running.baseUrl}/__truthsrc/reset`,
      },
    },
  };
}

export function locateV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = flags['--format'] ?? 'json';
  const file = flags['--file'] ?? flags._[0];
  if (!file) throw new Error('locate-v2 requires --file <path[:line]> [--line <N>]');
  const line = flags['--line'] !== undefined ? Number(flags['--line']) : 1;
  const result = locateCodeLineV2({
    rootDir: flags['--root'] ?? process.cwd(),
    file,
    line,
    dbFile: flags['--db'] ?? null,
    canonicalFile: flags['--canonical'] ?? null,
    refreshIndex: Boolean(flags['--refresh-index']),
  });
  return { ...result, format };
}

export function apiContractsV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = flags['--format'] ?? 'json';
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  const res = runApiContractsV2({
    canonicalFile: flags['--canonical'] ?? flags['--in'] ?? null,
    rootDir: flags['--root'] ?? null,
    outOpenApi: flags['--out-openapi'] ?? null,
    outAsyncApi: flags['--out-asyncapi'] ?? null,
    baselineOpenApi: flags['--baseline-openapi'] ?? null,
    baselineAsyncApi: flags['--baseline-asyncapi'] ?? null,
  });
  return { ...res, format };
}

export function adoptV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const format = flags['--format'] ?? 'json';
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  const rootDir = positionals[0] ?? flags['--root'] ?? process.cwd();
  const roots = flags['--roots']
    ? flags['--roots'].split(',').map(s => s.trim()).filter(Boolean)
    : null;
  const extensions = flags['--extensions']
    ? flags['--extensions'].split(',').map(s => s.trim()).filter(Boolean)
    : ['.scala', '.java', '.ts'];
  const targets = flags['--target']
    ? flags['--target'].split(',').map(s => s.trim()).filter(Boolean)
    : null;
  const res = adoptBrownfieldV2({
    rootDir,
    system: flags['--system'] ?? null,
    context: flags['--context'] ?? 'core',
    roots,
    extensions,
    targets,
    packageName: flags['--package'] ?? null,
    baselineFile: flags['--baseline'] ?? '.truthsrc/baseline.json',
    force: Boolean(flags['--force']),
  });
  return { ...res, format };
}

function resolveCanonicalPathFromFlags(flags, commandName) {
  let canonicalPath = flags['--canonical'] ?? flags['--in'] ?? null;
  if (!canonicalPath) {
    const rootDir = resolve(flags['--root'] ?? process.cwd());
    const candidate = join(rootDir, '.truthsrc', 'canonical-v2.json');
    if (existsSync(candidate)) canonicalPath = candidate;
  }
  if (!canonicalPath) {
    throw new Error(`${commandName} requires --canonical <canonical-v2.json> or --root <dir> containing .truthsrc/canonical-v2.json`);
  }
  return resolve(canonicalPath);
}

export function completenessV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = flags['--format'] ?? 'json';
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  const canonicalPath = resolveCanonicalPathFromFlags(flags, 'completeness-v2');
  const canonical = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  const report = buildCompletenessReportV2(canonical);
  const written = writeCompletenessReportFiles(report, {
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
  });
  return { ...report, ...written, format };
}

export function backTranslateV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = flags['--format'] ?? 'json';
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  const outOpts = {
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
  };
  if (flags['--diff-prd']) {
    const prdPath = resolve(flags['--diff-prd']);
    const originalPrdText = readFileSync(prdPath, 'utf8');
    let blindPrdText;
    let blindFile = null;
    if (flags['--blind-prd']) {
      blindFile = resolve(flags['--blind-prd']);
      blindPrdText = readFileSync(blindFile, 'utf8');
    } else {
      const canonical = JSON.parse(readFileSync(resolveCanonicalPathFromFlags(flags, 'back-translate-v2'), 'utf8'));
      blindPrdText = renderBlindBackTranslationMarkdownV2(buildBlindBackTranslationPacketV2(canonical));
    }
    const delta = diffOriginalPrdAgainstBlindV2({
      originalPrdText,
      blindPrdText,
      prdFile: prdPath,
      blindFile,
    });
    return { ...delta, ...writeBackTranslationFiles(delta, outOpts), format };
  }
  const canonical = JSON.parse(readFileSync(resolveCanonicalPathFromFlags(flags, 'back-translate-v2'), 'utf8'));
  const packet = buildBlindBackTranslationPacketV2(canonical);
  return { ...packet, ...writeBackTranslationFiles(packet, outOpts), format };
}

function parseLineOrJsonFormat(flags) {
  const format = flags['--format'] ?? 'line';
  if (format !== 'line' && format !== 'json') throw new Error('--format must be line or json');
  return format;
}

export function whereReadV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const format = parseLineOrJsonFormat(flags);
  const eventQuery = flags['--event'] ?? positionals[0];
  if (!eventQuery) throw new Error('where-read requires --event <EventName>');
  const canonical = JSON.parse(readFileSync(resolveCanonicalPathFromFlags(flags, 'where-read'), 'utf8'));
  return { ...whereReadByEventV2(canonical, eventQuery), format };
}

export function whichAggregatesV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const format = parseLineOrJsonFormat(flags);
  const targetQuery = flags['--policy'] ?? flags['--story'] ?? flags['--target'] ?? positionals[0];
  if (!targetQuery) throw new Error('which-aggregates requires --policy <Name> or --story <Name>');
  const canonical = JSON.parse(readFileSync(resolveCanonicalPathFromFlags(flags, 'which-aggregates'), 'utf8'));
  return { ...whichAggregatesByTargetV2(canonical, targetQuery), format };
}

export function whichStoriesV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const format = parseLineOrJsonFormat(flags);
  const aggQuery = flags['--aggregate'] ?? positionals[0];
  if (!aggQuery) throw new Error('which-stories requires --aggregate <AggregateName>');
  const canonical = JSON.parse(readFileSync(resolveCanonicalPathFromFlags(flags, 'which-stories'), 'utf8'));
  return { ...whichStoriesByAggregateV2(canonical, aggQuery), format };
}

export function featureMapV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = flags['--format'] ?? 'json';
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  const canonicalPath = resolveCanonicalPathFromFlags(flags, 'feature-map-v2');
  const canonical = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  const featureMap = buildFeatureMapV2(canonical);
  const written = writeFeatureMapFiles(featureMap, {
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
    outScreenSpec: flags['--out-screen-spec'] ?? null,
  });
  return { ...featureMap, ...written, format };
}

export {
  renderAdoptV2Human,
  renderApiContractsV2Human,
  renderBackTranslationHumanV2,
  renderCompletenessHumanV2,
  renderFeatureMapHumanV2,
  renderLocateV2Human,
  renderWhereReadLineV2,
  renderWhichAggregatesLineV2,
  renderWhichStoriesLineV2,
};

export { renderCheckV2Human, renderTasksV2Human, renderQualityScorecardMarkdown };
