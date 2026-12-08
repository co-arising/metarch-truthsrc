import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildReviewPackV2,
  renderReviewPackHumanV2,
  renderReviewPackMarkdownV2,
  writeReviewPackFiles,
} from '../lib/v2/review-pack.mjs';
import { reviewPackV2Cli } from '../lib/v2/cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN = join(REPO_ROOT, 'bin', 'truthsrc.js');

function makeRichCanonical() {
  return {
    system: 'parcel-ops',
    context: 'batch',
    canonicalSha256: 'sha-review-pack',
    structures: {
      aggregates: [
        {
          name: 'BatchRun',
          stateFields: [
            { name: 'phase', defaultValue: 'new', resolvedType: { kind: 'string', enumValues: ['new', 'running', 'done'] } },
            { name: 'items', resolvedType: { kind: 'map', value: { kind: 'string' } } },
            { name: 'logs', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
            { name: 'totalAmount', resolvedType: { kind: 'int' } },
          ],
          commands: [
            { name: 'Start', parameters: [{ name: 'totalAmount', resolvedType: { kind: 'string' } }] },
          ],
          events: [
            { name: 'Started', fields: [] },
            { name: 'TickA', fields: [] },
            { name: 'TickB', fields: [] },
            { name: 'TickC', fields: [] },
          ],
        },
        {
          name: 'SmallAgg',
          stateFields: [
            { name: 'tags', resolvedType: { kind: 'sequence', element: { kind: 'string' } } },
          ],
          commands: [],
          events: [],
        },
      ],
      readModels: [
        { name: 'BatchSummaryView', sourceAggregate: 'BatchRun', sourceEvents: ['Started'], fields: [] },
      ],
      ports: [
        { name: 'BatchPort', operations: [{ name: 'start', http: { method: 'POST', path: '/api/v1/batches/start' } }] },
      ],
      stories: [
        { name: 'StartBatch', ports: ['BatchPort'] },
      ],
    },
    behaviors: [
      {
        layer: 'domain',
        kind: 'slice',
        target: 'BatchRun.Start',
        rules: [
          {
            id: 'R1',
            command: 'Start',
            guard: { kind: 'compare', op: '==', left: { kind: 'member', object: { kind: 'var', name: 'state' }, field: 'phase' }, right: { kind: 'string', value: 'new' } },
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'Started' }],
          },
        ],
      },
      {
        layer: 'application',
        kind: 'story',
        target: 'StartBatch',
        rules: [
          {
            id: 'S1',
            command: 'BatchPort.start',
            actions: [{ kind: 'dispatch', modality: 'SHALL', target: 'BatchRun.Start' }],
          },
        ],
      },
    ],
    eventFolds: [
      {
        aggregate: 'BatchRun',
        event: 'Started',
        assignments: [{ target: { segments: ['state', 'phase'], index: null }, value: { kind: 'string', value: 'running' } }],
      },
    ],
  };
}

