// U02 Glossary / Ubiquitous-Language Drift Gate for co-arising 2.0 (OPT-Y2).
//
// Detects ubiquitous-language drift across Aggregates, Commands, Events, ValueObjects,
// ReadModels, Stories, optional explicit glossaries, and optional PRD documents:
//   1. homonym-type-drift:      same domain field name declared with incompatible types
//   2. enum-vocabulary-drift:   same field name declares conflicting enum value sets
//   3. synonym-spelling-drift:  distinct names collapsing to the same normalized stem
//                               (e.g. camelCase vs snake_case, UK vs US spelling)
//   4. forbidden-synonym-used:  deprecated/forbidden alias from an explicit glossary found
//                               in truth identifiers or an optional PRD document

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const GENERIC_FIELD_NAMES = new Set([
  'id', 'key', 'code', 'type', 'kind', 'name', 'label', 'title', 'value', 'data',
  'payload', 'result', 'outcome', 'reason', 'message', 'note', 'memo', 'detail',
  'details', 'description', 'meta', 'metadata', 'error', 'errors', 'extra',
]);

const SPELLING_NORMALIZATIONS = [
  ['cancelled', 'canceled'],
  ['cancelling', 'canceling'],
  ['authorise', 'authorize'],
  ['authorised', 'authorized'],
  ['authorisation', 'authorization'],
  ['organisation', 'organization'],
  ['finalise', 'finalize'],
  ['finalised', 'finalized'],
  ['synchronise', 'synchronize'],
  ['catalogue', 'catalog'],
  ['colour', 'color'],
  ['behaviour', 'behavior'],
];

function canonicalizeStem(raw) {
  let norm = String(raw ?? '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '');
  for (const [uk, us] of SPELLING_NORMALIZATIONS) {
    if (norm.includes(uk)) norm = norm.replaceAll(uk, us);
  }
  return norm;
}

function summarizeContainerOrNamedType(rt) {
  if (rt.kind === 'exact' || (rt.kind === 'record' && rt.typeName)) {
    return `${rt.kind}:${rt.typeName ?? rt.name ?? 'unknown'}`;
  }
  if (rt.kind === 'optional' && rt.element) {
    return `optional<${summarizeTypeSignature({ resolvedType: rt.element }).sig}>`;
  }
  if (rt.kind === 'sequence' && rt.element) {
    return `seq<${summarizeTypeSignature({ resolvedType: rt.element }).sig}>`;
  }
  if (rt.kind === 'map' && rt.value) {
    return `map<${summarizeTypeSignature({ resolvedType: rt.value }).sig}>`;
  }
  return String(rt.kind ?? 'unknown');
}

function summarizeTypeSignature(field) {
  const rt = field?.resolvedType;
  if (!rt || typeof rt !== 'object') {
    const raw = String(field?.type ?? 'unknown').trim().toLowerCase();
    return { sig: raw || 'unknown', enumValues: null };
  }
  if (Array.isArray(rt.enumValues) && rt.enumValues.length > 0) {
    const sorted = [...new Set(rt.enumValues.map(String))].sort();
    return { sig: `enum(${sorted.join('|')})`, enumValues: sorted };
  }
  return { sig: summarizeContainerOrNamedType(rt), enumValues: null };
}

function unwrapOptionalSig(sig) {
  const m = sig.match(/^optional<(.+)>$/u);
  return m ? m[1] : sig;
}

function pushTerm(terms, { name, kind, owner, field }) {
  if (!name) return;
  const typeInfo = field ? summarizeTypeSignature(field) : null;
  terms.push({
    name: String(name),
    stem: canonicalizeStem(name),
    kind,
    owner,
    typeSig: typeInfo?.sig ?? null,
    enumValues: typeInfo?.enumValues ?? null,
  });
}

function collectAggregateTerms(agg, terms) {
  pushTerm(terms, { name: agg.name, kind: 'aggregate', owner: agg.name });
  for (const sf of agg.stateFields ?? []) {
    pushTerm(terms, { name: sf.name, kind: 'field', owner: `${agg.name}.state`, field: sf });
  }
  for (const cmd of agg.commands ?? []) {
    pushTerm(terms, { name: cmd.name, kind: 'command', owner: agg.name });
    for (const p of cmd.parameters ?? []) {
      pushTerm(terms, { name: p.name, kind: 'field', owner: `${agg.name}.${cmd.name}`, field: p });
    }
  }
  for (const ev of agg.events ?? []) {
    pushTerm(terms, { name: ev.name, kind: 'event', owner: agg.name });
    for (const f of ev.fields ?? []) {
      pushTerm(terms, { name: f.name, kind: 'field', owner: `${agg.name}.${ev.name}`, field: f });
    }
  }
}

function collectCanonicalTerms(canonical) {
  const structs = canonical?.structures ?? {};
  const terms = [];

  for (const agg of structs.aggregates ?? []) {
    collectAggregateTerms(agg, terms);
  }
  for (const vo of structs.valueObjects ?? []) {
    pushTerm(terms, { name: vo.name, kind: 'valueObject', owner: vo.name });
    for (const f of vo.fields ?? []) {
      pushTerm(terms, { name: f.name, kind: 'field', owner: `VO:${vo.name}`, field: f });
    }
  }
  for (const rm of structs.readModels ?? []) {
    pushTerm(terms, { name: rm.name, kind: 'readModel', owner: rm.name });
    for (const f of rm.fields ?? []) {
      pushTerm(terms, { name: f.name, kind: 'field', owner: `ReadModel:${rm.name}`, field: f });
    }
  }
  for (const story of structs.stories ?? []) {
    pushTerm(terms, { name: story.name, kind: 'story', owner: story.name });
  }

  return terms;
}

function addMapList(map, key, val) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(val);
}

