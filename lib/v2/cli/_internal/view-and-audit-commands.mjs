import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { auditFullCoverageV2 } from '../../coverage-audit.mjs';
import { auditSystemLineageV2 } from '../../system-lineage.mjs';
import { evaluateWriteGuard, initHooksV2 } from '../../guard-write.mjs';
import { exportV2WorkshopHtml } from '../../view-v2.mjs';
import { exportAtlasV2 } from '../../atlas-viewer.mjs';
import { locateCodeLineV2 } from '../../locate-v2.mjs';
import { runApiContractsV2 } from '../../api-contracts-v2.mjs';
import { flagCsv, flagNum, flagStr, parseFlags, parseOutputFormat } from './flags.mjs';

export function auditCoverageV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--root']) throw new Error('audit-coverage-v2 requires --root <dir>');
  if (!flags['--manifest']) throw new Error('audit-coverage-v2 requires --manifest <coverage-manifest.json>');
  return auditFullCoverageV2({
    rootDir: flags['--root'],
    manifestFile: flags['--manifest'],
    effectBindingFile: flagStr(flags, '--binding'),
    dbFile: flagStr(flags, '--db'),
  });
}

export function auditSystemLineageV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--canonicals']) throw new Error('audit-system-lineage-v2 requires --canonicals <a.json,b.json,...>');
  const canonicals = flagCsv(flags, '--canonicals', []);
  return auditSystemLineageV2({
    canonicals,
    domainMapPath: flagStr(flags, '--domain-map', flagStr(flags, '--context-map')),
    dbFile: flagStr(flags, '--db', ':memory:'),
    outJson: flagStr(flags, '--out'),
    outMd: flagStr(flags, '--out-md'),
    strictLineage: Boolean(flags['--strict-lineage']),
  });
}

export function guardWriteCli(argv) {
  const flags = parseFlags(argv);
  const rootDir = flags['--root'] ? resolve(flags['--root']) : process.cwd();
  const activeCloze = flags['--active-cloze'] ?? process.env.COARISING_ACTIVE_CLOZE ?? '';
  let raw;
  if (flags['--payload'] !== undefined) {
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
  const rootDir = flagStr(flags, '--root', process.cwd());
  const rawTarget = flagStr(flags, '--generator', flagStr(flags, '--target', 'typescript'));
  const targets = rawTarget.split(',').map(s => s.trim()).filter(Boolean);
  return initHooksV2({
    rootDir,
    bin: flagStr(flags, '--bin', 'truthsrc'),
    targets,
    force: Boolean(flags['--force']),
  });
}

export function viewV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--out']) throw new Error('view-v2 requires --out <workshop.html>');
  return exportV2WorkshopHtml({
    rootDir: flagStr(flags, '--root', process.cwd()),
    outFile: flags['--out'],
    projectFile: flagStr(flags, '--project'),
    dbFile: flagStr(flags, '--db'),
    pathPrefix: flagStr(flags, '--path-prefix', ''),
    title: flagStr(flags, '--title'),
    subtitle: flagStr(flags, '--subtitle'),
    chaptersFile: flagStr(flags, '--chapters'),
  });
}

export function atlasV2Cli(argv) {
  const flags = parseFlags(argv);
  if (!flags['--out']) throw new Error('atlas-v2 requires --out <atlas.html>');
  const canonicalFiles = flagCsv(flags, '--canonicals');
  if (!flags['--canonical'] && !canonicalFiles && !flags['--v1-tree'] && !flags['--tree'] && !flags['--ingest']) {
    throw new Error('atlas-v2 requires --canonical <file> | --canonicals <a,b> | --v1-tree <dir> | --ingest <file.json>');
  }
  return exportAtlasV2({
    canonicalFile: flagStr(flags, '--canonical'),
    canonicalFiles,
    domainMapFile: flagStr(flags, '--domain-map', flagStr(flags, '--context-map')),
    v1TreeDir: flagStr(flags, '--v1-tree', flagStr(flags, '--tree')),
    ingestJsonPath: flagStr(flags, '--ingest'),
    outFile: flags['--out'],
    outDir: flagStr(flags, '--out-dir'),
    title: flagStr(flags, '--title'),
  });
}

export function locateV2Cli(argv) {
  const { flags, positionals } = parseFlags(argv, { allowPositional: true });
  const format = parseOutputFormat(flags);
  const file = flags['--file'] ?? positionals[0];
  if (!file) throw new Error('locate-v2 requires --file <path[:line]> [--line <N>]');
  const line = flagNum(flags, '--line', 1);
  const result = locateCodeLineV2({
    rootDir: flagStr(flags, '--root', process.cwd()),
    file,
    line,
    dbFile: flagStr(flags, '--db'),
    canonicalFile: flagStr(flags, '--canonical'),
    refreshIndex: Boolean(flags['--refresh-index']),
  });
  return { ...result, format };
}

export function apiContractsV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = parseOutputFormat(flags);
  const res = runApiContractsV2({
    canonicalFile: flagStr(flags, '--canonical', flagStr(flags, '--in')),
    rootDir: flagStr(flags, '--root'),
    outOpenApi: flagStr(flags, '--out-openapi'),
    outAsyncApi: flagStr(flags, '--out-asyncapi'),
    baselineOpenApi: flagStr(flags, '--baseline-openapi'),
    baselineAsyncApi: flagStr(flags, '--baseline-asyncapi'),
  });
  return { ...res, format };
}