describe('U03/U07 Adversarial Review Pack & Brownfield Closure CLI (OPT-C3)', () => {
  it('generates sorted pre-debated ADR cards across all 5 smell categories, adversarial prompts, and U03 brownfield parity', () => {
    const canonical = makeRichCanonical();
    const legacyManifest = {
      endpoints: ['/api/v1/batches/start', '/api/v1/legacy/unmapped'],
      tables: ['BatchSummaryView', 'legacy_orphan_table'],
    };

    const pack = buildReviewPackV2(canonical, { legacyManifest });
    assert.equal(pack.schemaVersion, 'co-arising.review-pack/v1');
    assert.equal(pack.readOnly, true);
    assert.equal(pack.system, 'parcel-ops');
    assert.equal(pack.context, 'batch');
    assert.equal(pack.canonicalSha256, 'sha-review-pack');

    // All 5 categories emitted with sequential ADR-01..ADR-0N IDs and high sorted before medium
    const cats = new Set(pack.adrCards.map(c => c.category));
    assert.ok(cats.has('unbounded-collection-state'));
    assert.ok(cats.has('event-fold-noise'));
    assert.ok(cats.has('lifecycle-asymmetry-or-gap'));
    assert.ok(cats.has('readmodel-readback-gap'));
    assert.ok(cats.has('ubiquitous-language-drift'));
    assert.equal(pack.adrCards[0].cardId, 'ADR-01');
    assert.equal(pack.adrCards[0].severity, 'high');
    assert.equal(pack.adrCards[pack.adrCards.length - 1].severity, 'medium');
    assert.equal(pack.summary.adrCardCount, pack.adrCards.length);
    assert.equal(pack.summary.highSeverityCards + pack.summary.mediumSeverityCards, pack.adrCards.length);
    assert.ok(pack.adrCards.every(c => c.verdict === 'PENDING_HUMAN' && c.options.length === 3));

    // SmallAgg (1 collection) is medium; BatchRun (2 collections) is high
    const batchColCard = pack.adrCards.find(c => c.category === 'unbounded-collection-state' && c.target === 'BatchRun');
    const smallColCard = pack.adrCards.find(c => c.category === 'unbounded-collection-state' && c.target === 'SmallAgg');
    assert.equal(batchColCard.severity, 'high');
    assert.match(batchColCard.strictDddCritique, /items:map, logs:sequence/u);
    assert.equal(batchColCard.strictDddCritique.includes('phase'), false);
    assert.equal(smallColCard.severity, 'medium');

    // Event-fold noise card: 3 missing folds (TickA, TickB, TickC) => high, excludes folded Started
    const foldCard = pack.adrCards.find(c => c.category === 'event-fold-noise');
    assert.equal(foldCard.severity, 'high');
    assert.match(foldCard.target, /TickA, TickB, TickC/u);
    assert.equal(foldCard.target.includes('Started'), false);

    // Lifecycle gap card: high when unhandledReachable > 0, mentions all 3 issue kinds
    const lcCard = pack.adrCards.find(c => c.category === 'lifecycle-asymmetry-or-gap');
    assert.equal(lcCard.severity, 'high');
    assert.match(lcCard.strictDddCritique, /unhandled reachable/u);
    assert.match(lcCard.strictDddCritique, /unreachable state/u);
    assert.match(lcCard.strictDddCritique, /non-terminal dead-end/u);

    // Exact severity & category sorting check
    const severities = pack.adrCards.map(c => c.severity);
    const firstMed = severities.indexOf('medium');
    assert.ok(firstMed > 0 && severities.slice(firstMed).every(s => s === 'medium'));
    const highCats = pack.adrCards.slice(0, firstMed).map(c => c.category);
    assert.deepEqual(highCats, [...highCats].sort((a, b) => a.localeCompare(b)));

    // U03 brownfield closure parity
    assert.equal(pack.brownfieldClosure.legacyEndpointCount, 2);
    assert.equal(pack.brownfieldClosure.mappedEndpointCount, 1);
    assert.deepEqual(pack.brownfieldClosure.unmappedEndpoints, ['/api/v1/legacy/unmapped']);
    assert.equal(pack.brownfieldClosure.legacyTableCount, 2);
    assert.equal(pack.brownfieldClosure.mappedTableCount, 1);
    assert.deepEqual(pack.brownfieldClosure.unmappedTables, ['legacy_orphan_table']);
    assert.equal(pack.brownfieldClosure.parityPct, 50);
    assert.equal(pack.brownfieldClosure.closureReady, false);
    assert.equal(pack.summary.brownfieldParityPct, 50);
    assert.equal(pack.summary.brownfieldClosureReady, false);

    // Round-1 & Round-2 prompts reference system/context and pre-filtered cards
    assert.match(pack.adversarialPrompts.round1ReviewerA, /parcel-ops\/batch/u);
    assert.match(pack.adversarialPrompts.round1ReviewerA, /ADR-01:/u);
    assert.match(pack.adversarialPrompts.round1ReviewerB, /Pragmatic CQRS/u);
    assert.match(pack.adversarialPrompts.round2Rebuttal, /Round 2/u);

    // Markdown & human rendering
    const md = renderReviewPackMarkdownV2(pack);
    assert.match(md, /## Human-Verdict ADR Cards/u);
    assert.match(md, /### ADR-01/u);
    assert.match(md, /## U03 Brownfield Distill Closure Ledger/u);
    assert.match(md, /U03 Brownfield Closure Parity \| 50%/u);
    const human = renderReviewPackHumanV2(pack);
    assert.match(human, /\[REVIEW-PACK\] parcel-ops\/batch/u);
    assert.match(human, /brownfield-closure: parity=50% ready=false/u);
  });

  it('handles clean/empty canonical, 100% brownfield closure, file output, and CLI subprocess', () => {
    const empty = buildReviewPackV2(null);
    assert.equal(empty.system, 'unknown');
    assert.equal(empty.context, 'core');
    assert.equal(empty.adrCards.length, 0);
    assert.equal(empty.brownfieldClosure, null);
    assert.equal(empty.summary.brownfieldParityPct, null);
    assert.match(renderReviewPackMarkdownV2(empty), /No pre-filtered architectural ADR cards raised/u);
    assert.match(renderReviewPackMarkdownV2(empty), /canonicalSha256: `n\/a`/u);
    assert.equal(renderReviewPackHumanV2(empty).includes('brownfield-closure'), false);

    const closed = buildReviewPackV2(
      {
        subdomain: 'fulfillment',
        structures: {
          ports: [{ name: 'P', operations: [{ name: 'run' }] }],
          aggregates: [{
            name: 'A',
            stateFields: [{ name: 'st', defaultValue: 'open', resolvedType: { kind: 'string', enumValues: ['open', 'orphan'] } }],
            commands: [],
            events: [],
          }],
        },
      },
      { legacyManifest: { endpoints: ['P.run'], tables: ['A'] } },
    );
    assert.equal(closed.context, 'fulfillment');
    assert.equal(closed.brownfieldClosure.parityPct, 100);
    assert.equal(closed.brownfieldClosure.closureReady, true);
    const closedMd = renderReviewPackMarkdownV2(closed);
    assert.match(closedMd, /Endpoints mapped: 1\/1 \(unmapped: none\)/u);
    assert.match(closedMd, /Tables mapped: 1\/1 \(unmapped: none\)/u);
    assert.doesNotMatch(closedMd, /Table columns mapped/u);
    assert.doesNotMatch(closedMd, /Endpoint params mapped/u);
    assert.doesNotMatch(closedMd, /Response fields mapped/u);
    assert.doesNotMatch(closedMd, /Invalid fieldAliases/u);
    assert.doesNotMatch(closedMd, /Retired Legacy Item/u);
    assert.doesNotMatch(renderReviewPackHumanV2(closed), /cols=/u);
    const medLc = closed.adrCards.find(c => c.category === 'lifecycle-asymmetry-or-gap');
    assert.equal(medLc.severity, 'medium');
    assert.equal(medLc.strictDddCritique.includes('unhandled reachable'), false);
    assert.match(medLc.strictDddCritique, /1 unreachable state/u);

    const partialClosed = buildReviewPackV2(
      { structures: { ports: [{ name: 'P', operations: [{ name: 'run' }] }], aggregates: [] } },
      { legacyManifest: { endpoints: ['P.run'], tables: ['MissingTable'] } },
    );
    assert.equal(partialClosed.brownfieldClosure.closureReady, false);

    const emptyLegacy = buildReviewPackV2({}, { legacyManifest: {} });
    assert.equal(emptyLegacy.brownfieldClosure.parityPct, 100);
    assert.equal(emptyLegacy.brownfieldClosure.closureReady, true);

    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-review-pack-'));
    try {
      const canonPath = join(tmp, '.truthsrc', 'canonical-v2.json');
      const legacyPath = join(tmp, 'legacy.json');
      mkdirSync(join(tmp, '.truthsrc'), { recursive: true });
      writeFileSync(canonPath, `${JSON.stringify(makeRichCanonical(), null, 2)}\n`, 'utf8');
      writeFileSync(legacyPath, JSON.stringify({ endpoints: ['/api/v1/batches/start'], tables: ['BatchSummaryView'] }), 'utf8');

      const outJson = join(tmp, 'out', 'rp.json');
      const outMd = join(tmp, 'out', 'rp.md');
      const written = writeReviewPackFiles(empty, { outJson, outMd });
      assert.equal(written.outJson, outJson);
      assert.equal(written.outMd, outMd);
      assert.equal(existsSync(outJson), true);
      assert.equal(existsSync(outMd), true);
      assert.deepEqual(writeReviewPackFiles(empty), {});
      assert.match(readFileSync(outMd, 'utf8'), /Adversarial Review/u);

      const cliRes = reviewPackV2Cli(['--root', tmp, '--legacy-manifest', legacyPath, '--format', 'human', '--out-json', join(tmp, 'cli.json'), '--out-md', join(tmp, 'cli.md')]);
      assert.equal(cliRes.format, 'human');
      assert.equal(cliRes.summary.brownfieldClosureReady, true);
      assert.equal(existsSync(join(tmp, 'cli.json')), true);
      assert.equal(existsSync(join(tmp, 'cli.md')), true);

      const cliFallback = reviewPackV2Cli(['--root', tmp, '--out', join(tmp, 'cli2.json')]);
      assert.equal(existsSync(join(tmp, 'cli2.json')), true);
      assert.equal(cliFallback.summary.brownfieldParityPct, null);

      const binJson = JSON.parse(execFileSync(process.execPath, [BIN, 'review-pack-v2', '--root', tmp], { encoding: 'utf8' }));
      assert.equal(binJson.schemaVersion, 'co-arising.review-pack/v1');
      assert.ok(binJson.adrCards.length >= 5);

      const binHuman = execFileSync(process.execPath, [BIN, 'review-pack-v2', '--root', tmp, '--format', 'human'], { encoding: 'utf8' });
      assert.match(binHuman, /\[REVIEW-PACK\] parcel-ops\/batch/u);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('U03 field-level closure audits table.column (including nested VO leaves), endpoint.param, responseField, verified fieldAliases, and retiredFields', () => {
    const canonical = {
      system: 'salary-migration',
      context: 'plan',
      canonicalSha256: 'sha-u03-fields',
      structures: {
        valueObjects: [
          { name: 'AuditMeta', fields: [{ name: 'lastReason', resolvedType: { kind: 'string' } }] },
          { name: 'ConfigureAck', fields: [{ name: 'accepted', resolvedType: { kind: 'bool' } }, { name: 'today', resolvedType: { kind: 'string' } }] },
        ],
        aggregates: [{
          name: 'SalaryPlan',
          stateFields: [
            { name: 'executionDay', resolvedType: { kind: 'int' } },
            { name: 'salaryCardToken', resolvedType: { kind: 'string' } },
            { name: 'meta', resolvedType: { kind: 'record', typeName: 'AuditMeta', fields: { lastReason: { kind: 'string' } } } },
          ],
          commands: [],
          events: [{ name: 'PlanConfigured', fields: [{ name: 'channelSource', resolvedType: { kind: 'string' } }] }],
        }],
        readModels: [{
          name: 'plan-detail-view',
          sourceAggregate: 'SalaryPlan',
          fields: [{ name: 'planSummary', resolvedType: { kind: 'string' } }],
        }],
        materializedViews: [{ name: 'mv_salary_plan', columns: ['mv_col_only', { name: 'mv_obj_col' }] }],
        ports: [{
          name: 'PlanPortal',
          operations: [
            {
              name: 'configure',
              http: { method: 'POST', path: '/api/v1/plan/configure' },
              parameters: [
                { name: 'executionDay', resolvedType: { kind: 'int' } },
                { name: 'cardToken', resolvedType: { kind: 'string' } },
              ],
              returns: 'ConfigureAck',
              returnsResolvedType: {
                kind: 'record',
                typeName: 'ConfigureAck',
                fields: { accepted: { kind: 'bool' }, today: { kind: 'string' } },
              },
            },
            {
              name: 'getDetail',
              http: { method: 'GET', path: '/api/v1/plan/detail' },
              parameters: [{ name: 'planId', resolvedType: { kind: 'string' } }],
              returns: 'plan-detail-view',
            },
          ],
        }],
      },
      behaviors: [],
      eventFolds: [],
    };

    // 1. Open gaps: unmapped column, unmapped param, unmapped responseField, invalid alias, blank retired reason
    const gappedLegacy = {
      endpoints: [
        { path: '/api/v1/plan/configure', params: ['execution_day', 'legacy_card', 'ghost_param'], responseFields: ['accepted', 'ghost_resp'] },
        { name: 'PlanPortal.getDetail', params: ['plan_id'], responseFields: ['plan_summary'] },
      ],
      tables: [
        { name: 'salary_plan', columns: ['execution_day', 'salary_card', 'last_reason', 'channel_source', 'mv_col_only', 'mv_obj_col', 'row_version', 'blank_retired', 'promo_code', 'bad_alias_col'] },
      ],
      fieldAliases: {
        'salary_plan.salary_card': 'SalaryPlan.salaryCardToken',
        '/api/v1/plan/configure.legacy_card': 'PlanPortal.configure.cardToken',
        'salary_plan.bad_alias_col': 'SalaryPlan.nonExistentField',
      },
      retiredFields: {
        'salary_plan.row_version': 'replaced by Akka event sequenceNr',
        'salary_plan.blank_retired': '   ',
      },
    };

    const gappedPack = buildReviewPackV2(canonical, { legacyManifest: gappedLegacy });
    const bc = gappedPack.brownfieldClosure;
    assert.equal(bc.legacyEndpointCount, 2);
    assert.equal(bc.mappedEndpointCount, 2);
    assert.equal(bc.legacyTableCount, 1);
    assert.equal(bc.mappedTableCount, 1);
    assert.equal(bc.legacyColumnCount, 10);
    assert.equal(bc.mappedColumnCount, 6);
    assert.equal(bc.retiredColumnCount, 1);
    assert.deepEqual(bc.unmappedColumns, ['salary_plan.blank_retired', 'salary_plan.promo_code', 'salary_plan.bad_alias_col']);
    assert.equal(bc.legacyEndpointParamCount, 4);
    assert.equal(bc.mappedEndpointParamCount, 3);
    assert.deepEqual(bc.unmappedEndpointParams, ['/api/v1/plan/configure.ghost_param']);
    assert.equal(bc.legacyResponseFieldCount, 3);
    assert.equal(bc.mappedResponseFieldCount, 2);
    assert.deepEqual(bc.unmappedResponseFields, ['/api/v1/plan/configure.ghost_resp']);
    assert.deepEqual(bc.invalidAliases, [{ legacy: 'salary_plan.bad_alias_col', target: 'SalaryPlan.nonExistentField' }]);
    assert.deepEqual(bc.retiredEntries, [{ target: 'salary_plan.row_version', kind: 'table-column', reason: 'replaced by Akka event sequenceNr' }]);
    assert.equal(bc.closureReady, false);
    assert.equal(bc.parityPct, 75);

    const fieldCard = gappedPack.adrCards.find(c => c.category === 'brownfield-field-distill-gap');
    assert.ok(fieldCard, 'expected brownfield-field-distill-gap ADR card');
    assert.equal(fieldCard.severity, 'high');
    assert.match(fieldCard.strictDddCritique, /3 unmapped legacy table column/u);
    assert.match(fieldCard.strictDddCritique, /1 unmapped legacy endpoint param/u);
    assert.match(fieldCard.strictDddCritique, /1 unmapped legacy response field/u);
    assert.match(fieldCard.strictDddCritique, /1 invalid fieldAlias/u);

    const md = renderReviewPackMarkdownV2(gappedPack);
    assert.match(md, /Table columns mapped\/retired: 6\+1\/10 \(unmapped: salary_plan\.blank_retired, salary_plan\.promo_code, salary_plan\.bad_alias_col\)/u);
    assert.match(md, /Endpoint params mapped\/retired: 3\+0\/4 \(unmapped: \/api\/v1\/plan\/configure\.ghost_param\)/u);
    assert.match(md, /Response fields mapped\/retired: 2\+0\/3 \(unmapped: \/api\/v1\/plan\/configure\.ghost_resp\)/u);
    assert.match(md, /Invalid fieldAliases: salary_plan\.bad_alias_col -> SalaryPlan\.nonExistentField/u);
    assert.match(md, /\| `salary_plan\.row_version` \| `table-column` \| replaced by Akka event sequenceNr \|/u);
    const human = renderReviewPackHumanV2(gappedPack);
    assert.match(human, /cols=6\+1\/10 params=3\+0\/4 resp=2\+0\/3/u);

    // 2. Closed 100% via flat tableColumns / endpointParams / endpointResponseFields + retiredFields
    const closedLegacy = {
      endpoints: ['/api/v1/plan/configure'],
      tables: ['salary_plan'],
      tableColumns: { salary_plan: ['execution_day', 'last_reason', 'old_flag'] },
      endpointParams: { '/api/v1/plan/configure': ['execution_day', 'deprecated_hdr'] },
      endpointResponseFields: { '/api/v1/plan/configure': ['accepted', 'today'] },
      retiredFields: {
        'salary_plan.old_flag': 'obsolete soft-lock flag',
        '/api/v1/plan/configure.deprecated_hdr': 'removed in v2 API',
      },
    };
    const closedPack = buildReviewPackV2(canonical, { legacyManifest: closedLegacy });
    assert.equal(closedPack.brownfieldClosure.closureReady, true);
    assert.equal(closedPack.brownfieldClosure.parityPct, 100);
    assert.equal(closedPack.adrCards.some(c => c.category === 'brownfield-field-distill-gap'), false);
    const closedMd = renderReviewPackMarkdownV2(closedPack);
    assert.match(closedMd, /Table columns mapped\/retired: 2\+1\/3 \(unmapped: none\)/u);
    assert.match(closedMd, /Endpoint params mapped\/retired: 1\+1\/2 \(unmapped: none\)/u);
    assert.match(closedMd, /Response fields mapped\/retired: 2\+0\/2 \(unmapped: none\)/u);
    assert.doesNotMatch(closedMd, /Invalid fieldAliases/u);

    // 3. Individual field-kind triggers for human renderer & scoped fallback when endpoint is unmapped
    const paramOnly = buildReviewPackV2(canonical, {
      legacyManifest: { endpointParams: { '/api/v1/unknown': ['execution_day', 'missing_p'] } },
    });
    assert.match(renderReviewPackHumanV2(paramOnly), /cols=0\+0\/0 params=1\+0\/2 resp=0\+0\/0/u);
    const respOnly = buildReviewPackV2(canonical, {
      legacyManifest: { endpointResponseFields: { '/api/v1/unknown': ['accepted', 'missing_r'] } },
    });
    assert.match(renderReviewPackHumanV2(respOnly), /cols=0\+0\/0 params=0\+0\/0 resp=1\+0\/2/u);
  });
});
