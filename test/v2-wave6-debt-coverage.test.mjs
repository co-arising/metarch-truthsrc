import test from 'node:test';
import assert from 'node:assert/strict';

import { parseEars } from '../lib/ears/parser.mjs';
import { normalizeEars } from '../lib/ears/normalize.mjs';
import { createSmtContext } from '../lib/ears/smt-encoder.mjs';
import { buildStoryMapDiagram } from '../lib/v2/diagrams.mjs';

test('Wave6 coverage: buildStoryMapDiagram handles journey stages with zero stories (appendEmptyStageRow)', () => {
  const canonical = {
    system: 'shop',
    subdomain: 'orders',
    context: 'orders',
    structures: {
      journeys: [
        {
          name: 'BuyerOnboarding',
          persona: 'NewBuyer',
          goal: 'Complete signup',
          stages: [
            {
              name: 'Discover',
              release: 'R1',
              channel: 'web',
              emotionScore: 4,
              stories: [],
              useCases: ['BrowseCatalog'],
              screens: ['HomePage'],
              painPoints: ['Slow search'],
            },
            {
              name: 'WaitApproval',
              stories: [],
              events: ['SignupSubmitted'],
            },
            {
              name: 'FallbackStage',
              stories: [],
            },
          ],
        },
      ],
      stories: [],
      useCases: [],
    },
    behaviors: [],
  };

  const diagram = buildStoryMapDiagram(canonical);
  assert.equal(diagram.id, 'story-map');
  assert.match(diagram.mermaid, /BrowseCatalog/u);
  assert.match(diagram.mermaid, /SignupSubmitted/u);
  assert.match(diagram.mermaid, /FallbackStage/u);
  assert.match(diagram.csv, /BuyerOnboarding/u);
  assert.match(diagram.csv, /HomePage/u);
});

test('Wave6 coverage: createSmtContext expands nested quantifiers inside quantifier bodies', () => {
  const src = `
slice Order.Approve layer domain

rules:
  [R1] WHILE forall g in state.groups : exists item in g.items : item.score > 0
       WHEN Approve
       SHALL emit OrderApproved
`;
  const normalized = normalizeEars(parseEars(src, { file: 'nested-quant.ears' }));
  const ctx = createSmtContext(normalized);
  assert.ok(ctx.quantifiers.size >= 2, `expected nested quantifiers to be registered, got ${ctx.quantifiers.size}`);
});
