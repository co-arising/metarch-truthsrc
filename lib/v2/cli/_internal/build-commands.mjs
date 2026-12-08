import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { emitV2ExecutableTests } from '../../test-emitter/emit.mjs';
import { buildSandwichContextPack } from '../../context-pack.mjs';
import { initV2Project } from '../../init-v2.mjs';
import {
  buildEventMatrixFromCanonical,
  extractEventMatrixFromIngestJson,
  extractEventMatrixFromV1Tree,
  renderEventFlowYamlSnippet,
  renderEventMatrixMarkdown,
} from '../../event-matrix.mjs';
import { buildQualityScorecardV2 } from '../../scorecard-v2.mjs';
import { adoptBrownfieldV2 } from '../../adopt-v2.mjs';
import { buildReviewPackV2, writeReviewPackFiles } from '../../review-pack.mjs';
import { flagCsv, flagNum, flagStr, parseFlags, parseOutputFormat, resolveCanonicalPathFromFlags } from './flags.mjs';

export function emitTestsV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--in']) throw new Error('emit-tests-v2 requires --in <canonical-v2.json>');
  if (!flags['--out']) throw new Error('emit-tests-v2 requires --out <dir>');
  const rawTarget = flagStr(flags, '--generator', flagStr(flags, '--target', 'typescript'));
  const targets = rawTarget.split(',').map(s => s.trim()).filter(Boolean);
  const canonicalV2 = JSON.parse(readFileSync(resolve(flags['--in']), 'utf8'));
  return emitV2ExecutableTests(canonicalV2, {
    outDir: flags['--out'],
    targets,
    packageName: flagStr(flags, '--package', 'example.v2'),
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
    workspaceDir: flagStr(flags, '--workspace'),
    outMd: flagStr(flags, '--out-md'),
    outJson: flagStr(flags, '--out-json'),
  });
  return {
    schemaVersion: 'co-arising.context-pack-cli/v1',
    slotId: flags['--slot'],
    outMd: res.outMd,
    outJson: res.outJson,
    lockedOracleCount: res.pack.bottomBread.lockedOracles.length,
  };
}

export function initV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const targetDir = positionals[0] ?? flags['--dir'];
  if (!targetDir) throw new Error('init-v2 requires <dir> (or --dir <dir>)');
  const rawTarget = flagStr(flags, '--generator', flagStr(flags, '--target', 'typescript'));
  const targets = rawTarget.split(',').map(s => s.trim()).filter(Boolean);
  return initV2Project({
    targetDir,
    system: flagStr(flags, '--system'),
    context: flagStr(flags, '--context', 'core'),
    targets,
    packageName: flagStr(flags, '--package', 'example.v2'),
    solver: flagStr(flags, '--solver', 'z3'),
    force: Boolean(flags['--force']),
    skipCompile: Boolean(flags['--skip-compile']),
    initHooks: !flags['--no-hooks'],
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

export function scorecardV2Cli(argv) {
  const flags = parseFlags(argv);
  const rootDir = flagStr(flags, '--root', process.cwd());
  const format = flagStr(flags, '--format', 'json');
  const res = buildQualityScorecardV2({
    rootDir,
    canonicalFile: flagStr(flags, '--canonical'),
    verifyFile: flagStr(flags, '--verify'),
    scoverageFile: flagStr(flags, '--scoverage'),
    junitDir: flagStr(flags, '--junit-dir'),
    ciWorkflowFile: flagStr(flags, '--ci-workflow'),
    minGeneratedRatioPct: flagNum(flags, '--min-generated-ratio', 85),
    minHandwrittenCoveragePct: flagNum(flags, '--min-handwritten-coverage', 80),
    minDomainMutationKillRate: flagNum(flags, '--min-domain-kill-rate', 100),
    minHandwrittenMutationKillRate: flagNum(flags, '--min-handwritten-kill-rate', 85),
    allowUnverifiedExterns: Boolean(flags['--allow-unverified-externs']),
    requireEvidence: Boolean(flags['--require-evidence']),
    driftFile: flagStr(flags, '--drift'),
    outJson: flagStr(flags, '--out-json', flagStr(flags, '--out')),
    outMd: flagStr(flags, '--out-md'),
  });
  return { ...res, format };
}

export function adoptV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const format = parseOutputFormat(flags);
  const rootDir = positionals[0] ?? flagStr(flags, '--root', process.cwd());
  const res = adoptBrownfieldV2({
    rootDir,
    system: flagStr(flags, '--system'),
    context: flagStr(flags, '--context', 'core'),
    roots: flagCsv(flags, '--roots'),
    extensions: flagCsv(flags, '--extensions', ['.scala', '.java', '.ts']),
    targets: flagCsv(flags, '--target'),
    packageName: flagStr(flags, '--package'),
    baselineFile: flagStr(flags, '--baseline', '.truthsrc/baseline.json'),
    force: Boolean(flags['--force']),
  });
  return { ...res, format };
}

export function reviewPackV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = parseOutputFormat(flags);
  const canonicalPath = resolveCanonicalPathFromFlags(flags, 'review-pack-v2');
  const canonical = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  const legacyManifest = flags['--legacy-manifest']
    ? JSON.parse(readFileSync(resolve(flags['--legacy-manifest']), 'utf8'))
    : null;
  const pack = buildReviewPackV2(canonical, { legacyManifest });
  const written = writeReviewPackFiles(pack, {
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
  });
  return { ...pack, ...written, format };
}