function classifyFieldDrifts(fieldName, entries) {
  const baseSigs = new Map();
  const enumSets = new Map();
  for (const e of entries) {
    if (!e.typeSig || e.typeSig === 'unknown') continue;
    if (e.enumValues) {
      addMapList(enumSets, e.enumValues.join('|'), e.owner);
    } else {
      addMapList(baseSigs, unwrapOptionalSig(e.typeSig), e.owner);
    }
  }
  if (enumSets.size > 1) {
    const variants = [...enumSets.entries()].map(([vals, owners]) => `[${vals}] (${owners.slice(0, 3).join(', ')})`);
    return {
      severity: 'error',
      category: 'enum-vocabulary-drift',
      term: fieldName,
      detail: `Field "${fieldName}" declares ${enumSets.size} conflicting enum vocabularies: ${variants.join(' vs ')}`,
      locations: entries.map(e => e.owner),
    };
  }
  if (baseSigs.size > 1) {
    const variants = [...baseSigs.entries()].map(([sig, owners]) => `${sig} (${owners.slice(0, 3).join(', ')})`);
    return {
      severity: 'error',
      category: 'homonym-type-drift',
      term: fieldName,
      detail: `Field "${fieldName}" is declared with ${baseSigs.size} incompatible types: ${variants.join(' vs ')}`,
      locations: entries.map(e => e.owner),
    };
  }
  return null;
}

function detectHomonymAndEnumDrifts(terms) {
  const fieldsByName = new Map();
  for (const t of terms) {
    if (t.kind !== 'field' || GENERIC_FIELD_NAMES.has(t.name.toLowerCase())) continue;
    addMapList(fieldsByName, t.name, t);
  }
  const drifts = [];
  for (const [fieldName, entries] of fieldsByName.entries()) {
    const drift = classifyFieldDrifts(fieldName, entries);
    if (drift) drifts.push(drift);
  }
  return drifts;
}

function detectSynonymSpellingDrifts(terms) {
  const byKindAndStem = new Map();
  for (const t of terms) {
    if (!t.stem || t.stem.length < 3) continue;
    const key = `${t.kind}::${t.stem}`;
    if (!byKindAndStem.has(key)) byKindAndStem.set(key, new Map());
    const variantMap = byKindAndStem.get(key);
    if (!variantMap.has(t.name)) variantMap.set(t.name, []);
    variantMap.get(t.name).push(t.owner);
  }

  const drifts = [];
  for (const [key, variantMap] of byKindAndStem.entries()) {
    if (variantMap.size <= 1) continue;
    const kind = key.split('::')[0];
    const variants = [...variantMap.keys()].sort();
    const locations = [...variantMap.entries()].map(([v, owners]) => `${v} @ ${owners[0]}`);
    drifts.push({
      severity: 'warning',
      category: 'synonym-spelling-drift',
      term: variants.join(' / '),
      detail: `${kind} identifiers share identical normalized stem: ${variants.join(', ')}`,
      locations,
    });
  }
  return drifts;
}

