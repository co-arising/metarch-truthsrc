#!/usr/bin/env node
// Deterministic module dependency layering, zero-cycle gate, _internal encapsulation,
// lib/v2/ phase DAG, and deep-module shape ratchet (#19).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_LIB_LAYER_DEPS = Object.freeze({
  root: [],
  layout: [],
  ears: [],
  workshop: [],
  derivation: ['layout'],
  products: ['root'],
  saga: ['products', 'root'],
  execution: ['saga', 'products', 'root'],
  v2: ['derivation', 'ears', 'layout', 'root', 'workshop'],
});

export const DEFAULT_SHAPE_LIMITS = Object.freeze({
  maxLines: 600,
  maxExports: 8,
});

const V2_FRONTEND_SET = new Set([
  'lib/v2/yaml-parser.mjs',
  'lib/v2/structure-loader.mjs',
  'lib/v2/readmodel-rationale.mjs',
  'lib/v2/story-wiring.mjs',
]);

const V2_PROJECT_SET = new Set([
  'lib/v2/completeness.mjs',
  'lib/v2/back-translation.mjs',
  'lib/v2/state-event-matrix.mjs',
  'lib/v2/glossary-gate.mjs',
  'lib/v2/review-pack.mjs',
  'lib/v2/feature-map.mjs',
  'lib/v2/query-cli.mjs',
  'lib/v2/diagrams.mjs',
  'lib/v2/atlas-viewer.mjs',
  'lib/v2/event-matrix.mjs',
  'lib/v2/signoff.mjs',
  'lib/v2/view-v2.mjs',
  'lib/v2/prd-coverage.mjs',
]);

export const FORBIDDEN_V2_PHASE_EDGES = Object.freeze({
  frontend: ['codegen', 'targets', 'test-emitter', 'project', 'surface'],
  codegen: ['test-emitter', 'project', 'surface'],
  targets: ['test-emitter', 'project', 'surface'],
  'test-emitter': ['project', 'surface'],
  project: ['targets', 'test-emitter', 'surface'],
  other: ['surface'],
});

function walkLibMjs(rootDir, relDir, out) {
  const absDir = join(rootDir, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'node_modules' || entry.name === '_deprecated') continue;
    const rel = join(relDir, entry.name).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      walkLibMjs(rootDir, rel, out);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(rel);
    }
  }
}

function resolveLibLayer(relPath) {
  const parts = relPath.split('/');
  if (parts[0] !== 'lib') return `external:${parts[0]}`;
  return parts.length >= 3 ? parts[1] : 'root';
}

export function resolveV2Sublayer(relPath) {
  if (!relPath.startsWith('lib/v2/')) return null;
  if (relPath === 'lib/v2/cli.mjs' || relPath.startsWith('lib/v2/cli/')) return 'surface';
  if (V2_FRONTEND_SET.has(relPath) || relPath.startsWith('lib/v2/structure-loader/')) return 'frontend';
  if (relPath.startsWith('lib/v2/codegen/')) return 'codegen';
  if (relPath.startsWith('lib/v2/targets/')) return 'targets';
  if (relPath.startsWith('lib/v2/test-emitter/')) return 'test-emitter';
  if (V2_PROJECT_SET.has(relPath) || relPath.startsWith('lib/v2/diagrams/') || relPath.startsWith('lib/v2/atlas-viewer/') || relPath.startsWith('lib/v2/state-event-matrix/')) {
    return 'project';
  }
  return 'other';
}

function extractRelativeImports(rootDir, relFile, sourceText) {
  const deps = [];
  const fileDir = dirname(join(rootDir, relFile));
  for (const m of sourceText.matchAll(/^\s*(?:import|export)\s+[\s\S]*?from\s+['"](\.[^'"]+)['"]/gmu)) {
    const resolvedTarget = resolve(fileDir, m[1]);
    if (existsSync(resolvedTarget)) {
      deps.push(relative(rootDir, resolvedTarget).replaceAll('\\', '/'));
    }
  }
  return [...new Set(deps)].sort((a, b) => a.localeCompare(b));
}

function countExportedSymbols(sourceText) {
  let count = 0;
  for (const m of sourceText.matchAll(/^\s*export\s+(?:async\s+)?(?:function|const|let|var|class)\s+[A-Za-z0-9_$]+/gmu)) {
    if (m[0]) count += 1;
  }
  for (const m of sourceText.matchAll(/^\s*export\s*\{([^}]+)\}/gmu)) {
    const names = m[1].split(',').map(s => s.trim()).filter(Boolean);
    count += names.length;
  }
  return count;
}

