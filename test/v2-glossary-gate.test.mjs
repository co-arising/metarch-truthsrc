import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildGlossaryReportV2,
  evaluateGlossaryGateV2,
  renderGlossaryHumanV2,
  renderGlossaryMarkdownV2,
  writeGlossaryReportFiles,
} from '../lib/v2/glossary-gate.mjs';
import { emitSignoffDocs } from '../lib/v2/signoff.mjs';
import { glossaryV2Cli } from '../lib/v2/cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN = join(REPO_ROOT, 'bin', 'truthsrc.js');

function makeDriftedCanonical() {
  return {
    system: 'parcel-hub',
    context: 'dispatch',
    canonicalSha256: 'sha-glossary-test',
    structures: {
      glossary: [
        {
          term: 'Shipment',
          definition: 'A tracked outbound consignment',
          aliases: ['Consignment'],
          forbiddenAliases: ['ParcelLegacy'],
        },
      ],
      valueObjects: [
        {
          name: 'ParcelMeta',
          fields: [
            { name: 'weightGrams', resolvedType: { kind: 'int' } },
            { name: 'tags', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
            { name: 'attrs', resolvedType: { kind: 'map', value: { kind: 'string' } } },
            { name: 'note', resolvedType: { kind: 'string' } },
            { name: 'rawField', type: 'Decimal' },
          ],
        },
      ],
      aggregates: [
        {
          name: 'Shipment',
          stateFields: [
            { name: 'totalFee', resolvedType: { kind: 'exact', typeName: 'Money' } },
            { name: 'deliveryStatus', resolvedType: { kind: 'string', enumValues: ['draft', 'shipped', 'delivered'] } },
            { name: 'isCancelled', resolvedType: { kind: 'bool' } },
            { name: 'carrierCode', resolvedType: { kind: 'optional', element: { kind: 'string' } } },
            { name: 'id', resolvedType: { kind: 'string' } },
          ],
          commands: [
            {
              name: 'CreateShipment',
              parameters: [
                { name: 'totalFee', resolvedType: { kind: 'int' } },
                { name: 'carrierCode', resolvedType: { kind: 'string' } },
                { name: 'isCanceled', resolvedType: { kind: 'bool' } },
                { name: 'id', resolvedType: { kind: 'int' } },
              ],
            },
          ],
          events: [
            {
              name: 'ShipmentCreated',
              fields: [
                { name: 'deliveryStatus', resolvedType: { kind: 'string', enumValues: ['DRAFT', 'SHIPPED'] } },
                { name: 'parcelLegacy', resolvedType: { kind: 'string' } },
              ],
            },
          ],
        },
      ],
      readModels: [
        {
          name: 'ShipmentView',
          fields: [
            { name: 'weight_grams', resolvedType: { kind: 'int' } },
            { name: 'weightGrams', resolvedType: { kind: 'int' } },
          ],
        },
      ],
      stories: [{ name: 'DispatchStory' }],
    },
  };
}

describe('U02 Ubiquitous-Language Glossary & Drift Gate (OPT-Y2)', () => {
  it('detects homonym-type-drift, enum-vocabulary-drift, synonym-spelling-drift, and forbidden aliases across truth & PRD', () => {
    const canonical = makeDriftedCanonical();
    const externalGlossary = {
      terms: [
        {
          term: 'Carrier',
          aliases: ['Courier'],
          forbiddenAliases: ['VendorX'],
        },
      ],
    };
    const prdText = 'A Shipment is handed to a Courier. Never call it VendorX or ParcelLegacy.';

    const report = buildGlossaryReportV2(canonical, { glossary: externalGlossary, prdText });
    assert.equal(report.schemaVersion, 'co-arising.glossary-gate/v1');
    assert.equal(report.readOnly, true);
    assert.equal(report.system, 'parcel-hub');
    assert.equal(report.context, 'dispatch');
    assert.equal(report.canonicalSha256, 'sha-glossary-test');

    // Summary counts
    assert.equal(report.summary.declaredGlossaryTerms, 2);
    assert.equal(report.summary.homonymTypeDrifts, 1);
    assert.equal(report.summary.enumVocabularyDrifts, 1);
    assert.equal(report.summary.synonymSpellingDrifts, 2);
    assert.equal(report.summary.forbiddenSynonymDrifts, 3);
    assert.equal(report.summary.errorCount, 5);
    assert.equal(report.summary.warningCount, 2);
    assert.equal(report.summary.totalDrifts, 7);

    // Generic field `id` (string vs int) and optional unwrapping (`carrierCode`: optional<string> vs string) must NOT false-positive
    assert.equal(report.drifts.some(d => d.term === 'id'), false);
    assert.equal(report.drifts.some(d => d.term === 'carrierCode'), false);

    // Exact categories
    const homonym = report.drifts.find(d => d.category === 'homonym-type-drift');
    assert.equal(homonym.term, 'totalFee');
    assert.equal(homonym.severity, 'error');
    assert.match(homonym.detail, /exact:Money/u);
    assert.match(homonym.detail, /int/u);

    const enumDrift = report.drifts.find(d => d.category === 'enum-vocabulary-drift');
    assert.equal(enumDrift.term, 'deliveryStatus');
    assert.equal(enumDrift.severity, 'error');
    assert.match(enumDrift.detail, /delivered\|draft\|shipped/u);
    assert.match(enumDrift.detail, /DRAFT\|SHIPPED/u);

    const spellingTerms = report.drifts.filter(d => d.category === 'synonym-spelling-drift').map(d => d.term);
    assert.ok(spellingTerms.includes('isCanceled / isCancelled'));
    assert.ok(spellingTerms.includes('weightGrams / weight_grams'));

    const forbiddenCats = report.drifts.filter(d => d.category.startsWith('forbidden-synonym'));
    assert.equal(forbiddenCats.length, 3);
    assert.ok(forbiddenCats.some(d => d.category === 'forbidden-synonym-used' && d.term === 'Shipment'));
    assert.ok(forbiddenCats.some(d => d.category === 'forbidden-synonym-in-prd' && d.term === 'Carrier'));
    assert.ok(forbiddenCats.some(d => d.category === 'forbidden-synonym-in-prd' && d.term === 'Shipment'));

    // PRD term coverage
    assert.deepEqual(report.prdCoverage, [
      { term: 'Shipment', foundInPrd: true },
      { term: 'Carrier', foundInPrd: true },
    ]);

    // Strict vs default gate evaluation
    assert.deepEqual(evaluateGlossaryGateV2(report), { enabled: false, passed: true, failures: [] });
    const strictRes = evaluateGlossaryGateV2(report, { strict: true });
    assert.equal(strictRes.enabled, true);
    assert.equal(strictRes.passed, false);
    assert.equal(strictRes.failures.length, 1);
    assert.match(strictRes.failures[0], /glossaryDriftErrors=5/u);
  });

  it('handles clean/empty canonicals, renders Markdown/human reports, writes files, emits signoff, and runs CLI', () => {
    const empty = buildGlossaryReportV2(null);
    assert.equal(empty.system, 'unknown');
    assert.equal(empty.context, 'core');
    assert.equal(empty.summary.totalDrifts, 0);
    assert.equal(empty.summary.errorCount, 0);
    assert.deepEqual(evaluateGlossaryGateV2(empty, { strict: true }), { enabled: true, passed: true, failures: [] });

    const emptyMd = renderGlossaryMarkdownV2(empty);
    assert.match(emptyMd, /No ubiquitous-language drift detected/u);
    assert.match(emptyMd, /canonicalSha256: `n\/a`/u);
    const emptyHuman = renderGlossaryHumanV2(empty);
    assert.match(emptyHuman, /\[GLOSSARY\] unknown\/core/u);
    assert.equal(emptyHuman.includes('top drifts:'), false);

    // Array-form external glossary + missing term in PRD
    const arrayGlossaryReport = buildGlossaryReportV2(
      { system: 'clean', subdomain: 'billing', structures: { aggregates: [{ name: 'Invoice', stateFields: [{ name: 'invoiceNo', resolvedType: { kind: 'string' } }] }] } },
      { glossary: [{ term: 'Invoice' }, { term: 'UnmentionedTerm' }], prdText: 'Only Invoice appears here.' },
    );
    assert.equal(arrayGlossaryReport.context, 'billing');
    assert.deepEqual(arrayGlossaryReport.prdCoverage, [
      { term: 'Invoice', foundInPrd: true },
      { term: 'UnmentionedTerm', foundInPrd: false },
    ]);

    const drifted = buildGlossaryReportV2(makeDriftedCanonical());
    const driftedMd = renderGlossaryMarkdownV2(drifted);
    assert.match(driftedMd, /## Detected Ubiquitous-Language Drifts/u);
    assert.match(driftedMd, /`homonym-type-drift`/u);
    const driftedHuman = renderGlossaryHumanV2(drifted);
    assert.match(driftedHuman, /top drifts:/u);
    assert.match(driftedHuman, /homonym-type-drift :: totalFee/u);

    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-glossary-'));
    try {
      const outJson = join(tmp, 'out', 'glossary.json');
      const outMd = join(tmp, 'out', 'glossary.md');
      const written = writeGlossaryReportFiles(drifted, { outJson, outMd });
      assert.equal(written.outJson, outJson);
      assert.equal(written.outMd, outMd);
      assert.equal(existsSync(outJson), true);
      assert.equal(existsSync(outMd), true);
      assert.deepEqual(writeGlossaryReportFiles(drifted), {});
      assert.match(readFileSync(outMd, 'utf8'), /Ubiquitous-Language Glossary & Drift Report/u);

      // Signoff auto-emission
      const signoffDir = join(tmp, 'signoff');
      const emitted = emitSignoffDocs(makeDriftedCanonical(), signoffDir);
      assert.ok(emitted.some(e => e.kind === 'signoff-glossary-json'));
      assert.ok(emitted.some(e => e.kind === 'signoff-glossary-md'));
      assert.equal(existsSync(join(signoffDir, 'glossary-report.json')), true);
      assert.equal(existsSync(join(signoffDir, 'glossary-report.md')), true);

      // CLI handler & bin/truthsrc.js
      const canonPath = join(tmp, '.truthsrc', 'canonical-v2.json');
      const glPath = join(tmp, 'glossary.json');
      const prdPath = join(tmp, 'prd.md');
      mkdirSync(join(tmp, '.truthsrc'), { recursive: true });
      writeFileSync(canonPath, `${JSON.stringify(makeDriftedCanonical(), null, 2)}\n`, 'utf8');
      writeFileSync(glPath, JSON.stringify({ terms: [{ term: 'Carrier', forbiddenAliases: ['VendorX'] }] }), 'utf8');
      writeFileSync(prdPath, 'VendorX ships parcels.', 'utf8');

      const cliRes = glossaryV2Cli(['--root', tmp, '--glossary', glPath, '--prd', prdPath, '--format', 'human', '--out-json', join(tmp, 'c.json'), '--out-md', join(tmp, 'c.md')]);
      assert.equal(cliRes.passed, true);
      assert.equal(cliRes.format, 'human');
      assert.equal(cliRes.summary.forbiddenSynonymDrifts, 2);
      assert.equal(existsSync(join(tmp, 'c.json')), true);
      assert.equal(existsSync(join(tmp, 'c.md')), true);
      const cliOutFallback = glossaryV2Cli(['--root', tmp, '--out', join(tmp, 'c2.json')]);
      assert.equal(existsSync(join(tmp, 'c2.json')), true);
      assert.equal(cliOutFallback.passed, true);

      const binOut = JSON.parse(execFileSync(process.execPath, [BIN, 'glossary-v2', '--root', tmp], { encoding: 'utf8' }));
      assert.equal(binOut.schemaVersion, 'co-arising.glossary-gate/v1');
      assert.equal(binOut.passed, true);

      const binHuman = execFileSync(process.execPath, [BIN, 'glossary-v2', '--root', tmp, '--format', 'human'], { encoding: 'utf8' });
      assert.match(binHuman, /\[GLOSSARY\] parcel-hub\/dispatch/u);

      let strictStatus = 0;
      try {
        execFileSync(process.execPath, [BIN, 'glossary-v2', '--root', tmp, '--strict'], { encoding: 'utf8' });
      } catch (err) {
        strictStatus = err.status;
      }
      assert.equal(strictStatus, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('kills boundary & type-signature edge cases (containers, single enum, 3-char stem, whitespace PRD, invalid glossary entries)', () => {
    const edgeCanonical = {
      system: 'edge',
      context: 'core',
      structures: {
        glossary: [null, 'bad', {}, { term: 'Alpha', definition: 'Primary entity' }],
        valueObjects: [
          { name: 'EmptyVo' },
          {
            name: 'TypedVo',
            fields: [
              { name: 'recField', resolvedType: { kind: 'record', typeName: 'Addr' } },
              { name: 'seqField', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
              { name: 'mapField', resolvedType: { kind: 'map', value: { kind: 'string' } } },
              { name: 'okEnum', resolvedType: { kind: 'string', enumValues: ['a', 'b'] } },
              { name: 'emptyEnum', resolvedType: { kind: 'string', enumValues: [] } },
              { name: 'noType' },
              { name: 'badRt', resolvedType: 'not-obj', type: '  ' },
            ],
          },
        ],
        aggregates: [
          { name: 'BareAgg' },
          {
            name: 'CheckAgg',
            stateFields: [
              { name: 'recField', resolvedType: { kind: 'int' } },
              { name: 'seqField', resolvedType: { kind: 'sequence', element: { kind: 'int' } } },
              { name: 'mapField', resolvedType: { kind: 'map', value: { kind: 'int' } } },
              { name: 'okEnum', resolvedType: { kind: 'string', enumValues: ['a', 'b'] } },
              { name: 'noType', resolvedType: { kind: 'int' } },
              { name: 'tag', resolvedType: { kind: 'string' } },
              { name: 'Tag', resolvedType: { kind: 'string' } },
              { name: 'ab', resolvedType: { kind: 'string' } },
              { name: 'AB', resolvedType: { kind: 'string' } },
            ],
          },
        ],
        readModels: [{ name: 'EmptyRm' }],
      },
    };

    const rep = buildGlossaryReportV2(edgeCanonical, { prdText: '   ' });
    assert.equal(rep.declaredGlossary.length, 1);
    assert.equal(rep.declaredGlossary[0].definition, 'Primary entity');
    assert.deepEqual(rep.prdCoverage, []);

    // Single consistent enum produces no enum drift; unknown/untyped field produces no homonym drift
    assert.equal(rep.summary.enumVocabularyDrifts, 0);
    assert.equal(rep.drifts.some(d => d.term === 'noType'), false);

    // Container & record homonyms are caught with exact type signatures
    const homonyms = new Map(rep.drifts.filter(d => d.category === 'homonym-type-drift').map(d => [d.term, d.detail]));
    assert.match(homonyms.get('recField') ?? '', /record:Addr/u);
    assert.match(homonyms.get('seqField') ?? '', /seq<int>.*seq<string>/u);
    assert.match(homonyms.get('mapField') ?? '', /map<int>.*map<string>/u);

    // 3-char stem ('tag'/'Tag') caught; 2-char stem ('ab'/'AB') ignored
    const spellings = rep.drifts.filter(d => d.category === 'synonym-spelling-drift').map(d => d.term);
    assert.deepEqual(spellings, ['Tag / tag']);

    // Drifts sorted: error before warning, then category, then term
    assert.equal(rep.drifts[0].severity, 'error');
    assert.equal(rep.drifts[0].term, 'mapField');
    assert.equal(rep.drifts[1].term, 'recField');
    assert.equal(rep.drifts[2].term, 'seqField');
    assert.equal(rep.drifts[3].severity, 'warning');

    // Strict gate filters strictly to severity === 'error' and tolerates null report
    assert.deepEqual(evaluateGlossaryGateV2(null, { strict: true }), { enabled: true, passed: true, failures: [] });
    const strictGate = evaluateGlossaryGateV2(rep, { strict: true });
    assert.equal(strictGate.passed, false);
    assert.match(strictGate.failures[0], /homonym-type-drift:mapField/u);
    assert.equal(strictGate.failures[0].includes('synonym-spelling-drift'), false);
  });
});
