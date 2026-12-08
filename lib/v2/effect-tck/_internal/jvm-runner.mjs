// JVM / Scala S1 Effect TCK runner extracted from effect-tck.mjs (#19, OPT-C2).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { detectScalaToolchain } from '../../verify-gate.mjs';

function formatJvmTckReport(protocol, results, extra = {}) {
  const passed = results.every(r => r.passed);
  return {
    schemaVersion: 'co-arising.effect-tck/v2',
    protocol,
    passed,
    total: results.length,
    passedCount: results.filter(r => r.passed).length,
    failedIds: results.filter(r => !r.passed).map(r => r.id),
    ...extra,
    results,
  };
}

function collectScalaFiles(srcPath, out = []) {
  const abs = resolve(srcPath);
  if (!existsSync(abs)) return out;
  if (abs.endsWith('.scala')) return [abs];
  for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(abs, entry.name);
    if (entry.isDirectory()) collectScalaFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.scala')) out.push(full);
  }
  return out;
}

function compileJvmTckSources(classesDir, scalaFiles, classpath) {
  mkdirSync(classesDir, { recursive: true });
  const compileArgs = ['-d', classesDir];
  if (classpath) compileArgs.push('-cp', classpath);
  compileArgs.push(...scalaFiles);

  const comp = spawnSync('scalac', compileArgs, { encoding: 'utf8', timeout: 60_000 });
  if (comp.status !== 0) {
    return {
      ok: false,
      failure: {
        id: 'JVM-COMPILE',
        title: 'Compile Scala S1 adapter',
        passed: false,
        error: (comp.stderr || comp.stdout || 'scalac failed').trim(),
      },
    };
  }
  return { ok: true };
}

function parseJvmTckNdjson(stdout, mainClass) {
  const lines = (stdout ?? '').split('\n').map(l => l.trim()).filter(l => l.startsWith('{'));
  const parsedResults = lines.map(l => JSON.parse(l));
  if (parsedResults.length === 0) {
    return {
      ok: false,
      failure: {
        id: 'JVM-OUTPUT',
        title: 'Parse NDJSON TCK results from Scala runner',
        passed: false,
        error: `no NDJSON TCK lines emitted by ${mainClass}`,
      },
    };
  }
  return { ok: true, results: parsedResults };
}

function executeJvmTckRunner({ classesDir, classpath, mainClass, protocol }) {
  const runCp = classpath ? `${classesDir}${delimiter}${classpath}` : classesDir;
  const run = spawnSync('scala', ['-cp', runCp, mainClass, protocol], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (run.status !== 0 && !(run.stdout ?? '').trim()) {
    return {
      ok: false,
      failure: {
        id: 'JVM-EXEC',
        title: `Execute Scala S1 adapter runner ${mainClass}`,
        passed: false,
        error: (run.stderr || `exit code ${run.status}`).trim(),
      },
    };
  }
  return parseJvmTckNdjson(run.stdout, mainClass);
}

export function runJvmEffectTck({
  scalaSource,
  mainClass,
  protocol = 'three-phase-reconcile',
  classpath = null,
} = {}) {
  const toolchain = detectScalaToolchain();
  if (!toolchain.available) {
    return formatJvmTckReport(protocol, [{
      id: 'JVM-PREFLIGHT',
      title: 'Scala/JVM toolchain availability',
      passed: false,
      error: 'scalac/scala binaries not found on PATH',
    }], { runner: 'jvm-scala' });
  }

  const scalaFiles = collectScalaFiles(scalaSource);
  if (scalaFiles.length === 0) {
    throw new Error(`V2_TCK_JVM_NO_SOURCES: no .scala files found at "${scalaSource}"`);
  }

  const work = mkdtempSync(join(tmpdir(), 'coarising-jvm-tck-'));
  try {
    const classesDir = join(work, 'classes');
    const compiled = compileJvmTckSources(classesDir, scalaFiles, classpath);
    if (!compiled.ok) {
      return formatJvmTckReport(protocol, [compiled.failure], { runner: 'jvm-scala', mainClass });
    }
    const executed = executeJvmTckRunner({ classesDir, classpath, mainClass, protocol });
    if (!executed.ok) {
      return formatJvmTckReport(protocol, [executed.failure], { runner: 'jvm-scala', mainClass });
    }
    return formatJvmTckReport(protocol, executed.results, { runner: 'jvm-scala', mainClass });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