function findImportCycles(files, adj) {
  const visitState = new Map();
  const cycles = [];
  const seenKeys = new Set();

  function dfs(node, stack) {
    visitState.set(node, 1);
    for (const next of adj.get(node) ?? []) {
      if (!adj.has(next)) continue;
      if (visitState.get(next) === 1) {
        const cycle = [...stack.slice(stack.indexOf(next)), next];
        const key = cycle.join(' -> ');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push(cycle);
        }
      } else if (!visitState.get(next)) {
        dfs(next, [...stack, next]);
      }
    }
    visitState.set(node, 2);
  }

  for (const f of files) {
    if (!visitState.get(f)) dfs(f, [f]);
  }
  return cycles;
}

function checkLayerEdge(fromFile, toFile, allowedLayers) {
  const fromLayer = resolveLibLayer(fromFile);
  const toLayer = resolveLibLayer(toFile);
  if (fromLayer === toLayer) return null;
  if (toLayer.startsWith('external:') && fromLayer === 'v2' && toFile.startsWith('generators/')) return null;
  const allowed = allowedLayers[fromLayer];
  if (!allowed || !allowed.includes(toLayer)) {
    return {
      from: fromFile,
      to: toFile,
      fromLayer,
      toLayer,
      rule: 'arch/lib-layering',
      message: `disallowed cross-layer import "${fromLayer}" -> "${toLayer}" (${fromFile} -> ${toFile})`,
    };
  }
  return null;
}

function checkInternalEncapsulation(fromFile, toFile) {
  const markerIdx = toFile.indexOf('/_internal/');
  if (markerIdx < 0) return null;
  const ownerPrefix = toFile.slice(0, markerIdx);
  const allowedDir = `${ownerPrefix}/`;
  const allowedFacade = `${ownerPrefix}.mjs`;
  if (fromFile.startsWith(allowedDir) || fromFile === allowedFacade) return null;
  return {
    from: fromFile,
    to: toFile,
    owner: ownerPrefix,
    rule: 'arch/internal-encapsulation',
    message: `disallowed deep-import of private module "${toFile}" from "${fromFile}" (import via "${allowedFacade}" or "${ownerPrefix}/index.mjs")`,
  };
}

function checkV2SublayerEdge(fromFile, toFile) {
  const fromSub = resolveV2Sublayer(fromFile);
  const toSub = resolveV2Sublayer(toFile);
  if (!fromSub || !toSub || fromSub === toSub) return null;
  const forbidden = FORBIDDEN_V2_PHASE_EDGES[fromSub];
  if (forbidden && forbidden.includes(toSub)) {
    return {
      from: fromFile,
      to: toFile,
      fromSublayer: fromSub,
      toSublayer: toSub,
      rule: 'arch/v2-phase-layering',
      message: `disallowed lib/v2 phase import "${fromSub}" -> "${toSub}" (${fromFile} -> ${toFile})`,
    };
  }
  return null;
}

function loadShapeBaseline(rootDir, baselinePath) {
  const abs = baselinePath ? resolve(rootDir, baselinePath) : join(rootDir, 'tools', 'module-shape-baseline.json');
  if (!existsSync(abs)) return null;
  return JSON.parse(readFileSync(abs, 'utf8'));
}

function checkModuleShape(mod, limits, grandfathered) {
  const violations = [];
  const cap = grandfathered?.[mod.file];
  const lineLimit = cap ? Math.max(limits.maxLines, cap.maxLines) : limits.maxLines;
  const exportLimit = cap ? Math.max(limits.maxExports, cap.maxExports) : limits.maxExports;
  if (mod.lines > lineLimit) {
    violations.push({
      file: mod.file,
      rule: 'arch/module-shape-ratchet',
      metric: 'lines',
      actual: mod.lines,
      limit: lineLimit,
      message: `${mod.file} has ${mod.lines} lines (limit ${lineLimit}${cap ? ' grandfathered' : ''})`,
    });
  }
  if (mod.exports > exportLimit) {
    violations.push({
      file: mod.file,
      rule: 'arch/module-shape-ratchet',
      metric: 'exports',
      actual: mod.exports,
      limit: exportLimit,
      message: `${mod.file} has ${mod.exports} exports (limit ${exportLimit}${cap ? ' grandfathered' : ''})`,
    });
  }
  return violations;
}

export function buildShapeBaselineFromModules(modules, limits = DEFAULT_SHAPE_LIMITS) {
  const grandfathered = {};
  for (const mod of [...modules].sort((a, b) => a.file.localeCompare(b.file))) {
    if (mod.lines > limits.maxLines || mod.exports > limits.maxExports) {
      grandfathered[mod.file] = {
        maxLines: Math.max(limits.maxLines, mod.lines),
        maxExports: Math.max(limits.maxExports, mod.exports),
      };
    }
  }
  return {
    schemaVersion: 'co-arising.module-shape-baseline/v1',
    limits: { maxLines: limits.maxLines, maxExports: limits.maxExports },
    grandfatheredCount: Object.keys(grandfathered).length,
    grandfathered,
  };
}

