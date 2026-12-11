// Hardening Wave 1 permanent regression probes (H-01..H-16 stop-bleed).
// Each probe was verified RED on cf86a43 before its fix, GREEN after.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { collectReadModelConsumers } from '../lib/v2/lineage/_internal/readmodel-consumers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('H-01 derived examples without eventFields must not crash compile lineage', () => {
  test('collectReadModelConsumers tolerates example missing eventFields', () => {
    const agg = { name: 'SalaryPlan', events: [{ name: 'PlanConfigured', fields: [] }] };
    const structures = {
      aggregates: [agg],
      readModels: [{
        name: 'PlanView', sourceAggregate: 'SalaryPlan', sourceEvents: ['PlanConfigured'],
        fields: [{ name: 'total', source: 'derived', examples: [{ event: 'PlanConfigured' }] }],
      }],
    };
    const state = { consumedEventFields: new Set(), readStateFields: new Set(), nested: null };
    assert.doesNotThrow(() => collectReadModelConsumers(structures, new Map([['SalaryPlan', agg]]), state));
  });
});
