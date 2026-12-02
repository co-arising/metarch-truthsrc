// Zero-friction Brownfield Onboarding (`truthsrc adopt-v2`) for existing CQRS/ES repositories without truth/.
// Scans existing source roots, registers all legacy files as stage-0-raw in governance/coverage-manifest.json,
// writes a minimal brownfield truthsrc.v2.json, and freezes pre-existing static debt in .truthsrc/baseline.json.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { auditFullCoverageV2 } from './coverage-audit.mjs';
import {
  collectRatchetableDebt,
  scanBrownfieldStaticGates,
  writeDebtBaseline,
} from './baseline-v2.mjs';

const CANDIDATE_SOURCE_ROOTS = [
  'app',
  'src/main/scala',
  'src/main/java',
  'src',
  'handwritten/scala',
  'handwritten/ts',
  'generated-scaffold/scala',
  'generated-scaffold/ts',
];

const DEFAULT_IGNORES = [
  '.git',
  '.idea',
  '.truthsrc',
  'node_modules',
  'target',
  'dist',
  'build',
  'test',
  'tests',
  'generated-tests',
];

function toPosix(p) {
  return String(p ?? '').split(sep).join('/');
}

function collectFilesUnder(absRoot, relRoot, extensions, ignores) {
  const startDir = resolve(absRoot, relRoot);
  if (!existsSync(startDir)) return [];
  const ignoreSet = new Set(ignores);
  const found = [];

  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const rel = toPosix(relative(absRoot, full));
      if (entry.isDirectory()) {
        if (ignoreSet.has(entry.name) || ignoreSet.has(rel)) continue;
        walk(full);
      } else if (entry.isFile() && extensions.some(ext => entry.name.endsWith(ext))) {
        found.push(rel);
      }
    }
  };
  walk(startDir);
  return found.sort();
}

function discoverGovernedRoots(absRoot, explicitRoots, extensions) {
  if (Array.isArray(explicitRoots) && explicitRoots.length > 0) {
    return explicitRoots.map(r => ({
      root: toPosix(r).replace(/\/+$/u, ''),
      extensions,
      ignore: DEFAULT_IGNORES,
    }));
  }

  const detected = [];
  for (const cand of CANDIDATE_SOURCE_ROOTS) {
    if (!existsSync(resolve(absRoot, cand))) continue;
    // Skip nested candidate if a parent candidate was already chosen (e.g. src/ already covers src/main/scala)
    if (detected.some(d => cand.startsWith(`${d.root}/`))) continue;
    const files = collectFilesUnder(absRoot, cand, extensions, DEFAULT_IGNORES);
    if (files.length > 0) {
      detected.push({
        root: cand,
        extensions,
        ignore: DEFAULT_IGNORES,
      });
    }
  }
  return detected;
}

function classifyLegacyFile(relPath) {
  const lower = `/${relPath.toLowerCase()}`;
  if (lower.includes('/domain/')) {
    return {
      path: relPath,
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-0-raw',
      evidenceTier: 'E1',
      notes: 'Adopted legacy domain file (stage-0-raw; ready for vertical-slice reverse distill)',
    };
  }
  return {
    path: relPath,
    branch: 'solution',
    tier: 'S2',
    stage: 'stage-0-raw',
    evidenceTier: 'E3',
    notes: 'Adopted legacy file (stage-0-raw; protected by brownfield debt ratchet)',
  };
}