export function auditModuleDependencies(rootDir, {
  allowedLayers = ALLOWED_LIB_LAYER_DEPS,
  baselinePath = null,
  enforceShape = true,
} = {}) {
  const absRoot = resolve(rootDir);
  const files = [];
  walkLibMjs(absRoot, 'lib', files);
  const adj = new Map();
  const modules = [];
  const layerViolations = [];
  const encapsulationViolations = [];
  const v2SublayerViolations = [];

  for (const rel of files) {
    const sourceText = readFileSync(join(absRoot, rel), 'utf8');
    const deps = extractRelativeImports(absRoot, rel, sourceText);
    adj.set(rel, deps);
    const lines = sourceText.split('\n').length;
    const exportsCount = countExportedSymbols(sourceText);
    modules.push({
      file: rel,
      layer: resolveLibLayer(rel),
      v2Sublayer: resolveV2Sublayer(rel),
      lines,
      exports: exportsCount,
      depthRatio: Number((lines / Math.max(1, exportsCount)).toFixed(1)),
      importCount: deps.length,
    });
    for (const dep of deps) {
      const layerV = checkLayerEdge(rel, dep, allowedLayers);
      if (layerV) layerViolations.push(layerV);
      const encV = checkInternalEncapsulation(rel, dep);
      if (encV) encapsulationViolations.push(encV);
      const v2V = checkV2SublayerEdge(rel, dep);
      if (v2V) v2SublayerViolations.push(v2V);
    }
  }

  const shapeBaseline = enforceShape ? loadShapeBaseline(absRoot, baselinePath) : null;
  const shapeViolations = [];
  if (shapeBaseline) {
    const limits = shapeBaseline.limits ?? DEFAULT_SHAPE_LIMITS;
    for (const mod of modules) {
      shapeViolations.push(...checkModuleShape(mod, limits, shapeBaseline.grandfathered));
    }
  }

  const cycles = findImportCycles(files, adj);
  const widestModules = [...modules].sort((a, b) => b.exports - a.exports || b.lines - a.lines).slice(0, 10);
  const largestModules = [...modules].sort((a, b) => b.lines - a.lines).slice(0, 10);

  return {
    schemaVersion: 'co-arising.module-deps/v1',
    passed: cycles.length === 0
      && layerViolations.length === 0
      && encapsulationViolations.length === 0
      && v2SublayerViolations.length === 0
      && shapeViolations.length === 0,
    fileCount: files.length,
    grandfatheredCount: shapeBaseline ? Object.keys(shapeBaseline.grandfathered ?? {}).length : 0,
    cycles,
    layerViolations,
    encapsulationViolations,
    v2SublayerViolations,
    shapeViolations,
    widestModules,
    largestModules,
    modules,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const rootDir = rootIdx >= 0 && args[rootIdx + 1]
    ? resolve(args[rootIdx + 1])
    : resolve(fileURLToPath(new URL('..', import.meta.url)));
  const res = auditModuleDependencies(rootDir, { enforceShape: !args.includes('--update-baseline') });
  if (args.includes('--update-baseline')) {
    const baseline = buildShapeBaselineFromModules(res.modules);
    const outPath = join(rootDir, 'tools', 'module-shape-baseline.json');
    writeFileSync(outPath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
    process.stdout.write(`Updated ${outPath} (${baseline.grandfatheredCount} grandfathered modules).\n`);
  } else if (args.includes('--json')) {
    const { modules: _omitted, ...summary } = res;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else if (res.passed) {
    process.stdout.write(`module-deps-gate ok: ${res.fileCount} lib/*.mjs files, 0 cycles, 0 layer/encapsulation/phase/shape violations (${res.grandfatheredCount} grandfathered).\n`);
    if (args.includes('--report')) {
      process.stdout.write('Widest interfaces (refactor candidates):\n');
      for (const m of res.widestModules.slice(0, 5)) {
        process.stdout.write(`  - ${m.file}: ${m.exports} exports, ${m.lines} lines (depth=${m.depthRatio})\n`);
      }
    }
  } else {
    for (const c of res.cycles) process.stderr.write(`[arch/no-import-cycle] ${c.join(' -> ')}\n`);
    for (const v of res.layerViolations) process.stderr.write(`[${v.rule}] ${v.message}\n`);
    for (const v of res.encapsulationViolations) process.stderr.write(`[${v.rule}] ${v.message}\n`);
    for (const v of res.v2SublayerViolations) process.stderr.write(`[${v.rule}] ${v.message}\n`);
    for (const v of res.shapeViolations) process.stderr.write(`[${v.rule}] ${v.message}\n`);
    process.exitCode = 1;
  }
}