function normalizeGlossaryEntries(canonical, externalGlossary) {
  let extList = [];
  if (Array.isArray(externalGlossary?.terms)) extList = externalGlossary.terms;
  else if (Array.isArray(externalGlossary)) extList = externalGlossary;
  const rawList = [
    ...(Array.isArray(canonical?.structures?.glossary) ? canonical.structures.glossary : []),
    ...extList,
  ];
  return rawList
    .filter(item => item && typeof item === 'object' && item.term)
    .map(item => ({
      term: String(item.term),
      definition: item.definition ? String(item.definition) : null,
      aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
      forbiddenAliases: Array.isArray(item.forbiddenAliases) ? item.forbiddenAliases.map(String) : [],
    }));
}

function matchesWholeWord(text, phrase) {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'iu').test(text);
}

function detectDeclaredGlossaryDrifts(terms, glossaryEntries, prdText) {
  const drifts = [];
  const prdCoverage = [];
  const hasPrd = typeof prdText === 'string' && prdText.trim().length > 0;

  for (const g of glossaryEntries) {
    for (const bad of g.forbiddenAliases) {
      const badStem = canonicalizeStem(bad);
      const matchedTerms = terms.filter(t => t.name.toLowerCase() === bad.toLowerCase() || (badStem && t.stem === badStem));
      if (matchedTerms.length > 0) {
        drifts.push({
          severity: 'error',
          category: 'forbidden-synonym-used',
          term: g.term,
          detail: `Forbidden alias "${bad}" (prefer "${g.term}") appears in truth: ${matchedTerms.slice(0, 5).map(t => `${t.owner}.${t.name}`).join(', ')}`,
          locations: matchedTerms.map(t => `${t.owner}.${t.name}`),
        });
      }
      if (hasPrd && matchesWholeWord(prdText, bad)) {
        drifts.push({
          severity: 'error',
          category: 'forbidden-synonym-in-prd',
          term: g.term,
          detail: `Forbidden alias "${bad}" (prefer "${g.term}") appears in PRD text`,
          locations: ['prd'],
        });
      }
    }
    if (hasPrd) {
      const foundInPrd = matchesWholeWord(prdText, g.term) || g.aliases.some(a => matchesWholeWord(prdText, a));
      prdCoverage.push({ term: g.term, foundInPrd });
    }
  }
  return { drifts, prdCoverage };
}

function compareDrifts(a, b) {
  return a.severity.localeCompare(b.severity)
    || a.category.localeCompare(b.category)
    || a.term.localeCompare(b.term);
}

export function buildGlossaryReportV2(canonical, { glossary = null, prdText = null } = {}) {
  const doc = canonical ?? {};
  const terms = collectCanonicalTerms(doc);
  const glossaryEntries = normalizeGlossaryEntries(doc, glossary);

  const homonymDrifts = detectHomonymAndEnumDrifts(terms);
  const spellingDrifts = detectSynonymSpellingDrifts(terms);
  const declared = detectDeclaredGlossaryDrifts(terms, glossaryEntries, prdText);

  const drifts = [...homonymDrifts, ...spellingDrifts, ...declared.drifts].sort(compareDrifts);
  const errorCount = drifts.filter(d => d.severity === 'error').length;
  const warningCount = drifts.filter(d => d.severity === 'warning').length;
  const uniqueNames = new Set(terms.map(t => t.name));

  return {
    schemaVersion: 'co-arising.glossary-gate/v1',
    readOnly: true,
    system: doc.system ?? 'unknown',
    context: doc.context ?? doc.subdomain ?? 'core',
    canonicalSha256: doc.canonicalSha256 ?? null,
    summary: {
      totalOccurrences: terms.length,
      uniqueTermCount: uniqueNames.size,
      declaredGlossaryTerms: glossaryEntries.length,
      totalDrifts: drifts.length,
      errorCount,
      warningCount,
      homonymTypeDrifts: drifts.filter(d => d.category === 'homonym-type-drift').length,
      enumVocabularyDrifts: drifts.filter(d => d.category === 'enum-vocabulary-drift').length,
      synonymSpellingDrifts: drifts.filter(d => d.category === 'synonym-spelling-drift').length,
      forbiddenSynonymDrifts: drifts.filter(d => d.category.startsWith('forbidden-synonym')).length,
    },
    declaredGlossary: glossaryEntries,
    prdCoverage: declared.prdCoverage,
    drifts,
  };
}

