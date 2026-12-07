#!/usr/bin/env node
// Deterministic module dependency layering, zero-cycle gate, and deep-module shape telemetry (#19).
// Enforces the lib/ sublayer DAG and forbids import cycles across lib/**/*.mjs.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

function walkLibMjs(rootDir, relDir, out) {
  const absDir = join(rootDir, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'node_modules' || entry.name === '_deprecated') continue;
    const rel = join(relDir, entry.name);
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

function extractRelativeImports(rootDir, relFile, sourceText) {
  const deps = [];
  const fileDir = dirname(join(rootDir, relFile));
  for (const m of sourceText.matchAll(/^\s*import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"]/gmu)) {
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

export function auditModuleDependencies(rootDir, { allowedLayers = ALLOWED_LIB_LAYER_DEPS } = {}) {
  const absRoot = resolve(rootDir);
  const files = [];
  walkLibMjs(absRoot, 'lib', files);
  const adj = new Map();
  const modules = [];
  const layerViolations = [];

  for (const rel of files) {
    const sourceText = readFileSync(join(absRoot, rel), 'utf8');
    const deps = extractRelativeImports(absRoot, rel, sourceText);
    adj.set(rel, deps);
    const lines = sourceText.split('\n').length;
    const exportsCount = countExportedSymbols(sourceText);
    modules.push({
      file: rel,
      layer: resolveLibLayer(rel),
      lines,
      exports: exportsCount,
      depthRatio: Number((lines / Math.max(1, exportsCount)).toFixed(1)),
      importCount: deps.length,
    });
    for (const dep of deps) {
      const violation = checkLayerEdge(rel, dep, allowedLayers);
      if (violation) layerViolations.push(violation);
    }
  }

  const cycles = findImportCycles(files, adj);
  const widestModules = [...modules].sort((a, b) => b.exports - a.exports || b.lines - a.lines).slice(0, 10);
  const largestModules = [...modules].sort((a, b) => b.lines - a.lines).slice(0, 10);

  return {
    schemaVersion: 'co-arising.module-deps/v1',
    passed: cycles.length === 0 && layerViolations.length === 0,
    fileCount: files.length,
    cycles,
    layerViolations,
    widestModules,
    largestModules,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const rootDir = rootIdx >= 0 && args[rootIdx + 1]
    ? resolve(args[rootIdx + 1])
    : resolve(fileURLToPath(new URL('..', import.meta.url)));
  const res = auditModuleDependencies(rootDir);
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.passed) {
    process.stdout.write(`module-deps-gate ok: ${res.fileCount} lib/*.mjs files, 0 cycles, 0 layer violations.\n`);
    if (args.includes('--report')) {
      process.stdout.write('Widest interfaces (refactor candidates):\n');
      for (const m of res.widestModules.slice(0, 5)) {
        process.stdout.write(`  - ${m.file}: ${m.exports} exports, ${m.lines} lines (depth=${m.depthRatio})\n`);
      }
    }
  } else {
    for (const c of res.cycles) process.stderr.write(`[arch/no-import-cycle] ${c.join(' -> ')}\n`);
    for (const v of res.layerViolations) process.stderr.write(`[${v.rule}] ${v.message}\n`);
    process.exitCode = 1;
  }
}
