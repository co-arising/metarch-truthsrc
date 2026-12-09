// CLI entrypoints for co-arising 2.0:
// compile-v2, generate-v2, emit-tests-v2, context-pack-v2, verify-v2,
// audit-coverage-v2, run-tck-v2, guard-write, init-hooks, init-v2, check-v2.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileCanonicalV2 } from './compiler.mjs';
import { getCodegenPlugin } from './codegen/interface.mjs';
import './codegen/typescript.mjs';
import './codegen/scala.mjs';
import './targets/scala-play/scala-domain.mjs';
import { generateScalaCqrsPlayServiceV2ForBc } from '../../generators/scala-cqrs-play-service-v2/generate.mjs';
import { parseStructuredDoc } from './yaml-parser.mjs';
import { runV2VerifyGate } from './verify-gate.mjs';
import { runEffectTckByProtocol, runJvmEffectTck } from './effect-tck.mjs';
import { runCheckV2 } from './check-v2.mjs';
import {
  deriveClozeTasksV2,
  getNextTaskWithContextPack,
  recordTaskBlindReviewV2,
} from './tasks-v2.mjs';
import {
  loadCounterpartyFixtures,
  startMockExternsServer,
  validateCounterpartyFixtureDrift,
} from './mock-externs-v2.mjs';
import {
  flagCsv,
  flagNum,
  flagStr,
  parseFlags,
  parseOutputFormat,
  resolveStrictFlag,
  resolveTriStateBoolFlag,
} from './cli/_internal/flags.mjs';

export * from './cli/_internal/build-commands.mjs';
export * from './cli/_internal/query-commands.mjs';
export * from './cli/_internal/view-and-audit-commands.mjs';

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
  const defaultPackaging = domainMap ? 'context-map' : 'monolith';
  const packaging = flags['--packaging'] ?? (flags['--package-isolation'] ? 'subdomain-isolated' : defaultPackaging);
  const res = generateScalaCqrsPlayServiceV2ForBc({
    domainMap,
    bcName,
    canonicals,
    outDir: flags['--out'],
    packageName: flags['--package'] ?? null,
    packaging,
    packageIsolation: Boolean(flags['--package-isolation']),
    rootBuild: Boolean(flags['--root-build']),
    buildSbtMode: flags['--build-sbt-mode'] ?? null,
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

  // Multi-Subdomain -> Single Bounded Context packaging mode (`--bc` / `--canonicals` / `--packaging monolith|subdomain-isolated` / `--package-isolation`)
  if (flags['--bc'] || flags['--canonicals'] || flags['--packaging'] === 'monolith' || flags['--packaging'] === 'subdomain-isolated' || flags['--package-isolation']) {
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
