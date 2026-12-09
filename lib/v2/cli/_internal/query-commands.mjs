import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildCompletenessReportV2, writeCompletenessReportFiles } from '../../completeness.mjs';
import {
  buildBlindBackTranslationPacketV2,
  diffOriginalPrdAgainstBlindV2,
  renderBlindBackTranslationMarkdownV2,
  writeBackTranslationFiles,
} from '../../back-translation.mjs';
import {
  whereReadByEventV2,
  whichAggregatesByTargetV2,
  whichStoriesByAggregateV2,
} from '../../query-cli.mjs';
import { buildFeatureMapV2, writeFeatureMapFiles } from '../../feature-map.mjs';
import { buildStateEventMatrixV2, evaluateStateMatrixGateV2, writeStateEventMatrixFiles } from '../../state-event-matrix.mjs';
import { buildGlossaryReportV2, evaluateGlossaryGateV2, writeGlossaryReportFiles } from '../../glossary-gate.mjs';
import { parseFlags, parseOutputFormat, resolveCanonicalPathFromFlags } from './flags.mjs';

function parseLineOrJsonFormat(flags) {
  const format = flags['--format'] ?? 'line';
  if (format !== 'line' && format !== 'json') throw new Error('--format must be line or json');
  return format;
}

export function completenessV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = parseOutputFormat(flags);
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
  const format = parseOutputFormat(flags);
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
  const format = parseOutputFormat(flags);
  const canonicalPath = resolveCanonicalPathFromFlags(flags, 'feature-map-v2');
  const canonical = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  const featureMap = buildFeatureMapV2(canonical);
  const written = writeFeatureMapFiles(featureMap, {
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
    outHtml: flags['--out-html'] ?? null,
    outScreenSpec: flags['--out-screen-spec'] ?? null,
  });
  return { ...featureMap, ...written, format };
}

export function stateMatrixV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = parseOutputFormat(flags);
  const canonicalPath = resolveCanonicalPathFromFlags(flags, 'state-matrix-v2');
  const canonical = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  const report = buildStateEventMatrixV2(canonical);
  const gate = evaluateStateMatrixGateV2(report, {
    failOnUnhandledReachable: Boolean(flags['--fail-on-unhandled-reachable']),
    failOnMissingFold: Boolean(flags['--fail-on-missing-fold']),
  });
  const written = writeStateEventMatrixFiles(report, {
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
  });
  return { ...report, ...written, gate, passed: gate.passed, format };
}

export function glossaryV2Cli(argv) {
  const flags = parseFlags(argv);
  const format = parseOutputFormat(flags);
  const canonicalPath = resolveCanonicalPathFromFlags(flags, 'glossary-v2');
  const canonical = JSON.parse(readFileSync(canonicalPath, 'utf8'));
  const glossary = flags['--glossary'] ? JSON.parse(readFileSync(resolve(flags['--glossary']), 'utf8')) : null;
  const prdText = flags['--prd'] ? readFileSync(resolve(flags['--prd']), 'utf8') : null;
  const report = buildGlossaryReportV2(canonical, { glossary, prdText });
  const gate = evaluateGlossaryGateV2(report, { strict: Boolean(flags['--strict']) });
  const written = writeGlossaryReportFiles(report, {
    outJson: flags['--out-json'] ?? flags['--out'] ?? null,
    outMd: flags['--out-md'] ?? null,
  });
  return { ...report, ...written, gate, passed: gate.passed, format };
}
