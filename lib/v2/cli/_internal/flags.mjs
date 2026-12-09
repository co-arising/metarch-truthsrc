import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
  '--fail-on-unhandled-reachable',
  '--fail-on-missing-fold',
  '--package-isolation',
  '--root-build',
]);

export function parseFlags(argv, { allowPositional = false } = {}) {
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

export function resolveStrictFlag(flags) {
  if (flags['--strict']) return true;
  if (flags['--no-strict']) return false;
  return Boolean(process.env.CI);
}

export function resolveTriStateBoolFlag(flags, posFlag, negFlag) {
  if (flags[posFlag]) return true;
  if (flags[negFlag]) return false;
  return null;
}

export function flagStr(flags, key, fallback = null) {
  return flags[key] ?? fallback;
}

export function flagNum(flags, key, fallback) {
  return flags[key] !== undefined ? Number(flags[key]) : fallback;
}

export function flagCsv(flags, key, fallback = null) {
  return flags[key] ? flags[key].split(',').map(s => s.trim()).filter(Boolean) : fallback;
}

export function parseOutputFormat(flags) {
  const format = flagStr(flags, '--format', 'json');
  if (format !== 'json' && format !== 'human') throw new Error('--format must be human or json');
  return format;
}

export function resolveCanonicalPathFromFlags(flags, commandName) {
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