export function evaluateGlossaryGateV2(report, { strict = false } = {}) {
  const errorCount = report?.summary?.errorCount ?? 0;
  const failures = [];
  if (strict && errorCount > 0) {
    const sample = (report?.drifts ?? [])
      .filter(d => d.severity === 'error')
      .slice(0, 5)
      .map(d => `${d.category}:${d.term}`)
      .join(', ');
    failures.push(`glossaryDriftErrors=${errorCount} (e.g. ${sample})`);
  }
  return {
    enabled: Boolean(strict),
    passed: failures.length === 0,
    failures,
  };
}

export function renderGlossaryMarkdownV2(report) {
  const s = report.summary;
  const lines = [
    `# Ubiquitous-Language Glossary & Drift Report: ${report.system}/${report.context}`,
    '',
    `> Schema: \`${report.schemaVersion}\` | canonicalSha256: \`${report.canonicalSha256 ?? 'n/a'}\``,
    '',
    '## Summary',
    '',
    '| Metric | Count |',
    '| :--- | ---: |',
    `| Total Term Occurrences | ${s.totalOccurrences} |`,
    `| Unique Identifiers | ${s.uniqueTermCount} |`,
    `| Declared Glossary Entries | ${s.declaredGlossaryTerms} |`,
    `| Drift Errors (homonym / enum / forbidden alias) | ${s.errorCount} |`,
    `| Drift Warnings (spelling / casing splits) | ${s.warningCount} |`,
    '',
  ];

  if (report.drifts.length > 0) {
    lines.push('## Detected Ubiquitous-Language Drifts', '', '| Severity | Category | Term | Detail |', '| :---: | :--- | :--- | :--- |');
    for (const d of report.drifts) {
      lines.push(`| \`${d.severity}\` | \`${d.category}\` | \`${d.term}\` | ${d.detail} |`);
    }
    lines.push('');
  } else {
    lines.push('## Status', '', 'No ubiquitous-language drift detected across aggregates, commands, events, value objects, and read models.', '');
  }

  return `${lines.join('\n')}\n`;
}

export function renderGlossaryHumanV2(report) {
  const s = report.summary;
  const lines = [
    `[GLOSSARY] ${report.system}/${report.context} | terms=${s.uniqueTermCount} (${s.totalOccurrences} occurrences) | declared=${s.declaredGlossaryTerms}`,
    `  drifts: total=${s.totalDrifts} (errors=${s.errorCount}, warnings=${s.warningCount}; homonym=${s.homonymTypeDrifts}, enum=${s.enumVocabularyDrifts}, spelling=${s.synonymSpellingDrifts}, forbidden=${s.forbiddenSynonymDrifts})`,
  ];
  if (report.drifts.length > 0) {
    lines.push('  top drifts:');
    for (const d of report.drifts.slice(0, 10)) {
      lines.push(`    - [${d.severity}] ${d.category} :: ${d.term} — ${d.detail}`);
    }
  }
  return lines.join('\n');
}

export function writeGlossaryReportFiles(report, { outJson = null, outMd = null } = {}) {
  const written = {};
  if (outJson) {
    mkdirSync(dirname(outJson), { recursive: true });
    writeFileSync(outJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    written.outJson = outJson;
  }
  if (outMd) {
    mkdirSync(dirname(outMd), { recursive: true });
    writeFileSync(outMd, renderGlossaryMarkdownV2(report), 'utf8');
    written.outMd = outMd;
  }
  return written;
}