function writeJson(absPath, obj) {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

export function adoptBrownfieldV2({
  rootDir = process.cwd(),
  system = null,
  context = 'core',
  roots = null,
  extensions = ['.scala', '.java', '.ts'],
  targets = null,
  packageName = null,
  baselineFile = '.truthsrc/baseline.json',
  force = false,
} = {}) {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) {
    throw new Error(`V2_ADOPT_ROOT_NOT_FOUND: directory does not exist: "${absRoot}"`);
  }

  const effSystem = system || basename(absRoot).replace(/[^A-Za-z0-9_-]+/gu, '-').toLowerCase() || 'legacy';
  const effContext = context || 'core';
  const projectPath = join(absRoot, 'truthsrc.v2.json');
  const manifestRel = 'governance/coverage-manifest.json';
  const manifestPath = join(absRoot, manifestRel);
  const baselineAbs = resolve(absRoot, baselineFile);

  if (!force && existsSync(projectPath)) {
    throw new Error(`V2_ADOPT_ALREADY_INITIALIZED: "${projectPath}" already exists (pass --force to re-adopt)`);
  }

  const governedRoots = discoverGovernedRoots(absRoot, roots, extensions);
  if (governedRoots.length === 0) {
    throw new Error(`V2_ADOPT_NO_SOURCES: no source files (${extensions.join(', ')}) found under standard roots (${CANDIDATE_SOURCE_ROOTS.join(', ')}); pass --roots <dir1,dir2>`);
  }

  const allFiles = [];
  const seen = new Set();
  for (const spec of governedRoots) {
    for (const rel of collectFilesUnder(absRoot, spec.root, spec.extensions, spec.ignore)) {
      if (!seen.has(rel)) {
        seen.add(rel);
        allFiles.push(rel);
      }
    }
  }
  allFiles.sort();

  const manifest = {
    schemaVersion: 'co-arising.coverage-manifest/v2',
    system: effSystem,
    context: effContext,
    adoptedAt: new Date().toISOString(),
    governedRoots,
    files: allFiles.map(classifyLegacyFile),
  };
  writeJson(manifestPath, manifest);

  const detectedTargets = Array.isArray(targets) && targets.length > 0
    ? targets
    : [];
  if (detectedTargets.length === 0) {
    // Default Scala/Java brownfield repos to scala-strict (Block A of scala-cqrs-play-service:2)
    // so the very first strangled aggregate lands directly on the production Entity/Rules/EventHandler
    // architecture with zero throwaway adapter rewrite when later adopting full scala-cqrs-play-service-v2.
    if (allFiles.some(f => f.endsWith('.scala') || f.endsWith('.java'))) detectedTargets.push('scala-strict');
    if (allFiles.some(f => f.endsWith('.ts'))) detectedTargets.push('typescript');
    if (detectedTargets.length === 0) detectedTargets.push('scala-strict');
  }

  const existingTruthDir = join(absRoot, 'truth', effContext);
  const projectConfig = {
    schemaVersion: 'co-arising.project/v2',
    brownfield: true,
    system: effSystem,
    context: effContext,
    ...(packageName ? { packageName } : {}),
    ...(existsSync(existingTruthDir) ? { truthRoot: `truth/${effContext}` } : {}),
    coverageManifest: manifestRel,
    baseline: toPosix(relative(absRoot, baselineAbs)),
    governedRoots,
    targets: detectedTargets,
  };
  writeJson(projectPath, projectConfig);

  const staticScan = scanBrownfieldStaticGates(absRoot, governedRoots);
  const coverageAudit = auditFullCoverageV2({
    rootDir: absRoot,
    manifestFile: manifestPath,
  });

  const initialDebt = collectRatchetableDebt({
    rootDir: absRoot,
    onionViolations: staticScan.onionCheck.violations,
    testabilityViolations: staticScan.testabilityCheck.violations,
    coverageDiagnostics: coverageAudit.diagnostics,
  });

  writeDebtBaseline(baselineAbs, initialDebt, { system: effSystem, context: effContext });

  const byStage = {};
  for (const it of initialDebt) {
    byStage[it.stage] = (byStage[it.stage] ?? 0) + 1;
  }

  let sbtMountHint = null;
  const buildSbtPath = join(absRoot, 'build.sbt');
  if (existsSync(buildSbtPath) && detectedTargets.some(t => t.startsWith('scala'))) {
    const sbtText = readFileSync(buildSbtPath, 'utf8');
    const missing = [];
    if (!sbtText.includes('generated-scaffold')) {
      missing.push('Compile / unmanagedSourceDirectories += baseDirectory.value / "generated-scaffold" / "scala"');
    }
    if (!sbtText.includes('handwritten')) {
      missing.push('Compile / unmanagedSourceDirectories += baseDirectory.value / "handwritten" / "scala"');
    }
    if (!sbtText.includes('generated-tests')) {
      missing.push('Test / unmanagedSourceDirectories += baseDirectory.value / "generated-tests" / "scala"');
    }
    if (missing.length > 0) {
      sbtMountHint = missing;
    }
  }

  return {
    schemaVersion: 'co-arising.adopt-v2/v1',
    passed: true,
    rootDir: absRoot,
    system: effSystem,
    context: effContext,
    projectFile: projectPath,
    manifestFile: manifestPath,
    baselineFile: baselineAbs,
    targets: detectedTargets,
    governedRoots: governedRoots.map(r => r.root),
    registeredFiles: allFiles.length,
    stage0RawCount: allFiles.length,
    frozenDebtCount: initialDebt.length,
    frozenDebtByStage: byStage,
    ...(sbtMountHint ? { sbtMountHint } : {}),
    nextCommand: `truthsrc check-v2 --root ${absRoot} --baseline ${toPosix(relative(absRoot, baselineAbs))} --format human`,
  };
}

export function renderAdoptV2Human(res) {
  const breakdown = Object.entries(res.frozenDebtByStage ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(', ') || 'none';
  const lines = [
    `[PASS] co-arising 2.0 adopt-v2 (${res.system}/${res.context})`,
    `  targets         : ${(res.targets ?? []).join(', ')}`,
    `  governed roots  : ${res.governedRoots.join(', ')}`,
    `  stage-0-raw     : ${res.registeredFiles} file(s) registered -> ${res.manifestFile}`,
    `  frozen baseline : ${res.frozenDebtCount} historical debt item(s) (${breakdown}) -> ${res.baselineFile}`,
    `  project config  : ${res.projectFile}`,
    `  day-1 CI gate   : truthsrc check-v2 --baseline ${toPosix(relative(res.rootDir, res.baselineFile))} --format human`,
  ];
  if (Array.isArray(res.sbtMountHint) && res.sbtMountHint.length > 0) {
    lines.push('  build.sbt hint  : add these lines when onboarding your first truth/ slice:');
    for (const h of res.sbtMountHint) {
      lines.push(`    ${h}`);
    }
  }
  return lines.join('\n');
}
