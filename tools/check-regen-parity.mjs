#!/usr/bin/env node
// Generator CI Regeneration Parity & Static-Quality Gate (#15):
//   1. Scaffolds a fresh reference `scala-cqrs-play-service-v2` project.
//   2. Regenerates it a second time and fails on ANY non-empty byte diff across managed files.
//   3. Runs all emitted standalone static quality scripts (Layers 4 & 5: banned-patterns, magic-literals, complexity).
//   4. With --with-sbt: runs Layers 1-3 (`sbt -batch "Compile/compile; Test/compile; scapegoat"`) on the regenerated service.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'truthsrc.js');

function snapshotManagedFiles(projectRoot) {
  const hashes = new Map();
  const walk = dir => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'target' || entry.name === '.git') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(projectRoot, full).replaceAll('\\', '/');
        hashes.set(rel, createHash('sha256').update(readFileSync(full)).digest('hex'));
      }
    }
  };
  walk(join(projectRoot, 'generated-scaffold'));
  const ciFile = join(projectRoot, '.github', 'workflows', 'ci.yml');
  if (existsSync(ciFile)) {
    hashes.set('.github/workflows/ci.yml', createHash('sha256').update(readFileSync(ciFile)).digest('hex'));
  }
  return hashes;
}

function diffSnapshots(before, after) {
  const diffs = [];
  const allKeys = new Set([...before.keys(), ...after.keys()]);
  for (const key of [...allKeys].sort()) {
    if (!before.has(key)) diffs.push(`added: ${key}`);
    else if (!after.has(key)) diffs.push(`removed: ${key}`);
    else if (before.get(key) !== after.get(key)) diffs.push(`changed: ${key}`);
  }
  return diffs;
}

export function runRegenParityCheck({ withSbt = false, keepTmp = false } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'truthsrc-regen-parity-'));
  const projDir = join(workDir, 'ref-service');
  try {
    execFileSync(process.execPath, [
      BIN, 'init-v2', projDir,
      '--target', 'scala-cqrs-play-service-v2',
      '--package', 'example.regen',
    ], { stdio: 'pipe' });

    const before = snapshotManagedFiles(projDir);
    execFileSync(process.execPath, [
      BIN, 'generate-v2',
      '--in', join(projDir, '.truthsrc', 'canonical-v2.json'),
      '--out', projDir,
      '--target', 'scala-cqrs-play-service-v2',
      '--package', 'example.regen',
    ], { stdio: 'pipe' });

    const after = snapshotManagedFiles(projDir);
    const drift = diffSnapshots(before, after);

    const scripts = [
      'generated-scaffold/scripts/check-banned-patterns.mjs',
      'generated-scaffold/scripts/check-magic-literals.mjs',
      'generated-scaffold/scripts/check-scala-complexity.mjs',
    ];
    const scriptOutputs = {};
    for (const rel of scripts) {
      const out = execFileSync(process.execPath, [join(projDir, rel)], { encoding: 'utf8' });
      scriptOutputs[rel] = out.trim();
    }

    let sbtPassed = null;
    if (withSbt) {
      execFileSync('sbt', ['-batch', 'Compile/compile; Test/compile; scapegoat'], {
        cwd: join(projDir, 'generated-scaffold'),
        stdio: 'inherit',
      });
      sbtPassed = true;
    }

    return {
      schemaVersion: 'co-arising.regen-parity/v1',
      passed: drift.length === 0,
      managedFileCount: after.size,
      drift,
      scriptOutputs,
      sbtPassed,
    };
  } finally {
    if (!keepTmp) rmSync(workDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const res = runRegenParityCheck({
    withSbt: args.has('--with-sbt'),
    keepTmp: args.has('--keep-tmp'),
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.passed) process.exit(1);
}
